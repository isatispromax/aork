import type { WorkflowAgentDetail } from '@aork/contracts/session';
import { groupSummary, type Block } from './timeline-model.js';

type Entry = WorkflowAgentDetail['entries'][number];
type AgentBlock = Exclude<Block, { kind: 'workflow' }>;

const toolKinds = new Map([
  ['read', 'read'], ['ls', 'read'], ['glob', 'search'], ['grep', 'search'], ['search', 'search'],
  ['bash', 'execute'], ['powershell', 'execute'], ['edit', 'edit'], ['multiedit', 'edit'],
  ['notebookedit', 'edit'], ['write', 'edit'], ['webfetch', 'fetch'], ['websearch', 'search'],
]);

/** The public preview can repeat the whole transcript or just the final assistant paragraph.
 * Prefer the native result, and keep a distinct final answer separate from earlier commentary. */
function withReport(entries: readonly Entry[], report: string | undefined, running: boolean, reportTruncated: boolean): readonly Entry[] {
  if (!report?.trim() || entries.some(entry => entry.kind === 'result')) return entries;
  const messages = entries.filter(entry => entry.kind === 'text');
  if (messages.length && running) return entries;
  const text = messages.map(entry => entry.text).join('\n\n').trim();
  const preview = report.trim();
  if (text === preview) return entries;
  // The live preview is clipped from the start, a settled preview from the end.
  // A short, untruncated answer may legitimately be a suffix of a progress update.
  if (reportTruncated && (text.endsWith(preview) || messages.at(-1)?.text.trim().startsWith(preview))) return entries;
  return [...entries, { id: 'public-report', kind: running ? 'text' : 'result', text: report }];
}

export function buildAgentTranscript(entries: readonly Entry[], report: string | undefined, running: boolean,
  turnId: string, recordKey: string, reportTruncated = false): AgentBlock[] {
  const blocks: AgentBlock[] = [];
  const source = withReport(entries, report, running, reportTruncated);
  for (const [index, entry] of source.entries()) {
    const key = `${recordKey}:${entry.id}`;
    const previous = blocks.at(-1);
    if (entry.kind === 'thought' || entry.kind === 'tool') {
      const group: Extract<Block, { kind: 'process' }> = previous?.kind === 'process' ? previous : {
        kind: 'process' as const, key: `${recordKey}:process:${entry.id}`, items: [], running: false, summary: '',
      };
      if (group !== previous) blocks.push(group);
      if (entry.kind === 'thought') {
        if (group.items.at(-1)?.kind !== 'thought') group.items.push({ kind: 'thought', key, text: '', running: false });
      } else {
        // Only the call name was recorded. Its category selects an icon, never an outcome.
        group.items.push({ kind: 'tool', key, running: false, statusUnknown: true, tool: {
          turnId, toolCallId: entry.id, title: entry.text, name: entry.text,
          kind: toolKinds.get(entry.text.toLowerCase()) ?? 'other', status: 'pending',
        } });
      }
      continue;
    }

    // Do not merge the last text into a progress paragraph when the journal repeats it as a result.
    const next = source[index + 1];
    const repeatedByResult = next?.kind === 'result' && next.text.trim() === entry.text.trim();
    if (previous?.kind === 'assistant') {
      if (entry.kind === 'result' && previous.text.trim() === entry.text.trim()) continue;
      if (entry.kind === 'text' && source[index - 1]?.kind === 'text' && !repeatedByResult) {
        previous.text += `\n\n${entry.text}`;
        continue;
      }
    }
    blocks.push({ kind: 'assistant', key, text: entry.text, streaming: false });
  }

  const tail = blocks.at(-1);
  if (running && tail?.kind === 'assistant' && source.at(-1)?.kind !== 'result') tail.streaming = true;
  if (running && tail?.kind === 'process') {
    tail.running = true;
    const last = tail.items.at(-1);
    if (last?.kind === 'thought') last.running = true;
  }
  for (const block of blocks) if (block.kind === 'process') block.summary = groupSummary(block.items);
  return blocks;
}
