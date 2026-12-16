import { z } from 'zod';
import type { Connector, Incoming, Trigger } from './connector-model.js';

// URLs and reply destinations are built here. No URL from an event, Agent, or client
// receives a credential. Never expose a raw transport error (Telegram URLs contain a token).
const linear = 'https://api.linear.app/graphql';
const github = 'https://api.github.com/repos/';
const slack = 'https://slack.com/api/';
const discord = 'https://discord.com/api/v10/channels/';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const marker = '<!-- aork-reply -->';
const id = z.union([z.number().int().safe(), z.string().regex(/^[\w-]{1,128}$/)]).transform(String);
const at = z.iso.datetime({ offset: true });
const instant = (ms: number) => new Date(ms).toISOString();
const params = (query: Record<string, string>) => '?' + new URLSearchParams(query);
const ghUser = z.object({ id, type: z.string().optional() });
const linearUser = z.object({ id }).nullish();
const teamKey = z.object({ key: z.string() });
const telegramUser = z.object({ id, is_bot: z.boolean(), username: z.string().optional() });
const googleHeaders = z.array(z.object({ name: z.string(), value: z.string() }));

export class ProviderFailure extends Error {}
function transport(item: Connector, token: string, signal: AbortSignal) {
  if (!token || /[\s\p{Cc}]/u.test(token)) throw new ProviderFailure('请配置有效的访问令牌。');
  const headers: Record<string, string> = { accept: 'application/json' };
  switch (item.provider) {
    case 'telegram':
      if (!/^\d+:[\w-]+$/.test(token)) throw new ProviderFailure('请检查 Telegram 令牌格式。');
      break;
    case 'linear': headers.authorization = token; break;
    case 'discord': headers.authorization = 'Bot ' + token; break;
    default: headers.authorization = 'Bearer ' + token;
  }
  return async (url: string, payload?: object): Promise<unknown> => {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), redirect: 'error',
      headers: { ...headers, ...(payload && { 'content-type': 'application/json' }) },
      ...(payload && { method: 'POST', body: JSON.stringify(payload) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderFailure('连接失败（HTTP ' + response.status + '），请核对令牌、范围和访问权限。');
    }
    const value: unknown = await response.json();
    if (typeof value !== 'object' || value === null || ('ok' in value && value.ok !== true) || 'errors' in value)
      throw new ProviderFailure('服务拒绝请求，请核对权限和来源设置。');
    return value;
  };
}

