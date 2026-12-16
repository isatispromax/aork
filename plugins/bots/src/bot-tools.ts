import { randomUUID } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import { TOOLS_SERVICE, type ToolContext, type ToolsService, type ToolRef } from '@aork/contracts/tools';
import { z } from 'zod';
import { botTools } from './bot-tool-refs.js';
import { applyBotItemAction, botItemAction } from './items-server.js';
import { cleanBotText } from './import-text.js';
import { changed, events, requireBot } from './jobs.js';
import { scheduleSchema } from './schedule.js';
import { memoryRequest } from './upkeep-server.js';
import { recordMemoryChange } from './upkeep-server.js';
import { forgetTidyHistory } from './upkeep.js';
import type { BotServices, Change } from './services.js';
import type { Bot } from './types.js';

export interface PurposeProposal {
  id: string;
  sessionId: string;
  turnId: string;
  createdAt: string;
  text: string;
}

declare module './types.js' {
  interface BotsOverview { purposes?: Record<string, PurposeProposal> }
}

const proposal = z.strictObject({
  kind: z.enum(['memory', 'automation', 'purpose']),
  text: z.string().trim().min(1).max(4000),
  name: z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]+$/u).optional(),
  cron: z.string().trim().max(256).optional(),
  timeZone: z.string().trim().min(1).max(64).optional(),
  schedule: scheduleSchema.optional(),
  runsIn: z.enum(['new', 'home', 'here']).optional(),
  resultsTo: z.enum(['chat', 'none']).optional(),
  letBotReact: z.boolean().optional(),
  waitForItemNumber: z.int().positive().optional(),
});

function proposedSchedule({ cron, schedule, timeZone }: z.infer<typeof proposal>) {
  if ((cron === undefined) === (schedule === undefined)) return;
  if (schedule?.kind === 'once') return !timeZone && Date.parse(schedule.at) > Date.now() ? schedule : undefined;
  if (schedule?.timeZone && timeZone && schedule.timeZone !== timeZone) return;
  return scheduleSchema.safeParse({
    ...(schedule ?? { kind: 'cron', expression: cron }), ...(timeZone && { timeZone }),
  }).data;
}

const reviewPurpose = z.discriminatedUnion('accept', [
  z.strictObject({ botId: z.uuid(), id: z.uuid(), accept: z.literal(false) }),
  z.strictObject({ botId: z.uuid(), id: z.uuid(), accept: z.literal(true),
    expectedUpdatedAt: z.iso.datetime(), text: z.string().trim().min(1).max(4000) }),
]);

/** A tool receives its authority from the captured grant, never from model-supplied IDs.
 * In particular, manually selecting these tools in a non-Bot Session grants nothing. */
