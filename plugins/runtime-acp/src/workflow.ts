import { WORKFLOW_PREVIEW_LIMITS, type WorkflowDetail } from '@aork/contracts/session';
import { declaredWorkflowPhases } from '@aork/contracts/workflow-phases';
import { clipToBytes, jsonBytes } from './tool-output.js';

type WorkflowPatch = Partial<Omit<WorkflowDetail, 'kind'>>;
type WorkflowUpdate = { name?: string | undefined; title?: string | undefined; rawInput?: unknown; rawOutput?: unknown; _meta?: unknown; workflow_progress?: unknown };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function exactId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 200 ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function statusOf(value: unknown): WorkflowDetail['status'] {
  switch (value) {
    case 'started': case 'queued': case 'pending': case 'backgrounded': case 'running': return 'running';
    case 'killed': case 'stopped': case 'cancelled': return 'cancelled';
    case 'paused': case 'completed': case 'failed': return value;
    default: return undefined;
  }
}

function terminal(status: WorkflowDetail['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function displayText(patch: WorkflowPatch, value: unknown, bytes: number, length: number): string | undefined {
  const raw = nonempty(value);
  if (raw === undefined) return undefined;
  const clipped = clipToBytes(raw, bytes, length);
  if (clipped !== raw) patch.truncated = true;
  return clipped || undefined;
}

/** A v1 launch acknowledgement can carry only this text, even when the Agent has a structured result. */
function launchText(content: string | undefined): Record<string, string> | undefined {
  if (!content) return undefined;
  const match = /^Workflow launched in background\. Task ID: ([\w-]+)(?:\r?\n|$)/u.exec(content);
  if (!match) return undefined;
  const lines = content.split(/\r?\n/u);
  const summary = lines.find(line => line.startsWith('Summary: '))?.slice(9);
  const runId = lines.find(line => /^Run ID: wf_[\w-]+\s*$/u.test(line))?.slice(8).trim();
  return { status: 'backgrounded', taskId: match[1]!, ...(summary ? { summary } : {}), ...(runId ? { runId } : {}) };
}

function agentId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.:-]{1,128}$/u.test(value) ? value : undefined;
}

/** Use the latest Unicode text when limiting an active Agent's transcript preview. */
export function clipWorkflowTail(value: string, bytes: number): string {
  const reversed = Array.from(value).reverse().join('');
  const preview = clipToBytes(reversed, bytes, WORKFLOW_PREVIEW_LIMITS.agentResult);
  return Array.from(preview).reverse().join('');
}

