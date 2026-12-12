import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { WORKFLOW_AGENT_DETAIL_LIMITS, WORKFLOW_PREVIEW_LIMITS, type WorkflowAgentDetail } from '@aork/contracts/session';
import { clipToBytes, jsonBytes } from './tool-output.js';
import { clipWorkflowTail } from './workflow.js';

const journalBytes = 512 * 1024;
const transcriptBytes = 48 * 1024;
const agentDetailReadBytes = 1024 * 1024;
const transcriptPollLimit = 12;
const sessionIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const workflowIdPattern = /^wf_[\w-]{1,100}$/u;
const nativeAgentIdPattern = /^[\w-]{1,100}$/u;

type JournalAgent = { type: 'workflow_agent'; id: string; label: string; state: 'start' | 'done' | 'failed'; phaseIndex?: number; result?: string; resultTruncated?: true; resultTail?: true };
type JournalPhase = { type: 'workflow_phase'; index: number; title: string; alongside?: number[] };

const workflowAgentId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 24);

function journalOutput(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return undefined; }
}

function* completeEntries(text: string): Generator<Record<string, unknown>> {
  // Claude appends one JSON record per line. A read may end during the next append.
  for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
    if (!line) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (value && typeof value === 'object' && !Array.isArray(value)) yield value as Record<string, unknown>;
  }
}

function parseJournal(text: string, truncated: boolean) {
  const phases = new Map<string, JournalPhase>();
  const agents = new Map<string, { nativeId: string; agent: JournalAgent }>();
  for (const entry of completeEntries(text)) {
    if (typeof entry.key !== 'string' || typeof entry.agentId !== 'string') continue;
    const key = JSON.stringify([entry.key, entry.agentId]);
    if (entry.type === 'started' && typeof entry.label === 'string') {
      if (agents.has(key)) continue;
      if (agents.size >= WORKFLOW_PREVIEW_LIMITS.agents) { truncated = true; continue; }
      const name = typeof entry.phase === 'string' ? entry.phase.trim() : '';
      let phase = phases.get(name);
      if (name && !phase) {
        if (phases.size >= WORKFLOW_PREVIEW_LIMITS.phases) truncated = true;
        else {
          const alongside = new Set<number>();
          for (const { agent } of agents.values()) {
            if (agent.state === 'start' && agent.phaseIndex !== undefined) alongside.add(agent.phaseIndex);
          }
          phase = { type: 'workflow_phase', index: phases.size, title: name, ...(alongside.size ? { alongside: [...alongside] } : {}) };
          phases.set(name, phase);
        }
      }
      const id = workflowAgentId(key);
      agents.set(key, { nativeId: entry.agentId, agent: { type: 'workflow_agent', id, label: entry.label, state: 'start', ...(phase ? { phaseIndex: phase.index } : {}) } });
    } else if (entry.type === 'result' || entry.type === 'failed') {
      const agent = agents.get(key)?.agent;
      if (!agent) continue;
      agent.state = entry.type === 'result' ? 'done' : 'failed';
      const output = journalOutput(entry.type === 'failed' ? entry.error : entry.result);
      if (output !== undefined) {
        const result = clipToBytes(output, WORKFLOW_PREVIEW_LIMITS.agentResult + 2, WORKFLOW_PREVIEW_LIMITS.agentResult);
        if (result.trim()) agent.result = result;
        if (result !== output) agent.resultTruncated = true;
      }
    }
  }
  if (!agents.size) return undefined;
  return { phases: [...phases.values()], agents: [...agents.values()], truncated };
}

export type ClaudeWorkflowReader = (nativeSessionId: string, workflowRunId: string) => Promise<unknown[] | undefined>;

function projectName(directory: string): string {
  const path = process.platform === 'darwin' ? directory.normalize('NFC') : directory;
  const name = path.replace(/[^A-Za-z0-9]/g, '-');
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < path.length; index++) hash = (Math.imul(31, hash) + path.charCodeAt(index)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

async function readFilePreview(file: string, limit: number, tail = false) {
  try {
    if (await realpath(file) !== file) return undefined;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      const expected = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== expected.ino || stat.dev !== expected.dev || await realpath(file) !== file) return undefined;
      const bytes = Buffer.alloc(Math.min(stat.size, limit));
      const offset = tail ? stat.size - bytes.length : 0;
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      const value = bytes.toString('utf8', 0, bytesRead);
      return { text: offset ? value.slice(value.indexOf('\n') + 1) : value, truncated: stat.size > limit };
    } finally { await handle.close(); }
  } catch { return undefined; }
}

