import { describe, expect, it } from 'vitest';
import { declaredWorkflowPhases, projectWorkflowPhases } from '@aork/contracts/workflow-phases';
import type { WorkflowDetail } from '@aork/contracts/session';
import { workflowTaskDetail, workflowToolDetail } from '../plugins/runtime-acp/src/workflow.js';
import { boundedTimeline } from '../plugins/sessions/src/timeline.js';

const meta = `export const meta = {
  name: 'review',
  notes: { phases: [{ title: 'Nested property' }] },
  phases: [{ title: 'Read', detail: 'Find the gaps' }, { title: 'Review' }],
};`;

describe('workflow phase declarations', () => {
  it('recovers complete metadata from a historical clipped script before bounding the timeline', () => {
    const turnId = 'c0d3ca4e-4813-4f11-9d06-b7b05065526a';
    const sessionId = '201b4abe-f2e5-4db4-b19a-9bc5a526d618';
    const agent = { id: 'reader', label: 'Reader', state: 'done', phaseIndex: 8 };
    const workflow: WorkflowDetail = {
      kind: 'workflow',
      script: `${meta}\nconst prompt = \`Unfinished template`,
      phases: [{ index: 8, title: 'Read' }],
      agents: [agent],
      truncated: true,
    };
    const input = {
      sessionId, completedReplies: [], dispatchPaused: false, messages: [], truncated: false,
      turns: [{ id: turnId, sessionId, runId: '4c4bfcb2-9ed1-4a14-880d-f697149a45c1', generation: 1, acceptanceOrder: 1, state: 'completed' as const, createdAt: '2026-12-12T00:00:00.000Z' }],
      tools: [{ turnId, toolCallId: 'review-tool', title: 'Workflow', status: 'completed' as const, detail: workflow }],
    };
    expect(boundedTimeline(input).tools[0]?.detail).toMatchObject({
      phases: [{ index: 8, title: 'Read' }, { title: 'Review' }],
      agents: [agent],
    });
    expect(workflow.phases).toEqual([{ index: 8, title: 'Read' }]);
  });

  it('recognizes only direct literal phase calls, not strings, comments, regexes, or receiver properties', () => {
    expect(declaredWorkflowPhases(String.raw`
      // phase('Comment')
      /* phase('Documentation') */
      const sample = "phase('String')";
      const pattern = /phase('Regex')/;
      other.phase('Another method');
      phase('Generated ' + label);
      phase('Read \u4e66');
      phase('Review');
      phase('Read \u4e66');
    `)).toEqual(['Read 书', 'Review']);
    expect(declaredWorkflowPhases('phase(`Plan`); phase(`Dynamic ${name}`);')).toEqual(['Plan']);
    expect(declaredWorkflowPhases('const meta = { phases: [{ title: `Publish` }] };')).toEqual(['Publish']);
  });

  it('keeps a dynamic observed phase before the observed phase that followed it', () => {
    const projected = projectWorkflowPhases({ kind: 'workflow', declaredPhases: ['Read', 'Review'], phases: [
      { index: 4, title: 'Read' }, { index: 7, title: 'Investigate' }, { index: 9, title: 'Review' },
    ] });
    expect(projected.phases?.map(phase => phase.index)).toEqual([4, 7, 9]);
  });

  it('retains the full input declarations across updates without changing observed Agent references', () => {
    const launched = workflowToolDetail({ name: 'Workflow', rawInput: { script: `// ${'x'.repeat(4500)}\n${meta}` } });
    expect(launched?.script).not.toContain('phases:');
    expect(launched?.declaredPhases).toEqual(['Read', 'Review']);
    expect(launched?.phases).toBeUndefined();
    const updated = workflowTaskDetail({ workflow_progress: [
      { type: 'workflow_phase', index: 13, title: 'Review' },
      { type: 'workflow_phase', index: 21, title: 'Dynamic', alongside: [13] },
      { type: 'workflow_agent', id: 'reviewer', label: 'Reviewer', state: 'start', phaseIndex: 13 },
    ] }, launched);
    const result = projectWorkflowPhases(updated);
    expect(result.phases).toMatchObject([
      { title: 'Read' }, { index: 13, title: 'Review' }, { index: 21, title: 'Dynamic', alongside: [13] },
    ]);
    expect(result.agents).toBe(updated.agents);
  });
});
