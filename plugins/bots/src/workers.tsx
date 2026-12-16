import { useEffect, useState } from 'react';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import type { WorkspaceOverview } from '@aork/contracts/workspace';
import { WorkerCleanup } from './worker-cleanup.js';
import type { AgentsOverview } from '@aork/contracts/agent';
import { command, openBot, useSessionId } from './data.js';
import { Fold, stamp, useAction, useSubmit } from './panel-parts.js';
import { agentOptions } from './setup-form.js';
import type { Bot, BotsOverview, Chat, Job } from './types.js';
import type { WorkerProposal } from './worker-types.js';
import css from './panel.module.css';
import styles from './workers.module.css';

type Props = { runtime: UiRuntime; bot: Bot; data: BotsOverview; compact?: boolean };
const states = {
  pending: '排队中', starting: '正在启动', running: '进行中',
  completed: '已完成', failed: '执行异常', cancelled: '已停止',
};

function WorkerEditor({ runtime, bot, source, proposal, close }: {
  runtime: UiRuntime; bot: Bot; source: Chat; proposal?: WorkerProposal; close(): void;
}) {
  const submit = useSubmit(runtime);
  const { busy, run, error } = useAction();
  const [text, setText] = useState(proposal?.task ?? '');
  const [choice, setChoice] = useState('');
  const targetId = bot.homeDirectory ? bot.targetWorkspaceId : bot.workspaceId;
  const [workspaceId, setWorkspaceId] = useState(targetId ?? '');
  const [workspaces, setWorkspaces] = useState<WorkspaceOverview['workspaces']>([]);
  const [takeover, setTakeover] = useState(proposal?.action === 'takeover');
  const [confirmed, setConfirmed] = useState(false);
  const requiresConsent = takeover || workspaceId !== targetId;
  const [options, setOptions] = useState<ReturnType<typeof agentOptions>>([]);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let live = true;
    void runtime.query<WorkspaceOverview>('workspace.overview', { cache: 'reload' }).then(overview => {
      if (live) setWorkspaces(overview.workspaces.filter(w => !w.managedBy && w.id !== bot.inboxWorkspaceId && (!bot.homeDirectory || w.id !== bot.workspaceId)));
    }, () => { if (live) setOffline(true); });
    const managed = [...runtime.listExtensions(AGENT_SETTINGS_SECTIONS), ...runtime.listExtensions('aork.settings.sections@1')]
      .some(extension => extension.id === 'agent-proxy:agent-proxy');
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(overview => {
      if (live) setOptions(agentOptions(overview, managed));
    }, () => { if (live) setOffline(true); });
    return () => { live = false; };
  }, [runtime, bot.inboxWorkspaceId, bot.homeDirectory, bot.workspaceId]);

  return <form className={css.editor} aria-label="派发 Worker" onSubmit={event => {
    event.preventDefault();
    void run(async () => {
      const session = await submit<Pick<Chat, 'sessionId' | 'workspaceId'>>('bots.startWorker', {
        botId: bot.id, sourceSessionId: source.sessionId, task: text.trim(),
        ...(proposal && { sourceTurnId: proposal.turnId }),
        ...(requiresConsent && { confirmedWorkspaceId: workspaceId }),
        ...(takeover && { takeover: true }),
        ...(choice.startsWith('profile:') && { profileId: choice.slice(8) }),
        ...(choice.startsWith('provider:') && { providerId: choice.slice(9) }),
      });
      close();
      openBot(bot, session);
    });
  }}>
    <label>开发任务
      <textarea required value={text} autoFocus disabled={busy} rows={4} maxLength={4000}
        placeholder="例如，修复重连丢消息的问题并补充回归测试" onChange={event => setText(event.target.value)} />
    </label>
    <label>目标工作区
      <select value={workspaceId} disabled={busy} onChange={event => { setWorkspaceId(event.target.value); setConfirmed(false); }}>
        <option value="">选择工作区</option>
        {workspaces.map(w => <option value={w.id} key={w.id}>{w.name}{w.id === targetId ? ' · 已授权' : ''}</option>)}
      </select>
      <span className={css.hint}>{workspaces.find(w => w.id === workspaceId)?.directory}</span>
    </label>
    <label className={css.checkbox}><input type="checkbox" checked={takeover} disabled={busy} onChange={event => {
      setTakeover(event.target.checked); setConfirmed(false);
    }} />直接在现有工作区操作</label>
    {requiresConsent && <label className={css.checkbox}><input type="checkbox" checked={confirmed} required disabled={busy}
      onChange={event => setConfirmed(event.target.checked)} />
      {takeover ? '确认接管此目录，Worker 可以修改已有文件和未提交内容。' : '仅本次允许使用所选仓库，不改变自动派发范围。'}
    </label>}
    <label>执行 Agent
      <select value={choice} disabled={busy} onChange={event => setChoice(event.target.value)}>
        <option value="">沿用 Bot · {bot.providerId}</option>
        {options.filter(option => option.id !== 'profile:' + bot.profileId).map(option =>
          <option key={option.id} value={option.id} disabled={option.disabled}>{option.label}</option>)}
      </select>
    </label>
    {offline && <p className={css.hint}>暂时无法读取其他 Agent。</p>}
    <p className={css.hint}>{takeover ? '此目录不会自动清理。' : '从目标仓库当前 Git 提交创建新分支和独立工作树，不带入未提交改动。'}
      {!takeover && bot.homeDirectory && bot.workerCleanup !== false && '合入后或闲置 7 天，干净的工作树将自动清理，分支保留。'}结果会提供给「{source.name}」。</p>
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}>
      <button type="button" onClick={close} disabled={busy}>取消</button>
      <button className={css.primary} disabled={busy || bot.paused || !text.trim() || !workspaceId || (requiresConsent && !confirmed)}>{busy ? '正在创建…' : takeover ? '确认接管并派发' : '创建并派发'}</button>
    </div>
  </form>;
}

