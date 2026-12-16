import { createHash, randomUUID } from 'node:crypto';
import { AorkError, isAorkError } from '@aork/sdk';
import type { ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import type { SessionAutomation } from '@aork/contracts/session';
import { z } from 'zod';
import { changed, events, requireBot } from './jobs.js';
import { cleanBotText } from './import-text.js';
import { analyze, startAnalysis } from './upkeep-agent.js';
import type { MemoryHistory } from './upkeep.js';
import type { BotServices, Change } from './services.js';
import type { Roster, Store } from './persistence/repository.js';
import type { Bot } from './types.js';
import { nextLook, nextTidy, suggest, upkeepDue, upkeepFor, upkeepSettingsSchema, type UpkeepState } from './upkeep.js';

const target = z.strictObject({ id: z.uuid() });
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const isLimit = (error: unknown) => isAorkError(error) && error.code === 'BOTS_LIMIT';
const fullUntil = new WeakMap<Store, Map<string, number>>();

/** Only the owner's explicit, single-line requests are eligible. Never learn from
 * another Bot, an automation or connector, an Agent reply or a tool result. */
export function memoryRequest(input?: string) {
  const line = /^(?:请?记住|remember)[ \t]*[:：][ \t]*([^\r\n]{1,480})$/i.exec(input?.trim() ?? '')?.[1]?.trim();
  if (!line || /[\p{Cc}\p{Cf}]|密码|口令|令牌|密钥|token|secret|password|credential|api[ _-]?key/iu.test(line)) return;
  const clean = cleanBotText(line);
  return !clean.omitted && clean.text === line ? line : undefined;
}

export function mergeMemory(memory: string, notes: string[]) {
  // Respect Markdown structure and indentation. Merge repeated adjacent plain
  // notes only, leaving code blocks, lists, headings and tables intact.
  let merged = 0, learned = 0, skipped = 0;
  let fence = '';
  const lines: string[] = [];
  for (const line of memory.split('\n')) {
    if (fence) {
      if (line.trim().startsWith(fence)) fence = '';
    } else {
      const open = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (open) fence = open;
      else if (/^[\p{L}\p{N}]/u.test(line) && !line.includes('|') && line === lines.at(-1)) {
        merged++;
        continue;
      }
    }
    lines.push(line);
  }
  let text = lines.join('\n');
  const existing = new Set(lines.map(line => line.trim()));
  for (const note of notes) {
    if (existing.has(note)) { merged++; continue; }
    const candidate = text + (text && !text.endsWith('\n') ? '\n' : '') + note;
    if (candidate.length > 8000 || fence) { skipped++; continue; }
    existing.add(note);
    text = candidate;
    learned++;
  }
  return { text, merged, learned, skipped };
}

export function recordMemoryChange(roster: Roster, bot: Bot, before: string, reason: MemoryHistory['reason'], sources?: string[]) {
  if (before === bot.memory || before.length > 8000 || cleanBotText(before).omitted) return;
  const task = upkeepFor(roster, bot);
  const item: MemoryHistory = { id: randomUUID(), at: new Date().toISOString(), before, digest: digest(bot.memory), reason,
    ...(sources?.length && { sources: [...new Set(sources)] }) };
  task.history = [item, ...(task.history ?? [])].slice(0, 5);
}

function look(store: Store, change: Change, bot: Bot, task: UpkeepState, now: Date) {
  const { roster, principal, tx } = change;
  const jobs = store.recent(principal, tx);
  const rows = suggest(roster, jobs, bot.id, task, now.getTime());
  task.suggestions = rows.map(entry => entry.id);
  delete task.reasons;
  task.lookedAt = now.toISOString();
  if (task.settings.look) task.nextLook = nextLook(task.settings, now);
  analyze(store, change, bot, task, { mode: 'check', rows });
}

function ownerInput(store: Store, api: SessionAutomation, principal: string, tx: SyncTransaction, botId: string, sessionId: string, turnId: string) {
  const link = store.chat(principal, sessionId, tx);
  if (!link || link.external || link.botId !== botId || (link.kind !== 'home' && link.kind !== 'chat')
    || store.isJobTurn(principal, sessionId, turnId, tx)) return;
  const turn = api.readTurn(principal, sessionId, turnId, tx, { includePartial: false, includeInput: true });
  if (turn?.turn.state === 'completed' && !turn.turn.inherited) return turn.input;
}

function working(store: Store, api: SessionAutomation, { principal, tx }: Change, bot: Bot) {
  if (store.active(tx).some(row => row.principal === principal && row.job.botId === bot.id)) return true;
  const sessions = new Set([bot.homeSessionId]);
  for (const link of store.chats(principal, tx)) if (link.botId === bot.id) sessions.add(link.sessionId);
  for (const id of sessions) {
    const current = api.inspect(principal, id, tx);
    if (current?.runState === 'starting' || current?.runState === 'stopping' ||
      (current?.turn && ['accepted', 'queued', 'dispatching', 'running', 'cancelling'].includes(current.turn.state))) return true;
  }
  return false;
}

function tidy(store: Store, api: SessionAutomation, change: Change, bot: Bot, task: UpkeepState, now: Date) {
  const rows = [...(task.recentInputs ?? []), ...(task.pending ?? [])].slice(-20).flatMap(ref => {
    const text = ownerInput(store, api, change.principal, change.tx, bot.id, ref.sessionId, ref.turnId);
    if (!text || text.length > 1500 || cleanBotText(text).omitted || /密码|密钥|令牌|口令|password|token|secret|credential/i.test(text)) return [];
    return [{ ...ref, text }];
  });
  const notes = (task.pending ?? []).flatMap(ref => {
    const note = memoryRequest(ownerInput(store, api, change.principal, change.tx, bot.id, ref.sessionId, ref.turnId));
    return note ? [note] : [];
  });
  // Never duplicate oversized or sensitive disk contents into the history table.
  const { text, ...summary } = bot.memory.length > 8000 || cleanBotText(bot.memory).omitted
    ? { text: bot.memory, merged: 0, learned: 0, skipped: notes.length }
    : mergeMemory(bot.memory, notes);
  const at = now.toISOString();
  if (text !== bot.memory) {
    task.undo = { id: randomUUID(), at, before: bot.memory, digest: digest(text) };
    bot.memory = text;
    bot.updatedAt = at;
    recordMemoryChange(change.roster, bot, task.undo.before, '整理', task.pending?.map(item => item.sessionId));
  }
  task.lastTidy = { at, ...summary };
  analyze(store, change, bot, task, { mode: 'organize', rows });
  delete task.recentInputs;
  delete task.newChat;
  delete task.pending;
  delete task.nextTidy;
}

/** Runs synchronously within the existing per-owner scheduler. A sleep gap is
 * coalesced, and busy Bots defer memory work without delaying their automations. */
export function runDueUpkeep(context: ServerPluginContext, store: Store, api: SessionAutomation,
  principal: string, roster: Roster, now: Date) {
  const at = now.toISOString();
  if ((fullUntil.get(store)?.get(principal) ?? 0) > now.getTime()) return;
  if (!upkeepDue(roster).some(due => due <= at)) return;
  const copy = structuredClone(roster);
  try {
    context.transactions.run(tx => {
      const change = { principal, tx, roster: copy };
      for (const bot of copy.bots) {
        if (bot.paused) continue;
        const task = upkeepFor(copy, bot);
        if (task.settings.look && task.nextLook && task.nextLook <= at) look(store, change, bot, task, now);
        if (task.settings.tidy !== 'off' && task.newChat && task.nextTidy && task.nextTidy <= at) {
          if (bot.homeError || working(store, api, change, bot)) task.nextTidy = new Date(now.getTime() + 300_000).toISOString();
          else tidy(store, api, change, bot, task, now);
        }
      }
      store.save(tx, principal, copy);
      context.publishEvents(tx, principal, changed('upkeep'), events);
    });
    // The following automation save must include this committed version.
    Object.assign(roster, copy);
    fullUntil.get(store)?.delete(principal);
  } catch (error) {
    if (!isLimit(error)) throw error;
    // Keep the original memory if an undo snapshot would exceed the owner's
    // budget. Avoid repeating a full copy and transaction every scheduler tick.
    const retries = fullUntil.get(store) ?? new Map<string, number>();
    retries.set(principal, now.getTime() + 300_000);
    fullUntil.set(store, retries);
  }
}

export function registerUpkeep({ context, sessions, store, change, api }: BotServices) {
  const activated = Date.now();
  startAnalysis(context, store);
  context.consumeFacts(sessions.replyFacts, {
    id: 'upkeepChats', events,
    apply({ payload: { principal, sessionId, turnId } }, tx) {
      const ignored = { principal, events: [] };
      const chat = store.chat(principal, sessionId, tx);
      if (!chat || chat.external || (chat.kind !== 'home' && chat.kind !== 'chat') || store.isJobTurn(principal, sessionId, turnId, tx)) return ignored;
      const roster = store.load(principal, tx);
      const bot = roster.bots.find(b => b.id === chat.botId);
      if (!roster.enabled || !bot || bot.paused) return ignored;
      const task = upkeepFor(roster, bot);
      if (task.settings.tidy === 'off') return ignored;
      const latest = api.readTurn(principal, sessionId, turnId, tx, { includePartial: false, includeInput: true });
      // Existing installations replay old facts on upgrade. Never import historic
      // chat instructions retroactively into memory.
      if (!latest || latest.turn.inherited || Date.parse(latest.turn.createdAt) < activated) return ignored;
      const note = memoryRequest(latest.input);
      if (note) task.pending = [...(task.pending ?? []), { sessionId, turnId }].slice(-30);
      else if (latest.input && ['claude', 'codex'].includes(bot.providerId))
        task.recentInputs = [...(task.recentInputs ?? []), { sessionId, turnId }].slice(-20);
      else if (task.newChat) return ignored;
      task.newChat = true;
      task.nextTidy ??= nextTidy(task.settings, new Date());
      try { store.save(tx, principal, roster); }
      catch (error) {
        // Optional housekeeping must never break the Host's fact consumer.
        if (isLimit(error)) return ignored;
        throw error;
      }
      return { principal, events: changed(bot.id) };
    },
  });
  change('upkeepSettings', target.extend({ settings: upkeepSettingsSchema }), ({ id, settings }, { roster }) => {
    const bot = requireBot(roster, id);
    const task = upkeepFor(roster, bot);
    const now = new Date();
    task.settings = settings;
    delete task.check;
    delete task.organize;
    delete task.reasons;
    if (settings.look) task.nextLook = nextLook(settings, now);
    else { delete task.nextLook; delete task.suggestions; }
    if (settings.tidy === 'off') { delete task.newChat; delete task.pending; delete task.recentInputs; delete task.nextTidy; }
    else if (task.newChat) task.nextTidy = nextTidy(settings, now);
  });
  change('lookAround', target, ({ id }, change) => {
    const bot = requireBot(change.roster, id, true);
    look(store, change, bot, upkeepFor(change.roster, bot), new Date());
  });
  change('dismissSuggestion', target.extend({ suggestionId: z.string().min(1).max(128) }), ({ id, suggestionId }, { roster }) => {
    const task = upkeepFor(roster, requireBot(roster, id));
    if (!task.suggestions?.includes(suggestionId)) return;
    task.dismissed = [...(task.dismissed ?? []), suggestionId].slice(-50);
    task.suggestions = task.suggestions.filter(value => value !== suggestionId);
  });
  change('tidyMemory', target.extend({ expectedMemory: z.string().max(8000) }), ({ id, expectedMemory }, change) => {
    const bot = requireBot(change.roster, id, true);
    if (bot.memory !== expectedMemory) throw new AorkError('BOT_MEMORY_CHANGED', '记忆已更新，请检查后重新整理。', 409);
    if (working(store, api, change, bot)) throw new AorkError('BOT_BUSY', '请等 Bot 空闲后再整理记忆。', 409);
    tidy(store, api, change, bot, upkeepFor(change.roster, bot), new Date());
  });
  change('undoTidy', target.extend({ revision: z.uuid() }), ({ id, revision }, { roster }) => {
    const bot = requireBot(roster, id);
    const task = upkeepFor(roster, bot);
    if (!task.undo || task.undo.id !== revision || digest(bot.memory) !== task.undo.digest)
      throw new AorkError('BOT_MEMORY_CHANGED', '记忆已更新，无法撤销上次整理。', 409);
    const before = bot.memory;
    bot.memory = task.undo.before;
    recordMemoryChange(roster, bot, before, '撤销');
    bot.updatedAt = new Date().toISOString();
    delete task.undo;
    delete task.lastTidy;
    delete task.organize;
  });
  change('restoreMemory', target.extend({ revision: z.uuid(), expectedMemory: z.string().max(8000) }), ({ id, revision, expectedMemory }, change) => {
    const bot = requireBot(change.roster, id);
    const task = upkeepFor(change.roster, bot);
    const entry = task.history?.find(item => item.id === revision);
    if (!entry || bot.memory !== expectedMemory)
      throw new AorkError('BOT_MEMORY_CHANGED', '记忆已更新，请检查后重新恢复。', 409);
    if (working(store, api, change, bot)) throw new AorkError('BOT_BUSY', '请等 Bot 空闲后再恢复记忆。', 409);
    bot.memory = entry.before;
    bot.updatedAt = new Date().toISOString();
    delete task.undo;
    delete task.organize;
    recordMemoryChange(change.roster, bot, expectedMemory, '撤销');
  });
}
