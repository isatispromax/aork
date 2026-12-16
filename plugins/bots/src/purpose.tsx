import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot, BotsOverview, Chat } from './types.js';
import type { PurposeProposal } from './bot-tools.js';
import { command } from './data.js';
import { stamp, useAction } from './panel-parts.js';
import css from './panel.module.css';

interface Props {
  runtime: UiRuntime;
  bot: Bot;
  data: BotsOverview;
  open(chat: Chat): void;
}

export function PurposeReview(props: Props) {
  const suggestion = props.data.purposes?.[props.bot.id];
  return suggestion ? <Review key={suggestion.id} {...props} suggestion={suggestion} /> : null;
}

function Review({ runtime, bot, data, open, suggestion }: Props & { suggestion: PurposeProposal }) {
  const [text, setText] = useState(suggestion.text);
  const { busy, run, error } = useAction();
  const source = data.chats.find(chat => chat.sessionId === suggestion.sessionId && chat.botId === bot.id && chat.kind === 'home');
  const stale = !source || bot.homeSessionId !== suggestion.sessionId || !bot.toolsEnabled || !!bot.purpose;
  const target = { id: suggestion.id, botId: bot.id };
  return <form className={css.editor} aria-label="审核职责建议" onSubmit={event => {
    event.preventDefault();
    void run(() => command(runtime, 'bots.reviewPurpose', { ...target, accept: true, text, expectedUpdatedAt: bot.updatedAt }));
  }}>
    <h3>职责建议</h3>
    <div className={css.line}>
      <button type="button" disabled={!source} onClick={() => source && open(source)}>查看主会话</button>
      <span className={css.hint}>{stamp(suggestion.createdAt)}</span>
    </div>
    <label>确认后，Bot 会在后续会话中遵循这项职责。
      <textarea aria-label="编辑职责建议" rows={4} maxLength={4000} value={text} required
        onChange={event => setText(event.target.value)} />
    </label>
    {stale && <p className={css.error} role="status">职责或来源会话已变化，无法应用这条建议。</p>}
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}>
      {text !== suggestion.text && <button type="button" disabled={busy} onClick={() => setText(suggestion.text)}>还原建议</button>}
      <button type="button" disabled={busy} onClick={() => void run(() =>
        command(runtime, 'bots.reviewPurpose', { ...target, accept: false }))}>不采纳</button>
      <button className={css.primary} disabled={busy || stale || bot.paused || !data.enabled || !text.trim()}>应用职责</button>
    </div>
  </form>;
}