async function readAgentOutput(directory: string, sessionId: string, nativeId: string, agent: JournalAgent) {
  if (!nativeAgentIdPattern.test(nativeId)) return;
  const transcript = await readFilePreview(join(directory, `agent-${nativeId}.jsonl`), transcriptBytes, true);
  if (!transcript) return;
  const chunks: string[] = [];
  for (const entry of completeEntries(transcript.text)) {
    if (entry.type !== 'assistant' || entry.agentId !== nativeId || entry.sessionId !== sessionId || !entry.message || typeof entry.message !== 'object') continue;
    const content = (entry.message as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) chunks.push(block.text);
    }
  }
  const output = chunks.join('\n\n');
  if (!output) return;
  agent.result = clipWorkflowTail(output, WORKFLOW_PREVIEW_LIMITS.agentResult + 2);
  agent.resultTail = true;
  if (transcript.truncated || agent.result !== output) agent.resultTruncated = true;
}

export function claudeWorkflowConfigDirectory(environment: Record<string, string>): string | undefined {
  const config = environment.CLAUDE_CONFIG_DIR || (environment.HOME ? join(environment.HOME, '.claude') : undefined);
  return config && isAbsolute(config) && !config.includes('\0') ? config : undefined;
}

async function workflowJournalPath(config: string, project: string, sessionId: string, workflowId: string) {
  if (!sessionIdPattern.test(sessionId) || !workflowIdPattern.test(workflowId)) return undefined;
  try {
    const root = await realpath(config);
    return join(root, 'projects', project, sessionId, 'subagents', 'workflows', workflowId, 'journal.jsonl');
  } catch { return undefined; }
}

/** Resolve the public workflow Agent ID from the selected journal before opening a child file.
 * Read only the Agent's own visible assistant text, tool names and content-free thought markers. */
export async function readClaudeWorkflowAgentDetail(config: string, directory: string, sessionId: string, workflowId: string, agentId: string): Promise<WorkflowAgentDetail | undefined> {
  if (!/^[\da-f]{24}$/u.test(agentId)) return undefined;
  const journal = await workflowJournalPath(config, projectName(directory), sessionId, workflowId);
  if (!journal) return undefined;
  const preview = await readFilePreview(journal, journalBytes);
  if (!preview) return undefined;
  let nativeId: string | undefined;
  let result: string | undefined;
  for (const entry of completeEntries(preview.text)) {
    if (typeof entry.key !== 'string' || typeof entry.agentId !== 'string' || !nativeAgentIdPattern.test(entry.agentId)) continue;
    if (workflowAgentId(JSON.stringify([entry.key, entry.agentId])) !== agentId) continue;
    if (entry.type === 'started') nativeId = entry.agentId;
    if (entry.agentId === nativeId && (entry.type === 'result' || entry.type === 'failed')) {
      result = journalOutput(entry.type === 'failed' ? entry.error : entry.result);
    }
  }
  if (!nativeId) return undefined;

  return await readClaudeAgentTranscript(join(dirname(journal), `agent-${nativeId}.jsonl`), sessionId, nativeId, result, preview.truncated)
    ?? { entries: [], available: true, ...(preview.truncated ? { truncated: true } : {}) };
}

/** Read an ordinary subagent from the exact launching native session directory. */
export async function readClaudeSubagentDetail(config: string, directory: string, sessionId: string, nativeAgentId: string) {
  if (!sessionIdPattern.test(sessionId) || !nativeAgentIdPattern.test(nativeAgentId)) return undefined;
  try {
    const root = await realpath(config);
    const file = join(root, 'projects', projectName(directory), sessionId, 'subagents', `agent-${nativeAgentId}.jsonl`);
    return await readClaudeAgentTranscript(file, sessionId, nativeAgentId);
  } catch { return undefined; }
}