export interface PollResult { events: Incoming[]; offset?: number }
export async function pollSource(item: Connector, token: string, signal: AbortSignal, now: number): Promise<PollResult> {
  const request = transport(item, token, signal);
  const scope = item.scope;
  const since = instant(Math.max(Date.parse(item.since), now - 86_400_000, Date.parse(item.checkedAt ?? item.since) - 60_000));
  const events: Incoming[] = [];
  const wants = (event: Trigger) => item.rules.some(r => r.enabled && r.event === event);
  switch (item.provider) {
    case 'github': {
      const root = github + scope;
      const query = { since, sort: 'updated', direction: 'asc', per_page: '100' };
      const comments = z.array(z.object({
        id, user: ghUser.nullish(), body: z.string().nullable(), created_at: at, issue_url: z.string(),
      })).parse(await request(root + '/issues/comments' + params(query)));
      for (const comment of comments) {
        const target = comment.issue_url.match(/\/issues\/(\d+)$/)?.[1];
        if (!target || !comment.user || comment.user.type === 'Bot' || !comment.body || comment.body.includes(marker)) continue;
        events.push({ id: 'c' + comment.id, actor: comment.user.id, text: comment.body, event: 'comment', target, at: comment.created_at });
      }
      const issues = z.array(z.object({
        number: z.number().int(), title: z.string(), user: ghUser.nullish(), body: z.string().nullable(),
        created_at: at, pull_request: z.unknown().optional(),
      })).parse(await request(root + '/issues' + params({ ...query, state: 'all' })));
      for (const issue of issues) {
        if (!issue.user || issue.user.type === 'Bot') continue;
        events.push({ id: 'i' + issue.number, actor: issue.user.id, text: issue.title + '\n' + (issue.body ?? ''),
          event: issue.pull_request ? 'pullRequest' : 'issue', target: String(issue.number), at: issue.created_at });
      }
      if (wants('failed')) {
        const runs = z.object({ workflow_runs: z.array(z.object({
          id, updated_at: at, name: z.string().nullable(), head_sha: z.string(), run_attempt: z.number().int().optional(),
        })) }).parse(await request(root + '/actions/runs?status=failure&per_page=50'));
        for (const run of runs.workflow_runs) events.push({
          id: 'w' + run.id + '-' + (run.run_attempt ?? 1), actor: 'github-actions',
          text: (run.name ?? '') + ' ' + run.head_sha + ' · ' + scope + '/actions/runs/' + run.id,
          event: 'failed', target: '', at: run.updated_at,
        });
      }
      break;
    }
    case 'linear': {
      const team = { key: { eq: scope } };
      const createdAt = { gte: since };
      const result = await request(linear, {
        query: `query($comments: CommentFilter!, $issues: IssueFilter!) {
          comments(first: 50, filter: $comments) {
            nodes { id createdAt body user { id } issue { id team { key } } }
          }
          issues(first: 50, filter: $issues) {
            nodes { id createdAt title description creator { id } team { key } labels(first: 50) { nodes { name } } }
          }
        }`, variables: { comments: { issue: { team }, createdAt }, issues: { team, createdAt } },
      });
      const { data } = z.object({ data: z.object({
        comments: z.object({ nodes: z.array(z.object({
          id, createdAt: at, body: z.string(), user: linearUser, issue: z.object({ id, team: teamKey }).nullish(),
        })) }),
        issues: z.object({ nodes: z.array(z.object({
          id, createdAt: at, title: z.string(), description: z.string().nullish(), creator: linearUser,
          team: teamKey, labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
        })) }),
      }) }).parse(result);
      for (const row of data.comments.nodes) {
        if (row.user && row.issue?.team.key === scope && !row.body.includes(marker)) events.push({
          id: row.id, actor: row.user.id, event: 'comment', text: row.body, at: row.createdAt, target: row.issue.id,
        });
      }
      for (const issue of data.issues.nodes) {
        if (!issue.creator || issue.team.key !== scope || Date.parse(issue.createdAt) < Date.parse(since)) continue;
        // The label only addresses the Bot. The issuer is always the creator reported by
        // Linear, and route() applies the same allowlist as it would to a typed mention.
        const label = 'bot:' + item.handle.toLowerCase();
        events.push({ id: issue.id, actor: issue.creator.id, event: 'issue',
          text: issue.title + '\n' + (issue.description ?? ''), at: issue.createdAt, target: issue.id,
          direct: issue.labels.nodes.some(node => node.name.toLowerCase() === label) });
      }
      break;
    }
    case 'slack': {
      const value = await request(slack + 'conversations.history' + params({ channel: scope, oldest: String(Date.parse(since) / 1000), limit: '100' }));
      const { messages } = z.object({ messages: z.array(z.object({
        ts: z.string().regex(/^\d+\.\d+$/), thread_ts: z.string().optional(),
        user: id.optional(), bot_id: id.optional(), text: z.string().optional(), subtype: z.string().optional(),
      })) }).parse(value);
      for (const m of messages) {
        if (!m.bot_id && !m.subtype && m.user && m.text && m.user !== item.handle) events.push({
          id: m.ts, actor: m.user, at: instant(Number(m.ts) * 1000), text: m.text, event: 'message',
          target: m.thread_ts ?? m.ts, direct: scope.startsWith('D'),
        });
      }
      break;
    }
    case 'discord': {
      // Only a one-to-one DM is implicitly addressed. A group DM still needs a mention.
      const channel = z.object({ id, type: z.number().int() }).parse(await request(discord + scope));
      if (channel.id !== scope) throw new ProviderFailure('Discord 频道不匹配。');
      const value = await request(discord + scope + '/messages?limit=100');
      const messages = z.array(z.object({
        id, channel_id: id, webhook_id: id.nullish(), timestamp: at,
        author: z.object({ id, bot: z.boolean().optional() }), content: z.string(),
      })).parse(value);
      for (const m of messages) {
        if (m.channel_id !== scope || m.author.bot || m.webhook_id || m.author.id === item.handle || !m.content) continue;
        events.push({ id: m.id, actor: m.author.id, at: m.timestamp, direct: channel.type === 1,
          text: m.content.replace(/^<@!/, '<@'), event: 'message', target: m.id });
      }
      break;
    }
    case 'telegram': {
      const base = 'https://api.telegram.org/bot' + token;
      const { result: bot } = z.object({ ok: z.literal(true), result: telegramUser }).parse(await request(base + '/getMe'));
      const handle = item.handle.toLowerCase();
      if (!bot.is_bot || bot.id !== token.split(':')[0] || bot.username?.toLowerCase() !== handle)
        throw new ProviderFailure('Telegram Bot 身份不匹配，请核对用户名和令牌。');
      const result = await request(base + '/getUpdates', {
        offset: item.offset ?? 0, timeout: 0, allowed_updates: ['message'],
      });
      const page = z.object({ result: z.array(z.object({
        update_id: z.number().int(), message: z.object({
          message_id: id, date: z.number(), from: telegramUser.optional(), sender_chat: z.unknown().optional(),
          chat: z.object({ id, type: z.string(), is_forum: z.boolean().optional() }), text: z.string().optional(),
          is_topic_message: z.boolean().optional(), message_thread_id: id.optional(),
          reply_to_message: z.object({ message_id: id, chat: z.object({ id }), from: telegramUser.optional() }).optional(),
        }).optional(),
      })) }).parse(result);
      let offset = item.offset ?? 0;
      for (const { update_id, message: m } of page.result) {
        offset = Math.max(offset, update_id + 1);
        if (!m || m.chat.id !== scope || !m.from || m.from.is_bot || m.sender_chat || !m.text) continue;
        const group = m.chat.type === 'group' || m.chat.type === 'supergroup';
        if (!group && m.chat.type !== 'private') continue;
        const reply = m.reply_to_message;
        // Telegram supplies the topic root as reply_to_message on plain forum posts.
        // Unlike a real reply it must never wake a Bot that happened to create the topic.
        const root = (m.is_topic_message || m.chat.is_forum) && reply?.message_id === m.message_thread_id;
        const explicit = m.text.trimStart().match(/^@(\w+)/)?.[1]?.toLowerCase();
        const addressed = group && !root && reply?.chat.id === scope && reply.from?.is_bot === true
          && reply.from.id === bot.id && (!reply.from.username || reply.from.username.toLowerCase() === handle)
          && (!explicit || explicit === handle);
        events.push({ id: String(update_id), actor: m.from.id, text: m.text, at: instant(m.date * 1000),
          event: 'message', target: m.message_id, direct: m.chat.type === 'private' || addressed });
      }
      return { events, offset };
    }
    case 'gmail': {
      const query = 'in:inbox after:' + Math.floor(Date.parse(since) / 1000) + ' ' + scope;
      const result = z.object({ messages: z.array(z.object({ id })).optional() })
        .parse(await request(gmail + params({ q: query, maxResults: '20' })));
      for (const m of result.messages ?? []) {
        if (item.seen.includes(m.id)) continue;
        const url = gmail + '/' + m.id + '?format=metadata&metadataHeaders=From&metadataHeaders=Subject';
        const message = z.object({ internalDate: z.string(), payload: z.object({ headers: googleHeaders.optional() }) })
          .parse(await request(url));
        events.push({ id: m.id, at: instant(Number(message.internalDate)), actor: 'gmail', target: '', event: 'email',
          text: (message.payload.headers ?? []).map(h => h.name + ': ' + h.value).join('\n') });
      }
      break;
    }
    case 'calendar': {
      const url = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(scope) + '/events';
      const result = await request(url + params({ timeMin: instant(now), timeMax: instant(now + 900_000), singleEvents: 'true', maxResults: '50' }));
      const { items } = z.object({ items: z.array(z.object({
        id: z.string().max(200), summary: z.string().optional(), start: z.object({ dateTime: at.optional() }),
      })) }).parse(result);
      for (const m of items) {
        if (m.start.dateTime && Date.parse(m.start.dateTime) >= now) events.push({
          id: m.id, at: instant(now), actor: 'calendar', target: '', event: 'meeting', text: m.start.dateTime + ' ' + (m.summary ?? ''),
        });
      }
      break;
    }
  }
  return { events };
}

