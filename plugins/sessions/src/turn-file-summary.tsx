import { memo, useState } from 'react';
import type { ToolOutputBlock } from '@aork/contracts/session';
import { ChevronRightIcon, ReadIcon } from './kit/index.js';
import type { TurnNode } from './timeline-model.js';
import { ToolDiffPreview } from './tool-output.js';
import css from './turn-file-summary.module.css';

type Diff = Extract<ToolOutputBlock, { type: 'diff' }>;
interface LineCounts {
  additions: number;
  deletions: number;
}
interface ReportedFile {
  path: string;
  diffs: Diff[];
}

function isWindowsPath(path: string) {
  return /^[a-z]:[/\\]|^\\\\/i.test(path);
}

// Keep path identities lexical and preserve case. A report's path is never used for file I/O.
function normalizePath(path: string) {
  const slashed = isWindowsPath(path) ? path.replaceAll('\\', '/') : path;
  const root = slashed.match(/^(?:\/\/[^/]+\/[^/]+(?:\/|$)|[a-z]:\/|\/)/i)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of slashed.slice(root.length).split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.length && parts.at(-1) !== '..') parts.pop();
    else if (!root) parts.push(part);
  }
  return root + parts.join('/');
}

function collectFiles(blocks: TurnNode['blocks'], workspaceDirectory: string | undefined) {
  const files = new Map<string, ReportedFile>();
  const workspace = workspaceDirectory === undefined ? '' : normalizePath(workspaceDirectory);
  const workspacePrefix = workspace && (workspace.endsWith('/') ? workspace : `${workspace}/`);
  const windowsWorkspace = isWindowsPath(workspaceDirectory ?? '');
  let partialOutput = false;
  for (const block of blocks) {
    if (block.kind !== 'process') continue;
    for (const item of block.items) {
      if (item.kind === 'thought') continue;
      const { tool } = item;
      if (tool.status !== 'completed') continue;
      partialOutput ||= tool.outputTruncated === true;
      for (const diff of tool.output ?? []) {
        if (diff.type !== 'diff' || diff.path === '') continue;
        if (diff.additions === 0 && diff.deletions === 0 && !diff.truncated) continue;
        const absolute = diff.path.startsWith('/') || isWindowsPath(diff.path);
        const path = normalizePath(absolute || !workspacePrefix
          ? diff.path
          : workspacePrefix + (windowsWorkspace ? diff.path.replaceAll('\\', '/') : diff.path));
        if (!path) continue;
        const existing = files.get(path);
        if (existing) existing.diffs.push(diff);
        else files.set(path, {
          path: workspacePrefix && path.startsWith(workspacePrefix) ? path.slice(workspacePrefix.length) : path,
          diffs: [diff],
        });
      }
    }
  }
  return { files, partialOutput };
}

function hasKnownCounts(diff: Diff): boolean {
  return !diff.truncated || diff.additions > 0 || diff.deletions > 0;
}

function ChangeCounts({ additions, deletions }: LineCounts) {
  return <span className={css.counts} role="group" aria-label={`新增 ${additions} 行，删除 ${deletions} 行`}>
    <span className={css.additions} aria-hidden="true">+{additions}</span>
    <span className={css.deletions} aria-hidden="true">−{deletions}</span>
  </span>;
}

function FileChanges({ file }: { file: ReportedFile }) {
  const [open, setOpen] = useState(false);
  const { path, diffs } = file;
  const separator = path.lastIndexOf('/') + 1;
  const first = diffs[0];
  const counts = diffs.length === 1 && first && hasKnownCounts(first) ? first : undefined;
  return <li className={css.file}>
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={css.fileRow} title={path}>
        <ChevronRightIcon className={css.chevron} />
        <ReadIcon className={css.fileIcon} />
        <span className={css.filename}>{path.slice(separator)}</span>
        <span className={css.directory}>{path.slice(0, separator)}</span>
        {counts ? <ChangeCounts {...counts} /> : <span className={css.note}>
          {diffs.length > 1 ? `${diffs.length} 个差异片段` : '差异未提供'}
        </span>}
      </summary>
      {open && <div className={css.previews}>
        {diffs.map((diff, index) => <div key={index} className={css.preview}>
          {diffs.length > 1 && <div className={css.previewHeading}>
            <span>差异片段 {index + 1}</span>
            {hasKnownCounts(diff) && <ChangeCounts {...diff} />}
          </div>}
          <ToolDiffPreview diff={diff} />
        </div>)}
      </div>}
    </details>
  </li>;
}

export const TurnFileSummary = memo(function TurnFileSummary({
  turn,
  workspaceDirectory,
}: {
  turn: TurnNode;
  workspaceDirectory?: string | undefined;
}) {
  const [hasOpened, setHasOpened] = useState(false);
  if (turn.running) return null;
  const { files, partialOutput } = collectFiles(turn.blocks, workspaceDirectory);
  if (files.size === 0) return null;

  // The protocol reports independent before/after fragments. Repeated edits can undo each
  // other, so their counts cannot establish a file's net change for this turn.
  let additions = 0;
  let deletions = 0;
  let allCountsKnown = !partialOutput;
  for (const { diffs } of files.values()) {
    const diff = diffs[0];
    if (diffs.length !== 1 || !diff || !hasKnownCounts(diff)) {
      allCountsKnown = false;
      continue;
    }
    additions += diff.additions;
    deletions += diff.deletions;
  }

  return <details className={css.summary} data-turn-file-summary onToggle={event => {
    if (event.currentTarget.open) setHasOpened(true);
  }}>
    <summary className={css.header}>
      <ChevronRightIcon size={16} className={css.chevron} />
      <span className={css.label}>{files.size} 个文件已更改</span>
      {allCountsKnown && <ChangeCounts additions={additions} deletions={deletions} />}
      {partialOutput && <span className={css.note}>部分工具输出</span>}
    </summary>
    {hasOpened && <ul className={css.files}>
      {[...files].map(([key, file]) => <FileChanges file={file} key={key} />)}
    </ul>}
  </details>;
});
