import { useEffect, useRef, useState } from 'react';
import { FILE_LIMITS, isBotGeneratedFile, isBotHomeAnchor, type FileEntry, type FileListing, type FilePreview } from '@aork/contracts/workspace';
import type { UiRuntime } from '@aork/sdk/client';
import { Icon, useAction } from './panel-parts.js';
import type { Bot } from './types.js';
import css from './home-files.module.css';

type Props = { runtime: UiRuntime; bot: Bot; active?: boolean; request?: { path: string } | undefined };
type Node = Pick<FileEntry, 'path' | 'kind'>;
type Draft = { revision: string; text: string };
const root: Node = { kind: 'directory', path: '' };
const actions = { file: '新建文件', mkdir: '新建文件夹', rename: '重命名', copy: '复制文件', delete: '删除' };
type Action = keyof typeof actions;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const filename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const failure = (cause: unknown) => cause instanceof Error ? cause.message : '文件操作失败，请重试。';

async function json<T>(runtime: UiRuntime, workspaceId: string, name: string, parameters: Record<string, string>) {
  const result = await runtime.resource(name, { workspaceId, ...parameters });
  return JSON.parse(new TextDecoder().decode(result.bytes)) as T;
}

function Tree({ runtime, workspaceId, path, selected, expanded, drafts, choose, busy, refresh, search }: {
  runtime: UiRuntime; workspaceId: string; path: string; selected: string; expanded: Set<string>;
  drafts: Map<string, Draft>; choose(entry: Node): void; busy: boolean; refresh: number; search: string;
}) {
  const [listing, setListing] = useState<FileListing>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setError('');
    const read = search
      ? json<FileListing>(runtime, workspaceId, 'workspace.search', { query: search })
      : json<FileListing>(runtime, workspaceId, 'workspace.files', { path });
    void read.then(value => { if (live) setListing(value); }, cause => { if (live) setError(failure(cause)); });
    return () => { live = false; };
  }, [runtime, workspaceId, path, search, refresh]);
  if (error) return <p role="alert">{error}</p>;
  if (!listing) return <p role="status">正在读取…</p>;
  if (!listing.entries.length) return <p>{search ? '未找到匹配的文件' : '空文件夹'}</p>;
  return <ul>
    {listing.entries.map(entry => {
      const folder = entry.kind === 'directory';
      const open = folder && !search && expanded.has(entry.path);
      const unavailable = !folder && entry.kind !== 'file';
      return <li key={entry.path}>
        <button type="button" className={css.row} title={entry.path} data-file-path={entry.path}
          aria-expanded={folder && !search ? open : undefined} aria-current={selected === entry.path || undefined}
          disabled={busy || unavailable} onClick={() => choose(entry)}>
          <span className={css.arrow}>{folder && <Icon name="chevron" size={12} />}</span>
          <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinejoin="round" aria-hidden="true">
            <path d={folder ? 'M2 5h8l2.5 3H22v12H2z' : 'M5 3h9l5 5v13H5z M14 3v6h5 M9 13h6 M9 17h4'} />
          </svg>
          <span className={css.name}>{search ? entry.path : entry.name}</span>
          {drafts.has(entry.path) ? <small>草稿</small> : isBotGeneratedFile(entry.path) ? <small>只读</small> : unavailable && <small>无法打开</small>}
        </button>
        {open && <Tree {...{ runtime, workspaceId, selected, expanded, drafts, choose, busy, refresh, search }} path={entry.path} />}
      </li>;
    })}
    {listing.truncated && <li><p>仅显示部分结果，请缩小搜索范围。</p></li>}
  </ul>;
}

