import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export function scrollToReply(target: HTMLElement) {
  target.scrollIntoView({ block: 'start', inline: 'nearest' });
}

/** Follow new content at the end of the reading column and release when the reader scrolls away. */
export function useTranscriptFollow(enabled = true) {
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // Our scroll event can arrive after new content has already grown the column. Compare
  // its position with the last write before treating that event as a reader gesture.
  const pinnedAt = useRef(0);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const landAtBottom = useCallback((node: HTMLDivElement) => {
    node.scrollTop = node.scrollHeight;
    pinnedAt.current = node.scrollTop;
  }, []);
  useLayoutEffect(() => {
    if (!body || !enabled) return;
    const measure = () => {
      const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
      if (stick.current && distance >= 24 && body.scrollTop === pinnedAt.current) {
        landAtBottom(body);
        setAway(false);
        return;
      }
      stick.current = distance < 24;
      setAway(!stick.current);
      if (stick.current) pinnedAt.current = body.scrollTop;
    };
    const resize = new ResizeObserver(() => {
      // The reader can move the viewport before that gesture's scroll event arrives.
      if (stick.current && body.scrollTop === pinnedAt.current) landAtBottom(body);
    });
    resize.observe(body, { box: 'border-box' });
    // The column and composer can grow without resizing the viewport.
    for (const child of body.children) resize.observe(child, { box: 'border-box' });
    body.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      resize.disconnect();
      body.removeEventListener('scroll', measure);
    };
  }, [body, enabled, landAtBottom]);
  const jump = useCallback(() => {
    if (!body) return;
    stick.current = true;
    landAtBottom(body);
    setAway(false);
  }, [body, landAtBottom]);
  const revealReply = useCallback((target: HTMLElement) => {
    scrollToReply(target);
    if (!body) return;
    const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
    stick.current = distance < 24;
    pinnedAt.current = body.scrollTop;
    setAway(!stick.current);
  }, [body]);
  return { body: setBody, away, jump, revealReply };
}
