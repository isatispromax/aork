import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { groupMention } from './addressing.js';
import { BotAvatar } from './setup-avatar.js';
import type { GroupMember } from './group-types.js';
import styles from './group.module.css';

export function GroupInput({ input, draft, members, disabled, reason, change, send }: {
  input: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  members: GroupMember[];
  disabled: boolean;
  reason: string | undefined;
  change(text: string): void;
  send(): void;
}) {
  const listId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const restore = useRef<number | null>(null);
  const highlighted = useRef<HTMLButtonElement>(null);
  const menu = !disabled && caret !== null ? groupMention(draft, caret, members) : undefined;
  const active = menu ? Math.min(index, menu.choices.length - 1) : 0;
  useLayoutEffect(() => {
    if (restore.current !== null) {
      input.current?.focus();
      input.current?.setSelectionRange(restore.current, restore.current);
      restore.current = null;
    }
    highlighted.current?.scrollIntoView({ block: 'nearest' });
  }, [input, draft, active, caret]);

  function choose(name: string) {
    if (!menu) return;
    const next = menu.complete(name);
    if (next.text.length > 4000) return;
    restore.current = next.caret;
    setCaret(null);
    change(next.text);
  }

  return <>
    {menu && <div id={listId} role="listbox" aria-label="群成员候选" className={styles.suggestions}>
      {menu.choices.map(({ name, bot }, position) => <button key={bot?.id ?? 'everyone'}
        type="button" role="option" id={listId + '-' + position} tabIndex={-1}
        ref={position === active ? highlighted : undefined} aria-selected={position === active}
        onMouseDown={event => event.preventDefault()} onClick={() => choose(name)}>
        {bot ? <BotAvatar avatar={bot.avatar} look={bot} size={26} /> : <span className={styles.everyone}>@</span>}
        <span className={styles.candidate}>{name}</span>
        <small>{bot ? 'host' in bot ? '远程 · ' + bot.host : bot.providerId : '本机可用成员'}</small>
      </button>)}
    </div>}
    <textarea ref={input} rows={3} value={draft} maxLength={4000} disabled={disabled} aria-label="群聊消息"
      aria-autocomplete="list" aria-haspopup="listbox" aria-controls={menu ? listId : undefined}
      aria-activedescendant={menu ? listId + '-' + active : undefined}
      placeholder="发消息给群组，输入 @ 选择回复成员"
      onBlur={() => setCaret(null)}
      onSelect={event => {
        const node = event.currentTarget;
        if (node.selectionStart !== caret || node.selectionStart !== node.selectionEnd) setCaret(null);
      }}
      onChange={event => {
        const node = event.currentTarget;
        setCaret(node.selectionStart);
        setIndex(0);
        change(node.value);
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (menu && !event.shiftKey) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const count = menu.choices.length;
            setIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setCaret(null);
            return;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            choose(menu.choices[active]!.name);
            return;
          }
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          send();
        }
      }} />
    {reason && !menu && <p className={styles.warning}>{reason}</p>}
  </>;
}