const pageSize = 500;
function Editor({ runtime, workspaceId, path, refresh, busy, draft, change, save }: {
  runtime: UiRuntime; workspaceId: string; path: string; refresh: number; busy: boolean;
  draft: Draft | undefined; change(draft?: Draft): void; save(draft: Draft): void;
}) {
  const [preview, setPreview] = useState<FilePreview>();
  const [error, setError] = useState('');
  const [line, setLine] = useState(1);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    setPreview(undefined);
    void json<FilePreview>(runtime, workspaceId, 'workspace.preview', { path, lines: String(pageSize), startLine: String(line) })
      .then(result => { if (live) setPreview(result); }, cause => { if (live) setError(failure(cause)); });
    return () => { live = false; };
  }, [runtime, workspaceId, path, line, refresh, attempt]);
  const conflict = draft && preview && draft.revision !== preview.revision;
  const writable = preview?.editable && !isBotGeneratedFile(path);
  return <section className={css.editor} aria-label="文件预览">
    <div className={css.tools}>
      <strong className={css.name} title={path}>{filename(path)}</strong>
      {!draft && writable && <button type="button" disabled={busy} onClick={() => change(preview)}>编辑文本</button>}
      {draft && <>
        <button type="button" disabled={busy} onClick={() => change()}>{conflict ? '放弃草稿' : '取消编辑'}</button>
        <button type="button" className={css.primary} disabled={busy || !writable || !!conflict} onClick={() => save(draft)}>保存文件</button>
      </>}
    </div>
    {error && <p role="alert">{error}</p>}
    {!preview && !error && <p role="status">正在读取…</p>}
    {conflict && <p role="alert">文件已在其他位置修改。草稿已保留，请比较最新内容后再保存。</p>}
    {draft && <textarea aria-label="文件文本" rows={10} autoFocus spellCheck={false} autoCorrect="off" autoCapitalize="off"
      disabled={busy} value={draft.text} onChange={event => change({ ...draft, text: event.target.value })} />}
    {preview && (!draft || conflict) && <>
      {conflict && <strong>磁盘上的最新内容</strong>}
      <pre data-file-source={path}>{preview.text || '（空文件）'}</pre>
      {preview.truncated && <div className={css.tools}>
        <button type="button" disabled={line <= 1} onClick={() => setLine(line - pageSize)}>上一页</button>
        <span>第 {line}–{Math.min(line + pageSize - 1, preview.totalLines)} 行</span>
        <button type="button" disabled={line + pageSize > preview.totalLines} onClick={() => setLine(line + pageSize)}>下一页</button>
      </div>}
      {isBotGeneratedFile(path) && <p>由 Aork 自动生成，只读。</p>}
    </>}
    {(error || draft) && <div className={css.tools}>
      <button type="button" disabled={busy} onClick={() => setAttempt(n => n + 1)}>重新加载</button>
      {conflict && writable && <button type="button" disabled={busy}
        onClick={() => change({ ...draft, revision: preview.revision })}>保留草稿，基于新版编辑</button>}
    </div>}
  </section>;
}

export function BotFiles({ runtime, bot, active = true, request }: Props) {
  if (!bot.homeDirectory) return <p role="status">Bot 主目录暂不可用。</p>;
  return <HomeFiles key={bot.workspaceId} runtime={runtime} workspaceId={bot.workspaceId} homeDirectory={bot.homeDirectory} active={active} request={request} />;
}

