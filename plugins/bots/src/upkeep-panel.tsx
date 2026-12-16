import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { openBot } from './data.js';
import { Fold, IconButton, stamp, useAction, useSubmit } from './panel-parts.js';
import type { Bot, BotsOverview, Chat } from './types.js';
import { initialUpkeep, intervals, suggest, type Suggestion, type UpkeepSettings, type UpkeepState } from './upkeep.js';
import { MemoryTopics } from './upkeep-topics.js';
import css from './panel.module.css';
import styles from './upkeep.module.css';

type Props = {
  runtime: UiRuntime;
  bot: Bot;
  data: BotsOverview;
  compact?: boolean;
  onOpenFile?(path: string): void;
  onPage?(page: NonNullable<Suggestion['page']>): void;
};

function Analysis({ state }: { state: UpkeepState['check'] }) {
  if (!state) return null;
  const messages = {
    running: Date.now() - (state.started ?? 0) > 120_000 ? '上次分析未完成，可手动重试。' : 'Agent 正在分析…',
    done: 'Agent 已分析，提供 ' + (state.count ?? 0) + ' 条建议。',
    unavailable: '当前 Agent 不支持受限分析，仅使用本机规则。',
    failed: '受限分析未完成，已保留本机结果。请检查 Agent 版本和登录状态。',
    empty: '没有新的分析材料。',
  };
  return <p role="status" className={css.hint}>{messages[state.status]}</p>;
}

function Suggestions({ runtime, bot, data, onPage, task }: Props & { task: UpkeepState }) {
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  const [all, setAll] = useState(false);
  const [draft, setDraft] = useState<{ id: string; text: string }>();
  const live = suggest(data, data.jobs, bot.id, task, Date.now());
  const entries = (task.suggestions ?? []).flatMap(id => live.filter(entry => entry.id === id));
  if (!task.settings.look && !entries.length) return null;
  return <Fold title="建议" count={entries.length} action={<IconButton label="立即查看建议" icon="run" disabled={busy || bot.paused}
    onClick={() => void run(() => submit('bots.lookAround', { id: bot.id }))} />}>
    {entries.length === 0 && <p className={css.hint}>{task.lookedAt ? '暂时没有需要跟进的工作。' : '检查待处理事项、连接器和最近失败的任务。'}</p>}
    {(all ? entries : entries.slice(0, 3)).map(entry => {
      const chat = data.chats.find(c => c.botId === bot.id && c.sessionId === entry.sessionId);
      return <article className={css.task} key={entry.id}>
        <strong className={css.title} title={entry.title}>{entry.title}</strong>
        <p className={css.hint}>{entry.why}</p>
        {task.reasons?.[entry.id] && <p className={css.note}>Agent 建议 · {task.reasons[entry.id]}</p>}
        <div className={css.actions}>
          <button disabled={busy} onClick={() => void run(() => submit('bots.dismissSuggestion', { id: bot.id, suggestionId: entry.id }))}>忽略</button>
          {chat && <button onClick={() => openBot(bot, chat)}>打开会话</button>}
          {entry.page && onPage && <button onClick={() => onPage(entry.page!)}>查看详情</button>}
          {draft?.id !== entry.id && <button disabled={bot.paused} onClick={() => setDraft({
            id: entry.id, text: '请分析以下待办并建议下一步，先不要执行操作。\n' + entry.title + '\n' + entry.why,
          })}>让 Bot 跟进</button>}
        </div>
        {draft?.id === entry.id && <form className={css.editor} onSubmit={event => {
          event.preventDefault();
          void run(async () => {
            const chat = await submit<Chat>('bots.ask', { id: bot.id, text: draft.text });
            setDraft(undefined);
            openBot(bot, chat);
          });
        }}>
          <label>发送到新会话<textarea value={draft.text} rows={4} maxLength={4000} disabled={busy}
            onChange={event => setDraft({ ...draft, text: event.target.value })} /></label>
          <div className={css.actions}>
            <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>取消</button>
            <button className={css.primary} disabled={bot.paused || busy || !draft.text.trim()}>发送任务</button>
          </div>
        </form>}
      </article>;
    })}
    {entries.length > 3 && <button className={css.more} onClick={() => setAll(!all)}>{all ? '收起' : '还有 ' + (entries.length - 3) + ' 条建议'}</button>}
    {error && <p className={css.error} role="alert">{error}</p>}
    <Analysis state={task.check} />
    <p className={css.hint}>{task.lookedAt && '上次 ' + stamp(task.lookedAt) + '　'}{task.nextLook && !bot.paused && '下次 ' + stamp(task.nextLook)}</p>
  </Fold>;
}

