import type { ClientPluginContext } from '@aork/sdk/client';
import { BotsRail, BotsSettings } from './setup.js';
import { BotMention } from './mention.js';
import { BotBar, BotPanel } from './panel.js';

export function activate(context: ClientPluginContext) {
  context.registerExtension('mention', BotMention);
  context.registerExtension('rail', BotsRail);
  context.registerExtension('bar', BotBar);
  context.registerExtension('home', BotPanel);
  context.registerExtension('settings', BotsSettings);
}