export async function postReply(item: Connector, token: string, target: string, text: string, signal: AbortSignal) {
  const request = transport(item, token, signal);
  const body = text.slice(0, 3900);
  switch (item.provider) {
    case 'github':
      if (!/^\d+$/.test(target)) break;
      await request(github + item.scope + '/issues/' + target + '/comments', { body: body + '\n\n' + marker });
      return;
    case 'linear': {
      const response = await request(linear, {
        query: 'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
        variables: { input: { issueId: target, body: body + '\n\n' + marker } },
      });
      z.object({ data: z.object({ commentCreate: z.object({ success: z.literal(true) }) }) }).parse(response);
      return;
    }
    case 'slack':
      await request(slack + 'chat.postMessage', { channel: item.scope, thread_ts: target, text: body, mrkdwn: false, unfurl_links: false, unfurl_media: false });
      return;
    case 'discord':
      await request(discord + item.scope + '/messages', { content: body.slice(0, 1990), allowed_mentions: { parse: [] }, message_reference: { message_id: target } });
      return;
    case 'telegram':
      await request('https://api.telegram.org/bot' + token + '/sendMessage', {
        chat_id: item.scope, text: body, reply_parameters: { message_id: Number(target) },
      });
      return;
  }
  throw new ProviderFailure('不支持该回复目标。');
}
