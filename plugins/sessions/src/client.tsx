import type { ClientPluginContext, ViewProps } from '@aork/sdk/client';
import type { SessionReplyBodyContext } from '@aork/contracts/session';
import { ConversationAgentReply } from './turn.js';
import { Handoff } from './handoff.js';
import { SessionRows } from './session-rows.js';
import { Create } from './hero.js';
import { Detail, Messages, SessionMenuActions, Tools } from './conversation.js';
import { Composer, InputOptions } from './session-composer.js';
import { SubagentInspector } from './subagent.js';
import { WorkflowAgentInspector } from './workflow-inspector.js';
import { ArchivedSessionsMenu, SessionSettings } from './session-settings.js';

/** The Sessions plugin's replaceable views (ADR-0004). The centre of a selected Session is the
 * detail view, which seats the messages, the takeover cards and the composer itself; each remains
 * a view of its own so a replacement can take any one of them over. */
export function activate(context: ClientPluginContext) {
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
  context.registerExtension('reply-body', ({ context }) => {
    const { text, streaming } = context as SessionReplyBodyContext;
    return <ConversationAgentReply text={text} streaming={streaming} revealOnMount={false} />;
  });
  context.registerExtension('menu-actions', SessionMenuActions);
  context.registerExtension('subagents', SubagentInspector);
  context.registerExtension('workflow-agent', WorkflowAgentInspector);
  context.registerExtension('settings', SessionSettings);
  context.registerExtension('archived-sessions-menu', ArchivedSessionsMenu);
}
