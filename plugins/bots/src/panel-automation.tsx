import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Automation, Bot, Chat, Job } from './types.js';
import { describeSchedule, scheduleSchema, type Schedule } from './schedule.js';
import { Fold, Icon, IconButton, stamp, useAction, useSubmit } from './panel-parts.js';
import css from './panel.module.css';

const frequencies = { once: '仅一次', hourly: '每小时', daily: '每天', weekdays: '周一至周五', weekly: '每周', cron: 'Cron' };
const states = { pending: '排队中', starting: '启动中', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' };

/** A single date belongs to the viewer. Recurring times follow the Host calendar. */
function localMinute(at: Date) {
  return new Date(at.valueOf() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function AutomationForm({ runtime, bot, value, timeZone, close }: {
  runtime: UiRuntime; bot: Bot; value?: Automation | undefined; timeZone: string; close(): void;
}) {
  const schedule = value?.schedule;
  const [kind, setKind] = useState<Schedule['kind']>(schedule?.kind ?? 'weekdays');
  const [at, setAt] = useState(() => localMinute(schedule?.kind === 'once' ? new Date(schedule.at) : new Date(Date.now() + 3600000)));
  const [time, setTime] = useState(schedule && 'time' in schedule ? schedule.time : '09:00');
  const [day, setDay] = useState(schedule?.kind === 'weekly' ? schedule.day : 1);
  const [minute, setMinute] = useState(schedule?.kind === 'hourly' ? String(schedule.minute) : '0');
  const [expression, setExpression] = useState(schedule?.kind === 'cron' ? schedule.expression : '0 9 * * 1-5');
  const [name, setName] = useState(value?.name ?? '');
  const [prompt, setPrompt] = useState(value?.prompt ?? '');
  const [reuseSession, setReuseSession] = useState(value?.reuseSession ?? true);
  const [enabled, setEnabled] = useState(value?.enabled ?? true);
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  function rule(): Schedule {
    switch (kind) {
      case 'once': {
        const date = new Date(at);
        if (!Number.isFinite(date.valueOf()) || localMinute(date) !== at) throw new Error('请选择有效的本地时间。');
        if (enabled && date.valueOf() <= Date.now()) throw new Error('请选择未来的时间。');
        return { kind, at: date.toISOString() };
      }
      case 'hourly': return { kind, minute: Number(minute) };
      case 'weekly': return { kind, time, day };
      case 'cron': return { kind, expression };
      default: return { kind, time };
    }
  }
  async function save() {
    const parsed = scheduleSchema.safeParse(rule());
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查计划时间。');
    await submit('bots.saveAutomation', {
      ...(value && { id: value.id }), botId: bot.id, name: name.trim(), prompt: prompt.trim(), schedule: parsed.data, enabled, reuseSession,
    });
    close();
  }
  return <form className={css.editor} onSubmit={event => { event.preventDefault(); void run(save); }}>
    <h3>{value ? '编辑自动化' : '新建自动化'}</h3>
    <label>名称<input autoFocus required value={name} onChange={event => setName(event.target.value)} maxLength={100} placeholder="例如，每日进展摘要" /></label>
    <label>任务内容<textarea required rows={5} value={prompt} onChange={event => setPrompt(event.target.value)} maxLength={4000}
      placeholder="描述需要执行的任务、范围和期望的输出。" /></label>
    <div className={css.fields}>
      <label>重复方式<select value={kind} onChange={event => setKind(event.target.value as Schedule['kind'])}>
        {Object.entries(frequencies).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select></label>
      {kind === 'weekly' && <label>星期<select value={day} onChange={event => setDay(Number(event.target.value))}>
        {[1, 2, 3, 4, 5, 6, 0].map(index => <option key={index} value={index}>周{'日一二三四五六'[index]}</option>)}
      </select></label>}
      {kind === 'once' ? <label>执行时间<input type="datetime-local" value={at} onChange={event => setAt(event.target.value)} required /></label>
        : kind === 'hourly' ? <label>分钟<input type="number" value={minute} onChange={event => setMinute(event.target.value)} min={0} max={59} step={1} required /></label>
        : kind === 'cron' ? <label>Cron 表达式<input value={expression} onChange={event => setExpression(event.target.value)} maxLength={256} required /></label>
        : <label>时间<input type="time" value={time} onChange={event => setTime(event.target.value)} required /></label>}
    </div>
    <p className={css.hint}>{kind === 'cron' && '按分钟、小时、日、月、星期填写五段数字。'}
      {kind === 'once' ? '以当前设备时间为准。' : '使用宿主时区 ' + timeZone + '。'}宿主在线时才会执行。</p>
    <label className={css.checkbox}><input type="checkbox" checked={reuseSession} onChange={event => setReuseSession(event.target.checked)} />沿用上一次自动化的会话</label>
    <label className={css.checkbox}><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用自动化</label>
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}>
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button className={css.primary} disabled={busy || !name.trim() || !prompt.trim()}>保存自动化</button>
    </div>
  </form>;
}

export type Editing = Automation | 'new' | null;
export function Automations({ runtime, bot, automations, jobs, editing, edit, timeZone, chats, open }: {
  chats: ReadonlyMap<string, Chat>; open(chat: Chat): void;
  runtime: UiRuntime; bot: Bot; automations: Automation[]; jobs: Job[]; editing: Editing; edit(value: Editing): void; timeZone: string;
}) {
  const { run, busy, error } = useAction();
  const submit = useSubmit(runtime);
  const [confirm, setConfirm] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [started, setStarted] = useState('');
  const runs = jobs.filter(job => job.automationId);
  if (editing) return <AutomationForm key={editing === 'new' ? 'new' : editing.id} runtime={runtime} bot={bot}
    value={editing === 'new' ? undefined : editing} timeZone={timeZone} close={() => edit(null)} />;

  return <>
    <Fold title="自动化" count={automations.length}
      action={<IconButton label="新建自动化" icon="plus" onClick={() => edit('new')} />}>
      {!automations.length && <button className={css.empty} onClick={() => edit('new')}><Icon name="plus" />添加定时任务</button>}
      {automations.map(item => {
        const { id, enabled, name } = item;
        const running = runs.some(job => job.automationId === id && ['pending', 'starting', 'running'].includes(job.status));
        return <article className={css.task} key={id}>
          <div className={css.line}>
            <strong title={name} className={css.title}>{name}</strong>
            <IconButton icon="run" label={'立即运行 ' + name} disabled={busy || bot.paused || running}
              onClick={() => void run(async () => {
                const job = await submit<Job>('bots.runAutomation', { id });
                setStarted(job.id);
              })} />
            <IconButton icon={enabled ? 'pause' : 'clock'} label={(enabled ? '暂停 ' : '启用 ') + name} disabled={busy}
              onClick={() => void run(() => submit('bots.toggleAutomation', { id, enabled: !enabled }))} />
            <IconButton icon="edit" label={'编辑 ' + name} disabled={busy} onClick={() => { setConfirm(''); edit(item); }} />
            <IconButton icon="bin" label={'删除 ' + name} disabled={busy} onClick={() => setConfirm(id)} />
          </div>
          <p className={css.hint}>{describeSchedule(item.schedule)} · {!enabled || bot.paused ? '已暂停'
            : item.nextAt ? '下次 ' + stamp(item.nextAt) : '无后续计划'}</p>
          <p className={css.prompt} title={item.prompt}>{item.prompt}</p>
          {item.lastError && <p className={css.error} role="status">{item.lastError}</p>}
          {confirm === id && <div className={css.actions}>
            <button disabled={busy} onClick={() => setConfirm('')}>取消</button>
            <button className={css.danger} disabled={busy}
              onClick={() => void run(() => submit('bots.deleteAutomation', { id }))}>确认删除</button>
          </div>}
        </article>;
      })}
      {automations.length > 0 && <p className={css.hint}>重复计划使用宿主时区 {timeZone}，下次运行和记录显示本地时间。</p>}
      {error && <p className={css.error} role="alert">{error}</p>}
    </Fold>
    {runs.length > 0 && <Fold title="运行记录" count={runs.length}>
      {(showAll ? runs : runs.slice(0, 8)).map(job => <button key={job.id} type="button" className={css.record}
        data-highlight={job.id === started} disabled={!chats.has(job.sessionId)} onClick={() => open(chats.get(job.sessionId)!)}>
        <span className={css.line}><span className={css.title}>{job.title}</span><small>{stamp(job.createdAt)}</small></span>
        <span className={job.status === 'failed' ? css.error : css.hint}>{states[job.status]}{!chats.has(job.sessionId) && ' · 会话不可用'}{job.error && ' · ' + job.error}</span>
      </button>)}
      {!showAll && runs.length > 8 && <button className={css.more} onClick={() => setShowAll(true)}>显示其余 {runs.length - 8} 条</button>}
    </Fold>}
  </>;
}
