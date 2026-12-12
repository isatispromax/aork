import { tokenizer, type Token } from 'acorn';
import { WORKFLOW_PREVIEW_LIMITS, type WorkflowDetail } from './turn.js';

type PhaseToken = Token & { value?: unknown };

const maxSourceLength = 128 * 1024;
const maxDeclarationBytes = 1800;
const encoder = new TextEncoder();
const opening = new Set(['{', '[', '(', '${']);
const closing = new Set(['}', ']', ')']);

function label(tokens: readonly PhaseToken[], index: number): string | undefined {
  return tokens[index]?.type.label;
}

function depthDelta(kind: string): number {
  if (opening.has(kind)) return 1;
  return closing.has(kind) ? -1 : 0;
}

function containerEnd(tokens: readonly PhaseToken[], start: number): number | undefined {
  let depth = 1;
  for (let at = start + 1; at < tokens.length; at++) {
    depth += depthDelta(tokens[at]!.type.label);
    if (depth === 0) return at;
  }
  return undefined;
}

function* items(tokens: readonly PhaseToken[], start: number, end: number) {
  let depth = 0;
  let first = start + 1;
  for (let at = first; at <= end; at++) {
    const kind = tokens[at]!.type.label;
    if (at === end || (kind === ',' && depth === 0)) {
      if (first < at) yield { start: first, end: at };
      first = at + 1;
    } else depth += depthDelta(kind);
  }
}

function property(tokens: readonly PhaseToken[], start: number, end: number, key: string) {
  for (const entry of items(tokens, start, end)) {
    const token = tokens[entry.start]!;
    if ((token.type.label === 'name' || token.type.label === 'string') && token.value === key && label(tokens, entry.start + 1) === ':') {
      return { start: entry.start + 2, end: entry.end };
    }
  }
  return undefined;
}

function literal(tokens: readonly PhaseToken[], start: number) {
  const token = tokens[start];
  if (token?.type.label === 'string' && typeof token.value === 'string') return { text: token.value, end: start + 1 };
  if (token?.type.label !== '`' || label(tokens, start + 1) !== 'template' || label(tokens, start + 2) !== '`') return undefined;
  const value = tokens[start + 1]?.value;
  return typeof value === 'string' ? { text: value, end: start + 3 } : undefined;
}

function literalValue(tokens: readonly PhaseToken[], start: number, end: number) {
  const value = literal(tokens, start);
  return value?.end === end ? value.text : undefined;
}

function* metadataPhases(tokens: readonly PhaseToken[], objectStart: number) {
  const metaEnd = containerEnd(tokens, objectStart) ?? tokens.length - 1;
  const phases = property(tokens, objectStart, metaEnd, 'phases');
  if (!phases || label(tokens, phases.start) !== '[') return;
  const end = containerEnd(tokens, phases.start);
  if (end === undefined || end + 1 !== phases.end) return;
  for (const entry of items(tokens, phases.start, end)) {
    if (label(tokens, entry.start) === '{' && containerEnd(tokens, entry.start) === entry.end - 1) {
      const field = property(tokens, entry.start, entry.end - 1, 'title') ?? property(tokens, entry.start, entry.end - 1, 'name');
      if (field) yield literalValue(tokens, field.start, field.end);
    } else yield literalValue(tokens, entry.start, entry.end);
  }
}

/** Recover literal metadata from an incomplete CLI source preview without executing script. */
export function declaredWorkflowPhases(source: string): string[] {
  const tokens: PhaseToken[] = [];
  try {
    for (const token of tokenizer(source.slice(0, maxSourceLength), { ecmaVersion: 'latest', sourceType: 'module' })) {
      tokens.push(token);
    }
  } catch { /* The prefix may still contain a complete metadata declaration. */ }

  let depth = 0;
  const declarations = new Set<string>();
  const calls = new Set<string>();
  for (const [at, token] of tokens.entries()) {
    const kind = token.type.label;
    if (depth === 0 && kind === 'const' && tokens[at + 1]?.value === 'meta' && label(tokens, at + 2) === '=' && label(tokens, at + 3) === '{') {
      for (const phase of metadataPhases(tokens, at + 3)) if (phase?.trim()) declarations.add(phase.trim());
    }
    if (kind === 'name' && token.value === 'phase' && label(tokens, at + 1) === '(') {
      const receiver = label(tokens, at - 1);
      if (receiver !== '.' && receiver !== '?.' && receiver !== 'function' && receiver !== 'new') {
        const phase = literal(tokens, at + 2);
        if (phase?.text.trim() && (label(tokens, phase.end) === ')' || label(tokens, phase.end) === ',')) calls.add(phase.text.trim());
      }
    }
    depth += depthDelta(kind);
  }

  const phases = [];
  let bytes = 2;
  for (const name of declarations.size ? declarations : calls) {
    if (name.length > 200) continue;
    bytes += encoder.encode(JSON.stringify(name)).byteLength + 1;
    if (phases.length >= WORKFLOW_PREVIEW_LIMITS.phases || bytes > maxDeclarationBytes) break;
    phases.push(name);
  }
  return phases;
}

/** Add source-only stations without rewriting observed IDs, connections or results. */
export function projectWorkflowPhases(detail: WorkflowDetail): WorkflowDetail {
  const declared = detail.declaredPhases ?? (detail.script ? declaredWorkflowPhases(detail.script) : []);
  if (!declared.length) return detail;
  const observed = detail.phases ?? [];
  const declaredTitles = new Set(declared);
  const observedTitles = new Map<string, typeof observed>();
  for (const phase of observed) {
    const key = phase.title.trim();
    observedTitles.set(key, [...(observedTitles.get(key) ?? []), phase]);
  }
  const indices = new Set(observed.map(phase => phase.index));
  const before = new Map<number | undefined, typeof observed>();
  let next: number | undefined;
  for (const phase of observed.toReversed()) {
    if (declaredTitles.has(phase.title.trim())) next = phase.index;
    else {
      const bucket = before.get(next);
      if (bucket) bucket.unshift(phase);
      else before.set(next, [phase]);
    }
  }
  const phases: typeof observed = [];
  let room = WORKFLOW_PREVIEW_LIMITS.phases - observed.length;
  let placeholder = Number.MAX_SAFE_INTEGER;
  for (const title of declaredTitles) {
    const matches = observedTitles.get(title);
    if (matches) {
      for (const match of matches) phases.push(...(before.get(match.index) ?? []), match);
    }
    else if (room > 0) {
      while (indices.has(placeholder)) placeholder--;
      phases.push({ index: placeholder--, title });
      room--;
    }
  }
  phases.push(...(before.get(undefined) ?? []));
  return { ...detail, phases };
}
