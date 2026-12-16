/** The Agent's question as the reader meets it: a card that takes the composer over, in the shape
 * of deepseek-harness's QuestionComposer (ui-user-questions, MIT). A choice is a chip to pick —
 * one for a single choice, any number for a multi-choice field (the `array` fields Claude's
 * adapter sends for a multi-select question) — and free text is a box. Claude's adapter attaches
 * a free-text `question_<n>_custom` to every `question_<n>`; the card pairs it with its question
 * and draws it as that question's own "其他", still keyed as the Agent named it. The content is
 * checked against the same bounds here, at admission and at dispatch. */
import { Fragment, useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import type { UiRuntime, ViewProps } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { STRUCTURED_FORM, fieldChoices, structuredInputSchema, validateInputContent } from '@aork/contracts/structured-input';
import type { InputContent, InputField, InputSubmission, StructuredInput } from '@aork/contracts/structured-input';
import { useCurrentTurn, useRequestFocus, useRequests } from './requests.js';
import styles from './permissions.module.css';

const labels: Record<StructuredInput['state'], string> = { pending: '等待你的回答', responding: '响应已受理，等待发送确认', responded: '已发送响应', expired: '响应通道已失效', cancelled: '响应已取消', delivery_unknown: '响应交付结果未知，请勿重复发送', invalidated: '响应通道已失效' };
const settledNotes: Record<string, string> = { expired: 'Agent 的响应通道已关闭，未能收到你的回答。', cancelled: '回答已取消。', delivery_unknown: '无法确认 Agent 是否收到你的回答；不会自动重发。', invalidated: '响应通道已失效。' };
const definite = new Set(['INTERACTION_CLOSED', 'INTERACTION_UNAVAILABLE', 'INTERACTION_FIELDS_INVALID', 'INVALID_PAYLOAD', 'REQUEST_TOO_LARGE']);

interface Attempt { interactionId: string; submission: InputSubmission; commandId: string }

/** One choice as the card draws it: the value the Agent records, and what the reader picks by. */
interface Choice { const: string; title?: string | null | undefined; description?: string | null | undefined }
/** The titled choices a field offers, whichever spelling the Agent used (a plain `enum` too). */
function choicesOf(field: InputField): Choice[] | undefined {
  if (field.type !== 'string' && field.type !== 'array') return undefined;
  const choices = fieldChoices(field);
  if (choices) return choices.map(choice => ({ const: choice.const, title: choice.title, description: choice.description }));
  return field.type === 'string' && field.enum ? field.enum.map(item => ({ const: item })) : undefined;
}

function FieldControl({ id, name, field, title, content, errors, required, disabled, change }: {
  id: string; name: string; field: InputField; title?: string | undefined; content: InputContent; errors: Record<string, string>; required: boolean; disabled: boolean;
  change(name: string, value: InputContent[string] | undefined): void;
}) {
  const errorId = `${id}-error`; const helpId = `${id}-help`; const labelId = `${id}-label`;
  const label = title ?? field.title ?? name;
  const described = [field.description ? helpId : '', errors[name] ? errorId : ''].filter(Boolean).join(' ') || undefined;
  const choices = choicesOf(field);
  // The visible 必填 mark stays out of the accessible name: the label names the field alone, and
  // aria-required carries the constraint to the reader's reader.
  const heading = <span className={styles.fieldTitle} id={labelId}>{label}{required && <small className={styles.required} aria-hidden="true">必填</small>}</span>;
  const note = field.description && <p className={styles.fieldDescription} id={helpId}>{field.description}</p>;
  const problem = errors[name] && <p role="alert" id={errorId} className={styles.fieldError}>{errors[name]}</p>;
  // A choice among titled options: chips, one for a single choice and any number for a multi-choice.
  if (field.type === 'boolean' || choices && field.type === 'string' || field.type === 'array') {
    const multi = field.type === 'array';
    // A boolean answers with a boolean; the chips carry it as the text the reader picked.
    const boolean = field.type === 'boolean';
    const options: Choice[] = choices ?? [{ const: 'true', title: '是' }, { const: 'false', title: '否' }];
    const selected = (choice: string) => multi ? Array.isArray(content[name]) && (content[name] as string[]).includes(choice)
      : boolean ? content[name] === (choice === 'true') : String(content[name]) === choice;
    return <div className={styles.field} role={multi ? 'group' : 'radiogroup'} aria-labelledby={labelId} aria-required={required || undefined} data-invalid={Boolean(errors[name]) || undefined}>
      {heading}{note}
      <div className={styles.choices}>{options.map(choice => {
        const value = multi ? [...(content[name] as string[] | undefined ?? []).filter(item => item !== choice.const), ...(selected(choice.const) ? [] : [choice.const])] : choice.const;
        const answer = multi ? (value.length ? value : undefined) : boolean ? choice.const === 'true' : value;
        return <button key={choice.const} type="button" role={multi ? 'checkbox' : 'radio'} aria-checked={selected(choice.const)} aria-describedby={described} className={styles.choice} disabled={disabled} onClick={() => change(name, answer)}>
          <span className={styles.choiceMark} aria-hidden="true" />
          <span className={styles.choiceText}><span className={styles.choiceLabel}>{choice.title ?? choice.const}</span>{choice.description && <span className={styles.choiceDescription}>{choice.description}</span>}</span>
        </button>;
      })}</div>
      {problem}
    </div>;
  }
  return <div className={styles.field}>
    {/* The mark sits beside the label, not inside it: a label's text is what the reader's tools
        match by, so only the title may be in there. */}
    <div className={styles.fieldTitle}><label htmlFor={id}>{label}</label>{required && <small className={styles.required} aria-hidden="true">必填</small>}</div>
    {note}
    <input id={id} className={styles.input} type={field.type === 'string' ? 'text' : 'number'} value={content[name] === undefined ? '' : String(content[name])} disabled={disabled}
      maxLength={field.type === 'string' ? 2 * (field.maxLength ?? 2000) : undefined} min={field.type === 'number' || field.type === 'integer' ? field.minimum ?? undefined : undefined} max={field.type === 'number' || field.type === 'integer' ? field.maximum ?? undefined : undefined} step={field.type === 'integer' ? 1 : 'any'}
      aria-invalid={Boolean(errors[name])} aria-required={required || undefined} aria-describedby={described} autoComplete="off"
      onChange={event => { const raw = event.target.value; change(name, raw === '' && field.type !== 'string' ? undefined : field.type === 'number' || field.type === 'integer' ? Number(raw) : raw); }} />
    {problem}
  </div>;
}

export function FormCard({ runtime, value, headingRef, stale }: { runtime: UiRuntime; value: StructuredInput; headingRef?: RefObject<HTMLHeadingElement | null>; stale?: boolean | undefined }) {
  const [attempt, setAttempt] = useState<Attempt>();
  const [error, setError] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>(() => Object.create(null));
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [content, setContent] = useState<InputContent>(() => Object.assign(Object.create(null), Object.fromEntries(Object.entries(value.requestedSchema.properties).filter(([, field]) => field.default != null).map(([name, field]) => [name, field.default!]))));
  // `stale` keeps a retained card closed while the read that owns it is failing: the answers stay
  // on screen but nothing submits against a request the browser can no longer see.
  const disabled = busy || Boolean(attempt) || Boolean(stale);
  const change = (target: string, next: InputContent[string] | undefined) => {
    setErrors(previous => ({ ...previous, [target]: '' }));
    setContent(previous => { const updated: InputContent = Object.assign(Object.create(null), previous); if (next === undefined) delete updated[target]; else updated[target] = next; return updated; });
  };
  async function send(submission: InputSubmission, retry = false) {
    if (sending.current || !retry && (value.state !== 'pending' || attempt)) return;
    const next = retry ? attempt : { interactionId: value.id, submission, commandId: crypto.randomUUID() };
    if (!next) return;
    sending.current = true; setBusy(true); setError(''); setAttempt(next);
    try { await runtime.command('interactions.submit', { interactionId: next.interactionId, ...next.submission }, next.commandId, { version: 1 }); setAttempt(undefined); }
    catch (failure) {
      if (failure instanceof Error && 'code' in failure && definite.has(String(failure.code))) setAttempt(undefined);
      setError(failure instanceof Error ? failure.message : '响应受理结果未确认');
    } finally { sending.current = false; setBusy(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const found = validateInputContent(value.requestedSchema, content);
    setErrors(found);
    if (!Object.keys(found).length) void send({ action: 'accept', content });
  }
  const schema = value.requestedSchema;
  const entries = Object.entries(schema.properties);
  // The adapter's free-text "Other" travels under the name `question_<n>_custom`; the card pairs
  // it with `question_<n>` and draws it under that question's chips, still keyed as the Agent
  // named it — picking a chip never clears it, the adapter reads it as that option's note.
  const others = new Map(entries.filter(([name]) => /^question_\d+$/.test(name) && entries.some(([candidate]) => candidate === `${name}_custom`)).map(([name]) => [name, { name: `${name}_custom`, field: schema.properties[`${name}_custom`]! }]));
  const carried = new Set([...others.values()].map(other => other.name));
  const fields = <>{entries.filter(([name]) => !carried.has(name)).map(([name, field]) => {
    const other = others.get(name);
    return <Fragment key={name}>
      <FieldControl id={`input-${value.id}-${name}`} name={name} field={field} content={content} errors={errors} required={schema.required?.includes(name) === true} disabled={disabled} change={change} />
      {other && <FieldControl id={`input-${value.id}-${other.name}`} name={other.name} field={other.field} title="其他" content={content} errors={errors} required={schema.required?.includes(other.name) === true} disabled={disabled} change={change} />}
    </Fragment>;
  })}</>;
  return <article className={styles.article} data-input-key={value.id}>
    <form className={styles.form} aria-label="结构化输入表单" noValidate onSubmit={submit}>
      <div className={styles.strip}><span className={`${styles.dot} ${busy ? styles.ongoing : styles.question}`} aria-hidden="true" />{busy ? '正在发送你的回答…' : 'Agent 需要你补充信息'}</div>
      <div className={styles.body}>
        {headingRef && <h3 ref={headingRef} tabIndex={-1} className={styles.heading}>信息请求：{value.title}</h3>}
        <div className={styles.headline}>{value.title}</div>
        {schema.description && <p className={styles.description}>{schema.description}</p>}
        <p className={styles.source}>来源：{value.source.providerId}{value.source.toolCallId ? ` · 工具 ${value.source.toolCallId}` : ''}。仅用于工作信息，请勿填写密码、密钥或支付凭据。</p>
        {fields}
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.reject} disabled={disabled} onClick={() => void send({ action: 'decline' })}>跳过</button>
        {attempt && !busy && <button type="button" className={styles.reject} onClick={() => void send(attempt.submission, true)}>重试同一响应</button>}
        <button type="submit" className={styles.allow} disabled={disabled}>发送回答</button>
      </div>
    </form>
    {(error || errors['']) && <p role="alert" className={styles.error}>{error || errors['']}</p>}
  </article>;
}

function Settled({ state, title }: { state: StructuredInput['state']; title: string }) {
  // The article shell keeps a settled request addressable where its card used to be; the status
  // line inside carries what became of it.
  return <article className={styles.article} data-interaction-state={state}><p className={styles.settled} role="status"><span>{labels[state]}</span><span className={styles.settledTitle}>{title}</span>{settledNotes[state] && <span className={styles.settledNote}>{settledNotes[state]}</span>}</p></article>;
}

/** Every question that waits for the reader, as a card; then what became of the ones settled in
 * the Turn on screen. The request the address names is drawn by the form view below, focused. */
export function InputCards({ runtime }: ViewProps) {
  const { values, requested, diagnostics, historyError, truncated } = useRequests(runtime, 'input', structuredInputSchema.parse);
  const turn = useCurrentTurn(runtime);
  const waiting = values.filter(value => value.state === 'pending');
  const responding = values.filter(value => value.state === 'responding');
  const settled = values.filter(value => value.turnId === turn && value.state !== 'pending' && value.state !== 'responding');
  if (!waiting.length && !responding.length && !settled.length && !diagnostics.length && !historyError) return null;
  return <section className={styles.cards} aria-label="信息请求">
    {diagnostics.map(value => <p className={styles.diagnostic} role="status" key={value.id}>{value.message}</p>)}
    {responding.map(value => <Settled key={value.id} state={value.state} title={value.title} />)}
    {waiting.filter(value => value.id !== requested).map(value => <FormCard key={value.id} runtime={runtime} value={value} stale={Boolean(historyError)} />)}
    {runtime.renderView(STRUCTURED_FORM)}
    {settled.map(value => <Settled key={value.id} state={value.state} title={value.title} />)}
    {truncated && <p className={styles.note}>较早的信息请求历史已截断；有效请求优先显示。</p>}
    {historyError && <p role="alert" className={styles.error}>{historyError}</p>}
  </section>;
}

/** The request the address names, with its heading focused: where a link or the pending page lands. */
export function StructuredForm({ runtime, context }: ViewProps) {
  const { selected, requested, actionError: queryError, opening } = useRequests(runtime, 'input', structuredInputSchema.parse, context);
  const heading = useRequestFocus(context == null ? selected?.id : undefined);
  // While the exact read of the named request fails, the last known copy stays on screen, closed
  // (stale), so the reader neither loses their draft nor submits into an unreadable request.
  const [retained, setRetained] = useState<StructuredInput>();
  useEffect(() => { if (selected) setRetained(selected); }, [selected]);
  const value = selected ?? (requested && retained?.id === requested ? retained : undefined);
  if (!value) return <>{opening && <p role="status" className={styles.note}>正在读取信息请求…</p>}{queryError && <p role="alert" className={styles.error}>{queryError}</p>}</>;
  return <>
    {value.state === 'pending' ? <FormCard runtime={runtime} value={value} headingRef={heading} stale={Boolean(queryError) || opening} /> : <Settled state={value.state} title={value.title} />}
    {queryError && <p role="alert" className={styles.error}>{queryError}</p>}
  </>;
}
