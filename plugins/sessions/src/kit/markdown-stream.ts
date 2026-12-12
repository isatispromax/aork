/** Patch the sanitized tree in place, keeping code viewports and controls between chunks. */
const textRuns = new WeakSet<Node>();
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const maxRevealDelay = 250;

type Reveal = HTMLElement[] | undefined;
type RevealClock = { tail: number; arrival?: number; rate?: number; gap?: number };

/** Adapted from ZCode's MessageResponse reveal scheduler (Apache-2.0). The delay
 * depends on recent arrivals and stays bounded. All of the text is already laid out. */
function scheduleReveal(nodes: HTMLElement[], clock: RevealClock) {
  const now = performance.now();
  const intervalPerUnit = clock.rate ? 1 / clock.rate : 30 / nodes.length;
  const lag = Math.min(maxRevealDelay, Math.max(80, 6 * intervalPerUnit, 1.5 * (clock.gap ?? 0)));
  const tail = Math.max(now, clock.tail);
  const ceiling = Math.max(0, now + maxRevealDelay - tail);
  const spread = Math.min(ceiling, Math.max(15, now + lag - tail));
  const step = Math.min(40, spread / nodes.length);
  const start = Math.max(now, clock.tail + step);
  nodes.forEach((node, index) => {
    node.style.setProperty('--md-reveal-delay', `${start + index * step - now}ms`);
  });
  clock.tail = start + (nodes.length - 1) * step;

  if (clock.arrival !== undefined && now - clock.arrival <= 300) {
    const gap = Math.max(10, now - clock.arrival);
    const rate = nodes.length / gap;
    clock.gap = clock.gap === undefined ? gap : 0.7 * clock.gap + 0.3 * gap;
    clock.rate = clock.rate === undefined ? rate : 0.7 * clock.rate + 0.3 * rate;
  }
  clock.arrival = now;
}

function appendProse(run: HTMLElement, text: string, reveal: HTMLElement[]) {
  for (const { segment, isWordLike } of words.segment(text)) {
    const units = !segment.trim() || isWordLike && !eastAsian.test(segment)
      ? [segment]
      : Array.from(graphemes.segment(segment), item => item.segment);
    for (const unit of units) {
      if (!unit.trim()) {
        run.append(unit);
        continue;
      }
      const span = document.createElement('span');
      span.setAttribute('data-md-reveal', '');
      span.textContent = unit;
      run.append(span);
      reveal.push(span);
    }
  }
}

function animatedText(text: Text, previous: Text | undefined, reveal: HTMLElement[]): HTMLElement {
  const run = document.createElement('span');
  const settled = previous?.data.length ?? 0;
  textRuns.add(run);
  if (previous) run.append(previous);
  appendProse(run, text.data.slice(settled), reveal);
  return run;
}

function sameElement(current: Element, next: Element): boolean {
  return current.nodeName === next.nodeName && current.namespaceURI === next.namespaceURI
    && current.attributes.length === next.attributes.length
    && [...next.attributes].every(attr => (attr.localName === 'aria-pressed' && next.hasAttribute('data-md-wrap'))
      || current.getAttributeNS(attr.namespaceURI, attr.localName) === attr.value);
}

function revealsChildren(element: Element): boolean {
  return element.namespaceURI === 'http://www.w3.org/1999/xhtml' && element.nodeName !== 'PRE'
    && !element.hasAttribute('data-md-code-header');
}

function prepare(node: ChildNode, reveal: Reveal): ChildNode {
  if (!reveal) return node;
  if (node instanceof Text && node.data.trim()) return animatedText(node, undefined, reveal);
  if (node instanceof Element && revealsChildren(node)) {
    for (const child of [...node.childNodes]) {
      const next = prepare(child, reveal);
      if (next !== child) child.replaceWith(next);
    }
  }
  return node;
}

function isSelected(node: Node): boolean {
  const selection = document.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(node, true));
}

/** Finish any grapheme or Latin word that the previous chunk began. */
function textContinuation(text: string, offset: number): string {
  const word = words.segment(text).containing(offset - 1);
  const unit = word?.isWordLike && !eastAsian.test(word.segment)
    ? word
    : graphemes.segment(text).containing(offset - 1);
  return unit ? text.slice(offset, unit.index + unit.segment.length) : '';
}

function updateText(current: ChildNode, next: Text, streaming: boolean, reveal: Reveal) {
  if (current instanceof Text) {
    const previous = current.data;
    if (previous === next.data) return;
    if (!next.data.startsWith(previous)) {
      current.data = next.data;
      return;
    }
    const suffix = next.data.slice(previous.length);
    if (!reveal || !suffix.trim() || isSelected(current)) {
      current.appendData(suffix);
      return;
    }
    const continuation = textContinuation(next.data, previous.length);
    if (continuation) current.appendData(continuation);
    if (current.data === next.data) return;
    // Seat the wrapper first so the existing text node can move into it.
    const anchor = document.createComment('');
    current.before(anchor);
    anchor.replaceWith(animatedText(next, current, reveal));
    return;
  }
  const previous = current.textContent ?? '';
  if (previous === next.data && (streaming || isSelected(current))) return;
  if (streaming && current instanceof HTMLElement && next.data.startsWith(previous)) {
    if (!reveal) { current.append(next.data.slice(previous.length)); return; }
    const continuation = textContinuation(next.data, previous.length);
    if (continuation) {
      const last = current.lastChild;
      const tail = last instanceof HTMLElement ? last.lastChild : last;
      if (tail instanceof Text) tail.appendData(continuation);
      else current.append(continuation);
    }
    appendProse(current, next.data.slice(previous.length + continuation.length), reveal);
  } else current.replaceWith(next);
}

function updateChildren(current: Element, next: Element, streaming: boolean, reveal: Reveal) {
  let live = current.firstChild;
  for (const incoming of [...next.childNodes]) {
    if (!live) {
      current.append(prepare(incoming, reveal));
      continue;
    }
    const sibling = live.nextSibling;
    if (incoming instanceof Text && (live instanceof Text || textRuns.has(live))) {
      updateText(live, incoming, streaming, reveal);
    } else if (live instanceof Element && incoming instanceof Element && sameElement(live, incoming)) {
      // Code controls own their click state and handlers.
      if (!(live instanceof HTMLButtonElement) && !live.isEqualNode(incoming)) {
        updateChildren(live, incoming, streaming, revealsChildren(incoming) ? reveal : undefined);
      }
    } else if (!live.isEqualNode(incoming)) {
      // When a bare Markdown marker becomes a heading or list, its prose is all new.
      // Reclassification of established text keeps the previously readable content visible.
      const marker = live instanceof Element && live.tagName === 'P'
        && /^(?:#{1,6}|[-+*]|\d{1,9}[.)])$/.test(live.textContent?.trim() ?? '');
      live.replaceWith(prepare(incoming, marker ? reveal : undefined));
    }
    live = sibling;
  }
  while (live) {
    const sibling = live.nextSibling;
    live.remove();
    live = sibling;
  }
}

export function createMarkdownRenderer(root: HTMLElement) {
  let clock: RevealClock = { tail: 0 };
  return {
    update(next: Element, streaming: boolean, animate: boolean) {
      const reveal: Reveal = animate ? [] : undefined;
      // A replacement or settled reply removes wrappers and discards the old schedule.
      updateChildren(root, next, streaming && animate, reveal);
      if (reveal?.length) scheduleReveal(reveal, clock);
      if (!animate) clock = { tail: 0 };
    },
  };
}
