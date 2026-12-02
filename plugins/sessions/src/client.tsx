import type { ClientPluginContext, ViewProps } from '@aork/sdk/client';
import { Recovery, NativeHistory } from './recovery.js';
import { Handoff } from './handoff.js';
import { SessionRows } from './session-rows.js';
import { Create } from './hero.js';
import { Detail, Messages, SessionMenuActions, Tools } from './conversation.js';
import { Composer, InputOptions } from './session-composer.js';

/** The Sessions plugin's replaceable views (ADR-0004). The centre of a selected Session is the
 * detail view, which seats the messages, the takeover cards and the composer itself; each remains
 * a view of its own so a replacement can take any one of them over. */
export function activate(context: ClientPluginContext) {
  context.registerView('recovery', Recovery);
  context.registerView('native-history', NativeHistory);
  context.registerView('handoff', Handoff);
  context.registerView('rows', SessionRows);
  context.registerView('create', Create);
  context.registerView('detail', Detail);
  context.registerView('header', (props: ViewProps) => <Detail {...props} context="header" />);
  context.registerView('actions', (props: ViewProps) => <Detail {...props} context="menu" />);
  context.registerView('composer', Composer);
  context.registerView('messages', Messages);
  context.registerView('tools', Tools);
  context.registerView('input-options', InputOptions);
  context.registerExtension('menu-actions', SessionMenuActions);
}
