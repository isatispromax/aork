import { useEffect, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { FileListing } from '@aork/contracts/workspace';
import { topicFilename, topicKey, topicLimit, transferLimit, type Topic } from './import-topics.js';
import { abilityError, exportBot, newMaterial, readImport, type Transfer } from './import-plan.js';
import { useAction } from './panel-parts.js';
import { describeSchedule } from './schedule.js';
import type { Automation, Bot } from './types.js';
import css from './setup.module.css';

const request = '请将你的职责、长期记忆、专题、用户偏好、能力和定时任务复制到一个独立的导出文件夹。使用 SOUL.md、MEMORY.md、memory/专题名.md、USER.md、skills/能力名/SKILL.md 和 jobs.json。每项任务包含 name、prompt 和五段数字 cron。补充说明直接回复我。不要包含密码、密钥、令牌、Cookie 或会话记录，不要修改或停止原有任务。';

async function topicFiles(runtime: UiRuntime, bot: Bot) {
  const { bytes } = await runtime.resource('workspace.files', { workspaceId: bot.workspaceId, path: 'memory' });
  return JSON.parse(new TextDecoder().decode(bytes)) as FileListing;
}

export function ImportDialog({ current, update, staged, apply, back, runtime, bot }: {
  runtime: UiRuntime; bot?: Bot | undefined;
  current: Transfer; update: boolean; staged: number; apply(next: Transfer): void; back(): void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [notes, setNotes] = useState('');
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof readImport>>>();
  const [excluded, setExcluded] = useState<string[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const directory = useRef<HTMLInputElement>(null);
  const action = useAction();
  const select = (list: FileList | null) => {
    if (list?.length) setFiles(previous => [...previous, ...Array.from(list)]);
    action.clearError();
  };
  if (!plan) return <fieldset disabled={action.busy} className={css.transfer}>
    <p>从这台设备选择一个 Bot 的文件夹，也可以添加 Aork 导出的 JSON。这里只在本机读取，核对并保存后才会写入工作台。</p>
    <div className={css.importSource}>
      <input hidden ref={picker} type="file" multiple accept=".md,.txt,.json" aria-label="Bot 导入文件"
        onChange={event => { select(event.target.files); event.target.value = ''; }} />
      <input hidden ref={element => { directory.current = element; element?.setAttribute('webkitdirectory', ''); }} type="file" multiple aria-label="Bot 导入目录"
        onChange={event => { select(event.target.files); event.target.value = ''; }} />
      <button type="button" className={css.primary} onClick={() => directory.current?.click()}>选择文件夹</button>
      <button type="button" onClick={() => picker.current?.click()}>添加文件</button>
      {files.length > 0 && <button type="button" className={css.ghost} onClick={() => setFiles([])}>清空 {files.length} 个文件</button>}
    </div>
    <p className={css.hint}>支持 OpenClaw 工作区、Hermes 个人目录、OpenBot 的 Agent 目录及通用导出。读取职责、记忆、能力文档和任务清单，不读取登录文件和数据库。单文件上限 256 KiB，合计 2 MiB。</p>
    <details>
      <summary>从其他应用导出</summary>
      <textarea readOnly aria-label="给原 Bot 的导出说明" rows={6} value={request} onFocus={event => event.target.select()} />
      <button type="button" onClick={() => void action.run(() => navigator.clipboard.writeText(request))}>复制给原 Bot</button>
    </details>
    <label>原 Bot 的补充说明（选填）
      <textarea value={notes} onChange={event => setNotes(event.target.value)} maxLength={8000} placeholder="作为参考资料保存到长期记忆，请先移除密钥和个人信息。" />
    </label>
    {action.error && <p className={css.error} role="alert">{action.error}</p>}
    <div className={css.footer}>
      <button type="button" onClick={back}>返回</button><span />
      <button type="button" className={css.primary} disabled={!files.length && !notes.trim()}
        onClick={() => void action.run(async () => {
          const result = await readImport(files, notes);
          const existing = result.draft.topics?.length && bot?.homeDirectory ? await topicFiles(runtime, bot) : undefined;
          const draft = newMaterial(result.draft, { ...current, topics: [...(current.topics ?? []),
            ...(existing?.entries ?? []).map(item => ({ name: item.name, text: '' }))] });
          const duplicates = (result.draft.topics?.length ?? 0) - (draft.topics?.length ?? 0);
          if (duplicates) result.notices.push(`保留 ${duplicates} 个已有同名专题，不覆盖原文件。`);
          if (draft.topics?.length) result.notices.push('专题单独保存在 memory 文件夹，不追加到长期记忆。同名文件会跳过。');
          const already = result.draft.abilities.length + result.draft.automations.length - draft.abilities.length - draft.automations.length;
          if (already) result.notices.push(`保留 ${already} 项已有同名能力或自动化，不重复导入。`);
          setExcluded(current.purpose ? ['purpose'] : []);
          setPlan({ draft, notices: result.notices });
        })}>预览导入计划</button>
    </div>
  </fieldset>;

  const { draft, notices } = plan;
  const keep = (key: string) => !excluded.includes(key);
  const selectItem = (key: string, label: string) => <label className={css.schedule}>
    <input type="checkbox" checked={keep(key)} onChange={event =>
      setExcluded(event.target.checked ? excluded.filter(item => item !== key) : [...excluded, key])} />{label}
  </label>;
  const memory = [current.memory, keep('memory') && draft.memory].filter(Boolean).join('\n\n');
  const purpose = draft.purpose && keep('purpose') ? draft.purpose : current.purpose;
  const abilities = [...current.abilities, ...draft.abilities.filter((_, i) => keep('ability' + i))];
  const topics = [...(current.topics ?? []), ...(draft.topics ?? []).filter((_, i) => keep('topic' + i))];
  const automations = draft.automations.filter((_, i) => keep('job' + i));
  const error = topics.length > 128 || topics.reduce((sum, item) => sum + new TextEncoder().encode(item.text).length, 0) > transferLimit
    ? '专题最多 128 个，合计不超过 2 MiB。请减少勾选。'
    : memory.length > 8000 ? '合并后的记忆超过 8000 个字符，请精简或取消勾选。'
    : purpose.length > 4000 ? '职责超过 4000 个字符，请精简。'
      : staged + automations.length > 8 ? `每次最多导入 8 项自动化，已选择 ${staged + automations.length} 项。` : abilityError(abilities);
  return <fieldset className={css.transfer}>
    <strong>导入计划 · {update ? current.name : draft.name || '新建 Bot'}</strong>
    <p className={css.hint}>以下内容会发给所选 Agent，请逐项核对。账号、登录凭据和会话历史不会迁移。自动化默认暂停，结果将返回 Aork 会话。</p>
    {notices.map(notice => <p className={css.hint} key={notice}>{notice}</p>)}
    {draft.purpose && <div>
      {selectItem('purpose', current.purpose ? '替换原职责' : '职责')}
      <textarea aria-label="导入职责" disabled={!keep('purpose')} value={draft.purpose}
        onChange={event => setPlan({ ...plan, draft: { ...draft, purpose: event.target.value } })} />
    </div>}
    {draft.memory && <div>
      {selectItem('memory', current.memory ? '追加到长期记忆' : '长期记忆')}
      <textarea aria-label="导入记忆" disabled={!keep('memory')} value={draft.memory}
        onChange={event => setPlan({ ...plan, draft: { ...draft, memory: event.target.value } })} />
    </div>}
    {draft.topics?.map((topic, index) => <div key={topic.name}>
      {selectItem('topic' + index, '专题 · memory/' + topic.name)}
      <details>
        <summary>查看专题内容</summary>
        <pre>{topic.text}</pre>
      </details>
    </div>)}
    {draft.abilities.map((ability, index) => <div key={index}>
      {selectItem('ability' + index, '能力 · ' + ability.name)}
      <details>
        <summary>查看或修改说明</summary>
        <textarea disabled={!keep('ability' + index)} value={ability.text} aria-label={ability.name + ' 的说明'}
          onChange={event => setPlan({ ...plan, draft: { ...draft, abilities: draft.abilities.with(index, { ...ability, text: event.target.value }) } })} />
      </details>
    </div>)}
    {draft.automations.map((task, index) => <div key={index}>
      {selectItem('job' + index, '自动化 · ' + task.name)}
      <details>
        <summary>{describeSchedule(task.schedule)}</summary>
        <pre>{task.prompt}</pre>
      </details>
    </div>)}
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.footer}>
      <button type="button" onClick={() => setPlan(undefined)}>重新选择</button><span />
      <button type="button" className={css.primary} disabled={!!error} onClick={() => {
        apply({ ...draft, name: current.name || draft.name, purpose, memory, topics, abilities, automations });
      }}>填入{update ? '编辑' : '新建'}表单</button>
    </div>
  </fieldset>;
}

export function ExportDialog({ runtime, bot, automations, back }: { runtime: UiRuntime; bot: Bot; automations: Automation[]; back(): void }) {
  const [include, setInclude] = useState(false);
  const [files, setFiles] = useState<FileListing>();
  const [topics, setTopics] = useState<Topic[]>([]);
  const action = useAction();
  const { portable, omitted } = exportBot(bot, automations, include, topics);
  const text = JSON.stringify(portable, null, 2);
  const oversized = new TextEncoder().encode(text).length > transferLimit;
  const available = files?.entries.filter(item => item.kind === 'file' && topicFilename(item.name) && item.size <= topicLimit);
  async function toggle(name: string, selected: boolean) {
    if (!selected) { setTopics(topics.filter(item => item.name !== name)); return; }
    if (topics.length >= 128 || topics.some(item => topicKey(item.name) === topicKey(name))) throw new Error('最多可选择 128 个不同名称的专题。');
    const { bytes } = await runtime.resource('workspace.file', { workspaceId: bot.workspaceId, path: 'memory/' + name });
    if (bytes.length > topicLimit) throw new Error('单个专题不能超过 256 KiB。');
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (value.includes('\0')) throw new Error('仅支持 UTF-8 文本专题。');
    setTopics([...topics, { name, text: value }]);
  }
  const [download, setDownload] = useState<{ text: string; url: string }>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    setDownload({ text, url });
    return () => URL.revokeObjectURL(url);
  }, [text]);
  return <fieldset className={css.transfer}>
    <p>导出已保存的资料，包含名称、头像、职责、能力及自动化。工作区、群组、会话、连接器和 Agent 配置均不包含在内。</p>
    <label className={css.schedule}>
      <input type="checkbox" checked={include} onChange={event => setInclude(event.target.checked)} />包含长期记忆
    </label>
    {bot.homeDirectory && <details onToggle={event => {
      if (event.currentTarget.open && !files) void action.run(async () => setFiles(await topicFiles(runtime, bot)));
    }}>
      <summary>选择记忆专题和归档 · 已选 {topics.length} 个</summary>
      {available?.map(({ name }) => <label key={name} className={css.schedule}>
        <input type="checkbox" disabled={action.busy} checked={topics.some(topic => topic.name === name)}
          onChange={event => { const selected = event.target.checked; void action.run(() => toggle(name, selected)); }} />memory/{name}
      </label>)}
      {available && !available.length && <p className={css.hint}>没有可导出的专题。</p>}
      {files && (files.truncated || files.entries.length !== available?.length) &&
        <p className={css.hint}>仅列出符合大小限制的安全 Markdown 文件，部分条目已略过。</p>}
    </details>}
    {action.error && <p className={css.error} role="alert">{action.error}</p>}
    {oversized && <p className={css.error} role="alert">导出文件超过 2 MiB，请减少专题数量。</p>}
    <p className={css.hint}>{omitted ? `已过滤 ${omitted} 处疑似密钥或含参数的链接。` : ''}分享之前请检查是否含有私密资料。</p>
    <textarea readOnly value={text} aria-label="导出内容预览" rows={10} />
    <div className={css.footer}>
      <button type="button" onClick={back}>返回</button><span />
      {!action.busy && !oversized && download?.text === text && <a className={css.primary} href={download.url} download={`${bot.name.replace(/[\\/:*?"<>|]/g, '-')}.aork-bot.json`}>下载 JSON</a>}
    </div>
  </fieldset>;
}
