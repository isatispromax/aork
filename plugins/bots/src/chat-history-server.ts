import { z } from 'zod';
import { requireBot } from './jobs.js';
import type { BotServices } from './services.js';
import type { ChatHistoryPage } from './chat-history-model.js';

const selection = z.strictObject({ botId: z.uuid(), after: z.uuid().optional() });

/** The rail intentionally omits archived conversations and caps recent links. History only needs
 * a scoped index: names, activity and execution state come from the public Sessions projection. */
export function registerBotChatHistory({ context, store, sessions }: BotServices) {
  context.snapshot<ChatHistoryPage>('bots.chatHistory', {
    maxBytes: 128 * 1024,
    read(parameters, request, tx) {
      const { botId, after } = selection.parse(parameters);
      const principal = request.identity!;
      const bot = requireBot(store.load(principal, tx), botId);
      const links = store.botLinks(principal, bot.id, tx).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      const rows: ChatHistoryPage['rows'] = [];
      for (const link of links) {
        const { sessionId } = link;
        if ((after && sessionId.localeCompare(after) <= 0) || !sessions.getSession(sessionId)) continue;
        if (rows.length === 500) return { rows, next: rows.at(-1)!.sessionId };
        const job = link.external ? store.sessionJob(principal, sessionId, tx) : undefined;
        const kind = sessionId === bot.homeSessionId ? 'home' : link.kind === 'home' ? 'chat' : link.kind;
        const source = job?.peer ? 'peer' : link.external ? 'connector' : kind;
        rows.push({ sessionId, source });
      }
      return { rows };
    },
  });
}