async function readClaudeAgentTranscript(file: string, sessionId: string, nativeId: string, result?: string, sourceTruncated = false): Promise<WorkflowAgentDetail | undefined> {
  const transcript = await readFilePreview(file, agentDetailReadBytes, true);
  if (!transcript && result === undefined) return undefined;
  let truncated = sourceTruncated || transcript?.truncated === true;
  type Entry = WorkflowAgentDetail['entries'][number];
  const entries: Entry[] = [];
  const entryBytes: number[] = [];
  let bytes = 0;
  const add = (kind: Entry['kind'], id: string, value: string) => {
    if (kind !== 'thought' && !value.trim()) return;
    const { entries: entryLimit, text: textLimit, bytes: bytesLimit } = WORKFLOW_AGENT_DETAIL_LIMITS;
    const text = clipToBytes(value, bytesLimit / 4, textLimit);
    if (text !== value) truncated = true;
    const entry = { id, kind, text };
    const charge = jsonBytes(entry) + 1;
    entries.push(entry);
    entryBytes.push(charge);
    bytes += charge;
    while (entries.length > entryLimit || bytes > bytesLimit - 1024) {
      bytes -= entryBytes.shift()!;
      entries.shift();
      truncated = true;
    }
  };
  const sequence = new Map<string, number>();
  for (const entry of completeEntries(transcript?.text ?? '')) {
    if (entry.type !== 'assistant' || entry.agentId !== nativeId || entry.sessionId !== sessionId || !entry.message || typeof entry.message !== 'object') continue;
    const content = (entry.message as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      let kind: Entry['kind'];
      let value: string;
      if (block?.type === 'text' && typeof block.text === 'string') {
        kind = 'text';
        value = block.text;
      } else if (block?.type === 'tool_use' && typeof block.name === 'string' && /^[\w.-]{1,100}$/u.test(block.name)) {
        kind = 'tool';
        value = block.name;
      } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        // A single marker preserves the process boundary without reading or hashing private content.
        if (entries.at(-1)?.kind === 'thought') continue;
        kind = 'thought';
        value = '';
      } else continue;
      const key = createHash('sha256').update(typeof entry.uuid === 'string' ? entry.uuid : '').update('\0').update(value).digest('hex');
      const instance = (sequence.get(key) ?? 0) + 1;
      sequence.set(key, instance);
      add(kind, `${kind}:${key}:${instance}`, value);
    }
  }
  if (result !== undefined) add('result', 'workflow-result', result);
  return { entries, available: true, ...(truncated ? { truncated: true } : {}) };
}

/** v1 only reports workflow-level progress. Read the local Claude journal for its phase and
 * subagent states, under the launch's own config directory and exact native Session ID. */
export function createClaudeWorkflowReader(environment: Record<string, string>, workspaceDirectory: string): ClaudeWorkflowReader | undefined {
  const config = claudeWorkflowConfigDirectory(environment);
  if (!config) return undefined;
  const project = projectName(workspaceDirectory);
  const transcriptCursors = new Map<string, number>();

  return async (sessionId, workflowId) => {
    try {
      const journal = await workflowJournalPath(config, project, sessionId, workflowId);
      if (!journal) return undefined;
      const preview = await readFilePreview(journal, journalBytes);
      if (!preview) return undefined;
      const snapshot = parseJournal(preview.text, preview.truncated);
      if (!snapshot) return undefined;
      const missing = snapshot.agents.filter(({ agent }) => agent.result === undefined);
      const truncated = snapshot.truncated || missing.length > transcriptPollLimit;
      const start = (transcriptCursors.get(workflowId) ?? 0) % (missing.length || 1);
      const selected = missing.length <= transcriptPollLimit ? missing : [...missing.slice(start), ...missing.slice(0, start)].slice(0, transcriptPollLimit);
      transcriptCursors.delete(workflowId);
      if (missing.length > transcriptPollLimit) transcriptCursors.set(workflowId, start + transcriptPollLimit);
      if (transcriptCursors.size > 128) transcriptCursors.delete(transcriptCursors.keys().next().value!);
      await Promise.all(selected.map(({ nativeId, agent }) => readAgentOutput(dirname(journal), sessionId, nativeId, agent)));
      return [...snapshot.phases, ...snapshot.agents.map(({ agent }) => agent), ...(truncated ? [{ type: 'workflow_preview_truncated' }] : [])];
    } catch { return undefined; }
  };
}
