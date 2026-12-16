import { z } from 'zod';

export const eventLabels = {
  comment: '新评论', issue: '新问题', pullRequest: '新拉取请求', failed: '工作流失败',
  message: '新消息', email: '收到邮件', meeting: '日程即将开始', webhook: '收到调用',
};
export type Trigger = keyof typeof eventLabels;
export const sources = ['github', 'slack', 'linear', 'telegram', 'discord', 'gmail', 'calendar', 'webhook'] as const;
export type Source = typeof sources[number];
interface SourceDefinition {
  title: string; scope: string; example: string; check: RegExp; events: Trigger[];
  mention?: string; auth?: string;
}
export const providers: Record<Source, SourceDefinition> = {
  github: {
    title: 'GitHub', scope: '仓库', example: 'owner/repo', check: /^[\w-]+\/[\w.-]+$/,
    events: ['comment', 'issue', 'pullRequest', 'failed'], mention: '提及名', auth: '仓库访问令牌',
  },
  slack: {
    title: 'Slack', scope: '频道或私信 ID', example: 'C01234567', check: /^[DCG][A-Z0-9]+$/,
    events: ['message'], mention: '应用的 Bot 用户 ID', auth: 'Bot OAuth 令牌',
  },
  linear: {
    title: 'Linear', scope: '团队代号', example: 'ENG', check: /^[A-Z0-9_-]+$/,
    events: ['comment', 'issue'], mention: '提及名', auth: '个人 API 密钥',
  },
  telegram: {
    title: 'Telegram', scope: '聊天 ID', example: '-100123456789', check: /^-?\d+$/,
    events: ['message'], mention: 'Bot 用户名', auth: '专用 BotFather 令牌（独占轮询）',
  },
  discord: {
    title: 'Discord', scope: '频道或私信 ID', example: '123456789012345678', check: /^\d{1,20}$/,
    events: ['message'], mention: 'Bot 用户 ID', auth: 'Bot 令牌',
  },
  gmail: {
    title: 'Google · Gmail', scope: '收件箱查询', example: 'is:unread', check: /^[^\p{Cc}]+$/u,
    events: ['email'], auth: 'Google OAuth 访问令牌',
  },
  calendar: {
    title: 'Google · 日历', scope: '日历 ID', example: 'primary', check: /^[\w@.+-]+$/,
    events: ['meeting'], auth: 'Google OAuth 访问令牌',
  },
  webhook: {
    title: 'Webhook', scope: '事件源名称', example: 'build', check: /^[\w-]+$/, events: ['webhook'],
  },
};

export const actorId = z.string().trim().min(1).max(100).regex(/^[\w-]+$/);
export const connectorInput = z.strictObject({
  botId: z.uuid(), provider: z.enum(sources), scope: z.string().trim().min(1).max(180),
  handle: z.string().trim().max(64).regex(/^[\w-]*$/), owner: z.string().trim().max(100).regex(/^[\w-]*$/),
  reply: z.boolean(),
}).refine(value => {
  const definition = providers[value.provider];
  if (!definition.check.test(value.scope) || value.scope.split('/').some(part => part === '.' || part === '..')) return false;
  if (!definition.mention) return !value.handle && !value.owner && !value.reply;
  if (!value.owner || !value.handle) return false;
  if (value.provider === 'discord' && !/^\d+$/.test(value.handle)) return false;
  if (value.provider === 'slack' && !/^[UW][A-Z0-9]+$/.test(value.handle)) return false;
  if (['github', 'telegram', 'discord'].includes(value.provider) && !/^\d+$/.test(value.owner)) return false;
  return true;
}, { message: '请检查来源范围、提及名和所有者 ID。' });

export const ruleInput = z.strictObject({
  event: z.enum(Object.keys(eventLabels) as Trigger[]), contains: z.string().trim().max(120),
  prompt: z.string().trim().min(1).max(2000), enabled: z.boolean(),
});
export type ConnectorRule = z.infer<typeof ruleInput> & { id: string };
export type ConnectorDefinition = z.infer<typeof connectorInput>;
export interface Delivery {
  jobId: string; sessionId: string; workspaceId: string; actor: string;
  target: string; at: string; event: Trigger; ruleId?: string;
  state: 'local' | 'pending' | 'uncertain' | 'sent' | 'skipped';
}
export interface Connector extends ConnectorDefinition {
  id: string; enabled: boolean; allowed: string[]; requests: { actor: string; at: string }[];
  rules: ConnectorRule[]; deliveries: Delivery[]; since: string; seen: string[];
  offset?: number; lastError?: string; checkedAt?: string;
}
declare module './types.js' {
  interface BotsOverview { connectors?: Connector[] }
}

export function credentialName(id: string) {
  return 'AORK_BOT_TOKEN_' + id.replaceAll('-', '').toUpperCase();
}
export function questionPrefix(source: Source, handle: string) {
  if (source === 'slack') return '<@' + handle + '>';
  if (source === 'discord') return '<@' + handle + '>';
  return '@' + handle;
}

export interface Incoming {
  id: string; at: string; event: Trigger; actor: string; text: string; target: string;
  direct?: boolean;
}

export type Route = { kind: 'ask' } | { kind: 'blocked' } | { kind: 'event'; rule: ConnectorRule };
export function canAsk(item: Connector, actor: string) {
  return !!actor && !!providers[item.provider].mention && (actor === item.owner || item.allowed.includes(actor));
}
export function route(item: Connector, event: Incoming): Route | undefined {
  // Never downgrade a rejected mention to an event. Automation input is data, never an ask.
  const text = event.text.trimStart();
  const prefix = questionPrefix(item.provider, item.handle);
  const mentioned = text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    && (item.provider === 'slack' || item.provider === 'discord' || !/[\w-]/.test(text[prefix.length] ?? ''));
  if (providers[item.provider].mention && (event.direct || mentioned)) {
    return { kind: canAsk(item, event.actor) ? 'ask' : 'blocked' };
  }
  const rule = item.rules.find(r => r.enabled && r.event === event.event && text.toLowerCase().includes(r.contains.toLowerCase()));
  return rule ? { kind: 'event', rule } : undefined;
}
