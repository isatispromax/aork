import { afterEach, expect, test, vi } from 'vitest';
import { createUnreadBadge } from '../apps/desktop/src/unread-badge.js';

const source = { origin: 'https://local.aork.test', cookie: 'aork-session=test' };
const log = { file: '', write() {} };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { resolve, promise };
}

test('the Dock badge uses the exact Host count and coalesces unread invalidations', async () => {
  const first = deferredResponse();
  const fetch = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ count: 67, items: [] }))
    .mockResolvedValueOnce(Response.json({ count: 0, items: [] }));
  vi.stubGlobal('fetch', fetch);
  const setCount = vi.fn();
  const badge = createUnreadBadge({ source, log, setCount });

  badge.refresh();
  badge.refresh();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(fetch.mock.calls[0]?.[0].toString()).toBe(`${source.origin}/api/queries/workbench.unread`);
  expect(fetch.mock.calls[0]?.[1].headers.Cookie).toBe(source.cookie);
  badge.refresh();
  badge.refresh();
  first.resolve(Response.json({ count: 3 }));
  await vi.waitFor(() => expect(setCount).toHaveBeenCalledExactlyOnceWith(67));
  expect(fetch).toHaveBeenCalledTimes(2);

  badge.refresh();
  await vi.waitFor(() => expect(setCount.mock.calls).toEqual([[67], [0]]));
  badge.stop();
});

test('a stopped Host clears the Dock badge and its late answer cannot overwrite the next Host', async () => {
  const old = deferredResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ count: 4 }))
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(Response.json({ count: 2 }));
  vi.stubGlobal('fetch', fetch);
  const setCount = vi.fn();
  const previous = createUnreadBadge({ source, log, setCount });
  previous.refresh();
  await vi.waitFor(() => expect(setCount).toHaveBeenCalledWith(4));
  previous.refresh();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  previous.stop();
  expect(fetch.mock.calls[1]?.[1].signal.aborted).toBe(true);

  const next = createUnreadBadge({ source: { ...source, origin: 'https://remote.aork.test' }, log, setCount });
  next.refresh();
  await vi.waitFor(() => expect(setCount.mock.calls).toEqual([[4], [0], [2]]));
  old.resolve(Response.json({ count: 12 }));
  previous.refresh();
  await new Promise(resolve => setImmediate(resolve));
  expect(setCount.mock.calls).toEqual([[4], [0], [2]]);
  expect(fetch).toHaveBeenCalledTimes(3);
  next.stop();
});

test('a transient query error is retried and an invalidation supersedes a scheduled retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ count: 8 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ count: 5 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ count: 0 }));
  vi.stubGlobal('fetch', fetch);
  const setCount = vi.fn();
  const badge = createUnreadBadge({ source, log, setCount });

  badge.refresh();
  await vi.advanceTimersByTimeAsync(0);
  badge.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(setCount.mock.calls).toEqual([[8]]);
  await vi.advanceTimersByTimeAsync(250);
  expect(setCount.mock.calls).toEqual([[8], [5]]);

  badge.refresh();
  await vi.advanceTimersByTimeAsync(0);
  badge.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(setCount.mock.calls).toEqual([[8], [5], [0]]);
  badge.stop();
});

test('retries are bounded and Host shutdown cancels a scheduled retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
  vi.stubGlobal('fetch', fetch);
  const setCount = vi.fn();
  const badge = createUnreadBadge({ source, log, setCount });

  badge.refresh();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(4);
  badge.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(5);
  badge.stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(setCount).not.toHaveBeenCalled();
});
