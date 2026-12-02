/** An Agent's reply as Markdown, in the look of deepseek-harness ui-primitives markdown (MIT):
 * `MarkdownText.module.css` for the prose, `CodeBlock.module.css` for the fenced block. marked parses,
 * DOMPurify sanitises, and only the sanitised result is set as HTML. Browser only — the sanitiser
 * needs a DOM: where it cannot run, nothing is rendered. */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { Config } from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import cssGrammar from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import markdown from 'highlight.js/lib/languages/markdown';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import go from 'highlight.js/lib/languages/go';
import rust from 'highlight.js/lib/languages/rust';
import java from 'highlight.js/lib/languages/java';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import sql from 'highlight.js/lib/languages/sql';
import yaml from 'highlight.js/lib/languages/yaml';
import diff from 'highlight.js/lib/languages/diff';
import ini from 'highlight.js/lib/languages/ini';
import plaintext from 'highlight.js/lib/languages/plaintext';
import css from './markdown.module.css';
import { cx } from './cx.js';

// One grammar per language an Agent is likely to fence; any other fence stays plain. Registering a
// grammar under its own name brings its aliases (ts, js, sh, md...); the rest are named here.
for (const [name, language] of [
  ['javascript', javascript], ['typescript', typescript], ['json', json], ['css', cssGrammar], ['xml', xml],
  ['markdown', markdown], ['bash', bash], ['python', python], ['go', go], ['rust', rust], ['java', java],
  ['cpp', cpp], ['csharp', csharp], ['sql', sql], ['yaml', yaml], ['diff', diff], ['ini', ini], ['plaintext', plaintext],
] as const) hljs.registerLanguage(name, language);
for (const [name, alias] of [
  ['bash', 'console'], ['bash', 'shell'], ['cpp', 'c'], ['cpp', 'h'], ['javascript', 'node'],
  ['ini', 'conf'], ['ini', 'cfg'], ['ini', 'env'],
] as const) hljs.registerAliases(alias, { languageName: name });

/** What the sanitiser is asked to leave out on top of its own rules: a reply is read, not operated.
 * Its default profile keeps forms and media, so both are named; a URL may only be http(s), or a path,
 * query or fragment on this page. */
const SANITIZE: Config = {
  FORBID_TAGS: ['style', 'iframe', 'form', 'object', 'embed', 'link', 'meta', 'base', 'video', 'audio', 'button', 'textarea', 'select', 'option', 'optgroup', 'dialog', 'canvas', 'marquee'],
  FORBID_ATTR: ['srcset'],
  ALLOWED_URI_REGEXP: /^(?:https?:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

const COPY = '复制';
const COPIED = '已复制';
const COPY_FAILED = '复制失败';

/** Whether a link target stays on the web: http(s) anywhere, or a path or fragment of this page. */
function onWeb(target: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(target, document.baseURI).protocol); }
  catch { return false; }
}

/** The sanitised reply, finished with what the sanitiser cannot judge: a link opens away from this
 * page or comes apart into its text; nothing keeps an anchor name but headings, whose ids are
 * prefixed so a reply cannot clobber the page's; of form controls only task-list checkboxes remain,
 * disabled; and each table gets its scrolling wrapper. */
function tidy(root: Element): void {
  for (const link of [...root.querySelectorAll('a')]) {
    const href = link.getAttribute('href');
    if (href === null || !onWeb(href)) { link.replaceWith(...link.childNodes); continue; }
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  for (const image of [...root.querySelectorAll('img')]) {
    const source = image.getAttribute('src');
    // A refused URL leaves an img without one: there is nothing to show.
    if (source === null || !onWeb(source)) image.remove();
  }
  for (const input of [...root.querySelectorAll('input')]) {
    if (input.getAttribute('type')?.toLowerCase() !== 'checkbox') { input.remove(); continue; }
    for (const { name } of [...input.attributes]) {
      if (name !== 'type' && name !== 'checked' && name !== 'disabled') input.removeAttribute(name);
    }
    input.setAttribute('type', 'checkbox');
    input.setAttribute('disabled', '');
  }
  for (const element of [...root.querySelectorAll<HTMLElement>('[id], [name]')]) {
    const id = element.getAttribute('id');
    if (id !== null) {
      if (/^H[1-6]$/.test(element.tagName)) element.setAttribute('id', `aork-md-${id}`);
      else element.removeAttribute('id');
    }
    element.removeAttribute('name');
  }
  for (const table of [...root.querySelectorAll('table')]) {
    const scroll = document.createElement('div');
    // Few columns, or a table quoted: fill the column rather than sit narrow at the left.
    const widest = Math.max(0, ...[...table.rows].map((row) => row.cells.length));
    scroll.className = cx(css.tableScroll, (widest < 4 || table.closest('blockquote') !== null) && css.tableFill);
    table.replaceWith(scroll);
    scroll.append(table);
  }
}

/** Markdown as sanitised HTML, so callers can test what reaches the page without rendering. */
export function renderMarkdown(text: string): string {
  if (!DOMPurify.isSupported) return '';
  const body = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: false }), { ...SANITIZE, RETURN_DOM: true });
  // The sanitiser answers null for markup it cannot parse.
  if (body === null) return '';
  tidy(body);
  return body.innerHTML;
}