function addSnapshot(patch: WorkflowPatch, value: unknown, prior: WorkflowDetail | undefined) {
  if (!Array.isArray(value)) return;
  const phases: NonNullable<WorkflowDetail['phases']> = [];
  const agents: NonNullable<WorkflowDetail['agents']> = [];
  const outputs: { agent: typeof agents[number]; result: string; truncated: boolean; tail: boolean }[] = [];
  const edges: NonNullable<WorkflowDetail['edges']> = [];
  const indices = new Set<number>();
  const ids = new Set<string>();
  const priorAgents = new Map(prior?.agents?.flatMap(agent => agent.id ? [[agent.id, agent] as const] : []));
  let bytes = 2;
  for (const raw of value) {
    const entry = record(raw);
    if (entry?.type === 'workflow_preview_truncated') {
      patch.truncated = true;
    } else if (entry?.type === 'workflow_phase') {
      const index = numberOf(entry.index);
      const title = displayText(patch, entry.title, 220, 200);
      if (index === undefined || !title || indices.has(index)) continue;
      const alongside = new Set<number>();
      if (Array.isArray(entry.alongside)) {
        for (const candidate of entry.alongside.slice(0, WORKFLOW_PREVIEW_LIMITS.phases)) {
          const other = numberOf(candidate);
          if (other !== undefined && other !== index) alongside.add(other);
        }
      }
      const phase = { index, title, ...(alongside.size ? { alongside: [...alongside] } : {}) };
      const size = jsonBytes(phase) + 1;
      if (phases.length >= WORKFLOW_PREVIEW_LIMITS.phases || bytes + size > 5200) { patch.truncated = true; continue; }
      phases.push(phase);
      indices.add(index);
      bytes += size;
    } else if (entry?.type === 'workflow_agent') {
      const label = displayText(patch, entry.label, 200, 200);
      const state = displayText(patch, entry.state, 34, 32);
      if (!label || !state) continue;
      const agent: NonNullable<WorkflowDetail['agents']>[number] = { label, state };
      const id = agentId(entry.id);
      if (id && ids.has(id)) continue;
      if (id) agent.id = id;
      for (const key of ['phaseIndex', 'attempt', 'tokens', 'toolCalls', 'durationMs'] as const) {
        const number = numberOf(entry[key]);
        if (number !== undefined) agent[key] = number;
      }
      const lastToolName = displayText(patch, entry.lastToolName, 102, 100);
      const lastToolSummary = displayText(patch, entry.lastToolSummary, 240, 400);
      if (lastToolName) agent.lastToolName = lastToolName;
      if (lastToolSummary) agent.lastToolSummary = lastToolSummary;
      const size = jsonBytes(agent) + 1;
      if (agents.length >= WORKFLOW_PREVIEW_LIMITS.agents || bytes + size > 5200) { patch.truncated = true; continue; }
      agents.push(agent);
      if (id) ids.add(id);
      const previous = id ? priorAgents.get(id) : undefined;
      const reported = nonempty(entry.result);
      const result = reported ?? previous?.result;
      if (result) outputs.push({
        agent, result, truncated: entry.resultTruncated === true || (!reported && previous?.resultTruncated === true),
        tail: entry.resultTail === true || (!reported && state === 'start'),
      });
      bytes += size;
    }
  }
  const edgeKeys = new Set<string>();
  for (const raw of value) {
    const entry = record(raw);
    if (entry?.type !== 'workflow_edge') continue;
    const from = agentId(entry.from);
    const to = agentId(entry.to);
    if (!from || !to || from === to || !ids.has(from) || !ids.has(to)) continue;
    const key = `${from}\u0000${to}`;
    if (edgeKeys.has(key)) continue;
    const edge = { from, to };
    const size = jsonBytes(edge) + 1;
    if (edges.length >= WORKFLOW_PREVIEW_LIMITS.edges || bytes + size > 6800) { patch.truncated = true; break; }
    edges.push(edge);
    edgeKeys.add(key);
    bytes += size;
  }
  let resultBytes = 5000;
  for (const [index, { agent, result, truncated, tail }] of outputs.entries()) {
    const allowance = Math.floor(resultBytes / (outputs.length - index)) - 36;
    const shown = tail ? clipWorkflowTail(result, allowance) : clipToBytes(result, allowance, WORKFLOW_PREVIEW_LIMITS.agentResult);
    if (shown) agent.result = shown;
    if (truncated || shown !== result) agent.resultTruncated = true;
    resultBytes -= jsonBytes({ result: agent.result, resultTruncated: agent.resultTruncated });
  }
  if (phases.length || agents.length) {
    patch.phases = phases.map(({ alongside, ...phase }) => {
      const known = alongside?.filter(index => indices.has(index));
      return known?.length ? { ...phase, alongside: known } : phase;
    });
    patch.agents = agents;
    patch.edges = edges;
  }
}

function mergeDetail(prior: WorkflowDetail | undefined, patch: WorkflowPatch): WorkflowDetail {
  const detail: WorkflowDetail = { kind: 'workflow', ...prior, ...patch };
  for (const key of ['script', 'description', 'summary'] as const) {
    if (jsonBytes(detail) <= WORKFLOW_PREVIEW_LIMITS.bytes) break;
    const value = detail[key];
    if (!value) continue;
    delete detail[key];
    detail.truncated = true;
    const preview = clipToBytes(value, WORKFLOW_PREVIEW_LIMITS.bytes - jsonBytes(detail) - key.length - 4);
    if (preview) detail[key] = preview;
  }
  return detail;
}

