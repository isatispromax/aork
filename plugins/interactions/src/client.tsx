/** The permission request as the reader meets it: a card that takes the composer over, in the
 * shape of deepseek-harness's ApprovalCard (ui-approval, MIT) — a warning strip saying the Agent
 * is waiting, what it asks, and its options with the allowances filled. Enter allows once, Escape
 * rejects. Every waiting request shows its own card; the one the address names is focused. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { PERMISSION_FORM, permissionSchema } from '@aork/contracts/interaction';
import type { PermissionInteraction } from '@aork/contracts/interaction';
import { InputCards, StructuredForm } from './forms.js';
import { useCurrentTurn, useRequestFocus, useRequests } from './requests.js';
import styles from './permissions.module.css';

const labels: Record<PermissionInteraction['state'], string> = {
  pending: '等待你的决定', responding: '响应已受理，等待发送确认', responded: '已发送响应',
  expired: '响应通道已失效', cancelled: '响应已取消', delivery_unknown: '响应交付结果未知，请勿重复批准', invalidated: '响应通道已失效',
};
const settledNotes: Record<string, string> = { expired: 'Agent 的响应通道已关闭，未能收到你的选择。', cancelled: '响应已取消。', delivery_unknown: '无法确认 Agent 是否收到你的选择；不会自动重发。', invalidated: '响应通道已失效。' };
const definiteRejections = new Set(['INTERACTION_CLOSED', 'INTERACTION_UNAVAILABLE', 'INTERACTION_OPTION_INVALID', 'INVALID_PAYLOAD']);
/** An allowance is filled and sits on the right; a rejection is outlined. */
const allowance = (kind: string) => kind.startsWith('allow');
const order = (a: PermissionInteraction['options'][number], b: PermissionInteraction['options'][number]) => Number(allowance(a.kind)) - Number(allowance(b.kind));
/** The fixed labels of the canonical trio. Kinds are free strings in the contract, so the kind
 * is judged by prefix like everywhere else on this card. */
const canonicalLabel = (kind: string) => kind.startsWith('allow_once') ? '仅允许' : kind.startsWith('allow_always') ? '总是允许' : '拒绝';
/** Exactly one rejection, one allow-once and one allow-always. Agents also send non-canonical
 * sets (two lasting allowances, a lasting one offered first); those keep their own names, since
 * one fixed label would make differently-scoped options indistinguishable. */
const canonicalTrio = (options: PermissionInteraction['options']) => options.length === 3
  && options.filter(option => !allowance(option.kind)).length === 1
  && options.filter(option => option.kind.startsWith('allow_once')).length === 1
  && options.filter(option => option.kind.startsWith('allow_always')).length === 1;

interface Attempt { interactionId: string; optionId: string; commandId: string }

export function PermissionCard({ runtime, value, headingRef, snapshotError }: { runtime: UiRuntime; value: PermissionInteraction; headingRef?: RefObject<HTMLHeadingElement | null>; snapshotError?: string | undefined }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [attempt, setAttempt] = useState<Attempt>();
  const sending = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  async function submit(optionId: string, retry = false) {
    if (sending.current || value.state !== 'pending' || !retry && attempt) return;
    // A receipt retry uses the saved command even after a fresh snapshot has
    // removed its pending card. It can never create a new approval command.
    const next = retry ? attempt : { interactionId: value.id, optionId, commandId: crypto.randomUUID() };
    if (!next) return;
    sending.current = true; setBusy(true); setError(''); setAttempt(next);
    try { await runtime.command<CommandReceipt<PermissionInteraction>>('interactions.respond', { interactionId: next.interactionId, optionId: next.optionId }, next.commandId, { version: 1 }); setAttempt(undefined); }
    catch (failure) {
      const code = failure instanceof Error && 'code' in failure ? failure.code : undefined;
      if (definiteRejections.has(String(code))) setAttempt(undefined);
      setError(failure instanceof Error ? failure.message : '响应受理结果未确认');
    } finally { sending.current = false; setBusy(false); }
  }
  const options = [...value.options].sort(order);
  const canonical = canonicalTrio(value.options);
  const label = (option: PermissionInteraction['options'][number]) => canonical ? canonicalLabel(option.kind) : option.name;
  // The single-use allowance is what Enter and the primary slot mean; an Agent that offers the
  // lasting one first must not turn Enter into the heavier commitment.
  const once = options.find(option => allowance(option.kind) && option.kind.startsWith('allow_once'));
  const always = options.filter(option => allowance(option.kind) && option !== once);
  // Enter allows once and Escape rejects, for a keyboard inside the card that is not on a control of its own.
  function keydown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || !event.currentTarget.contains(document.activeElement) || (event.target as Element).closest('input, textarea, select, button, a[href], [role="button"]')) return;
    if ((event.key !== 'Enter' && event.key !== 'Escape') || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat || event.nativeEvent.isComposing) return;
    const target = event.key === 'Enter' ? (once ?? options.find(option => allowance(option.kind))) : options.find(option => !allowance(option.kind));
    if (!target) return;
    event.preventDefault(); event.stopPropagation(); void submit(target.optionId);
  }
  // A card that appears on its own takes the focus; the view the address names focuses its own
  // heading instead (requests.ts's useRequestFocus).
  useEffect(() => { if (!headingRef) body.current?.focus(); }, [headingRef]);
  // When the card goes away while the focus is still inside it, the caret returns to the composer.
  useLayoutEffect(() => () => {
    if (root.current?.contains(document.activeElement)) document.querySelector<HTMLTextAreaElement>('[data-composer] textarea')?.focus();
  }, []);
  const button = (option: PermissionInteraction['options'][number], primary: boolean) => {
    const text = label(option);
    const note = canonical && option.name !== text ? option.name : undefined;
    return <button key={option.optionId} type="button" className={primary ? styles.allow : styles.reject} disabled={busy || Boolean(attempt) || Boolean(snapshotError)} aria-keyshortcuts={option === once ? 'Enter' : undefined} onClick={() => void submit(option.optionId)}>{text}{note && <span className={styles.optionName}>{note}</span>}</button>;
  };
  return <div ref={root} className={styles.root} data-approval-key={value.id} aria-busy={busy} onKeyDown={keydown}>
    <div className={styles.card}>
      <div className={styles.strip}><span className={`${styles.dot} ${busy ? styles.ongoing : styles.warning}`} aria-hidden="true" />{busy ? '正在发送你的选择…' : 'Agent 正在等待你的决定'}</div>
      <div ref={body} className={styles.body} tabIndex={0} role="group" aria-label="权限审批表单">
        {headingRef && <h3 ref={headingRef} tabIndex={-1} className={styles.heading}>权限请求：{value.title}</h3>}
        <div className={styles.headline}>{value.title}</div>
        <p className={styles.description}>Agent 想执行这一步，需要你的许可。{once ? `按 Enter 选择「${label(once)}」` : ''}{(() => { const reject = options.find(option => !allowance(option.kind)); return reject ? `${once ? '，' : ''}按 Esc 选择「${label(reject)}」` : ''; })()}。</p>
      </div>
      <div className={styles.actions}>
        {options.filter(option => !allowance(option.kind)).map(option => button(option, false))}
        {attempt && !busy && <button type="button" className={styles.reject} onClick={() => void submit(attempt.optionId, true)}>重试同一响应</button>}
        {once && button(once, always.length === 0)}
        {always.map(option => button(option, true))}
      </div>
    </div>
    {(error || snapshotError) && <p role="alert" className={styles.error}>{error || snapshotError}</p>}
  </div>;
}

