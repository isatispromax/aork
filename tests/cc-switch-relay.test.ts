import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import { createNativeCcSwitch } from '../plugins/cc-switch/src/native.js';
import { CC_SWITCH_COMMIT, ccSwitchNativeDataDirectory } from '../plugins/cc-switch/src/paths.js';
import { startRelay } from '../plugins/cc-switch/src/relay.js';

test('CC Switch is responsive only while the native relay polls recently', async () => {
  const relay = await startRelay();
  const endpoint = `http://127.0.0.1:${relay.port}/relay`;
  const origin = 'tauri://localhost';
  const post = (body: Record<string, unknown>) => fetch(endpoint, {
    method: 'POST', headers: { origin }, body: JSON.stringify({ token: relay.token, ...body }),
  });

  try {
    expect(relay.isResponsive()).toBe(false);
    expect((await post({ type: 'poll', token: '0'.repeat(64) })).status).toBe(403);
    expect(relay.isResponsive()).toBe(false);

    const firstPoll = post({ type: 'poll' });
    const firstResult = relay.invoke('get_init_error');
    await relay.ready;
    const firstCall = await (await firstPoll).json() as { call: { id: number; command: string } };
    expect(firstCall.call.command).toBe('get_init_error');
    await post({ type: 'result', id: firstCall.call.id, ok: true, result: null });
    await expect(firstResult).resolves.toBeNull();
    expect(relay.isResponsive()).toBe(true);
    expect(relay.hasPendingWrites()).toBe(false);

    const writePoll = post({ type: 'poll' });
    const writeResult = relay.invoke('save_settings');
    const writeCall = await (await writePoll).json() as { call: { id: number } };
    expect(relay.hasPendingWrites()).toBe(true);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 21_000);
    try {
      expect(relay.isResponsive()).toBe(false);
      expect(relay.hasPendingWrites()).toBe(true);
    }
    finally { clock.mockRestore(); }
    await post({ type: 'result', id: writeCall.call.id, ok: true, result: null });
    await expect(writeResult).resolves.toBeNull();
    expect(relay.hasPendingWrites()).toBe(false);
  } finally { relay.close(); }
  expect(relay.isResponsive()).toBe(false);
});

test('only the model catalog can use compressed results and its expanded size stays bounded', async () => {
  const relay = await startRelay();
  const encoded = (text: string | Buffer) => gzipSync(text).toString('base64');

  async function response(command: string, result: string) {
    const post = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${relay.port}/relay`, {
      method: 'POST', headers: { origin: 'tauri://localhost' }, body: JSON.stringify({ token: relay.token, ...body }),
    });
    const resultPromise = relay.invoke(command).catch(error => error);
    const { call } = await (await post({ type: 'poll' })).json() as { call: { id: number } };
    const body = await post({ type: 'result', id: call.id, ok: true, encoding: 'gzip+base64', result });
    expect(body.status).toBe(200);
    await body.json();
    return resultPromise;
  }

  try {
    const catalog = JSON.stringify({ models: '价格'.repeat(1_000_000) });
    expect(Buffer.byteLength(catalog)).toBeGreaterThan(4 * 1024 * 1024);
    expect(await response('fetch_models_dev', encoded(catalog))).toBe(catalog);
    expect(await response('get_providers', encoded('{}'))).toEqual(new Error('Unsupported CC Switch command result encoding'));
    expect(await response('fetch_models_dev', encoded(Buffer.alloc(32 * 1024 * 1024 + 1, 0x20))))
      .toEqual(new Error('CC Switch 模型目录无法解压，或超出 32 MiB 上限。'));
  } finally { relay.close(); }
});

test.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('a new CC Switch read replaces a native relay that stopped polling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-cc-switch-recovery-'));
  const dependency = join(directory, 'dependency');
  const home = join(directory, 'native-home');
  const native = createNativeCcSwitch(home);
  const relayFile = join(ccSwitchNativeDataDirectory(home), 'relay.json');
  const node = `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { port, token } = JSON.parse(readFileSync(${JSON.stringify(relayFile)}, 'utf8'));
const send = (body) => fetch('http://127.0.0.1:' + port + '/relay', {
  method: 'POST', headers: { origin: 'tauri://localhost' }, body: JSON.stringify({ token, ...body }),
}).then(response => response.json());
(async () => {
  for (;;) {
    const reply = await send({ type: 'poll' });
    if (reply.closed) return;
    const call = reply.call;
    if (!call) continue;
    const result = call.command === 'get_global_proxy_config' ? { listenPort: 0 } : null;
    await send({ type: 'result', id: call.id, ok: true, result });
    if (call.command === 'suspend_for_test') await new Promise(() => setInterval(() => {}, 1_000));
    if (call.command === 'plugin:process|exit') return;
  }
})().catch(() => { process.exitCode = 1; });
`;
  vi.stubEnv('AORK_CC_SWITCH_DEPENDENCY', dependency);
  vi.stubEnv('DISPLAY', ':1000');
  try {
    await mkdir(dependency);
    await Promise.all([
      writeFile(join(dependency, 'dependency.json'), JSON.stringify({ commit: CC_SWITCH_COMMIT, platform: process.platform, arch: process.arch })),
      writeFile(join(dependency, 'renderer.html'), '<html></html>'),
      writeFile(join(dependency, 'cc-switch'), node, { mode: 0o700 }),
    ]);
    const first = await native.ensureRunning();
    expect(native.status().state).toBe('running');
    expect(await native.ensureRunning({ verify: true })).toBe(first);
    await first.invoke('suspend_for_test');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 21_000);
    let second: Awaited<ReturnType<typeof native.ensureRunning>>;
    try {
      expect(native.status().state).toBe('ready');
      const recovering = native.ensureRunning();
      expect(native.ensureRunning()).toBe(recovering);
      second = await recovering;
    } finally { clock.mockRestore(); }
    expect(second).not.toBe(first);
    expect(first.isResponsive()).toBe(false);
    expect(second.isResponsive()).toBe(true);
    await expect(second.invoke('get_init_error')).resolves.toBeNull();
  } finally {
    await native.dispose();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
