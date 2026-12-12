import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { workflowAgentDetailSchema } from '@aork/contracts/session';
import { createClaudeWorkflowReader, readClaudeSubagentDetail, readClaudeWorkflowAgentDetail } from '../plugins/runtime-acp/src/claude-workflow-journal.js';

const sessionId = 'c0d3ca4e-4813-4f11-9d06-b7b05065526a';
const workflowId = 'wf_research';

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
      { type: 'tool_use', name: 'Read', input: { file_path: 'private path' } },
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'redacted_thinking', data: 'private bytes' },
    ] } };
    await writeFile(transcript, `${JSON.stringify(assistant)}\n${JSON.stringify({ ...assistant, agentId: 'second' })}\n`);
    const details = await readClaudeWorkflowAgentDetail(config, workspace, sessionId, workflowId, publicId);
    expect(details?.entries.map(({ kind, text }) => [kind, text])).toEqual([
      ['text', 'Comparing the records.'], ['tool', 'Read'], ['thought', ''], ['result', JSON.stringify({ findings: ['2 matching records'] })],
    ]);
    expect(workflowAgentDetailSchema.safeParse(details).success).toBe(true);
    expect(JSON.stringify(details)).not.toContain('private');
    expect(workflowAgentDetailSchema.safeParse({ entries: [{ id: 'hidden', kind: 'thought', text: 'private' }] }).success).toBe(false);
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
      { type: 'redacted_thinking', data: 'Private reasoning.' },
      { type: 'tool_use', name: 'Search', input: { query: 'Private query' } },
    ] } });
    const other = JSON.stringify({ ...helper, agentId: 'foreign-helper', message: { content: [{ type: 'text', text: 'Foreign output.' }] } });
    await writeFile(join(files, 'agent-native-helper.jsonl'), `${line}\n${other}\n`);

    const detail = await readClaudeSubagentDetail(root, workspace, sessionId, 'native-helper');
    expect(detail?.entries.map(({ kind, text }) => [kind, text])).toEqual([['text', 'Visible progress.'], ['thought', ''], ['tool', 'Search']]);
    expect(JSON.stringify(detail)).not.toContain('Private');
    expect(await readClaudeSubagentDetail(root, workspace, sessionId, '../native-helper')).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