function WorkerRow({ runtime, bot, chat, source, job, released }: {
  runtime: UiRuntime; bot: Bot; chat: Chat; released: boolean; source?: Chat | undefined; job?: Job | undefined;
}) {
  const { busy, run, error } = useAction();
  const { branch, providerId, base } = chat.worker!;
  const [follow, setFollow] = useState<string>();
  const active = job && ['pending', 'starting', 'running'].includes(job.status);
  const title = job?.title.replace(/^Worker · /, '') ?? chat.name;
  return <article className={styles.row}>
    <button className={css.record} onClick={() => openBot(bot, chat)} title={'打开 ' + title}>
      <span className={styles.title}>
        <strong className={css.title}>{title}</strong>
        <small>{job ? states[job.status] : stamp(chat.createdAt)}</small>
      </span>
      <small title={branch + ' · ' + base}>{providerId} · {branch.slice(0, 20)}{base && ' · ' + base.slice(0, 7)}{released && ' · 已解除登记'}</small>
    </button>
    {job?.error && <p className={css.error}>{job.error}</p>}
    {job?.workerSummary && <p className={css.prompt} title={job.workerSummary}>{job.workerSummary}</p>}
    <div className={styles.tools}>
      {source && <button type="button" title={source.name} onClick={() => openBot(bot, source)}>返回原会话</button>}
      <button type="button" onClick={() => openBot(bot, chat)}>{released ? '查看会话' : '打开工作区'}</button>
      {!released && !active && follow === undefined && <button type="button" disabled={busy || bot.paused}
        onClick={() => setFollow('')}>继续任务</button>}
      {active && <button type="button" disabled={busy} onClick={() =>
        void run(() => command(runtime, 'bots.stopWorker', { jobId: job.id }))}>停止 Worker</button>}
    </div>
    {!released && follow !== undefined && <form className={css.editor} onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        await command(runtime, 'bots.followWorker', { botId: bot.id, sessionId: chat.sessionId, task: follow });
        setFollow(undefined);
      });
    }}>
      <label>继续任务<textarea required rows={3} maxLength={4000} value={follow} onChange={event => setFollow(event.target.value)} /></label>
      <div className={css.actions}>
        <button type="button" disabled={busy} onClick={() => setFollow(undefined)}>取消</button>
        <button className={css.primary} disabled={busy || !follow.trim() || !!active}>发送给此 Worker</button>
      </div>
    </form>}
    {error && <p role="alert" className={css.error}>{error}</p>}
  </article>;
}

