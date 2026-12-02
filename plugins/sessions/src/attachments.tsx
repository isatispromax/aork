/** The composer's "＋": a panel to add Workspace files as context of the next input, in place of
 * the old disclosure above the composer. Each added file is a chip above the text surface; the
 * Host captures its content when the input is accepted, under the limits the panel names. */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { INPUT_LIMITS, attachmentTarget } from '@aork/contracts/input';
import type { AttachmentReference } from '@aork/contracts/input';
import type { FileListing, FileSearch } from '@aork/contracts/workspace';
import { PlusIcon, CloseIcon } from './kit/index.js';
import { ComposerButton } from './composer.js';
import { Popover } from './popover.js';
import css from './attachments.module.css';

type Kind = AttachmentReference['kind'];
export interface PromptCapabilities { text: boolean; image: boolean; audio: boolean }
export const kindLabels: Record<Kind, string> = { text: '文字上下文', image: '图片', audio: '音频' };
const RESULT_LIMIT = 40;

export function AttachmentList({ attachments, onRemove, disabled }: { attachments: readonly AttachmentReference[]; onRemove?(attachment: AttachmentReference): void; disabled?: boolean }) {
  if (!attachments.length) return null;
  return <ul className={css.list} aria-label="附件">{attachments.map((item, index) => {
    const target = attachmentTarget(item);
    const name = target.kind === 'workspace-file' ? target.path : `产物版本 ${target.versionId}`;
    return <li key={`${target.kind === 'workspace-file' ? target.path : target.versionId}:${item.kind}`} className={css.chip}>
      <span className={css.chipName} title={name}>{name}</span><small>{kindLabels[item.kind]}</small>
      {onRemove && <button type="button" disabled={disabled} aria-label={`移除附件 ${name}`} onClick={() => onRemove(item)}><CloseIcon size={12} /></button>}
    </li>;
  })}</ul>;
}

export function AddContext({ runtime, workspaceId, attachments, capabilities, disabled, onAttachmentsChange, children }: {
  runtime: UiRuntime;
  workspaceId: string | undefined;
  attachments: readonly AttachmentReference[];
  /** What the Agent takes as prompt content; a new Session knows the type's last negotiation. */
  capabilities: PromptCapabilities;
  disabled: boolean;
  onAttachmentsChange(attachments: AttachmentReference[]): void;
  /** Further sections of the panel (the Session's tools, artifact versions). */
  children?: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<FileListing['entries']>([]);
  const [kind, setKind] = useState<Kind>('text');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const supported = (['text', 'image', 'audio'] as const).filter(name => capabilities[name]);
  const full = attachments.length >= INPUT_LIMITS.attachments;
  useEffect(() => { if (supported.length && !supported.includes(kind)) setKind(supported[0]!); }, [capabilities.text, capabilities.image, capabilities.audio]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open || !workspaceId) return;
    let active = true;
    setBusy(true);
    // An empty query lists the Workspace root; a query searches names and paths.
    runtime.resource(query.trim() ? 'workspace.search' : 'workspace.files', query.trim() ? { workspaceId, query } : { workspaceId, path: '' })
      .then(response => { const result = JSON.parse(new TextDecoder().decode(response.bytes)) as FileListing | FileSearch; if (active) { setFiles(result.entries.filter(item => item.kind === 'file').slice(0, RESULT_LIMIT)); if (result.truncated) setError('文件列表已截断，请用更精确的文件名搜索。'); } })
      .catch(failure => { if (active) setError(failure instanceof Error ? failure.message : '读取工作区文件失败'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [runtime, open, workspaceId, query]);
  function add(path: string) {
    if (full || attachments.some(item => 'path' in item && item.path === path && item.kind === kind)) { if (!full) setError('此附件已在输入中。'); return; }
    onAttachmentsChange([...attachments, { path, kind }]);
    setError('');
  }
  if (!supported.length) return null;
  return <>
    <span ref={anchor} className={css.anchor}><ComposerButton label="添加上下文" disabled={disabled} onClick={() => setOpen(value => !value)} pressed={open}><PlusIcon size={14} /></ComposerButton></span>
    <Popover open={open} onOpenChange={setOpen} anchor={anchor} label="添加上下文">
      <section className={css.section} aria-label="添加工作区附件">
        {supported.length > 1 && <div className={css.kinds} role="radiogroup" aria-label="附件类型">{supported.map(name => <button key={name} type="button" role="radio" aria-checked={kind === name} className={css.kind} onClick={() => setKind(name)}>{kindLabels[name]}</button>)}</div>}
        <input type="search" className={css.search} placeholder="搜索工作区文件" aria-label="文件名搜索" maxLength={120} value={query} onChange={event => setQuery(event.target.value)} />
        <div className={css.results} role="listbox" aria-label="工作区文件">
          {files.map(item => <button key={item.path} type="button" role="option" aria-selected={false} className={css.result} disabled={busy || full} title={item.path} onClick={() => add(item.path)}>
            <span className={css.resultName}>{item.name}</span><span className={css.resultPath}>{item.path}</span><small>{item.size} B</small>
          </button>)}
          {!files.length && <p className={css.hint}>{busy ? '正在读取…' : '没有匹配的文件。'}</p>}
        </div>
        <p className={css.hint}>作为{kindLabels[kind]}加入输入。每个文件最多 128 KiB，输入合计最多 256 KiB；受理时保存内容快照。{full ? '已达附件数量上限。' : `已选 ${attachments.length}/${INPUT_LIMITS.attachments}。`}</p>
      </section>
      {children && <div className={css.extra}>{children}</div>}
      {error && <p role="alert" className={css.error}>{error}</p>}
    </Popover>
  </>;
}
