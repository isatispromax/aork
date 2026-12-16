import { isAorkError, AorkError } from '@aork/sdk';
import type { SyncTransaction } from '@aork/sdk/server';
import type { LocalRunner } from '@aork/contracts/runner';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { z } from 'zod';
import { changed, events, requireBot } from './jobs.js';
import { isOpen } from './items-types.js';
import { unsettled } from './persistence/repository.js';
import type { BotServices } from './services.js';
import type { CleanupPreview, CleanupRecord } from './worker-types.js';
import { inspectWorkerTree, removeWorkerTree } from './worker-git.js';

const selection = z.strictObject({ id: z.uuid() });
const keep = (why: string): never => { throw new AorkError('BOT_WORKER_KEEP', why, 409); };
const message = (error: unknown) => isAorkError(error) ? error.message.slice(0, 180) : '检查失败，请手动核对工作树。';

export function registerWorkerCleanup({ context, store, sessions, api, change }: BotServices,
  workspaces: WorkspaceService, runner: LocalRunner) {
  let stopped = false;
  const cleaning = new Set<string>();

  change('setWorkerCleanup', selection.extend({ enabled: z.boolean() }), ({ id, enabled }, { roster }) => {
    const bot = requireBot(roster, id);
    if (!bot.homeDirectory) return keep('原有 Bot 的工作树不参与清理。');
    bot.workerCleanup = enabled;
  });

  function candidates(principal: string, id: string) {
    return context.transactions.run(tx => {
      const roster = store.load(principal, tx);
      requireBot(roster, id);
      return store.botLinks(principal, id, tx).filter(chat => chat.worker?.managed && !chat.worker.released &&
        !roster.workerHistory?.[id]?.some(record => record.sessionId === chat.sessionId) &&
        workspaces.getWorkspace(chat.workspaceId, tx));
    });
  }

  function check(tx: SyncTransaction, principal: string, id: string, sessionId: string, automatic: boolean) {
    const roster = store.load(principal, tx);
    const bot = requireBot(roster, id, true);
    const chat = store.chat(principal, sessionId, tx);
    const worker = chat?.worker;
    if (!chat || chat.botId !== id || !worker?.managed || worker.takeover || !bot.homeDirectory || !workspaces.releaseManaged)
      return keep('仅清理本 Bot 创建并登记的独立工作树。');
    if (worker.userActivity || worker.released || bot.homeError) return keep('用户已直接操作过此工作区，或主目录状态异常。');
    if (automatic && bot.workerCleanup === false) return keep('自动清理已关闭。');
    for (const owner of store.principals()) {
      const state = owner.principal === principal ? roster : store.load(owner.principal, tx);
      if (state.bots.some(b => b.workspaceId === chat.workspaceId || b.targetWorkspaceId === chat.workspaceId ||
          b.inboxWorkspaceId === chat.workspaceId || b.skillWorkspaceIds?.includes(chat.workspaceId)))
        return keep('其他工作仍使用此目录。');
    }
    if (roster.items?.some(item => isOpen(item) && (item.workerSessions?.includes(sessionId) ||
        item.links.some(link => link.workspaceId === chat.workspaceId)))) return keep('仍有关联的未关闭事项。');
    const job = store.sessionJob(principal, sessionId, tx);
    const current = api.inspect(principal, sessionId, tx);
    if (!current || !job?.workerSettledAt || job.workerId !== worker.id || job.status !== 'completed' ||
        !job.turnId || current.turn?.id !== job.turnId || current.turn.state !== 'completed' || current.dispatchPaused ||
        !['stopped', 'not-started'].includes(current.runState) || current.session.pinned ||
        store.active(tx).some(row => row.job.workspaceId === chat.workspaceId && unsettled(row.job)))
      return keep('尚未成功结束、已置顶或有后续操作。');
    if (!sessions.isOnlySessionInWorkspace?.(tx, chat.workspaceId, sessionId)) return keep('还有其他会话使用此工作区。');
    const workspace = workspaces.requireWorkspace(chat.workspaceId, tx);
    if (workspace.directory !== current.session.workspace.directory) return keep('工作区路径已变更。');
    const source = workspaces.requireWorkspace(worker.managed.targetId, tx);
    return { worker, identity: workspace.directoryIdentity, workspaceId: workspace.id, jobId: job.id, source: source.directory, directory: workspace.directory,
      lastActivity: Math.max(Date.parse(job.workerSettledAt), Date.parse(current.session.updatedAt ?? current.session.createdAt)) };
  }

  async function inspect(principal: string, id: string, sessionId: string, automatic: boolean) {
    const tree = context.transactions.run(tx => check(tx, principal, id, sessionId, automatic));
    if ((await workspaces.inspectDirectory(tree.workspaceId)).status !== 'available' ||
        (await workspaces.inspectDirectory(tree.worker.managed!.targetId)).status !== 'available') return keep('工作区路径或身份已变化。');
    const status = await workspaces.withWritePermission(tree.workspaceId, () => inspectWorkerTree(runner, context.owner, tree));
    return { tree, status };
  }

  // Commit revocation before Git touches the checkout. A crash or uncertain removal is visible in history and is never replayed.
  async function clean(principal: string, id: string, sessionId: string, automatic: boolean) {
    if (cleaning.has(sessionId)) return keep('正在检查这个工作树。');
    cleaning.add(sessionId);
    try {
      const { tree, status } = await inspect(principal, id, sessionId, automatic);
      if (!status.eligible || stopped) return keep(status.reason);
      const record: CleanupRecord = { sessionId, directory: tree.directory, branch: tree.worker.branch,
        at: new Date().toISOString(), state: 'released', reason: status.reason };
      context.transactions.run(tx => {
        const latest = check(tx, principal, id, sessionId, automatic);
        if (latest.jobId !== tree.jobId || latest.lastActivity !== tree.lastActivity ||
            latest.directory !== tree.directory || latest.source !== tree.source) return keep('工作区在检查后已变化。');
        const roster = store.load(principal, tx);
        const history = roster.workerHistory ??= {};
        history[id] = [record, ...(history[id] ?? [])].slice(0, 30);
        const chat = store.chat(principal, sessionId, tx)!;
        chat.worker!.released = true;
        store.updateLink(tx, principal, chat);
        workspaces.releaseManaged!(tx, principal, latest.workspaceId);
        store.save(tx, principal, roster);
        context.publishEvents(tx, principal, changed(id), events);
      });
      try {
        await removeWorkerTree(runner, context.owner, tree);
        record.state = 'removed';
      } catch (error) {
        record.state = 'failed';
        record.reason = message(error);
      }
      context.transactions.run(tx => {
        const roster = store.load(principal, tx);
        const row = roster.workerHistory?.[id]?.find(item => item.sessionId === sessionId);
        if (!row) return;
        Object.assign(row, record);
        store.save(tx, principal, roster);
        context.publishEvents(tx, principal, changed(id), events);
      });
      return record;
    } finally { cleaning.delete(sessionId); }
  }

  context.command('bots.previewWorkerCleanup', { access: 'authenticated', async execute(input, { identity }) {
    const { id } = selection.parse(input);
    const rows: CleanupPreview[] = [];
    for (const chat of candidates(identity!, id)) {
      if (stopped) break;
      const base = { branch: chat.worker!.branch, sessionId: chat.sessionId };
      try {
        const { status } = await inspect(identity!, id, chat.sessionId, false);
        rows.push({ ...base, ...status });
      } catch (error) { rows.push({ ...base, eligible: false, reason: message(error) }); }
    }
    return rows;
  } });
  context.command('bots.cleanWorker', { access: 'authenticated', async execute(input, { identity }) {
    const { id, sessionId } = selection.extend({ sessionId: z.uuid() }).parse(input);
    return clean(identity!, id, sessionId, false);
  } });

  async function sweep() {
    for (const { principal } of store.principals()) {
      const roster = store.load(principal);
      if (!roster.enabled) continue;
      for (const bot of roster.bots) {
        if (stopped) return;
        if (!bot.homeDirectory || bot.workerCleanup === false || bot.paused) continue;
        for (const chat of candidates(principal, bot.id)) {
          if (stopped) return;
          try { await clean(principal, bot.id, chat.sessionId, true); }
          catch { /* An ineligible or unverified checkout stays in place. */ }
        }
      }
    }
  }

  context.effect(() => {
    let running: Promise<void> | undefined;
    function tick() {
      if (running || stopped) return;
      running = sweep().catch(() => console.warn('[bots] 检查工作树时发生错误。')).finally(() => { running = undefined; });
    }
    const timer = setInterval(tick, 6 * 3600000);
    const initial = setTimeout(tick, 5 * 60000);
    timer.unref();
    initial.unref();
    return async () => { stopped = true; clearInterval(timer); clearTimeout(initial); await running; };
  });
}
