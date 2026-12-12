/** Conversation Markdown. Marked parses the reply and DOMPurify sanitises the result before it
 * enters the live DOM. The sanitiser needs a DOM: where it cannot run, nothing is rendered. */
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { createMarkdownRenderer } from './markdown-stream.js';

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
  FORBID_ATTR: ['srcset', 'data-md-code', 'data-md-code-header', 'data-md-wrap', 'data-md-reveal'],
  ALLOWED_URI_REGEXP: /^(?:https?:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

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
    scroll.className = cx(css.tableScroll);
    table.replaceWith(scroll);
    scroll.append(table);
  }
}

function parseMarkdown(text: string): Element | null {
  if (!DOMPurify.isSupported) return null;
  const body = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: false }), { ...SANITIZE, RETURN_DOM: true });
  if (body !== null) tidy(body);
  return body;
}

/** Markdown as sanitised HTML, without the interactive code cards. */
export function renderMarkdown(text: string): string {
  return parseMarkdown(text)?.innerHTML ?? '';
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

const codeControlPaths = {
  copy: 'M6 4V3a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-1M3 5h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  copied: 'M3 8l3 3 7-7',
  failed: 'M8 3v6m0 3h.01',
  wrap: 'M2 4h12M2 8h9a3 3 0 0 1 0 6H8m2-2-2 2 2 2M2 12h3',
};

function codeControl(label: string, icon: keyof typeof codeControlPaths) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', codeControlPaths[icon]);
  svg.append(path);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = cx(css.codeControl);
  button.setAttribute('aria-label', label);
  button.title = label;
  button.append(svg);
  return { button, path };
}

/** A copy button that confirms in place, then returns to rest. */
function copyButton(): HTMLButtonElement {
  const { button, path } = codeControl('复制代码', 'copy');
  let timer: number | undefined;
  button.addEventListener('click', () => {
    const source = button.closest('[data-md-code]')?.querySelector('pre');
    if (!source) return;
    void writeToClipboard(textOf(source)).then((copied) => {
      path.setAttribute('d', codeControlPaths[copied ? 'copied' : 'failed']);
      path.setAttribute('data-state', copied ? 'copied' : 'failed');
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        path.setAttribute('d', codeControlPaths.copy);
        path.removeAttribute('data-state');
      }, 1500);
    });
  });
  return button;
}

function wrapButton(): HTMLButtonElement {
  const { button } = codeControl('自动换行', 'wrap');
  button.setAttribute('data-md-wrap', '');
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
  });
  return button;
}

type Highlights = Map<string, string>;
const LIVE_HIGHLIGHT_LIMIT = 24_000;
const LIVE_REVEAL_LIMIT = 2_000;

/** Highlight each fence as it grows. Completed fences reuse their markup on later chunks. */
function enhanceCodeBlocks(root: Element, previous: Highlights, streaming: boolean): Highlights {
  const highlights: Highlights = new Map();
  for (const pre of [...root.querySelectorAll<HTMLElement>('pre')]) {
    const first = pre.firstElementChild;
    const code = first instanceof HTMLElement && first.tagName === 'CODE' ? first : undefined;
    const language = [...(code?.classList ?? [])].find((name) => name.startsWith('language-'))?.slice('language-'.length);
    // Only pure text is highlighted: a fence's content never holds markup, so a block that does came
    // from raw HTML, and a grammar that throws leaves even a clean block plain.
    if (code !== undefined && language !== undefined && code.childElementCount === 0 && hljs.getLanguage(language) !== undefined) {
      code.classList.add('hljs', `language-${language}`);
      try {
        // highlight() escapes every character of the source, so its markup is safe to set. It is
        // used over highlightElement() because that reads a block's language off its class with a
        // detector that stops at the first character outside words and dashes: `c++` and `c#`
        // would read as `c`, and the block would stay plain with a warning in the console.
        const source = code.textContent ?? '';
        // Keep a growing, unusually long fence responsive. The live preview highlights the first
        // complete lines within the limit and appends the remaining text; settle highlights it all.
        const end = streaming && source.length > LIVE_HIGHLIGHT_LIMIT ? source.lastIndexOf('\n', LIVE_HIGHLIGHT_LIMIT) + 1 : source.length;
        if (end > 0) {
          const prefix = source.slice(0, end);
          const key = `${language}\0${prefix}`;
          const highlighted = highlights.get(key) ?? previous.get(key) ?? hljs.highlight(prefix, { language, ignoreIllegals: true }).value;
          if (streaming) highlights.set(key, highlighted);
          code.innerHTML = highlighted;
          if (end < source.length) code.append(source.slice(end));
        }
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
    label.textContent = language ?? 'text';
    const controls = document.createElement('div');
    controls.className = cx(css.codeControls);
    controls.append(wrapButton(), copyButton());
    bar.append(label, controls);
    pre.replaceWith(block);
    block.append(bar, pre);
  }
  return highlights;
}

export interface MarkdownProps {
  /** The reply's Markdown source. */
  text: string;
  /** The last block is still receiving chunks. */
  streaming?: boolean | undefined;
  /** Reveal newly streamed prose at a staggered pace. */
  reveal?: boolean | undefined;
  /** Existing content on the first snapshot is already settled visually. */
  revealOnMount?: boolean | undefined;
  className?: string | undefined;
}

/** Render Markdown as sanitised HTML. */
export const Markdown = memo(function Markdown({ text, streaming = false, reveal = false, revealOnMount = true, className }: MarkdownProps) {
  // Match ZCode's live assembly cadence. Chunks refresh the pending text within the window.
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    latest.current = text;
    if (!streaming) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      setShown(text);
      return;
    }
    if (timer.current !== undefined || latest.current === shown) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setShown(latest.current);
    }, 30);
  }, [text, streaming, shown]);
  useEffect(() => () => { window.clearTimeout(timer.current); timer.current = undefined; }, []);
  const source = streaming ? shown : text;
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<{ source: string; streaming: boolean; highlights: Highlights } | undefined>(undefined);
  const renderer = useRef<ReturnType<typeof createMarkdownRenderer> | undefined>(undefined);
  useLayoutEffect(() => {
    const root = ref.current;
    const prior = previous.current;
    if (!root || (prior?.source === source && prior.streaming === streaming)) return;
    const body = parseMarkdown(source);
    if (!body) return;
    // A catch-up snapshot can contain far more than one live batch.
    const animate = reveal && streaming && (prior ? source.startsWith(prior.source) : revealOnMount)
      && source.length - (prior?.source.length ?? 0) <= LIVE_REVEAL_LIMIT
      && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    const highlights = enhanceCodeBlocks(body, prior?.highlights ?? new Map(), streaming);
    const current = renderer.current ??= createMarkdownRenderer(root);
    current.update(body, streaming, animate);
    previous.current = { source, streaming, highlights };
  }, [source, streaming, reveal, revealOnMount]);
  return <div ref={ref} className={cx(css.body, className)} data-streaming={streaming || undefined} />;
});
