import type { Bot } from './types.js';

type Recipient = Pick<Bot, 'name' | 'id' | 'paused'> & { host?: string };

// Shared with group addressing. Match whole names, including spaces, and keep punctuation
// inside the task intact (e.g. "@Ada !important" and "@Ada：检查一下").
function afterName(body: string, name: string) {
  if (body.slice(0, name.length).toLowerCase() !== name.toLowerCase()) return;
  const rest = body.slice(name.length);
  const separator = /^(?:\s+|[,，、:：!?！？。;；]+\s*|$)/u.exec(rest);
  if (separator) return rest.slice(separator[0].length);
}

export function addressedBot<T extends Recipient>(body: string, bots: T[]) {
  let match: { bot: T; text: string } | undefined;
  for (const bot of bots) {
    if (match && match.bot.name.length >= bot.name.length) continue;
    const text = afterName(body, bot.name);
    if (text !== undefined) match = { bot, text };
  }
  return match;
}

// Only a leading address list overrides the manual selection. An unresolved address must
// never silently send the message to the whole group. Longest match allows spaces in names.
export function addresses(text: string, members: Recipient[]) {
  const result = addressedQuestion(text, members);
  return result.ids ? { ids: result.ids, empty: result.empty } : { error: result.error };
}

export function addressedQuestion(text: string, members: Recipient[]) {
  let rest = text.trimStart();
  const ids = new Set<string>();
  while (rest.startsWith('@')) {
    rest = rest.slice(1);
    const target = addressedBot(rest, members);
    if (target) {
      if (target.bot.paused) return { error: target.bot.name + ' 已暂停，请先恢复或移除提及。' };
      ids.add(target.bot.id);
      rest = target.text;
    } else {
      const broadcast = afterName(rest, '所有人') ?? afterName(rest, 'everyone');
      if (broadcast === undefined) return { error: '请输入完整的 @成员名 并加空格，或直接在下方选择成员。' };
      for (const member of members) if (!member.paused && !member.host) ids.add(member.id);
      rest = broadcast;
    }
  }
  return { ids: [...ids], empty: !rest.trim(), question: rest.trim() };
}

/** Complete only the address being typed. A selection made inside a task goes in
 * the leading recipient list, so the displayed addresses always match delivery. */
export function groupMention<T extends Recipient>(text: string, caret: number, members: T[]) {
  const left = text.slice(0, caret);
  const start = left.lastIndexOf('@');
  if (start < 0 || /[a-z0-9._%+-]$/i.test(left.slice(0, start))) return;
  const query = left.slice(start + 1).toLowerCase();
  if (query.trim() !== query || query.length > 60) return;
  const before = text.slice(0, start);
  const prefix = addresses(before, members);
  if (!prefix.ids) return;
  const matches = (name: string) => name.toLowerCase().includes(query);
  const choices: { name: string; bot?: T }[] = members
    .filter(bot => !bot.paused && !prefix.ids.includes(bot.id) && matches(bot.name))
    .map(bot => ({ name: bot.name, bot }));
  if (!prefix.ids.length && members.some(bot => !bot.paused && !bot.host) && !members.some(bot => bot.name === '所有人')
    && (matches('所有人') || matches('everyone'))) choices.push({ name: '所有人' });
  if (!choices.length) return;
  function complete(name: string) {
    const address = '@' + name + ' ';
    const head = prefix.empty ? before + address : address + before;
    return { text: head + text.slice(caret), caret: head.length };
  }
  return { choices, complete };
}
