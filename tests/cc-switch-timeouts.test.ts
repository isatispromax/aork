import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { CC_SWITCH_TOOL_IDS } from '@aork/contracts/agent';
import { slowQueryTimeouts } from '../plugins/cc-switch/src/command-timeouts.js';
import { startRelay } from '../plugins/cc-switch/src/relay.js';

vi.mock('node:http', () => ({
  createServer: () => Object.assign(new EventEmitter(), {
    listen(_port: number, _host: string, ready: () => void) { ready(); },
    address: () => ({ port: 1 }),
    close() {},
    closeIdleConnections() {},
  }),
}));

test.each(['fetch_models_dev', 'get_tool_versions', 'list_tool_installations', 'prepare_tool_uninstall', 'probe_tool_installations'])(
  '%s gives the relay time to respond before the client aborts', command => {
    expect(slowQueryTimeouts(command, { tools: ['codebuddy'] })).toEqual({ relayMs: 70_000, clientMs: 75_000 });
  },
);

test('batch diagnostics scale with the tool list and stay below the iframe deadline', () => {
  const full = slowQueryTimeouts('probe_tool_installations', { tools: CC_SWITCH_TOOL_IDS })!;
  expect(full.relayMs).toBeGreaterThan(70_000);
  expect(full.clientMs).toBeGreaterThan(full.relayMs);
  expect(full.clientMs).toBeLessThan(660_000);
  expect(slowQueryTimeouts('probe_tool_installations')!.clientMs).toBeGreaterThanOrEqual(full.clientMs);
  expect(slowQueryTimeouts('probe_tool_installations', { tools: Array(500) })!.clientMs).toBeLessThan(660_000);
  expect(slowQueryTimeouts('get_settings')).toBeUndefined();
  expect(slowQueryTimeouts('run_tool_lifecycle_action')).toBeUndefined();
});

test('full diagnostics outlive the default relay timeout while explicit deadlines and installer locks are preserved', async () => {
  vi.useFakeTimers();
  const relay = await startRelay();
  try {
    const args = { tools: [...CC_SWITCH_TOOL_IDS] };
    const failed = vi.fn();
    const watch = (command: string, timeout?: number) => relay.invoke(command, args, timeout).catch(() => failed(command));
    const pending = [
      watch('get_settings'), watch('probe_tool_installations'), watch('get_tool_versions', 500),
      watch('run_tool_lifecycle_action', 500),
    ];
    await vi.advanceTimersByTimeAsync(500);
    expect(failed.mock.calls).toEqual([['get_tool_versions']]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failed.mock.calls).toEqual([['get_tool_versions'], ['get_settings']]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(failed.mock.calls).toEqual([['get_tool_versions'], ['get_settings'], ['probe_tool_installations']]);
    relay.close();
    await Promise.all(pending);
    expect(failed).toHaveBeenLastCalledWith('run_tool_lifecycle_action');
  } finally {
    relay.close();
    vi.useRealTimers();
  }
});
