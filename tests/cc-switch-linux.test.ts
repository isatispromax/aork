import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createNativeCcSwitch } from '../plugins/cc-switch/src/native.js';
import { CC_SWITCH_COMMIT, ccSwitchNativeDataDirectory } from '../plugins/cc-switch/src/paths.js';
import { startRelay } from '../plugins/cc-switch/src/relay.js';

// Keep real subprocess and file handling. The HTTP relay is covered separately.
vi.mock('../plugins/cc-switch/src/relay.js', () => ({ startRelay: vi.fn() }));
const platform = process.platform;
const linuxTest = test.skipIf(platform !== 'darwin' && platform !== 'linux');
let directory: string;
let home: string;
let native: ReturnType<typeof createNativeCcSwitch>;
const record = { commit: CC_SWITCH_COMMIT, platform: 'linux', arch: process.arch };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aork cc-switch linux-'));
  home = join(directory, 'native-home');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  vi.stubEnv('AORK_CC_SWITCH_DEPENDENCY', directory);
  vi.stubEnv('HOME', directory);
  vi.stubEnv('XAUTHORITY', undefined);
  vi.stubEnv('DISPLAY', undefined);
  vi.stubEnv('WAYLAND_DISPLAY', undefined);
  vi.stubEnv('PATH', directory);
  native = createNativeCcSwitch(home);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  await native.dispose();
  await rm(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function prepare() {
  await Promise.all([
    writeFile(join(directory, 'dependency.json'), JSON.stringify(record)),
    writeFile(join(directory, 'renderer.html'), '<html></html>'),
    writeFile(join(directory, 'cc-switch'), `#!/bin/sh
echo "$XAUTHORITY" > authority
echo "X=$DISPLAY Wayland=$WAYLAND_DISPLAY software=$CC_SWITCH_DISABLE_GPU backend=$GDK_BACKEND" > started
while [ ! -f stop ]; do /bin/sleep 0.05; done
echo done > stopped
`, { mode: 0o700 }),
    writeFile(join(directory, 'Xvfb'), '', { mode: 0o700 }),
    writeFile(join(directory, 'xvfb-run'), `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = "-a" ] || exit 1
[ -z "$XAUTHORITY" ] || exit 1
DISPLAY=:1001 XAUTHORITY="$HOME/xvfb.auth" "$2"
`, { mode: 0o700 }),
  ]);
}

linuxTest('checks the Linux bundle before requesting a display and rechecks on retry', async () => {
  expect(native.status()).toMatchObject({ state: 'unconfigured', message: expect.stringContaining('cc-switch:prepare') });
  await writeFile(join(directory, 'dependency.json'), JSON.stringify({ ...record, platform: 'darwin' }));
  expect(native.status().message).toContain('不匹配');
  await prepare();
  expect(native.isAvailable()).toBe(false);
  expect(native.rendererPath()).toBeUndefined();
  expect(native.status().message).toContain('xauth');
  await expect(native.ensureRunning()).rejects.toThrow('xvfb-run');
  expect(startRelay).not.toHaveBeenCalled();
  await writeFile(join(directory, 'xauth'), '', { mode: 0o700 });
  expect(native.isAvailable()).toBe(true);
  expect(native.rendererPath()).toBe(join(directory, 'renderer.html'));
});

linuxTest.each([
  ['DISPLAY', ':88', 'X=:88 Wayland= software= backend=', 'default'],
  ['DISPLAY', ':89', 'X=:89 Wayland= software= backend=', 'explicit'],
  ['DISPLAY', ':90', 'X=:90 Wayland= software= backend=', 'missing'],
  ['WAYLAND_DISPLAY', 'wayland-0', 'X= Wayland=wayland-0 software= backend=', 'wayland'],
  ['DISPLAY', undefined, 'X=:1001 Wayland= software=1 backend=x11', 'xvfb'],
] as const)('starts and disposes CC Switch on Linux with %s=%s', async (variable, display, expected, authority) => {
  await prepare();
  await writeFile(join(directory, 'xauth'), '', { mode: 0o700 });
  vi.stubEnv(variable, display);
  const defaultAuthority = join(directory, '.Xauthority');
  const explicitAuthority = join(directory, 'session.auth');
  if (authority !== 'missing') await writeFile(defaultAuthority, '');
  if (authority === 'explicit' || authority === 'xvfb') vi.stubEnv('XAUTHORITY', explicitAuthority);
  vi.mocked(startRelay).mockImplementation(async () => ({
    port: 12345, token: 'test',
    ready: vi.waitFor(() => access(join(home, 'started')), { timeout: 5000 }),
    isResponsive: () => true, hasPendingWrites: () => false, checkReady: async () => true,
    events: () => ({ cursor: 0, events: [] }), close: vi.fn(),
    async invoke(command) {
      if (command === 'plugin:process|exit') await writeFile(join(home, 'stop'), '');
      return command === 'get_proxy_status' ? { running: true } : null;
    },
  }));
  expect(native.status().state).toBe('ready');
  await native.ensureRunning();
  expect(native.status().state).toBe('running');
  expect((await readFile(join(home, 'started'), 'utf8')).trim()).toBe(expected);
  const expectedAuthority = { default: defaultAuthority, explicit: explicitAuthority, missing: '', wayland: '', xvfb: join(home, 'xvfb.auth') };
  expect((await readFile(join(home, 'authority'), 'utf8')).trim()).toBe(expectedAuthority[authority]);
  await expect(access(join(ccSwitchNativeDataDirectory(home), 'relay.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await native.dispose();
  expect(native.isAvailable()).toBe(false);
  expect(await readFile(join(home, 'stopped'), 'utf8')).toBe('done\n');
});

linuxTest('reports a failed virtual display startup and releases its relay', async () => {
  await prepare();
  await writeFile(join(directory, 'xauth'), '', { mode: 0o700 });
  await writeFile(join(directory, 'xvfb-run'), '#!/bin/sh\nexit 1\n');
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((_, reject) => { rejectReady = reject; });
  const close = vi.fn(() => rejectReady(new Error('CC Switch relay is stopped')));
  vi.mocked(startRelay).mockResolvedValue({
    port: 12345, token: 'test', ready, close, invoke: vi.fn(),
    isResponsive: () => false, hasPendingWrites: () => false, checkReady: async () => false,
    events: () => ({ cursor: 0, events: [] }),
  });
  await expect(native.ensureRunning()).rejects.toMatchObject({
    code: 'CC_SWITCH_START_FAILED', status: 503, message: expect.stringContaining('虚拟显示'),
  });
  expect(native.status().state).toBe('error');
  expect(close).toHaveBeenCalled();
  await expect(access(join(ccSwitchNativeDataDirectory(home), 'relay.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
