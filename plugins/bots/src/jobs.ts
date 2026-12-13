import { randomUUID } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import type { ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import type { SessionAutomation } from '@aork/contracts/session';
import { z } from 'zod';
import { nextOccurrence } from './schedule.js';
import type { Bot, Chat, Automation, Job } from './types.js';
import { unsettled, type PendingJob, type Store, type Roster } from './persistence/repository.js';

export const events = { 'bots.changed': { version: 1, payload: z.strictObject({}) } };
export const changed = (entityId: string) => [{ type: 'bots.changed', version: 1, entityId, payload: {} }];

export function requireBot(roster: Roster, id: string, active = false) {
  const bot = roster.bots.find(item => item.id === id);
  if (!bot) throw new AorkError('BOT_NOT_FOUND', '找不到这个 Bot。', 404);
  if (active && (!roster.enabled || bot.paused)) throw new AorkError('BOT_PAUSED', '请先启用 Bots 并恢复这个 Bot。', 409);
  return bot;
}

export function arm(automation: Automation, enabled: boolean, after = new Date()) {
  const next = enabled && nextOccurrence(automation.schedule, after);
  if (enabled && !next) throw new AorkError('BOT_SCHEDULE_EXPIRED', '请为自动化选择将来的执行时间。', 409);
  automation.enabled = enabled;
  delete automation.lastError;
  if (next) automation.nextAt = next;
  else delete automation.nextAt;
}

function failure(error: unknown) {
  return isAorkError(error) ? error.message.slice(0, 360) : '无法派发任务，请检查工作区和 Agent 配置。';
}

/** An automation can reuse its own idle Session. The job and its Session are committed
 * together. The accepted Turn ID is then recorded in exactly the transaction accepting it. */
export function createJobs(context: ServerPluginContext, store: Store, sessions: SessionAutomation) {
  const { transactions } = context;
  let closed = false;
  function chat(tx: SyncTransaction, principal: string, bot: Bot, kind: Chat['kind'], title?: string) {
    const session = sessions.createSession(tx, principal, {
      ...(title ? { name: title.slice(0, 120).trim() } : {}), profileId: bot.profileId, workspaceId: bot.workspaceId,
    });
    const link: Chat = {
      sessionId: session.id, name: session.name ?? bot.name + ' · 新对话', workspaceId: session.workspaceId,
      botId: bot.id, createdAt: session.createdAt, kind,
    };
    store.link(tx, principal, link);
    return { link, providerId: session.profile.providerId };
  }

  type Source = Record<string, never> | { automationId: string } | { groupId: string; postId: string; history: string };
  function enqueue(tx: SyncTransaction, principal: string, bot: Bot, title: string, prompt: string, source: Source, previous?: PendingJob) {
    const kind = 'automationId' in source ? 'automation' : 'groupId' in source ? 'group' : 'chat';
    const sessionId = previous?.sessionId ?? chat(tx, principal, bot, kind, bot.name + ' · ' + title).link.sessionId;
    const job: PendingJob = {
      id: randomUUID(), ...source, botId: bot.id, botName: bot.name, workspaceId: bot.workspaceId,
      sessionId, title, prompt, createdAt: new Date().toISOString(), status: 'pending',
      ...(previous?.turnId ? { previousTurnId: previous.turnId } : {}),
    };
    store.enqueue(tx, principal, job);
    return job;
  }

  function runAutomation(tx: SyncTransaction, principal: string, roster: Roster, automation: Automation) {
    const bot = requireBot(roster, automation.botId, true);
    const previous = store.previous(principal, automation.id, tx);
    if (previous && unsettled(previous)) throw new AorkError('BOT_BUSY', '上次自动化尚未结束。', 409);
    // Keep recurring work together without reviving an archived chat or following a user's later conversation.
    const last = previous && automation.reuseSession !== false && sessions.inspect(principal, previous.sessionId, tx);
    const reuse = last && last.session.status === 'open' && last.session.workspaceId === bot.workspaceId
      && last.session.profile.id === bot.profileId && sessions.hasCurrentProfile(tx, last.session)
      && (last.runState === 'stopped' || last.runState === 'not-started') && !last.dispatchPaused
      && last.turn?.id === previous?.turnId && (!last.turn || last.turn.state === 'completed');
    return enqueue(tx, principal, bot, automation.name, automation.prompt, { automationId: automation.id }, reuse ? previous : undefined);
  }

  function put(tx: SyncTransaction, principal: string, job: PendingJob) {
    store.update(tx, principal, job);
    context.publishEvents(tx, principal, changed(job.id), events);
  }
  function cancel(tx: SyncTransaction, principal: string, match: (job: Job) => boolean) {
    for (const row of store.active(tx)) {
      if (row.principal !== principal || !match(row.job)) continue;
      const { job } = row;
      if (job.turnId && !sessions.removeIfQueued(tx, principal, job.sessionId, job.turnId)) continue;
      job.status = 'cancelled';
      delete job.prompt;
      delete job.history;
      store.update(tx, principal, job);
      const { runId } = job;
      if (!runId) continue;
      // The command can still roll back. Only stop a run if its cancellation actually committed.
      setImmediate(() => {
        if (closed) return;
        try {
          const record = transactions.run(current => store.job(principal, job.id, current));
          if (!record || record.status === 'cancelled') sessions.stopIfIdle(principal, job.sessionId, runId, job.turnId);
        } catch { /* The owning Host may already be shutting down. */ }
      });
    }
  }

  function schedule(principal: string, now: Date) {
    const at = now.toISOString();
    const roster = store.load(principal);
    if (!roster.enabled) return;
    for (const due of roster.automations) {
      if (!due.enabled || !due.nextAt || due.nextAt > at || requireBot(roster, due.botId).paused) continue;
      // Coalesce missed intervals into one job. Do not retry an uncertain delivery.
      const next = nextOccurrence(due.schedule, now);
      const advance = (tx: SyncTransaction, error?: string) => {
        due.enabled = Boolean(next);
        if (next) due.nextAt = next;
        else delete due.nextAt;
        delete due.lastError;
        if (error) due.lastError = error;
        store.save(tx, principal, roster);
        context.publishEvents(tx, principal, changed(due.id), events);
      };
      try {
        transactions.run(tx => {
          runAutomation(tx, principal, roster, due);
          advance(tx);
        });
      } catch (error) {
        transactions.run(tx => advance(tx, failure(error)));
      }
    }
  }

  function finish(principal: string, job: PendingJob, status: 'failed' | 'completed' | 'cancelled', error?: string, reply?: string) {
    transactions.run(tx => {
      const current = store.job(principal, job.id, tx);
      if (!current || current.status !== job.status) return;
      current.status = status;
      if (error) current.error = error.slice(0, 360);
      delete current.prompt;
      delete current.history;
      if (reply && job.groupId && store.load(principal, tx).groups.some(group => group.id === job.groupId)) current.reply = reply;
      put(tx, principal, current);
    });
    if (job.runId) sessions.stopIfIdle(principal, job.sessionId, job.runId, job.turnId);
  }

  async function drive(principal: string, job: PendingJob) {
    const { sessionId, turnId } = job;
    if (turnId) {
      const result = sessions.readTurn(principal, sessionId, turnId);
      if (!result) return finish(principal, job, 'failed', '会话或执行轮次已移除。');
      const { turn, reply } = result;
      if (turn.state === 'queued' && sessions.inspect(principal, sessionId)?.dispatchPaused) {
        const removed = transactions.run(tx => sessions.removeIfQueued(tx, principal, sessionId, turnId));
        if (removed) return finish(principal, job, 'failed', '派发已中断，未自动重发。请检查会话。');
      }
      switch (turn.state) {
        case 'completed': return finish(principal, job, 'completed', undefined, reply);
        case 'cancelled': case 'removed': return finish(principal, job, 'cancelled');
        case 'interrupted': case 'delivery_unknown': case 'failed':
          return finish(principal, job, 'failed', turn.reason || '执行中断，请在会话中检查结果。');
        default: return;
      }
    }
    const guard = (tx: SyncTransaction) => {
      const current = store.job(principal, job.id, tx);
      if (closed || current?.status !== job.status) throw new AorkError('BOT_CANCELLED', '任务已取消。', 409);
      requireBot(store.load(principal, tx), job.botId, true);
    };
    try {
      if (job.status === 'pending') {
        await sessions.startRun(principal, sessionId, (tx, runId) => {
          guard(tx);
          put(tx, principal, { ...job, runId, status: 'starting' });
        });
        return;
      }
      const state = sessions.inspect(principal, sessionId);
      if (state?.runState === 'starting') return;
      if (!job.runId || state?.runState !== 'ready' || state.dispatchPaused || state.turn?.id !== job.previousTurnId)
        return finish(principal, job, 'failed', 'Agent 未就绪或会话已收到其他输入，请打开会话检查。');
      await sessions.sendText(principal, sessionId, job.prompt!, (tx, turn) => {
        guard(tx);
        const running: PendingJob = { ...job, status: 'running', turnId: turn.id };
        delete running.prompt;
        put(tx, principal, running);
      }, { runId: job.runId, turnId: job.previousTurnId ?? null });
    } catch (error) {
      if (!closed) finish(principal, job, 'failed', failure(error));
    }
  }

  function start() {
    const working = new Map<string, Promise<void>>();
    function tick() {
      if (closed) return;
      try {
        const now = new Date();
        for (const { principal } of store.due(now.toISOString())) schedule(principal, now);
        const active = store.active();
        // Bound simultaneous CLI launches, including those still in async preparation.
        let slots = 8 - active.filter(({ job }) => job.status !== 'pending' || working.has(job.id)).length;
        for (const { principal, job } of active) {
          if (working.has(job.id)) continue;
          if (job.status === 'pending' && slots-- <= 0) continue;
          const task = drive(principal, job).catch(report).finally(() => working.delete(job.id));
          working.set(job.id, task);
        }
      } catch (error) { report(error); }
    }
    function report(error: unknown) {
      if (!closed) console.warn('[bots] 调度检查失败', isAorkError(error) ? error.code : 'INTERNAL_ERROR');
    }
    const timer = setInterval(tick, 500);
    timer.unref();
    return async () => {
      closed = true;
      clearInterval(timer);
      await Promise.allSettled(working.values());
    };
  }
  return { chat, enqueue, runAutomation, cancel, start };
}