/** Only the Workflow tool's known display fields cross the runtime boundary. */
export function workflowToolDetail(update: WorkflowUpdate, prior?: WorkflowDetail, text?: string): WorkflowDetail | undefined {
  const metadata = record(record(update._meta)?.claudeCode);
  const title = update.title?.match(/^Workflow(?:\s*:\s*(.+))?$/iu);
  if (!prior && update.name?.toLowerCase() !== 'workflow' && metadata?.toolName !== 'Workflow' && !title) return undefined;

  const input = record(update.rawInput);
  const output = record(update.rawOutput);
  const response = record(metadata?.toolResponse);
  const launch = launchText(text) ?? launchText(nonempty(update.rawOutput));
  const patch: WorkflowPatch = {};
  if (typeof input?.script === 'string') patch.declaredPhases = declaredWorkflowPhases(input.script);
  const runId = exactId(response?.runId ?? output?.runId ?? launch?.runId);
  const taskId = exactId(response?.taskId ?? output?.taskId ?? launch?.taskId);
  if (runId) patch.runId = runId;
  if (taskId) patch.taskId = taskId;
  const values = {
    name: response?.workflowName ?? output?.workflowName ?? input?.name ?? title?.[1],
    description: input?.description,
    scriptPath: input?.scriptPath,
    script: input?.script,
    summary: response?.summary ?? output?.summary ?? output?.response ?? launch?.summary,
  };
  const limits = { name: [460, 200], description: [900, 500], scriptPath: [800, 500], script: [4400, 4000], summary: [2200, 2000] } as const;
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    const [bytes, length] = limits[key];
    const value = displayText(patch, values[key], bytes, length);
    if (value !== undefined) patch[key] = value;
  }
  const status = statusOf(response?.status ?? output?.status ?? launch?.status);
  if (terminal(prior?.status) || prior?.status === 'paused' || (prior?.status && status === 'running')) {
    // A repeated launch acknowledgement can arrive after newer task progress.
    delete patch.summary;
    delete patch.taskId;
  } else if (status) patch.status = status;
  addSnapshot(patch, update.workflow_progress ?? output?.workflow_progress ?? response?.workflow_progress, prior);
  return mergeDetail(prior, patch);
}

export function workflowTaskDetail(update: Record<string, unknown>, prior?: WorkflowDetail): WorkflowDetail {
  const patch: WorkflowPatch = {};
  const spawned = update.sessionUpdate === 'async_task_spawned';
  const status = statusOf(update.state) ?? (spawned ? 'running' : undefined);
  if (terminal(prior?.status) && !terminal(status)) {
    addSnapshot(patch, update.workflow_progress, prior);
    return mergeDetail(prior, patch);
  }
  if (status && (!terminal(prior?.status) || terminal(status))) patch.status = status;
  const fields = {
    name: displayText(patch, update.name, 460, 200),
    taskId: exactId(update.asyncTaskId),
    description: displayText(patch, spawned ? update.description : undefined, 900, 500),
    summary: displayText(patch, update.summary ?? (spawned ? undefined : update.description), 2200, 2000),
    lastToolName: displayText(patch, update.lastToolName, 240, 100),
  };
  for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
    if (fields[key] !== undefined) patch[key] = fields[key];
  }
  const usage = record(update.usage);
  const totalTokens = numberOf(usage?.totalTokens);
  const toolUses = numberOf(usage?.toolUses);
  const durationMs = numberOf(usage?.durationMs);
  if (totalTokens !== undefined && toolUses !== undefined && durationMs !== undefined) patch.usage = { totalTokens, toolUses, durationMs };
  addSnapshot(patch, update.workflow_progress, prior);
  return mergeDetail(prior, patch);
}
