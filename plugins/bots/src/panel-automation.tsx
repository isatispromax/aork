import { useEffect, useId, useState } from 'react';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import type { AgentsOverview } from '@aork/contracts/agent';
import type { Automation, Bot, Chat, Group, Job } from './types.js';
import { useBots } from './data.js';
import { agentOptions } from './setup-form.js';
import { type AgentChoice, LaunchOptions } from './setup-launch.js';
import { describeSchedule, nextOccurrence, scheduleSchema, type Schedule } from './schedule.js';
import { Fold, Icon, IconButton, stamp, useAction, useSubmit } from './panel-parts.js';
import css from './panel.module.css';

const frequencies = { once: '仅一次', hourly: '每小时', daily: '每天', weekdays: '周一至周五', weekly: '每周', cron: 'Cron', rrule: 'RRULE' };
const states = { pending: '排队中', starting: '启动中', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' };

/** A single date belongs to the viewer. Recurring times have a selectable zone. */
function localMinute(at: Date) {
  return new Date(at.valueOf() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function AutomationForm({ runtime, bot, value, timeZone, groups, chats, close }: {
  chats: ReadonlyMap<string, Chat>;
  runtime: UiRuntime; bot: Bot; value?: Automation | undefined; timeZone: string; groups: Group[]; close(): void;
}) {
  const schedule = value?.schedule;
  const [kind, setKind] = useState<Schedule['kind']>(schedule?.kind ?? 'weekdays');
  const [at, setAt] = useState(() => localMinute(schedule?.kind === 'once' ? new Date(schedule.at) : new Date(Date.now() + 3600000)));
  const [time, setTime] = useState(schedule && 'time' in schedule ? schedule.time : '09:00');
  const [day, setDay] = useState(schedule?.kind === 'weekly' ? schedule.day : 1);
  const [minute, setMinute] = useState(schedule?.kind === 'hourly' ? String(schedule.minute) : '0');
  const [expression, setExpression] = useState(schedule?.kind === 'cron' ? schedule.expression : '0 9 * * 1-5');
  const [rrule, setRrule] = useState(schedule?.kind === 'rrule' ? schedule.expression : 'FREQ=WEEKLY;BYDAY=TU,TH;BYHOUR=9;BYMINUTE=0');
  const [zone, setZone] = useState(schedule && 'timeZone' in schedule ? schedule.timeZone ?? '' : '');
  const [groupId, setGroupId] = useState(value?.groupId ?? '');
  const [threadId, setThreadId] = useState(value?.threadId ?? '');
  const group = groups.find(g => g.id === groupId);
  const [runIn, setRunIn] = useState(value?.targetSessionId ?? value?.runsIn ?? (!value || value.reuseSession === false ? 'new' : 'reuse'));
  const [reports, setReports] = useState(!value || value.resultsTo === 'chat');
  const [react, setReact] = useState(value?.letBotReact ?? false);
  const [agent, setAgent] = useState(value?.agentSetup?.profileId ? 'profile:' + value.agentSetup.profileId : '');
  const [configuration, setConfiguration] = useState(value?.agentSetup?.configuration ?? {});
  const [agents, setAgents] = useState<AgentChoice[]>([]);
  const [loadError, setLoadError] = useState(false);
  const { data } = useBots(runtime);
  const [wait, setWait] = useState(value?.waitFor ? value.waitFor.kind + ':' + value.waitFor.id : '');
  const waitOptions = [
    ...(data?.items ?? []).filter(i => i.botId === bot.id && !['done', 'canceled'].includes(i.status))
      .map(i => ({ id: 'item:' + i.id, name: '事项关闭 · #' + i.number + ' ' + i.title })),
    ...(data?.jobs ?? []).filter(j => j.botId === bot.id && j.workerId && ['running', 'pending', 'starting'].includes(j.status))
      .map(j => ({ id: 'worker:' + j.id, name: 'Worker 结束 · ' + j.title })),
  ];
  useEffect(() => {
    if (groupId || runIn !== 'new') return;
    let active = true;
    const managed = [...runtime.listExtensions(AGENT_SETTINGS_SECTIONS), ...runtime.listExtensions('aork.settings.sections@1')]
      .some(e => e.id === 'agent-proxy:agent-proxy');
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(overview => {
      if (!active) return;
      const options = agentOptions(overview, managed);
      if (agent.startsWith('profile:') && !options.some(a => a.id === agent)) {
        const row = overview.profiles.find(a => 'profile:' + a.profile.id === agent);
        const provider = overview.providers.find(p => p.id === row?.profile.providerId);
        if (row && provider?.detection.status === 'available') options.push({ id: agent, label: row.profile.name, providerId: provider.id,
          adapterVersion: provider.detection.version, revision: row.profile.revision, disabled: row.availability !== 'available' });
      }
      setAgents(options);
      setLoadError(false);
    }, () => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [runtime, runIn, groupId, agent]);
  const agentChoice = agents.find(a => a.id === agent);
  const roomChats = [...chats.values()].filter(c => c.workspaceId === bot.workspaceId && !c.external
    && c.sessionId !== bot.homeSessionId && (c.kind === 'home' || c.kind === 'chat'));
  const missingChat = !['home', 'new', 'reuse'].includes(runIn) && !roomChats.some(c => c.sessionId === runIn);
  const unavailable = groupId ? !group || (threadId && !group.threads?.some(t => t.id === threadId))
    : missingChat || (runIn === 'new' && agent && (!agentChoice || agentChoice.disabled));
  const zoneList = useId();
  const [name, setName] = useState(value?.name ?? '');
  const [prompt, setPrompt] = useState(value?.prompt ?? '');
  const [enabled, setEnabled] = useState(value?.enabled ?? true);
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  function rule(): Schedule {
    const tz = zone.trim() ? { timeZone: zone.trim() } : {};
    switch (kind) {
      case 'once': {
        const date = new Date(at);
        if (!Number.isFinite(date.valueOf()) || localMinute(date) !== at) throw new Error('请选择有效的本地时间。');
        if (enabled && date.valueOf() <= Date.now()) throw new Error('请选择未来的时间。');
        return { kind, at: date.toISOString() };
      }
      case 'hourly': return { ...tz, kind, minute: Number(minute) };
      case 'weekly': return { ...tz, kind, time, day };
      case 'cron': return { ...tz, kind, expression };
      case 'rrule': return { ...tz, kind, expression: rrule };
      default: return { ...tz, kind, time };
    }
  }
  function preview() {
    if (kind === 'once') return;
    const parsed = scheduleSchema.safeParse(rule());
    if (!parsed.success || parsed.data.kind === 'once') return;
    const next = nextOccurrence({ ...parsed.data, timeZone: parsed.data.timeZone || timeZone }, new Date());
    return next && stamp(next);
  }
  const next = preview();
  async function save() {
    const parsed = scheduleSchema.safeParse(rule());
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查计划时间。');
    await submit('bots.saveAutomation', {
      ...(value && { id: value.id }), botId: bot.id, name: name.trim(), prompt: prompt.trim(), schedule: parsed.data, enabled,
      ...(groupId ? { groupId, ...(threadId && { threadId }), reuseSession: false } : {
        reuseSession: runIn === 'reuse',
        ...(runIn === 'home' || runIn === 'new' ? { runsIn: runIn }
          : runIn !== 'reuse' && { runsIn: 'chat', targetSessionId: runIn }),
        ...(runIn === 'new' && agent && { agentSetup: {
          ...(agent.startsWith('provider:') ? { providerId: agent.slice(9) } : { profileId: agent.slice(8) }), configuration,
        } }),
        ...(runIn !== 'home' && { resultsTo: reports ? 'chat' : 'none', ...(reports && { letBotReact: react }) }),
        ...(kind === 'once' && wait && { waitFor: { kind: wait.split(':')[0], id: wait.split(':')[1] } }),
      }),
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
        : kind === 'cron' || kind === 'rrule' ? null
        : <label>时间<input type="time" value={time} onChange={event => setTime(event.target.value)} required /></label>}
    </div>
    {kind === 'cron' && <label>Cron 表达式<input value={expression} onChange={event => setExpression(event.target.value)} maxLength={256} required />
      <span className={css.hint}>分钟、小时、日、月、星期，例如 0 9 * * MON-FRI。</span></label>}
    {kind === 'rrule' && <label>RRULE 表达式<input value={rrule} onChange={event => setRrule(event.target.value)} maxLength={256} required />
      <span className={css.hint}>支持 HOURLY、DAILY 和 WEEKLY。每周需用 BYDAY 指定星期。</span></label>}
    {kind !== 'once' && <label>时区<input list={zoneList} autoComplete="off" maxLength={64} value={zone}
      placeholder={'跟随宿主 · ' + timeZone} onChange={event => setZone(event.target.value)} />
      <datalist id={zoneList}>{[...new Set([timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC',
        'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles'])].map(tz => <option key={tz} value={tz} />)}</datalist>
    </label>}
    <p className={css.hint}>{kind === 'once' ? '以当前设备时间为准。' : next ? '预计下次 ' + next + '（当前设备时间）。' : '请检查表达式和时区。'}宿主在线时才会执行。</p>
    {(groups.length > 0 || groupId) && <label>结果发送到<select value={groupId} onChange={event => { setGroupId(event.target.value); setThreadId(''); }}>
      <option value="">Bot 会话</option>
      {groupId && !group && <option value={groupId} disabled>原群组不可用，请重新选择</option>}
      {groups.map(group => <option value={group.id} key={group.id}>群组 · {group.name}</option>)}
    </select></label>}
    {groupId ? <>
      {(threadId || Boolean(group?.threads?.length)) && <label>群话题<select value={threadId} onChange={event => setThreadId(event.target.value)}>
        <option value="">群主会话</option>
        {threadId && unavailable && <option disabled value={threadId}>原话题不可用，请重新选择</option>}
        {group?.threads?.map(t => <option value={t.id} key={t.id}>{t.title}</option>)}
      </select></label>}
      <p className={css.hint}>任务内容和公开回复将在所选群聊内可见。</p>
    </> : <>
      {kind === 'once' && <label>提前触发条件<select value={wait} onChange={event => setWait(event.target.value)}>
        <option value="">只按时间执行</option>
        {wait && !waitOptions.some(w => w.id === wait) && <option value={wait}>原等待对象已结束或不可用</option>}
        {waitOptions.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>{wait && <span className={css.hint}>条件满足或到达执行时间时，按先到者执行一次。</span>}</label>}
      <label>运行位置<select value={runIn} onChange={event => setRunIn(event.target.value)}>
        <option value="new">每次新建会话</option>
        <option value="home">主会话</option>
        <option value="reuse">沿用上次自动化会话</option>
        {missingChat && <option disabled value={runIn}>原会话已不可用，请重新选择</option>}
        {roomChats.map(c => <option key={c.sessionId} value={c.sessionId}>指定会话 · {c.name}</option>)}
      </select></label>
      {runIn === 'new' && <>
        <label>执行 Agent<select value={agent} onChange={event => { setAgent(event.target.value); setConfiguration({}); }}>
          <option value="">跟随 Bot</option>
          {agent && !agentChoice && <option disabled value={agent}>当前配置不可用</option>}
          {agents.map(a => <option key={a.id} value={a.id} disabled={a.disabled}>{a.label}</option>)}
        </select></label>
        {loadError && <p className={css.hint}>读取 Agent 列表失败，仍可使用 Bot 默认配置。</p>}
        {agent && <LaunchOptions runtime={runtime} agent={agentChoice} workspaceId={bot.workspaceId}
          value={configuration} onChange={setConfiguration} />}
      </>}
      {runIn !== 'home' && <>
        <label className={css.checkbox}><input type="checkbox" checked={reports} onChange={event => setReports(event.target.checked)} />向主会话投递结果</label>
        {reports && <label className={css.checkbox}><input type="checkbox" checked={react} onChange={event => setReact(event.target.checked)} />唤起 Bot 继续跟进</label>}
        <p className={css.hint}>{!reports ? '结果保留在运行会话和记录中。' : react
          ? '跟进会额外调用 Agent。主会话忙时只留摘要。' : '投递摘要，下一次对话时由 Bot 阅读。'}</p>
      </>}
    </>}
    <label className={css.checkbox}><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用自动化</label>
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}>
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button className={css.primary} disabled={busy || Boolean(unavailable) || !name.trim() || !prompt.trim()}>保存自动化</button>
    </div>
  </form>;
}

export type Editing = Automation | 'new' | null;
export function Automations({ runtime, bot, automations, jobs, editing, edit, timeZone, chats, open, groups }: {
  groups: Group[]; chats: ReadonlyMap<string, Chat>; open(chat: Chat): void;
  runtime: UiRuntime; bot: Bot; automations: Automation[]; jobs: Job[]; editing: Editing; edit(value: Editing): void; timeZone: string;
}) {
  const { run, busy, error } = useAction();
  const submit = useSubmit(runtime);
  const [confirm, setConfirm] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [started, setStarted] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [historyId, setHistoryId] = useState('');
  const targets = groups.filter(group => group.memberIds.includes(bot.id));
  const history = jobs.filter(job => job.automationId);
  const runs = history.filter(job => !historyId || job.automationId === historyId);
  const visible = automations.filter(item => {
    if (!(item.name + ' ' + item.prompt).toLowerCase().includes(query.trim().toLowerCase())) return false;
    if (filter === 'enabled') return item.enabled;
    if (filter === 'paused') return !item.enabled;
    const latest = history.find(job => job.automationId === item.id);
    return !filter || (item.lastError ? 'failed' : latest?.status ?? 'none') === filter;
  });
  if (editing) return <AutomationForm key={editing === 'new' ? 'new' : editing.id} runtime={runtime} bot={bot}
    value={editing === 'new' ? undefined : editing} timeZone={timeZone} groups={targets} chats={chats} close={() => edit(null)} />;

  return <>
    <Fold title="自动化" count={automations.length}
      action={<IconButton label="新建自动化" icon="plus" onClick={() => edit('new')} />}>
      {!automations.length && <button className={css.empty} onClick={() => edit('new')}><Icon name="plus" />添加定时任务</button>}
      {(automations.length > 1 || filter || query) && <div className={css.editor}><div className={css.fields}>
        <label>搜索自动化<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="名称或任务内容" /></label>
        <label>状态筛选<select value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="">全部</option><option value="enabled">已启用</option><option value="paused">已暂停</option>
          <option value="failed">最近失败</option><option value="completed">最近成功</option><option value="none">无近期记录</option>
        </select></label>
      </div></div>}
      {automations.length > 0 && !visible.length && <p className={css.hint}>没有匹配的自动化。</p>}
      {visible.map(item => {
        const { id, enabled, name } = item;
        const target = targets.find(group => group.id === item.groupId);
        const missingTarget = Boolean(item.groupId && !target);
        const latest = history.find(job => job.automationId === id);
        const running = history.some(job => job.automationId === id && ['pending', 'starting', 'running'].includes(job.status));
        return <article className={css.task} key={id}>
          <div className={css.line}>
            <strong title={name} className={css.title}>{name}</strong>
            <IconButton icon="run" label={'立即运行 ' + name} disabled={busy || bot.paused || running || missingTarget}
              onClick={() => void run(async () => {
                const job = await submit<Job>('bots.runAutomation', { id });
                setStarted(job.id);
              })} />
            <IconButton icon={enabled ? 'pause' : 'clock'} label={(enabled ? '暂停 ' : '启用 ') + name} disabled={busy || (!enabled && missingTarget)}
              onClick={() => void run(() => submit('bots.toggleAutomation', { id, enabled: !enabled }))} />
            <IconButton icon="edit" label={'编辑 ' + name} disabled={busy} onClick={() => { setConfirm(''); edit(item); }} />
            <IconButton icon="bin" label={'删除 ' + name} disabled={busy} onClick={() => setConfirm(id)} />
          </div>
          <p className={css.hint}>{describeSchedule(item.schedule)} · {!enabled || bot.paused ? '已暂停'
            : item.nextAt ? '下次 ' + stamp(item.nextAt) : '无后续计划'}</p>
          {target && <p className={css.hint}>群组 · {target.name}{item.threadId && ' · ' + (target.threads?.find(t => t.id === item.threadId)?.title ?? '话题已删除')}</p>}
          {!item.groupId && <p className={css.hint}>{item.runsIn === 'home' ? '主会话' : item.targetSessionId
            ? '指定会话 · ' + (chats.get(item.targetSessionId)?.name ?? '已不可用') : item.runsIn === 'new' || item.reuseSession === false
              ? '每次新建会话' : '沿用上次会话'}{item.agentSetup && ' · 独立 Agent'}{item.waitFor && ' · 事件可提前触发'}</p>}
          {missingTarget && <p className={css.error}>原群组不可用，请编辑自动化并重新选择。</p>}
          <p className={css.prompt} title={item.prompt}>{item.prompt}</p>
          {latest && <p className={css.hint}>上次 {stamp(latest.createdAt)} · {states[latest.status]}</p>}
          {item.lastError && <p className={css.error} role="status">{item.lastError}</p>}
          {confirm === id && <div className={css.actions}>
            <button disabled={busy} onClick={() => setConfirm('')}>取消</button>
            <button className={css.danger} disabled={busy}
              onClick={() => void run(() => submit('bots.deleteAutomation', { id }))}>确认删除</button>
          </div>}
        </article>;
      })}
      {automations.length > 0 && <p className={css.hint}>默认时区 {timeZone}，下次运行和记录显示当前设备时间。</p>}
      {error && <p className={css.error} role="alert">{error}</p>}
    </Fold>
    {history.length > 0 && <Fold title="运行记录" count={runs.length}>
      {(automations.length > 1 || historyId) && <div className={css.editor}>
        <label>筛选运行记录<select value={historyId} onChange={event => { setHistoryId(event.target.value); setShowAll(false); }}>
          <option value="">全部自动化</option>
          {automations.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          {historyId && !automations.some(item => item.id === historyId) && <option value={historyId}>已删除的自动化</option>}
        </select></label>
      </div>}
      {!runs.length && <p className={css.hint}>暂无近期运行记录。</p>}
      {(showAll ? runs : runs.slice(0, 8)).map(job => <button key={job.id} type="button" className={css.record}
        data-highlight={job.id === started} disabled={!chats.has(job.sessionId)} onClick={() => open(chats.get(job.sessionId)!)}>
        <span className={css.line}><span className={css.title}>{job.title}</span><small>{stamp(job.createdAt)}</small></span>
        <span className={job.status === 'failed' ? css.error : css.hint}>{states[job.status]}{!chats.has(job.sessionId) && ' · 会话不可用'}{job.error && ' · ' + job.error}</span>
      </button>)}
      {!showAll && runs.length > 8 && <button className={css.more} onClick={() => setShowAll(true)}>显示其余 {runs.length - 8} 条</button>}
    </Fold>}
  </>;
}

export function AutomationReports({ bot, jobs, chats, open }: {
  bot: Bot; jobs: Job[]; chats: ReadonlyMap<string, Chat>; open(chat: Chat): void;
}) {
  const reports = jobs.filter(j => j.resultNote && j.resultHomeId === bot.homeSessionId).slice(0, 5);
  if (!reports.length) return null;
  return <Fold title="自动化回报" count={reports.length}>
    {reports.map(j => <button key={j.id} className={css.record} disabled={!chats.has(j.sessionId)}
      onClick={() => open(chats.get(j.sessionId)!)}>
      <span className={css.title}>{j.title} · {states[j.status]} · {stamp(j.resultAt ?? j.createdAt)}</span>
      <span className={css.prompt}>{j.resultNote}</span>
      <small>{j.resultReadWith ? 'Bot 已在主会话阅读' : j.reaction === 'sent' ? '已安排跟进' : j.reaction === 'busy' ? '未能自动跟进，已保留摘要' : '下次对话时阅读'}</small>
    </button>)}
  </Fold>;
}