function Maintenance({ runtime, bot, data, task, onOpenFile }: Props & { task: UpkeepState }) {
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  const [edits, setEdits] = useState<Partial<UpkeepSettings>>({});
  const settings = { ...task.settings, ...edits };
  const last = task.lastTidy;
  const id = bot.id;
  const update = (patch: Partial<UpkeepSettings>) => setEdits(prev => ({ ...prev, ...patch }));
  return <section className={styles.maintenance} aria-label="主动检查与记忆整理">
    <form className={css.editor} onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        await submit('bots.upkeepSettings', { id, settings });
        setEdits({});
      });
    }}>
      <h3>主动检查</h3>
      <p className={css.hint}>只读检查本 Bot 的事项、连接器和任务状态。Claude 或 Codex 会在受限模式下分析摘要，可能产生模型费用。跟进任务由你确认后发送。</p>
      <label className={css.checkbox}><input type="checkbox" checked={settings.look}
        onChange={event => update({ look: event.target.checked })} />定期生成建议</label>
      {settings.look && <>
        <label>检查频率<select value={settings.every} onChange={event => update({ every: event.target.value as UpkeepSettings['every'] })}>
          {Object.entries(intervals).map(([id, entry]) => <option value={id} key={id}>{entry.label}</option>)}
        </select></label>
        <label className={css.checkbox}><input type="checkbox" checked={settings.weekdaysOnly}
          onChange={event => update({ weekdaysOnly: event.target.checked })} />只在周一至周五检查</label>
        <label>关注关键词<input value={settings.focus} onChange={event => update({ focus: event.target.value })}
          maxLength={500} placeholder="留空表示全部，多个词用空格分隔" /></label>
      </>}
      <h3>记忆整理</h3>
      <p className={css.hint}>Bot 空闲时合并重复笔记，收录你单独发送的「记住：…」。受限 Agent 可从近期手动输入中摘录偏好，等你审核后写入。不会采纳群消息、自动任务或 Agent 回复。</p>
      {!['claude', 'codex'].includes(bot.providerId) && <p className={css.hint}>当前 Agent 不支持受限分析，仅使用本机规则。</p>}
      <div className={css.fields}>
        <label>整理频率<select value={settings.tidy} onChange={event => update({ tidy: event.target.value as UpkeepSettings['tidy'] })}>
          <option value="night">每天</option><option value="week">每周一</option><option value="off">关闭</option>
        </select></label>
        {settings.tidy !== 'off' && <label>整理时间<input type="time" required value={settings.at} onChange={event => update({ at: event.target.value })} /></label>}
      </div>
      <p className={css.hint}>使用宿主时区 {data.timeZone}。运行记录显示当前设备时间。</p>
      <div className={css.actions}>
        {Object.keys(edits).length > 0 && <button type="button" disabled={busy} onClick={() => setEdits({})}>取消更改</button>}
        <button className={css.primary} disabled={busy || !Object.keys(edits).length}>保存检查与整理设置</button>
      </div>
    </form>
    <div className={css.editor}>
      <Analysis state={task.organize} />
      {bot.homeDirectory && <MemoryTopics runtime={runtime} bot={bot} onOpenFile={onOpenFile} />}
      {!!task.history?.length && <details>
        <summary>记忆历史 · 最近 {task.history.length} 次</summary>
        {task.history.map(entry => <article key={entry.id} className={css.task}>
          <strong>{stamp(entry.at)} · {entry.reason}前</strong>
          <pre>{entry.before || '（空）'}</pre>
          <div className={css.actions}>
            {entry.sources?.map(id => {
              const chat = data.chats.find(row => row.botId === bot.id && row.sessionId === id);
              return chat && <button key={id} onClick={() => openBot(bot, chat)}>来源 · {chat.name}</button>;
            })}
            <button disabled={busy || bot.paused || entry.before === bot.memory}
              onClick={() => void run(() => submit('bots.restoreMemory', { id, revision: entry.id, expectedMemory: bot.memory }))}>恢复此版本</button>
          </div>
        </article>)}
      </details>}
      {task.nextTidy && !bot.paused && <p className={css.hint}>下次整理 {stamp(task.nextTidy)}，待收录 {task.pending?.length ?? 0} 条。</p>}
      {last && <p className={css.hint} role="status">{stamp(last.at)} 整理完成，新增 {last.learned} 条，合并 {last.merged} 条。
        {last.skipped > 0 && '有 ' + last.skipped + ' 条因记忆已满或代码块未闭合而跳过。'}</p>}
      {task.undo && <details>
        <summary>查看 {stamp(task.undo.at)} 整理前的内容</summary>
        <pre>{task.undo.before || '（空）'}</pre>
      </details>}
      <div className={css.actions}>
        {task.undo && <button disabled={busy} onClick={() => void run(() => submit('bots.undoTidy', { id, revision: task.undo!.id }))}>撤销整理</button>}
        <button disabled={busy || bot.paused} onClick={() => void run(() => submit('bots.tidyMemory', { id, expectedMemory: bot.memory }))}>立即整理</button>
      </div>
      {error && <p className={css.error} role="alert">{error}</p>}
    </div>
  </section>;
}

export function Upkeep(props: Props) {
  const task = props.data.upkeep?.[props.bot.id] ?? initialUpkeep(props.bot, props.data.timeZone);
  return props.compact ? <Suggestions {...props} task={task} /> : <Maintenance {...props} task={task} />;
}
