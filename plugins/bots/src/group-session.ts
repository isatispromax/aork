import { isDeepStrictEqual } from 'node:util';
import type { BotServices, Change } from './services.js';
import type { Group, Bot } from './types.js';
import type { PendingJob } from './persistence/repository.js';

export type GroupJobs = Pick<BotServices['jobs'], 'enqueue' | 'store' | 'enqueueInChat' | 'inspect' | 'hasCurrentProfile'>;
type Source = {
  groupId: string; threadId?: string; postId: string; history: string; automationId?: string;
  requestedBy?: { id: string; name: string };
};

/** A room and membership own their own conversation. Never adopt a private
 * turn someone entered from the session view, or a previous membership. */
export function enqueueGroup({ tx, principal, roster }: Change, jobs: GroupJobs, group: Group, member: Bot,
  title: string, prompt: string, source: Source, queue = roster.queueFollowUps): PendingJob {
  const bot = group.workspaceId ? { ...member, workspaceId: group.workspaceId } : member;
  const key = group.memberKeys?.[bot.id];
  const previous = key && jobs.store.lastGroupJob(principal, group.id, source.threadId, bot.id, key, tx);
  if (previous && previous.workspaceId === bot.workspaceId) {
    const link = jobs.store.chat(principal, previous.sessionId, tx);
    const state = jobs.inspect(principal, previous.sessionId, tx);
    const queued = queue && ['pending', 'starting', 'running'].includes(previous.status);
    const settled = previous.status === 'completed' && state?.turn?.id === previous.turnId
      && state?.turn?.state === 'completed' && state.runState !== 'starting';
    if ((queued || settled) && link?.kind === 'group' && link.botId === member.id
      && state && state.session.status === 'open' && state.session.profile.id === member.profileId
      && !state.dispatchPaused && state.runState !== 'unknown'
      && isDeepStrictEqual(link.configuration ?? {}, member.configuration ?? {})
      && jobs.hasCurrentProfile(tx, state.session)) {
      return jobs.enqueueInChat(tx, principal, bot, previous.sessionId, title, prompt, {
        ...source, ...(queued && { queueAfterId: previous.id }),
      });
    }
  }
  return jobs.enqueue(tx, principal, bot, title, prompt, source);
}