function Settled({ state, title }: { state: PermissionInteraction['state']; title: string }) {
  return <p className={styles.settled} data-interaction-state={state} role="status"><span>{labels[state]}</span><span className={styles.settledTitle}>{title}</span>{settledNotes[state] && <span className={styles.settledNote}>{settledNotes[state]}</span>}</p>;
}

/** Every permission request that waits for the reader, as a card; then what became of the ones
 * settled in the Turn on screen, each as one line. The request the address names is drawn by the
 * permission view below, focused, instead of twice — so the form is only mounted for it, and a
 * replacement cards provider that draws the form under itself gets the standing form instead. */
function Cards({ runtime }: ViewProps) {
  const { values, requested, historyError, truncated } = useRequests(runtime, 'interaction', permissionSchema.parse);
  const turn = useCurrentTurn(runtime);
  const waiting = values.filter(value => value.state === 'pending');
  const responding = values.filter(value => value.state === 'responding');
  const settled = values.filter(value => value.turnId === turn && value.state !== 'pending' && value.state !== 'responding');
  if (!waiting.length && !responding.length && !settled.length && !historyError) return null;
  return <section className={styles.cards} aria-label="权限请求">
    {responding.map(value => <Settled key={value.id} state={value.state} title={value.title} />)}
    {waiting.filter(value => value.id !== requested).map(value => <PermissionCard key={value.id} runtime={runtime} value={value} />)}
    {requested && runtime.renderView(PERMISSION_FORM)}
    {settled.map(value => <Settled key={value.id} state={value.state} title={value.title} />)}
    {truncated && <p className={styles.note}>较早的权限历史已截断；有效请求优先显示。</p>}
    {historyError && <p role="alert" className={styles.error}>{historyError}</p>}
  </section>;
}

/** The request the address names, with its heading focused: where the pending page and a link
 * land. Without an address this is the Session's standing form: its first waiting request, kept
 * through the form's own snapshot failure and held (disabled, with the failure explained) until
 * the snapshot recovers, so a retained view can neither repeat nor consume a choice. */
function Permission({ runtime, context }: ViewProps) {
  const { values, selected, actionError: queryError, opening, historyError } = useRequests(runtime, 'interaction', permissionSchema.parse, context);
  const heading = useRequestFocus(context == null ? selected?.id : undefined);
  if (!selected) {
    const waiting = values.find(value => value.state === 'pending');
    if (waiting) return <PermissionCard runtime={runtime} value={waiting} snapshotError={historyError} />;
    return <>{opening && <p role="status" className={styles.note}>正在读取权限请求…</p>}{queryError && <p role="alert" className={styles.error}>{queryError}</p>}</>;
  }
  return selected.state === 'pending' ? <PermissionCard runtime={runtime} value={selected} headingRef={heading} snapshotError={queryError} /> : <Settled state={selected.state} title={selected.title} />;
}

export function activate(context: ClientPluginContext) { context.registerView('cards', Cards); context.registerView('permission', Permission); context.registerView('input-cards', InputCards); context.registerView('form', StructuredForm); }
