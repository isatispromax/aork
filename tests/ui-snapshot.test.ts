import { afterEach, expect, test, vi } from 'vitest';
import { createUiRuntime } from '@aork/ui';
import { API_VERSION, SDK_VERSION, pluginManifestSchema } from '@aork/sdk';
import type { ClientPluginContext } from '@aork/sdk/client';

const address = new URL('http://127.0.0.1:12345/');
const client = '/plugins/' + 'a'.repeat(64) + '/client.js';

async function openWorkbench() {
  vi.useFakeTimers();
  vi.stubGlobal('AbortSignal', {}); // Older WebViews expose no AbortSignal.any.
  vi.stubGlobal('location', address);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { onLine: false });
  vi.stubGlobal('WebSocket', class { close() {} });
  vi.doMock(address.origin + client, () => ({
    activate(context: ClientPluginContext) {
      context.registerTheme('theme', { version: 1, tokens: {} });
      context.registerIcons('icons', { version: 1, icons: {} });
    },
  }));
  const providers = [{ id: 'theme', contract: 'aork.ui.theme@1' }, { id: 'icons', contract: 'aork.ui.icons@1' }];
  const manifest = pluginManifestSchema.parse({
    manifestVersion: 1, id: 'test', version: '1.0.0', sdkRange: '*', ui: { providers },
  });
  const ui = { providers: { 'aork.ui.theme@1': 'test:theme', 'aork.ui.icons@1': 'test:icons' }, extensions: [], renderers: {} };
  return createUiRuntime({
    apiVersion: API_VERSION, sdkVersion: SDK_VERSION, hostEpoch: 'host', pluginGraphHash: 'graph',
    access: { state: 'authenticated', identity: 'test' },
    profile: { schemaVersion: 1, id: 'test', plugins: [], ui }, ui,
    plugins: [{ id: manifest.id, version: manifest.version, client, styles: [], manifest }],
    diagnostics: [], maintenance: { command: '' },
  });
}

afterEach(() => {
  vi.doUnmock(address.origin + client);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('a WebView without AbortSignal.any reads the first session snapshot and clears its deadline', async () => {
  const { runtime, dispose } = await openWorkbench();
  try {
    const next = vi.fn();
    const error = vi.fn();
    const fetch = vi.fn(async () => Response.json({ cursor: '1', streamId: 'host', snapshot: { sessions: [] } }));
    vi.stubGlobal('fetch', fetch);
    runtime.observeSnapshot('sessions.overview', {}, { next, error });
    await vi.advanceTimersByTimeAsync(0);
    expect(error).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith({ sessions: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1); // Only the access refresh interval remains.
  } finally { await dispose(); }
});

test('a refused event connection refreshes saved replies before retrying instead of replaying a stale cursor forever', async () => {
  const { runtime, dispose } = await openWorkbench();
  try {
    let disconnect: () => void;
    vi.stubGlobal('WebSocket', class {
      onclose?: () => void;
      constructor() { disconnect = () => this.onclose?.(); }
      close() {}
    });
    const next = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ cursor: '1', streamId: 'host', snapshot: { posts: [] } }))
      .mockResolvedValueOnce(Response.json({ cursor: '2', streamId: 'host', snapshot: { posts: ['reply'] } }));
    vi.stubGlobal('fetch', fetch);
    runtime.observeSnapshot('bots.posts', { groupId: 'group' }, { next });
    await vi.advanceTimersByTimeAsync(0);
    expect(next).toHaveBeenLastCalledWith({ posts: [] });
    disconnect!();
    await vi.advanceTimersByTimeAsync(250);
    expect(next).toHaveBeenLastCalledWith({ posts: ['reply'] });
  } finally { await dispose(); }
});

test('stopping an observer cancels its own request while other reads still time out', async () => {
  const { runtime, dispose } = await openWorkbench();
  try {
    const reads: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      reads.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const error = vi.fn();
    const observer = { next: vi.fn(), error };
    const stop = runtime.observeSnapshot('sessions.overview', {}, observer);
    runtime.observeSnapshot('sessions.timeline', { sessionId: 'a' }, observer);
    await stop();
    expect(reads.map(signal => signal.aborted)).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'TimeoutError' }));
    expect(observer.next).not.toHaveBeenCalled();
  } finally { await dispose(); }
  expect(vi.getTimerCount()).toBe(0);
});
