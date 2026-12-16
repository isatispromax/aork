import { lstatSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext } from '@aork/sdk/server';
import { z } from 'zod';
import { topicImportSchema, topicKey, transferLimit, type Topic } from './import-topics.js';
import type { Bot } from './types.js';

const stagedRequest = z.strictObject({ id: z.uuid(), botId: z.uuid().optional() });
const invalid = () => new AorkError('BOT_TOPIC_INVALID', '请检查专题文件名、内容、大小和重复项。', 400);
const missing = () => new AorkError('BOT_TOPIC_MISSING', '专题预览已过期，请重新保存。', 409);
const unavailable = () => new AorkError('BOT_TOPIC_UNAVAILABLE', '专题目录不可用，请检查主目录和文件权限。', 409);

// Apply reviewed files to the registered Home only. A case variant or concurrent local edit wins.
function addTopics(bot: Bot, topics: Topic[]) {
  const { homeDirectory, homeIdentity } = bot;
  if (!homeDirectory || !homeIdentity || bot.homeError) throw unavailable();
  const directory = join(homeDirectory, 'memory');
  function verify() {
    const home = lstatSync(homeDirectory!, { bigint: true });
    const data = lstatSync(directory, { bigint: true });
    if (!home.isDirectory() || !data.isDirectory() || realpathSync(directory) !== directory ||
        String(home.dev) !== homeIdentity!.device || String(home.ino) !== homeIdentity!.inode) throw unavailable();
    return data;
  }
  try {
    const original = verify();
    const existing = new Set(readdirSync(directory).map(topicKey));
    for (const { name, text } of topics) {
      if (existing.has(topicKey(name))) continue;
      const current = verify();
      if (current.ino !== original.ino || current.dev !== original.dev) throw unavailable();
      try { writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600, flush: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  } catch { throw unavailable(); }
}

// Commands are intentionally small. Keep the approved bytes off the command log and bind
// the temporary upload to the principal and update target, including across command retries.
export function registerTopicImports(context: ServerPluginContext) {
  const pending = new Map<string, { principal: string; botId: string | undefined; expires: number; topics: Topic[] }>();
  const sweep = () => { for (const [key, item] of pending) if (item.expires < Date.now()) pending.delete(key); };
  context.effect(() => {
    const timer = setInterval(sweep, 60_000);
    timer.unref();
    return () => { clearInterval(timer); pending.clear(); };
  });
  context.resource('bots.importTopics', {
    maxBytes: 2 * transferLimit,
    write(parameters, bytes, request) {
      const parsed = stagedRequest.safeParse(parameters);
      if (!parsed.success || !request.identity) throw invalid();
      const { id, botId } = parsed.data;
      let topics: Topic[];
      try { topics = topicImportSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
      catch { throw invalid(); }
      sweep();
      const prior = pending.get(id);
      if (prior && (prior.principal !== request.identity || prior.botId !== botId ||
          JSON.stringify(prior.topics) !== JSON.stringify(topics))) throw invalid();
      if (!prior && pending.size >= 16) throw new AorkError('BOT_TOPIC_LIMIT', '同时导入的专题过多，请稍后重试。', 409);
      pending.set(id, { principal: request.identity, botId, topics, expires: Date.now() + 300_000 });
      return { bytes: Buffer.from('{}'), mediaType: 'application/json' };
    },
  });
  return (principal: string, bot: Bot, token: string) => {
    const item = pending.get(token);
    if (!item || item.expires < Date.now() || item.principal !== principal || (item.botId && item.botId !== bot.id)) throw missing();
    addTopics(bot, item.topics);
    pending.delete(token);
  };
}
