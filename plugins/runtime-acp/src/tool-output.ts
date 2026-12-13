import type { Diff, ToolCallContent } from '@agentclientprotocol/sdk';
import { TOOL_OUTPUT_LIMITS } from '@aork/contracts/session';
import type { ToolDisplay, ToolOutputBlock } from '@aork/contracts/session';
import { structuredPatch } from 'diff';

type DiffBlock = Extract<ToolOutputBlock, { type: 'diff' }>;
type DiffLine = DiffBlock['lines'][number];
const TEXT_BYTES = 8000;
const TEXT_LENGTH = 4000;
const DIFF_SOURCE_LIMIT = 160_000;

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Clip on whole code points while accounting for escaped JSON bytes and UTF-16 length. */
export function clipToBytes(value: string, budget: number, maxLength = Infinity): string {
  let text = '';
  let used = 2;
  for (const point of value) {
    const size = jsonBytes(point) - 2;
    if (used + size > budget || text.length + point.length > maxLength) break;
    text += point;
    used += size;
  }
  return text;
}

/** Make clipped commands visibly incomplete even when the transcript footer is off screen. */
export function toolInputPreview(value: string): string {
  if (value.length <= TEXT_LENGTH && jsonBytes(value) <= TEXT_BYTES) return value;
  const marker = '…';
  return clipToBytes(value, TEXT_BYTES - Buffer.byteLength(marker), TEXT_LENGTH - marker.length) + marker;
}

function diffOutput(item: Diff, budget: number): DiffBlock {
  const path = clipToBytes(item.path, 600, TOOL_OUTPUT_LIMITS.path);
  const block: DiffBlock = { type: 'diff', path, additions: 0, deletions: 0, lines: [] };
  const oldText = item.oldText ?? '';
  const newText = item.newText;
  const trailingNewlineChanged = oldText.endsWith('\n') !== newText.endsWith('\n');
  if (oldText === newText) return path === item.path ? block : { ...block, truncated: true };
  if (oldText.length + newText.length > DIFF_SOURCE_LIMIT) return { ...block, truncated: true };

  const patch = structuredPatch('', '', oldText, newText, undefined, undefined, {
    context: 2,
    maxEditLength: oldText && newText ? 400 : DIFF_SOURCE_LIMIT,
    timeout: 20,
  });
  if (!patch) return { ...block, truncated: true };

  // Reserve the truncation flag and enough digits for totals over all bounded source lines.
  let used = jsonBytes({ ...block, truncated: true }) + 12;
  let truncated = path !== item.path;
  for (const hunk of patch.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const [index, entry] of hunk.lines.entries()) {
      const marker = entry[0];
      if (marker !== ' ' && marker !== '-' && marker !== '+') continue;
      const missingNewline = hunk.lines[index + 1]?.startsWith('\\') === true;
      const usesCrlf = !missingNewline && entry.endsWith('\r');
      const ending = missingNewline && trailingNewlineChanged ? 'none' : usesCrlf ? 'crlf' : undefined;
      const line: DiffLine = {
        kind: marker === '-' ? 'remove' : marker === '+' ? 'add' : 'context',
        ...(marker !== '+' ? { oldLine: oldLine++ } : {}),
        ...(marker !== '-' ? { newLine: newLine++ } : {}),
        ...(marker !== ' ' && ending ? { ending } : {}),
        text: '',
      };
      if (marker === '+') block.additions++;
      if (marker === '-') block.deletions++;
      const overhead = jsonBytes(line) + (block.lines.length > 0 ? 1 : 0);
      if (block.lines.length === TOOL_OUTPUT_LIMITS.lines || used + overhead > budget) {
        truncated = true;
        continue;
      }
      const text = entry.slice(1, usesCrlf ? -1 : undefined);
      line.text = clipToBytes(text, budget - used - overhead + 2, TOOL_OUTPUT_LIMITS.lineText);
      if (text !== line.text) truncated = true;
      if (text !== '' && line.text === '') continue;
      used += jsonBytes(line) + (block.lines.length > 0 ? 1 : 0);
      block.lines.push(line);
    }
  }
  return truncated ? { ...block, truncated: true } : block;
}

function displayBlock(item: ToolCallContent, budget: number): ToolOutputBlock {
  if (item.type === 'diff') return diffOutput(item, budget);
  if (item.type === 'terminal') return { type: 'terminal' };
  if (item.type === 'content') {
    const content = item.content;
    if (content.type === 'image' || content.type === 'audio') return { type: content.type };
    if (content.type === 'resource') return { type: 'resource' };
    if (content.type === 'resource_link') {
      const name = clipToBytes(content.title || content.name, 600, TOOL_OUTPUT_LIMITS.resourceName);
      return name ? { type: 'resource', name } : { type: 'resource' };
    }
  }
  return { type: 'unsupported' };
}

/** Build the bounded tool preview from the advertised ACP content only. */
export function toolOutputOf(content: ToolCallContent[]): Pick<ToolDisplay, 'text' | 'output' | 'outputTruncated'> {
  let text: string | undefined;
  let textTruncated = false;
  let outputTruncated = false;
  const blocks: ToolCallContent[] = [];
  for (const item of content) {
    if (item.type === 'content' && item.content.type === 'text') {
      if (textTruncated) continue;
      const suffix = text !== undefined ? '\n' + item.content.text : item.content.text;
      const clipped = clipToBytes(suffix, TEXT_BYTES - jsonBytes(text ?? '') + 2, TEXT_LENGTH - (text?.length ?? 0));
      textTruncated = clipped.length < suffix.length;
      text = (text ?? '') + clipped;
    } else if (blocks.length < TOOL_OUTPUT_LIMITS.blocks) {
      blocks.push(item);
    } else {
      outputTruncated = true;
    }
  }

  // Leave room for each retained block, including its path even when another file has many changes.
  let remaining = TOOL_OUTPUT_LIMITS.bytes - 2 - Math.max(0, blocks.length - 1);
  const output = blocks.map((item, index) => {
    const displayed = displayBlock(item, Math.floor(remaining / (blocks.length - index)));
    remaining -= jsonBytes(displayed);
    return displayed;
  });
  return {
    ...(text !== undefined ? { text } : {}),
    ...(output.length > 0 ? { output } : {}),
    ...(textTruncated || outputTruncated ? { outputTruncated: true } : {}),
  };
}