export function registerBotTools({ context, store, change, api, sessions }: BotServices) {
  const tools = context.service<ToolsService>(TOOLS_SERVICE);
  function register<T>(ref: ToolRef, title: string, description: string, schema: z.ZodType<T>,
    handle: (state: Change, bot: Bot, sessionId: string, input: T, call: ToolContext) => unknown) {
    context.effect(() => tools.registerTool({
      ...ref, title, description, arguments: schema, inputSchema: z.toJSONSchema(schema),
      access: 'write', writerCoverage: 'invocation',
    }, (input, call) => {
      try {
        const value = context.transactions.run(tx => {
          const { sessionId } = call;
          const principal = sessionId && store.chatOwner(sessionId, tx);
          const link = principal && sessionId ? store.chat(principal, sessionId, tx) : undefined;
          if (!principal || !sessionId || !link?.toolsEnabled || link.external || !call.turnId || call.signal.aborted)
            throw new AorkError('BOT_TOOL_UNAVAILABLE', '当前会话无权使用 Bot 工具。', 403);
          const roster = store.load(principal, tx);
          const bot = requireBot(roster, link.botId, true);
          if (!bot.toolsEnabled || bot.workspaceId !== link.workspaceId)
            throw new AorkError('BOT_TOOL_DISABLED', '此 Bot 未启用工具或工作区已更改。', 409);
          const value = handle({ tx, principal, roster }, bot, sessionId, input, call);
          store.save(tx, principal, roster);
          context.publishEvents(tx, principal, changed(bot.id), events);
          return value;
        });
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch (reason) {
        return { isError: true, content: [{ type: 'text', text: isAorkError(reason) ? reason.message : '操作未完成，请检查参数并重新读取 Bot 状态。' }] };
      }
    }));
  }
  register(botTools[0]!, 'Bot 事项', 'Manage only this Bot’s work items. list or show first. Create requires title. Edit or comment with number and version. Use needs_you + questions for decisions. No execution or permission approvals.',
    botItemAction, (state, bot, sessionId, input) => applyBotItemAction(state, bot.id, sessionId, input, store));
  register(botTools[1]!, 'Bot 职责、记忆与自动化建议',
    'Propose memory or an initial purpose for owner review. Purpose is only for an empty role described by the owner in main chat. Exclude secrets. For a PAUSED automation give name, text, five-field cron or schedule. Use IANA timeZone for repeats or a future UTC time for once. runsIn: new, home or here. Chat results allow letBotReact. A one-time waitForItemNumber may start early on closure. Only owners apply suggestions or enable schedules.',
    proposal, ({ roster, principal, tx }, bot, sessionId, input, call) => {
      if (input.kind !== 'automation' && (input.schedule || input.cron !== undefined || input.timeZone
        || input.runsIn || input.resultsTo || input.letBotReact !== undefined || input.waitForItemNumber))
        throw new AorkError('BOT_SCHEDULE_INVALID', '仅自动化建议可以指定执行时间。');
      if (input.kind === 'purpose') {
        if (bot.purpose || bot.homeSessionId !== sessionId || store.chat(principal, sessionId, tx)?.kind !== 'home')
          throw new AorkError('BOT_PURPOSE_SCOPE', '仅可在尚未设置职责的 Bot 主会话中提出职责建议。', 409);
        const source = api.readTurn(principal, sessionId, call.turnId!, tx)?.turn;
        if (!source || source.inherited || source.runId !== call.run.runId || source.generation !== call.run.generation
          || (source.state !== 'dispatching' && source.state !== 'running'))
          throw new AorkError('BOT_PURPOSE_SOURCE', '请在当前主会话的对话中提交职责建议。', 409);
        const clean = cleanBotText(input.text);
        if (clean.omitted || clean.text !== input.text)
          throw new AorkError('BOT_PURPOSE_INVALID', '请移除职责建议里的敏感信息或隐藏字符。');
        const purposes = roster.purposes ??= {};
        const existing = purposes[bot.id];
        if (existing && existing.text !== input.text)
          throw new AorkError('BOT_PURPOSE_PENDING', '已有一条职责建议等待用户审核。', 409);
        purposes[bot.id] ??= { id: randomUUID(), sessionId, turnId: source.id, createdAt: source.createdAt, text: input.text };
        return { status: 'pending_review' };
      }
      if (input.kind === 'memory') {
        const text = memoryRequest('记住：' + input.text);
        if (!text) throw new AorkError('BOT_NOTE_INVALID', '请提交不含敏感信息的单行笔记，最多 480 字。', 400);
        const notes = roster.notes ??= [];
        if (notes.some(note => note.botId === bot.id && note.text === text)) return { status: 'pending_review' };
        if (notes.filter(note => note.botId === bot.id).length >= 10)
          throw new AorkError('BOT_NOTE_LIMIT', '待审核记忆已满。', 409);
        notes.push({ id: randomUUID(), botId: bot.id, sessionId, text });
        return { status: 'pending_review' };
      }
      const schedule = proposedSchedule(input);
      if (!input.name || !schedule) throw new AorkError('BOT_SCHEDULE_INVALID', '请填写名称，并提供有效的 cron 或 schedule。一次性计划须指定将来的 UTC 时间。');
      const old = roster.automations.find(item => item.botId === bot.id && item.name === input.name);
      if (old) throw new AorkError('BOT_AUTOMATION_EXISTS', '已有同名自动化，请由用户在自动化页修改。', 409);
      const here = input.runsIn === 'here';
      if (here && !['home', 'chat'].includes(store.chat(principal, sessionId, tx)?.kind ?? ''))
        throw new AorkError('BOT_AUTOMATION_TARGET', '只能指定当前独立会话或主会话。', 409);
      const runsIn = here ? (sessionId === bot.homeSessionId ? 'home' : 'chat') : input.runsIn;
      if (input.letBotReact && (input.resultsTo !== 'chat' || runsIn === 'home'))
        throw new AorkError('BOT_AUTOMATION_TARGET', '仅可在发送结果到主会话时唤起 Bot。', 409);
      const wait = input.waitForItemNumber && roster.items?.find(i => i.number === input.waitForItemNumber
        && i.botId === bot.id && i.assignee === bot.id);
      if (input.waitForItemNumber && (!wait || schedule.kind !== 'once' || ['done', 'canceled'].includes(wait.status)))
        throw new AorkError('BOT_AUTOMATION_TARGET', '请指定自己负责的未关闭事项和单次截止时间。', 409);
      const id = randomUUID();
      roster.automations.unshift({ id, botId: bot.id, name: input.name, prompt: input.text, schedule, enabled: false,
        ...(runsIn && runsIn !== 'here' && { runsIn }), ...(runsIn === 'chat' && { targetSessionId: sessionId }),
        ...(input.resultsTo && { resultsTo: input.resultsTo }),
        ...(input.letBotReact !== undefined && { letBotReact: input.letBotReact }),
        ...(wait && { waitFor: { kind: 'item', id: wait.id } }),
      });
      return { id, status: 'paused' };
    });
  change('reviewPurpose', reviewPurpose, (input, { roster, principal, tx }) => {
    const pending = roster.purposes?.[input.botId];
    if (!pending || pending.id !== input.id)
      throw new AorkError('BOT_PURPOSE_MISSING', '这条职责建议已失效或已处理。', 409);
    if (input.accept) {
      const bot = requireBot(roster, input.botId, true);
      const link = store.chat(principal, pending.sessionId, tx);
      const source = api.readTurn(principal, pending.sessionId, pending.turnId, tx)?.turn;
      if (bot.purpose || bot.updatedAt !== input.expectedUpdatedAt || !bot.toolsEnabled || bot.homeSessionId !== pending.sessionId
        || !link?.toolsEnabled || link.kind !== 'home' || link.botId !== bot.id || link.workspaceId !== bot.workspaceId
        || sessions.getSession(pending.sessionId, tx)?.status !== 'open' || !source || source.inherited || source.state === 'removed')
        throw new AorkError('BOT_PURPOSE_CHANGED', 'Bot 或来源会话已变化，请重新检查职责建议。', 409);
      bot.purpose = input.text;
      bot.updatedAt = new Date().toISOString();
    }
    delete roster.purposes![input.botId];
  });
  change('reviewNote', z.strictObject({ id: z.uuid(), accept: z.boolean() }), ({ id, accept }, { roster }) => {
    const note = roster.notes?.find(item => item.id === id);
    if (!note) throw new AorkError('BOT_NOTE_MISSING', '这条笔记已处理。', 409);
    if (accept) {
      const bot = requireBot(roster, note.botId);
      const memory = [bot.memory, note.text].filter(Boolean).join('\n');
      if (memory.length > 8000) throw new AorkError('BOT_MEMORY_FULL', '请先精简已有记忆。', 409);
      const before = bot.memory;
      forgetTidyHistory(roster, bot.id);
      Object.assign(bot, { memory, updatedAt: new Date().toISOString() });
      recordMemoryChange(roster, bot, before, '审核');
    }
    roster.notes = roster.notes!.filter(item => item.id !== id);
  });
}
