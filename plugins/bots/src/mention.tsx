import { useLayoutEffect, useRef } from 'react';
import type { SessionDraftContext } from '@aork/contracts/input';
import type { ViewProps } from '@aork/sdk/client';
import { addressedBot } from './addressing.js';
import { openBot, useBots } from './data.js';
import { useAction, useSubmit } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import type { Bot, Chat } from './types.js';
import css from './mention.module.css';

export function BotMention({ runtime, context }: ViewProps) {
  const draft = context as SessionDraftContext | undefined;
  const { data } = useBots(runtime);
  const setMode = draft?.setFollowupMode;
  const isBot = data?.enabled && data.chats.some(chat => chat.sessionId === draft?.sessionId);
  useLayoutEffect(() => {
    if (!isBot || !setMode) return;
    setMode(data?.queueFollowUps ? 'queue' : 'guide');
    return () => setMode(undefined);
  }, [setMode, isBot, data?.queueFollowUps]);
  if (!draft || typeof draft.text !== 'string' || typeof draft.replaceText !== 'function' || !draft.text.trimStart().startsWith('@')) return null;
  return <MentionActions key={draft.sessionId ?? draft.workspaceId ?? 'new'} runtime={runtime} draft={draft} />;
}

function MentionActions({ runtime, draft }: { runtime: ViewProps['runtime']; draft: SessionDraftContext }) {
  const { data, error: loadError } = useBots(runtime);
  const submit = useSubmit(runtime);
  const { busy, run, error } = useAction();
  const submitted = useRef('');
  const current = useRef<SessionDraftContext | null>(null);
  useLayoutEffect(() => {
    current.current = draft;
    return () => { current.current = null; };
  }, [draft]);

  if (!data?.enabled || !data.bots.length) return null;
  const body = draft.text.trimStart().slice(1);
  const target = addressedBot(body, data.bots);
  const text = target?.text.trim();
  const choices = data.bots.filter(bot => bot.name.toLowerCase().startsWith(body.toLowerCase()));
  if (!choices.length && !target) return null;
  const issue = draft.hasAttachments ? '发送给 Bot 前请先移除附件。'
    : target?.bot.paused ? '这个 Bot 已暂停。'
    : text && text.length > 4000 ? '任务内容不能超过 4000 个字符。'
    : loadError ? '暂时无法刷新 Bot 信息。' : '';
  const locked = draft.disabled || busy || draft.hasAttachments;
  function ask(bot: Bot) {
    if (locked || issue || !text) return;
    const origin = location.hash;
    submitted.current = draft.text;
    void run(async () => {
      const chat = await submit<Chat>('bots.ask', { id: bot.id, text });
      // A late receipt must not replace a new draft or pull the reader out of another Session.
      const active = current.current;
      if (!active || active.text !== draft.text || active.hasAttachments || active.disabled || location.hash !== origin) return;
      active.replaceText('');
      openBot(bot, chat);
    });
  }

  return <div className={css.mention} role="group" aria-label="提及 Bot">
    {!!choices.length && <div className={css.choices}>
      {choices.map(bot => <button key={bot.id} type="button" aria-label={'提及 ' + bot.name} title={bot.purpose || bot.name}
        disabled={locked || bot.paused} onMouseDown={event => event.preventDefault()} onClick={() => draft.replaceText('@' + bot.name + ' ')}>
        <BotAvatar avatar={bot.avatar} look={bot} size={18} /><span>{bot.name}</span>{bot.paused && <small>已暂停</small>}
      </button>)}
    </div>}
    <div className={css.line}>
      {target && text && <button type="button" className={css.send} disabled={locked || !!issue} onClick={() => ask(target.bot)}>
        <BotAvatar avatar={target.bot.avatar} look={target.bot} size={19} /><span>{busy ? '正在发送…' : '发给 ' + target.bot.name}</span>
      </button>}
      <span>{issue || (target && !text ? '请在名字后输入任务。' : 'Bot 会新开会话，只接收任务文字。')}回车仍发给当前 Agent。</span>
    </div>
    {error && submitted.current === draft.text && <div className={css.error} role="alert">{error}</div>}
  </div>;
}