function WorkerStart({ runtime, bot, source }: { runtime: UiRuntime; bot: Bot; source: Chat }) {
  const [proposal, setProposal] = useState<WorkerProposal>();
  const [draft, setDraft] = useState<WorkerProposal | 'new'>();
  useEffect(() => {
    let live = true;
    const stop = runtime.observeSnapshot<{ proposal?: WorkerProposal }>('bots.workerProposal', {
      botId: bot.id, sourceSessionId: source.sessionId,
    }, {
      next: result => { if (live) setProposal(result.proposal); },
      error: () => { if (live) setProposal(undefined); },
    }, { eventTypes: ['sessions.turnChanged', 'bots.changed'] });
    return () => { live = false; void stop(); };
  }, [runtime, bot.id, source.sessionId]);
  if (draft) return <WorkerEditor runtime={runtime} bot={bot} source={source}
    {...(draft !== 'new' && { proposal: draft })} close={() => setDraft(undefined)} />;
  return <>
    {proposal?.error && <p role="alert" className={css.error}>{proposal.error}</p>}
    {proposal && proposal.action !== 'followUp' && <button type="button" className={css.record} data-highlight="true" disabled={bot.paused}
      onClick={() => setDraft(proposal)}><strong>检查 Bot 的派发建议</strong><small>{proposal.task}</small></button>}
    <button type="button" className={css.empty} disabled={bot.paused} onClick={() => setDraft('new')}>＋ 派发到独立工作区</button>
  </>;
}

export function Workers({ runtime, bot, data, compact }: Props) {
  const selected = useSessionId();
  const preference = useAction();
  const history = data.workerHistory?.[bot.id] ?? [];
  const [all, setAll] = useState(false);
  const chats = data.chats.filter(chat => chat.botId === bot.id);
  const workers = chats.filter(chat => chat.worker);
  const source = chats.find(chat => chat.sessionId === selected && !chat.external && ['chat', 'home'].includes(chat.kind) && chat.workspaceId === bot.workspaceId
    && !data.jobs.some(job => job.sessionId === chat.sessionId && (job.connectorId || job.peer)))
    ?? chats.find(chat => chat.sessionId === bot.homeSessionId);
  const jobs = new Map(data.jobs.filter(job => job.workerId).reverse().map(job => [job.workerId, job]));
  const limit = compact ? 3 : 10;
  return <Fold title="Worker" count={workers.length}>
    {bot.homeDirectory && bot.targetWorkspaceId && <label className={css.checkbox}>
      <input type="checkbox" checked={bot.workerDelegation !== false} disabled={preference.busy}
        onChange={event => void preference.run(() => command(runtime, 'bots.setWorkerDelegation',
          { id: bot.id, enabled: event.target.checked }))} />允许自动派发到已授权仓库并回报
    </label>}
    {preference.error && <p className={css.error} role="alert">{preference.error}</p>}
    {source ? <WorkerStart key={source.sessionId} runtime={runtime} bot={bot} source={source} />
      : <p className={css.hint}>请先打开一个 Bot 会话，再派发到独立工作区。</p>}
    {(all ? workers : workers.slice(0, limit)).map(chat =>
      <WorkerRow key={chat.sessionId} runtime={runtime} bot={bot} chat={chat} released={!!chat.worker?.released}
        source={chats.find(c => c.sessionId === chat.worker!.sourceSessionId)} job={jobs.get(chat.worker!.id)} />)}
    {!all && workers.length > limit && <button type="button" className={css.more} onClick={() => setAll(true)}>
      显示其余 {workers.length - limit} 个 Worker
    </button>}
    {bot.homeDirectory && <WorkerCleanup key={bot.id} bot={bot} runtime={runtime} records={history} />}
  </Fold>;
}