function HomeFiles({ runtime, workspaceId, homeDirectory, active, request }: {
  runtime: UiRuntime; workspaceId: string; homeDirectory: string; active: boolean; request: Props['request'];
}) {
  const { busy, run, error, clearError } = useAction();
  const upload = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<Node>(root);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState<Action>();
  const [destination, setDestination] = useState('');
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const { path, kind } = selected;
  const directory = kind === 'directory' ? path : parent(path);
  const prefix = directory ? directory + '/' : '';
  const writable = path && !isBotHomeAnchor(path) && ![...drafts.keys()].some(key => key === path || key.startsWith(path + '/'));
  const opened = useRef<Props['request']>(undefined);
  useEffect(() => {
    if (!active || busy || !request || request === opened.current) return;
    opened.current = request;
    choose({ path: request.path, kind: 'file' }, true);
    setRefresh(n => n + 1);
  }, [active, busy, request]);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(filter.trim()), 200);
    return () => clearTimeout(timer);
  }, [filter]);
  useEffect(() => {
    if (!drafts.size) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [drafts.size]);

  function change(draft?: Draft) {
    setAction(undefined);
    const next = new Map(drafts);
    if (draft) next.set(path, draft);
    else next.delete(path);
    setDrafts(next);
    setNotice('');
    clearError();
  }
  function choose(node: Node, reveal = false) {
    clearError();
    setNotice('');
    setAction(undefined);
    setSelected(node);
    const next = new Set(expanded);
    if (reveal || search && node.kind === 'directory') {
      setFilter('');
      setSearch('');
      for (let folder = parent(node.path); folder; folder = parent(folder)) next.add(folder);
      if (node.kind === 'directory') next.add(node.path);
    } else if (node.kind === 'directory') {
      if (next.has(node.path)) next.delete(node.path);
      else next.add(node.path);
    }
    setExpanded(next);
  }
  function begin(next: Action) {
    clearError();
    setAction(next);
    setNotice('');
    setDestination(next === 'rename' ? path : next === 'copy' ? prefix + '副本-' + filename(path) : prefix);
  }
  function changed(message: string) {
    setRefresh(n => n + 1);
    setNotice(message);
  }
  async function mutate(file?: File) {
    const operation = file ? 'file' : action;
    if (!operation) return;
    const target = file ? prefix + file.name : destination;
    if (operation === 'file') {
      if (file && file.size > FILE_LIMITS.transferBytes) throw new Error('上传文件不能超过 8 MiB。');
      await runtime.resource('workspace.file', { workspaceId, path: target }, file ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array());
    } else {
      await runtime.resource('workspace.entry', {
        workspaceId, action: operation, path: operation === 'mkdir' ? target : path,
        ...(['rename', 'copy'].includes(operation) && { destination: target }),
        ...(operation === 'delete' && kind === 'directory' && { recursive: '1' }),
      }, new Uint8Array());
    }
    if (operation === 'delete') choose({ path: parent(path), kind: 'directory' }, true);
    else choose({ path: target, kind: operation === 'mkdir' ? 'directory' : operation === 'rename' ? kind : 'file' }, true);
    changed((file ? '上传' : actions[operation]) + '成功');
  }
  function save(draft: Draft) {
    void run(async () => {
      if (/^soul\.md$/i.test(path) && draft.text.length > 4000) throw new Error('职责最多 4000 个字符。');
      if (/^memory\.md$/i.test(path) && draft.text.length > 8000) throw new Error('长期记忆最多 8000 个字符，请将详细内容移到 memory 专题。');
      try {
        await runtime.resource('workspace.text', { workspaceId, path, expectedRevision: draft.revision }, new TextEncoder().encode(draft.text));
      } catch (cause) {
        setRefresh(n => n + 1);
        throw cause;
      }
      change();
      changed('文件已保存');
    });
  }
  function copyPath() {
    void run(async () => {
      const absolute = path ? homeDirectory + '/' + path : homeDirectory;
      await navigator.clipboard.writeText(absolute);
      setNotice('已复制路径');
    });
  }
  async function download() {
    const { bytes } = await runtime.resource('workspace.file', { workspaceId, path });
    const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)]));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename(path);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  if (!active) return null;
  return <section className={css.files} aria-label="Bot 文件">
    <div className={css.tools}>
      <button type="button" className={css.name} title={homeDirectory} disabled={busy} onClick={() => choose(root, true)}>主目录</button>
      <button type="button" disabled={busy} onClick={() => { clearError(); setNotice(''); setRefresh(n => n + 1); }}>刷新</button>
      <button type="button" disabled={busy} onClick={copyPath}>复制路径</button>
    </div>
    <div className={css.location} title={homeDirectory}>{path || homeDirectory}</div>
    <div className={css.tools}>
      <button type="button" disabled={busy} onClick={() => begin('file')}>新建文件</button>
      <button type="button" disabled={busy} onClick={() => begin('mkdir')}>新建文件夹</button>
      <button type="button" disabled={busy} onClick={() => upload.current?.click()}>上传文件</button>
      <input type="file" hidden ref={upload} aria-label="上传到 Bot 主目录" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void run(() => mutate(file));
      }} />
    </div>
    {action && <form className={css.form} onSubmit={event => { event.preventDefault(); void run(() => mutate()); }}>
      {action === 'delete'
        ? <p>确定删除{kind === 'directory' ? '文件夹及全部内容' : '文件'}「{path}」？此操作无法撤销。</p>
        : <label>{actions[action]} · 相对主目录的路径
          <input required autoFocus value={destination} maxLength={4096} disabled={busy}
            onChange={event => setDestination(event.target.value)} />
        </label>}
      <div className={css.tools}>
        <button type="button" disabled={busy} onClick={() => { setAction(undefined); clearError(); }}>取消</button>
        <button type="submit" className={action === 'delete' ? css.danger : css.primary}
          disabled={busy || action !== 'delete' && (!destination.trim() || destination.endsWith('/') || destination === path)}>
          {action === 'delete' ? '确认删除' : '确认' + actions[action]}
        </button>
      </div>
    </form>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <input type="search" aria-label="搜索 Bot 文件" placeholder="搜索文件和文件夹" value={filter} maxLength={120} onChange={event => setFilter(event.target.value)} />
    <div className={css.tree} aria-label="文件树">
      <Tree key={search} {...{ runtime, workspaceId, expanded, drafts, busy, refresh, search }} path="" selected={path} choose={choose} />
    </div>
    {path && <div className={css.tools}>
      {kind === 'file' && <button type="button" disabled={busy} onClick={() => void run(download)}>下载</button>}
      {kind === 'file' && <button type="button" disabled={busy} onClick={() => begin('copy')}>复制文件</button>}
      {writable && <button type="button" disabled={busy} onClick={() => begin('rename')}>重命名</button>}
      {writable && <button type="button" className={css.danger} disabled={busy} onClick={() => begin('delete')}>删除</button>}
    </div>}
    {kind === 'file' && <Editor key={path} {...{ runtime, workspaceId, path, busy, refresh, change, save }} draft={drafts.get(path)} />}
  </section>;
}
