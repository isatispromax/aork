import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { WORKFLOW_AGENT_DETAIL_LIMITS, workflowAgentDetailSchema } from '@aork/contracts/session';
import { buildAgentTranscript } from '../plugins/sessions/src/agent-transcript-model.js';
import { createClaudeWorkflowReader, readClaudeSubagentDetail, readClaudeWorkflowAgentDetail } from '../plugins/runtime-acp/src/claude-workflow-journal.js';

const sessionId = 'c0d3ca4e-4813-4f11-9d06-b7b05065526a';
const workflowId = 'wf_research';

test.each(['workflow', 'subagent'])('%s tool rows show commands, paths and their own results', async source => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aork-tools-'));
  try {
    const workspace = '/work/research';
    const children = join(root, 'projects', '-work-research', sessionId, 'subagents');
    const files = source === 'workflow' ? join(children, 'workflows', workflowId) : children;
    await mkdir(files, { recursive: true });
    const agentId = 'helper';
    const publicId = createHash('sha256').update(JSON.stringify(['check', agentId])).digest('hex').slice(0, 24);
    if (source === 'workflow') {
      await writeFile(join(files, 'journal.jsonl'), JSON.stringify({ type: 'started', key: 'check', agentId, label: 'Check' }) + '\n');
    }
    const records = [
      { type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'git status --short', env: 'private' } },
        { type: 'tool_use', id: 'file', name: 'Read', input: { file_path: '/work/research/notes.md', offset: 2, limit: 3, command: 'private' } },
        { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: 'report.md', old_string: 'private', new_string: 'private' } },
      ] } },
      { type: 'user', agentId: 'other', message: { content: [{ type: 'tool_result', tool_use_id: 'shell', content: 'private' }] } },
      { type: 'user', sessionId: 'other', message: { content: [{ type: 'tool_result', tool_use_id: 'edit', content: 'private' }] } },
      { type: 'user', message: { content: [
        { type: 'text', text: 'private' },
        { type: 'tool_result', tool_use_id: 'missing', content: 'private' },
        { type: 'tool_result', tool_use_id: 'file', content: [{ type: 'text', text: 'Notes' }, { type: 'image', data: 'private' }] },
        { type: 'tool_result', tool_use_id: 'shell', content: 'fatal: not a git repository', is_error: true },
        { type: 'tool_result', tool_use_id: 'shell', content: 'private' },
      ] } },
    ];
    await writeFile(join(files, 'agent-helper.jsonl'), records.map(record => JSON.stringify({ sessionId, agentId, ...record })).join('\n') + '\n');
    const detail = workflowAgentDetailSchema.parse(source === 'workflow'
      ? await readClaudeWorkflowAgentDetail(root, workspace, sessionId, workflowId, publicId)
      : await readClaudeSubagentDetail(root, workspace, sessionId, agentId));
    expect(JSON.stringify(detail)).not.toContain('private');
    const blocks = buildAgentTranscript(detail.entries, undefined, false, 'parent', 'helper');
    expect(blocks).toMatchObject([{ kind: 'process', items: [
      { statusUnknown: false, tool: { name: 'Bash', title: 'Bash · git status --short', input: 'git status --short', text: 'fatal: not a git repository', status: 'failed' } },
      { statusUnknown: false, tool: { name: 'Read', input: 'file_path: /work/research/notes.md\noffset: 2\nlimit: 3', text: 'Notes', status: 'completed' } },
      { statusUnknown: true, tool: { name: 'Edit', input: 'file_path: report.md' } },
    ] }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a growing thought keeps its disclosure key and stays within the transcript limits', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aork-thought-'));
  try {
    const files = join(root, 'projects', '-work-research', sessionId, 'subagents');
    await mkdir(files, { recursive: true });
    const snapshot = async (thinking: string) => {
      const content = [{ type: 'thinking', display: 'summarized', thinking }];
      const record = { type: 'assistant', uuid: 'first', sessionId, agentId: 'helper', message: { content } };
      await writeFile(join(files, 'agent-helper.jsonl'), JSON.stringify(record) + '\n');
      return workflowAgentDetailSchema.parse(await readClaudeSubagentDetail(root, '/work/research', sessionId, 'helper'));
    };
    const start = await snapshot('Checking');
    const end = await snapshot('Checking ' + 'x'.repeat(WORKFLOW_AGENT_DETAIL_LIMITS.text));
    expect(end.truncated).toBe(true);
    expect(end.entries[0]?.id).toBe(start.entries[0]?.id);
    expect(end.entries[0]?.text).toHaveLength(WORKFLOW_AGENT_DETAIL_LIMITS.text);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('bounds the transcript after joining tool results and preserves the latest calls', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aork-tools-'));
  try {
    const files = join(root, 'projects', '-work-research', sessionId, 'subagents');
    await mkdir(files, { recursive: true });
    const records = Array.from({ length: 32 }, (_, index) => {
      const id = String(index);
      return [
        { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${index}` } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: '结果🌏'.repeat(1000) }] } },
      ];
    }).flat();
    records.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'long', name: 'Bash', input: { command: 'echo ' + 'x'.repeat(4100) } }] } });
    await writeFile(join(files, 'agent-helper.jsonl'), records.map(record => JSON.stringify({ sessionId, agentId: 'helper', ...record })).join('\n') + '\n');
    const detail = workflowAgentDetailSchema.parse(await readClaudeSubagentDetail(root, '/work/research', sessionId, 'helper'));
    expect(detail.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThanOrEqual(WORKFLOW_AGENT_DETAIL_LIMITS.bytes);
    expect(detail.entries.length).toBeLessThan(33);
    expect(detail.entries.at(-2)?.tool).toMatchObject({ input: 'echo 31', outputTruncated: true, status: 'completed' });
    expect(detail.entries.at(-2)?.tool?.text).toBe('结果🌏'.repeat(799) + '结果');
    expect(detail.entries.at(-1)?.tool?.input).toBe('echo ' + 'x'.repeat(3994) + '…');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reads phase and step states only from the launching Claude session journal', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aork-workflow-'));
  try {
    const workspace = '/work/research';
    const config = join(root, '.claude');
    const journal = join(config, 'projects', '-work-research', sessionId, 'subagents', 'workflows', workflowId, 'journal.jsonl');
    const entries = [
      { type: 'launched' },
      { type: 'started', key: 'compare', agentId: 'first', label: 'Compare results', phase: 'Review' },
      { type: 'started', key: 'read', agentId: 'second', label: 'Read notes', phase: 'Review' },
      { type: 'started', key: 'verify', agentId: 'third', label: 'Verify citations', phase: 'Validate' },
      { type: 'result', key: 'compare', agentId: 'first', result: { findings: ['2 matching records'] } },
      { type: 'failed', key: 'read', agentId: 'second' },
    ];
    await mkdir(dirname(journal), { recursive: true });
    await writeFile(journal, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n{"incomplete":`);

    const reader = createClaudeWorkflowReader({ HOME: root }, workspace)!;
    expect(await reader(sessionId, workflowId)).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Review' },
      { type: 'workflow_phase', index: 1, title: 'Validate', alongside: [0] },
      { type: 'workflow_agent', id: expect.any(String), label: 'Compare results', state: 'done', phaseIndex: 0, result: JSON.stringify({ findings: ['2 matching records'] }) },
      { type: 'workflow_agent', id: expect.any(String), label: 'Read notes', state: 'failed', phaseIndex: 0 },
      { type: 'workflow_agent', id: expect.any(String), label: 'Verify citations', state: 'start', phaseIndex: 1 },
    ]);
    expect(await reader('../another-session', workflowId)).toBeUndefined();
    expect(await reader(sessionId, '../another-workflow')).toBeUndefined();

    const publicId = createHash('sha256').update(JSON.stringify(['compare', 'first'])).digest('hex').slice(0, 24);
    const transcript = join(dirname(journal), 'agent-first.jsonl');
    const assistant = { type: 'assistant', sessionId, agentId: 'first', message: { content: [
      { type: 'text', text: 'Comparing the records.' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'notes.md', content: 'private content' } },
      { type: 'thinking', thinking: 'Checking record counts.', signature: 'private signature' },
      { type: 'thinking', thinking: 'private reasoning', display: 'omitted' },
      { type: 'thinking', thinking: '', signature: 'private signature' },
      { type: 'thinking', text: 'private fallback' },
      { type: 'redacted_thinking', data: 'private bytes' },
    ] } };
    await writeFile(transcript, `${JSON.stringify(assistant)}\n${JSON.stringify({ ...assistant, agentId: 'second' })}\n`);
    const details = await readClaudeWorkflowAgentDetail(config, workspace, sessionId, workflowId, publicId);
    expect(details?.entries.map(({ kind, text }) => [kind, text])).toEqual([
      ['text', 'Comparing the records.'], ['tool', 'Read'], ['thought', 'Checking record counts.'], ['result', JSON.stringify({ findings: ['2 matching records'] })],
    ]);
    // Older records without a call ID can still show their input, but cannot claim a result.
    expect(details?.entries[1]?.tool).toEqual({ input: 'file_path: notes.md' });
    expect(workflowAgentDetailSchema.safeParse(details).success).toBe(true);
    expect(JSON.stringify(details)).not.toContain('private');
    expect(workflowAgentDetailSchema.safeParse({ entries: [{ id: 'hidden', kind: 'thought', text: '', signature: 'private' }] }).success).toBe(false);
    expect(workflowAgentDetailSchema.safeParse({ entries: [{ id: 'hidden', kind: 'thought', text: '', tool: { text: 'private' } }] }).success).toBe(false);
    expect(await readClaudeWorkflowAgentDetail(config, workspace, sessionId, workflowId, 'a'.repeat(24))).toBeUndefined();

    const other = join(root, 'outside-journal.jsonl');
    await writeFile(other, `${JSON.stringify(entries[1])}\n`);
    await rm(journal);
    await symlink(other, journal);
    expect(await reader(sessionId, workflowId)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reads an ordinary child with the same visible transcript projection', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aork-subagent-'));
  try {
    const workspace = '/work/research';
    const files = join(root, 'projects', '-work-research', sessionId, 'subagents');
    await mkdir(files, { recursive: true });
    const helper = { type: 'assistant', sessionId, agentId: 'native-helper' };
    const line = JSON.stringify({ ...helper, message: { content: [
      { type: 'text', text: 'Visible progress.' },
      { type: 'thinking', thinking: 'Compare the files.', signature: 'Private signature' },
      { type: 'redacted_thinking', data: 'Private reasoning.' },
      { type: 'tool_use', name: 'Search', input: { query: 'Private query' } },
    ] } });
    const other = JSON.stringify({ ...helper, agentId: 'foreign-helper', message: { content: [{ type: 'text', text: 'Foreign output.' }] } });
    await writeFile(join(files, 'agent-native-helper.jsonl'), `${line}\n${other}\n`);

    const detail = await readClaudeSubagentDetail(root, workspace, sessionId, 'native-helper');
    expect(detail?.entries.map(({ kind, text }) => [kind, text])).toEqual([['text', 'Visible progress.'], ['thought', 'Compare the files.'], ['tool', 'Search']]);
    expect(JSON.stringify(detail)).not.toContain('Private');
    expect(await readClaudeSubagentDetail(root, workspace, sessionId, '../native-helper')).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