/** The text on the clipboard, if the page may write it. */
async function writeToClipboard(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { return false; }
}

/** A block's text as it reads, without the newline a fence ends on. A DOM that lays nothing out
 * (a test's) has no innerText. */
function textOf(element: HTMLElement): string {
  return ((element as { innerText?: string }).innerText ?? element.textContent ?? '').replace(/\n$/, '');
}

/** A copy button that confirms in place, then returns to rest. */
function copyButton(source: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = cx(css.codeCopy);
  button.setAttribute('aria-label', '复制代码');
  button.textContent = COPY;
  let timer: number | undefined;
  button.addEventListener('click', () => {
    void writeToClipboard(textOf(source)).then((copied) => {
      button.textContent = copied ? COPIED : COPY_FAILED;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { button.textContent = COPY; }, 1500);
    });
  });
  return button;
}

/** Every fenced block gets its card: what has a registered grammar is highlighted, and a bar with
 * the language and a copy button is set on top. Built with DOM APIs inside the HTML React owns:
 * React resets the container only when that HTML changes, and the effect runs again with it. */
function enhanceCodeBlocks(root: HTMLElement): void {
  for (const pre of [...root.querySelectorAll<HTMLElement>('pre')]) {
    if (pre.parentElement?.hasAttribute('data-md-code')) continue;
    const first = pre.firstElementChild;
    const code = first instanceof HTMLElement && first.tagName === 'CODE' ? first : undefined;
    const language = [...(code?.classList ?? [])].find((name) => name.startsWith('language-'))?.slice('language-'.length);
    // Only pure text is highlighted: a fence's content never holds markup, so a block that does came
    // from raw HTML, and a grammar that throws leaves even a clean block plain.
    if (code !== undefined && language !== undefined && code.childElementCount === 0 && hljs.getLanguage(language) !== undefined) {
      try {
        // highlight() escapes every character of the source, so its markup is safe to set. It is
        // used over highlightElement() because that reads a block's language off its class with a
        // detector that stops at the first character outside words and dashes: `c++` and `c#`
        // would read as `c`, and the block would stay plain with a warning in the console.
        const result = hljs.highlight(code.textContent ?? '', { language, ignoreIllegals: true });
        code.innerHTML = result.value;
        code.classList.add('hljs', `language-${language}`);
      } catch { /* plain */ }
    }
    const block = document.createElement('div');
    block.className = cx(css.codeBlock);
    block.setAttribute('data-md-code', '');
    const bar = document.createElement('div');
    bar.className = cx(css.codeBar);
    bar.setAttribute('data-md-code-header', '');
    const label = document.createElement('span');
    label.className = cx(css.codeLanguage);
    label.textContent = language ?? '';
    bar.append(label, copyButton(code ?? pre));
    pre.replaceWith(block);
    block.append(bar, pre);
  }
}

export interface MarkdownProps {
  /** The reply's Markdown source. */
  text: string;
  /** The reply is still arriving: a caret rides the last block. */
  streaming?: boolean | undefined;
  className?: string | undefined;
}

/** Render Markdown as sanitised HTML. */
export const Markdown = memo(function Markdown({ text, streaming = false, className }: MarkdownProps) {
  // A streaming reply renders at most once per three animation frames (dsh's assembly cadence):
  // the first chunk schedules one countdown and chunks arriving under it only refresh the
  // pending text — a throttle, never a cancel-and-restart debounce, so a fast stream keeps
  // committing instead of starving until the end. Settled text renders at once.
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  const frame = useRef(0);
  useEffect(() => {
    latest.current = text;
    if (!streaming) {
      if (frame.current !== 0) { cancelAnimationFrame(frame.current); frame.current = 0; }
      setShown(text);
      return;
    }
    if (frame.current !== 0) return;
    let frames = 0;
    const tick = () => {
      frame.current = 0;
      if (++frames >= 3) { setShown(latest.current); return; }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [text, streaming]);
  // The pending countdown belongs to no chunk: it is only torn down when the component goes away.
  useEffect(() => () => { if (frame.current !== 0) { cancelAnimationFrame(frame.current); frame.current = 0; } }, []);
  // One object per distinct HTML. React sets innerHTML whenever the markup object's identity changes,
  // which would discard the cards on any re-render; the effect runs on exactly the change that resets.
  // A settled render uses the text directly, so the stream's last frame never shows stale content —
  // and the memo depends on that source alone, so the end-of-stream setShown cannot rebuild the
  // markup object and destroy the code blocks the enhancer just carded.
  const source = streaming ? shown : text;
  const markup = useMemo(() => ({ __html: renderMarkdown(source) }), [source]);
  const ref = useRef<HTMLDivElement>(null);
  // While the reply streams the fenced blocks stay bare — their `pre` already wears the card, so
  // nothing flashes — and the final render highlights them and seats the bars in one pass.
  useEffect(() => {
    if (ref.current !== null && !streaming) enhanceCodeBlocks(ref.current);
  }, [markup, streaming]);
  return <div ref={ref} className={cx(css.body, className)} data-streaming={streaming || undefined} dangerouslySetInnerHTML={markup} />;
});
