import { useState } from 'react';
import type { FileListing, FilePreview } from '@aork/contracts/workspace';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot } from './types.js';
import { useAction } from './panel-parts.js';
import css from './panel.module.css';

export function MemoryTopics({ runtime, bot, onOpenFile }: {
  runtime: UiRuntime; bot: Bot; onOpenFile: ((path: string) => void) | undefined;
}) {
  const { busy, run, error } = useAction();
  const [topics, setTopics] = useState<string[]>([]);
  const [preview, setPreview] = useState<FilePreview>();
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [saved, setSaved] = useState('');
  const { workspaceId } = bot;
  async function read<T>(resource: string, path: string, extra = {}) {
    const { bytes } = await runtime.resource(resource, { workspaceId, path, ...extra });
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }
  async function load() {
    const list = await read<FileListing>('workspace.files', 'memory');
    setTopics(list.entries.filter(item => item.kind === 'file' && /\.md$/i.test(item.name)).map(item => item.name));
  }
  async function save() {
    if (!/^[\p{L}\p{N}_ -]{1,60}$/u.test(name.trim())) throw new Error('专题名称只允许文字、数字、空格、短横线或下划线。');
    const path = 'memory/' + name.trim() + '.md';
    await runtime.resource('workspace.file', { workspaceId, path }, new TextEncoder().encode(text));
    setSaved('已保存到 ' + path + '，长期记忆保持不变。');
    setName('');
    setText('');
    await load();
  }
  return <details onToggle={event => { if (event.currentTarget.open) void run(load); }}>
    <summary>专题和归档</summary>
    <p className={css.hint}>保存在主目录的 memory 文件夹中，可在「文件」里编辑。归档文件为 archive.md。</p>
    {topics.map(topic => <button key={topic} type="button" disabled={busy}
      onClick={() => onOpenFile ? onOpenFile('memory/' + topic)
        : void run(async () => setPreview(await read<FilePreview>('workspace.preview', 'memory/' + topic, { lines: '500' })))}>
      {topic === 'archive.md' ? '归档 · archive.md' : topic}
    </button>)}
    {preview && <><p className={css.hint}>{preview.path}{preview.truncated && ' · 仅显示前 500 行'}</p><pre>{preview.text}</pre></>}
    <form className={css.editor} onSubmit={event => { event.preventDefault(); void run(save); }}>
      <label>新建专题名称<input required disabled={busy} maxLength={60} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>专题内容<textarea required disabled={busy} value={text} maxLength={16000} onChange={event => setText(event.target.value)} /></label>
      <div className={css.actions}>
        <button type="button" disabled={busy || !!text || !bot.memory} onClick={() => {
          setName(topics.includes('archive.md') ? 'archive-' + Date.now() : 'archive');
          setText(bot.memory);
        }}>复制长期记忆到归档草稿</button>
        <button disabled={busy || !text || !name.trim()} className={css.primary}>保存专题</button>
      </div>
    </form>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {saved && <p role="status">{saved}</p>}
  </details>;
}
