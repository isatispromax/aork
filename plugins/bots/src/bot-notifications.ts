import { z } from 'zod';
import type { ServerPluginContext } from '@aork/sdk/server';
import { defaultNotifications, type BotNotifications } from './bot-preferences.js';
import type { Store } from './persistence/repository.js';

const target = z.strictObject({ sessionId: z.uuid() });

/** The shells need only the switches for this session, never its Bot's instructions or chat history. */
export function registerBotNotifications(context: ServerPluginContext, store: Store) {
  context.snapshot<{ notifications?: BotNotifications }>('bots.notificationPolicy', {
    maxBytes: 1024,
    read(parameters, request, tx) {
      const { sessionId } = target.parse(parameters);
      const policy = store.notificationPolicy(request.identity!, sessionId, tx);
      return policy ? { notifications: policy.notifications ?? defaultNotifications } : {};
    },
  });
}
