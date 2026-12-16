import { useState } from 'react';
import { IconButton, useAction, useSubmit } from './panel-parts.js';
import { isOpen, itemLabels, itemStatuses, type BotItem, type ItemStatus } from './items-types.js';
import type { Bot, BotsOverview } from './types.js';
import type { UiRuntime } from '@aork/sdk/client';
import css from './panel.module.css';
import styles from './items.module.css';

function lines(value: string) { return value.split('\n').map(s => s.trim()).filter(Boolean); }

export function ItemEditor({ runtime, bot, data, item, close }: {
  runtime: UiRuntime; bot: Bot; data: BotsOverview; item?: BotItem | undefined; close(id?: string): void;
}) {
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  const [base] = useState(item);
  const [status, setStatus] = useState<ItemStatus>(base && isOpen(base) ? base.status : 'planned');
  const [questions, setQuestions] = useState(() => base?.questions?.map(q => ({
    prompt: q.prompt, options: q.options.join('\n'), recommended: q.recommended ?? -1, multi: Boolean(q.multi),
  })) ?? []);
  const stale = base?.version !== item?.version;
  const closed = base && !isOpen(base);
  const blocked = new Set(data.jobs.filter(job => job.connectorId || job.peer).map(job => job.sessionId));
  const available = data.chats.filter(chat => chat.botId === bot.id && !chat.external && chat.kind !== 'group' && chat.kind !== 'worker' && !blocked.has(chat.sessionId));
  const workers = data.chats.filter(chat => chat.worker && chat.botId === bot.id);
  const automations = data.automations.filter(plan => plan.botId === bot.id);
  const workerIds = new Set([...(base?.workerSessions ?? []), ...workers.map(chat => chat.sessionId)]);
  const automationIds = new Set([...(base?.automationIds ?? []), ...automations.map(plan => plan.id)]);
  const noteLabel = status === 'waiting' ? '等待原因' : status === 'canceled' ? '取消原因' : status === 'done' ? '完成说明' : '状态说明';
  async function save(form: FormData) {
    const field = (name: string) => String(form.get(name) ?? '').trim();
    if (!field('title')) throw new Error('请填写事项标题。');
    const links = lines(field('links'));
    if (links.length > 30 || links.some(ref => ref.length > 1024)) throw new Error('每个事项最多 30 个链接，每条最多 1024 字。');
    const workerSessions = form.getAll('worker').map(String);
    const automationIds = form.getAll('automation').map(String);
    if (workerSessions.length > 24 || automationIds.length > 24) throw new Error('每个事项最多关联 24 个 Worker 和 24 个自动化。');
    const patch = {
      workerSessions, automationIds,
      title: field('title'), description: field('description'), doneMeans: field('doneMeans'), links, status,
      note: field('note'), questions: status === 'needs_you' ? questions.map(q => {
        const options = lines(q.options);
        if (!q.prompt.trim()) throw new Error('请填写问题。');
        if (new Set(options).size !== options.length || options.length > 8 || options.some(option => option.length > 150))
          throw new Error('每个问题最多 8 个不同的选项，每项最多 150 字。');
        return { prompt: q.prompt, options, multi: q.multi, ...(q.recommended >= 0 && { recommended: q.recommended }) };
      }) : [],
    };
    if (base) {
      await submit('bots.updateItem', { id: base.id, version: base.version, ...patch });
      close(base.id);
    } else {
      const sessionId = field('sessionId');
      const result = await submit<{ id: string }>('bots.createItem', {
        botId: bot.id, ...(sessionId && { sessionId }), ...patch, run: form.has('run'),
      });
      close(result.id);
    }
  }
  return <form className={css.editor} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(() => save(form));
  }}>
    <h3>{!base ? '新建事项' : (closed ? '重新开启 #' : '编辑事项 #') + base.number}</h3>
    <label>事项标题<input autoFocus required maxLength={200} name="title" defaultValue={base?.title} placeholder="例如，排查构建失败" /></label>
    <label>事项描述<textarea name="description" rows={3} maxLength={8000} defaultValue={base?.description} placeholder="任务背景与范围，支持 Markdown" /></label>
    <label>完成标准<input name="doneMeans" maxLength={2000} defaultValue={base?.doneMeans} placeholder="例如，修复后测试通过" /></label>
    <label>相关链接和文件<textarea className={styles.short} name="links" rows={2}
      defaultValue={base?.links.map(l => l.ref).join('\n')} placeholder="每行一个网址、组织/仓库#编号或工作区相对路径" /></label>
    {(workerIds.size > 0 || automationIds.size > 0) && <details className={styles.related}>
      <summary>关联 Worker 和自动化</summary>
      {[...workerIds].map(id => <label key={id} className={css.checkbox}>
        <input type="checkbox" name="worker" defaultChecked={base?.workerSessions?.includes(id)} value={id} />
        {data.chats.find(c => c.sessionId === id)?.name ?? '已归档或移除的 Worker'}
      </label>)}
      {[...automationIds].map(id => <label key={id} className={css.checkbox}>
        <input type="checkbox" name="automation" defaultChecked={base?.automationIds?.includes(id)} value={id} />
        自动化 · {data.automations.find(plan => plan.id === id)?.name ?? '已移除'}
      </label>)}
    </details>}
    {!base && available.length > 1 && <label>来源会话<select name="sessionId" defaultValue={bot.homeSessionId}>
      {available.map(chat => <option key={chat.sessionId} value={chat.sessionId}>{chat.name}</option>)}
    </select></label>}
    <label>事项状态<select value={status} onChange={event => setStatus(event.target.value as ItemStatus)}>
      {itemStatuses.filter(s => !base ? isOpen({ status: s }) : !closed || s === 'working' || s === 'planned')
        .map(s => <option key={s} value={s}>{itemLabels[s]}</option>)}
    </select></label>
    <label>{noteLabel}<input key={status} name="note" required={status === 'waiting' || status === 'canceled'}
      maxLength={status === 'waiting' ? 200 : 2000} defaultValue={base?.status === status ? base.note : ''} /></label>
    {status === 'waiting' && <p className={css.hint}>
      等待满 3 天且没有运行中的关联任务或已启用的关联自动化时，负责的 Bot 会自动回查一次，可能消耗 Agent 额度。
    </p>}
    {status === 'needs_you' && <>
      {questions.map((q, index) => {
        const patch = (change: Partial<typeof q>) => setQuestions(questions.map((entry, i) => index === i ? { ...q, ...change } : entry));
        return <fieldset key={index} className={styles.question}>
          <div className={css.line}><strong className={css.title}>问题 {index + 1}</strong>
            <IconButton icon="bin" label={'移除问题 ' + (index + 1)} onClick={() => setQuestions(questions.filter((_, i) => i !== index))} /></div>
          <input required value={q.prompt} maxLength={500} aria-label={'问题 ' + (index + 1)} placeholder="需要确认什么？"
            onChange={e => patch({ prompt: e.target.value })} />
          <label>快捷回复<textarea className={styles.short} value={q.options} rows={2} placeholder="每行一个选项，最多 8 个"
            onChange={e => patch({ options: e.target.value, recommended: -1 })} /></label>
          {lines(q.options).length > 0 && <>
            <label>推荐选项<select value={q.recommended} onChange={e => patch({ recommended: Number(e.target.value) })}>
              <option value={-1}>无</option>
              {lines(q.options).map((text, i) => <option key={i} value={i}>{text}</option>)}
            </select></label>
            <label className={css.checkbox}><input type="checkbox" checked={q.multi} onChange={e => patch({ multi: e.target.checked })} />允许多选</label>
          </>}
        </fieldset>;
      })}
      <button type="button" disabled={questions.length >= 5} onClick={() => setQuestions([
        ...questions, { prompt: '', options: '', multi: false, recommended: -1 },
      ])}>＋ 添加问题</button>
    </>}
    {!base && (status === 'working' || status === 'planned') && <label className={css.checkbox}>
      <input type="checkbox" name="run" disabled={bot.paused} />创建后立即交给 {bot.name} 执行
    </label>}
    {(error || stale) && <p role="alert" className={css.error}>{error || '事项已更新，请保留草稿，取消后重新打开。'}</p>}
    <div className={css.actions}>
      <button type="button" disabled={busy} onClick={() => close(base?.id)}>取消</button>
      <button className={css.primary} disabled={busy || stale}>{base ? '保存事项' : '创建事项'}</button>
    </div>
  </form>;
}
