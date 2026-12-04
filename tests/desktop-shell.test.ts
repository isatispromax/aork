import { expect, test, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSessionCookie, storeSessionCookie } from '../apps/desktop/src/access.js';
import { resolveLocalHostDataDirectory } from '../apps/desktop/src/data-directory.js';
import { createShellLog, readShellLog } from '../apps/desktop/src/log.js';
import { localHostArguments, redactAccessUrl } from '../apps/desktop/src/local-host.js';
import { bundledRuntimePath, resolveHostRuntime, verifyHostRuntime } from '../apps/desktop/src/runtime.js';
import { isRunInFlight, summarizeRunStatus } from '../apps/desktop/src/run-status.js';
import { shellTheme } from '../apps/desktop/src/theme.js';
import { trayMenuItems, trayTooltip } from '../apps/desktop/src/tray-menu.js';
import {
  createUpdateCoordinator,
  decideUpdateAction,
  isUpdateAvailable,
  resolveShellVersion,
  resolveUpdatePublishSource,
} from '../apps/desktop/src/update.js';
import type { UpdatePublishSource } from '../apps/desktop/src/update.js';
import { windowChrome } from '../apps/desktop/src/window-chrome.js';
import { createWindowStateStore, resolveWindowBounds, resolveZoomFactor } from '../apps/desktop/src/window-state.js';

test('a named runtime is the Local Host runtime', () => {
  expect(resolveHostRuntime({ packaged: false, explicit: '/opt/aork/node', platform: 'linux' })).toEqual({ executable: '/opt/aork/node', source: 'explicit' });
});

test('a development checkout finds its runtime on PATH', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-runtime-'));
  const candidate = join(directory, 'node');
  await writeFile(candidate, '#!/bin/sh\n');
  await chmod(candidate, 0o755);
  expect(resolveHostRuntime({ packaged: false, searchPath: directory, platform: 'linux' })).toEqual({ executable: candidate, source: 'search-path' });
});

test('a development checkout without a runtime says which one it needs', () => {
  expect(() => resolveHostRuntime({ packaged: false, searchPath: '', platform: 'linux' })).toThrow(/AORK_DESKTOP_NODE/);
});

test('a packaged application runs the runtime it carries', async () => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'aork-resources-'));
  const bundled = bundledRuntimePath(resourcesPath, 'linux');
  await mkdir(join(resourcesPath, 'runtime', 'node', 'bin'), { recursive: true });
  await writeFile(bundled, '');
  await chmod(bundled, 0o755);
  expect(resolveHostRuntime({ packaged: true, resourcesPath, platform: 'linux' })).toEqual({ executable: bundled, source: 'bundled' });
});

test('a packaged application without a runtime says that it carries none', () => {
  expect(() => resolveHostRuntime({ packaged: true, resourcesPath: '/nowhere', platform: 'linux' })).toThrow(/carries no Node runtime/);
});

test('the runtime the repository runs under is the runtime the Host requires', async () => {
  expect(await verifyHostRuntime(process.execPath)).toBe('24.22.3');
});

test('a runtime that cannot report its version is refused', async () => {
  await expect(verifyHostRuntime('/bin/sh')).rejects.toThrow(/did not report a Node version/);
});

test('the Local Host runs on loopback with an OS-assigned port and no public origin', () => {
  expect(localHostArguments({ distributionDir: '/srv/aork/dist', dataDir: '/home/tester/.aork/desktop' })).toEqual([
    '/srv/aork/dist/server/main.mjs',
    '--data-dir', '/home/tester/.aork/desktop',
    '--distribution-dir', '/srv/aork/dist',
    '--host', '127.0.0.1',
    '--port', '0',
    '--insecure-loopback',
  ]);
});

test('the Local Host keeps a data directory of its own', () => {
  expect(resolveLocalHostDataDirectory({ home: '/home/tester' })).toBe('/home/tester/.aork/desktop');
  expect(resolveLocalHostDataDirectory({ home: '/home/tester', override: '/tmp/aork-desktop' })).toBe('/tmp/aork-desktop');
});

test('the log never keeps the launch token', () => {
  expect(redactAccessUrl({ accessUrl: 'http://127.0.0.1:41895/?token=launch-secret' }).accessUrl).toBe('http://127.0.0.1:41895/?token=redacted');
  expect(redactAccessUrl({ url: 'http://127.0.0.1:41895' }).accessUrl).toBeUndefined();
});

test('the session cookie keeps the attributes the Host issued it under', () => {
  const cookie = parseSessionCookie('aork_dev_session-abc=xyz; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000');
  expect(cookie.name).toBe('aork_dev_session-abc');
  expect(cookie.value).toBe('xyz');
  expect(cookie.path).toBe('/');
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.secure).toBe(false);
  expect(cookie.sameSite).toBe('strict');
  expect(cookie.expiresAt).toBeGreaterThan(Date.now() + 2592000 * 1000 - 60_000);
});

test('a secure session cookie keeps its Secure attribute', () => {
  expect(parseSessionCookie('__Host-aork_session-abc=xyz; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=2592000').secure).toBe(true);
});

test('the session cookie enters the application session for the Host origin', async () => {
  const written: unknown[] = [];
  const store = { set: async (details: unknown) => { written.push(details); } };
  const cookie = parseSessionCookie('aork_dev_session-abc=xyz; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000');
  await storeSessionCookie(store, cookie, 'http://127.0.0.1:6693/');
  expect(written).toEqual([{
    url: 'http://127.0.0.1:6693/',
    name: 'aork_dev_session-abc',
    value: 'xyz',
    path: '/',
    httpOnly: true,
    secure: false,
    sameSite: 'strict',
    expirationDate: expect.any(Number),
  }]);
});

test('a window the shell has never seen opens in the middle of the display', () => {
  expect(resolveWindowBounds(undefined, { width: 1600, height: 1000 })).toEqual({ x: 160, y: 70, width: 1280, height: 860 });
});

test('the window comes back where the user left it', () => {
  const state = { bounds: { x: 60, y: 40, width: 900, height: 640 }, maximized: false, zoomFactor: 1.25 };
  expect(resolveWindowBounds(state, { width: 1600, height: 1000 })).toEqual({ x: 60, y: 40, width: 900, height: 640 });
  expect(resolveZoomFactor(state)).toBe(1.25);
});

test('a window whose display is gone still opens where the user can see it', () => {
  const state = { bounds: { x: 3000, y: 2000, width: 1400, height: 900 } };
  expect(resolveWindowBounds(state, { width: 1024, height: 768 })).toEqual({ x: 0, y: 0, width: 1024, height: 768 });
});

test('the zoom stays inside the range the shell allows', () => {
  expect(resolveZoomFactor(undefined)).toBe(1);
  expect(resolveZoomFactor({ zoomFactor: 9 })).toBe(2);
  expect(resolveZoomFactor({ zoomFactor: 0.1 })).toBe(0.5);
  expect(resolveZoomFactor({ zoomFactor: Number.NaN })).toBe(1);
});

test('the window state survives a restart of the application', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-window-'));
  const file = join(directory, 'window-state.json');
  const store = createWindowStateStore(file);
  expect(store.read()).toBeUndefined();
  store.write({ bounds: { x: 10, y: 20, width: 800, height: 600 }, maximized: false, zoomFactor: 1.5 });
  expect(createWindowStateStore(file).read()).toEqual({ bounds: { x: 10, y: 20, width: 800, height: 600 }, maximized: false, zoomFactor: 1.5 });
  expect(JSON.parse(await readFile(file, 'utf8')).zoomFactor).toBe(1.5);
});

test('a window state file that cannot be read costs the window its place, not the application', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-window-'));
  const file = join(directory, 'window-state.json');
  await writeFile(file, 'not a window state');
  expect(createWindowStateStore(file).read()).toBeUndefined();
});

test('the window shows the window controls its platform has', () => {
  expect(windowChrome('darwin')).toMatchObject({ titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 } });
  expect(windowChrome('win32')).toMatchObject({ frame: false, titleBarOverlay: true });
  expect(windowChrome('linux')).toMatchObject({ frame: false });
});

test('the shell takes the colours of the system scheme', () => {
  expect(shellTheme(true)).toMatchObject({ dark: true, background: '#111114' });
  expect(shellTheme(false)).toMatchObject({ dark: false, background: '#f5f5f7' });
});

test('a Run that is going is a Run the tray menu counts', () => {
  expect(isRunInFlight('starting')).toBe(true);
  expect(isRunInFlight('ready')).toBe(true);
  expect(isRunInFlight('stopping')).toBe(true);
  expect(isRunInFlight('stopped')).toBe(false);
  expect(isRunInFlight('unknown')).toBe(false);
  expect(isRunInFlight('not-started')).toBe(false);
});

test('the tray menu counts the Runs the Host reports as going', () => {
  const overview = { sessions: [
    { session: { id: 'a', name: 'First' }, execution: { state: 'ready' } },
    { session: { id: 'b', name: 'Second' }, execution: { state: 'starting' } },
    { session: { id: 'c', name: 'Third' }, execution: { state: 'stopped' } },
    { session: { id: 'd' }, execution: { state: 'not-started' } },
  ] };
  expect(summarizeRunStatus(overview)).toEqual({
    running: 2,
    total: 4,
    inFlight: [
      { id: 'a', name: 'First', state: 'ready' },
      { id: 'b', name: 'Second', state: 'starting' },
    ],
  });
});

test('an overview the shell cannot read costs the tray menu its count, not the application', () => {
  expect(summarizeRunStatus(undefined)).toEqual({ running: 0, total: 0, inFlight: [] });
  expect(summarizeRunStatus({ sessions: 'not a list' })).toEqual({ running: 0, total: 0, inFlight: [] });
  expect(summarizeRunStatus({ sessions: [{}] })).toEqual({ running: 0, total: 1, inFlight: [] });
});

test('the tray menu shows the workbench, the Runs that are going and a real exit', () => {
  const items = trayMenuItems({ running: 0, total: 3 });
  expect(items.map(item => item.id)).toEqual(['show', 'runStatus', 'separator', 'quit']);
  expect(items.find(item => item.id === 'show')).toMatchObject({ label: '显示工作台', enabled: true, action: 'show' });
  expect(items.find(item => item.id === 'runStatus')).toMatchObject({ label: '没有正在运行的运行', enabled: false });
  expect(items.find(item => item.id === 'quit')).toMatchObject({ label: '退出 Aork', enabled: true, action: 'quit' });
});

test('the tray menu names the Runs that are going', () => {
  expect(trayMenuItems({ running: 2, total: 4 }).find(item => item.id === 'runStatus')?.label).toBe('正在运行：2 个运行实例');
  expect(trayTooltip({ running: 2, total: 4 })).toContain('2');
  expect(trayTooltip({ running: 0, total: 4 })).toBe('Aork');
});

test('a shell without a publish source asks nothing and says nothing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  let asked = 0;
  const updater = createUpdateCoordinator({
    environment: {},
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async () => { asked += 1; return '9.9.9'; } },
  });

  expect(await updater.check()).toEqual({ kind: 'idle' });
  // The feed was never asked, and the log never heard of it either.
  expect(asked).toBe(0);
  expect(readShellLog(file)).toEqual([]);
});

test('a feed that offers a newer version is offered to the user', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  let asked: UpdatePublishSource | undefined;
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'https://updates.example.com/feed.json' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async source => { asked = source; return '9.9.9'; } },
  });

  const outcome = await updater.check();
  expect(outcome).toEqual({ kind: 'available', version: '9.9.9' });
  expect(decideUpdateAction(outcome)).toEqual({ kind: 'offer', version: '9.9.9' });
  // The feed the shell asked is the one it was configured with.
  expect(asked).toEqual({ provider: 'generic', url: 'https://updates.example.com/feed.json' });
  expect(readShellLog(file)).toMatchObject([{ event: 'update.available', version: '9.9.9' }]);
});

test('a feed that offers the version that runs changes nothing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'https://updates.example.com/feed.json' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async () => '0.1.0' },
  });

  const outcome = await updater.check();
  expect(outcome).toEqual({ kind: 'current', version: '0.1.0' });
  expect(decideUpdateAction(outcome)).toEqual({ kind: 'record', version: '0.1.0' });
  expect(readShellLog(file)).toMatchObject([{ event: 'update.current', version: '0.1.0' }]);
});

test('a check that fails is a record in the log, never a failure of the shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'https://updates.example.com/feed.json' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async () => { throw new Error('The update feed answered with 500.'); } },
  });

  // The question answers with a failure; the shell keeps standing.
  const outcome = await updater.check();
  expect(outcome).toEqual({ kind: 'failed', message: 'The update feed answered with 500.' });
  expect(decideUpdateAction(outcome)).toEqual({ kind: 'report', message: 'The update feed answered with 500.' });
  expect(readShellLog(file)).toMatchObject([{ event: 'update.failed', message: 'The update feed answered with 500.' }]);
});

test('a feed address the shell cannot use is a mistake of the configuration, not of the shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  let asked = 0;
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'not an address' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async () => { asked += 1; return '9.9.9'; } },
  });

  const outcome = await updater.check();
  expect(outcome.kind).toBe('failed');
  expect(asked).toBe(0);
  expect(readShellLog(file)).toMatchObject([{ event: 'update.failed' }]);
});

test('the publish source the shell is configured with', () => {
  // Nothing configured: the updater has nothing to ask.
  expect(resolveUpdatePublishSource({})).toEqual({ kind: 'absent' });
  expect(resolveUpdatePublishSource({ feedUrl: '  ' })).toEqual({ kind: 'absent' });
  expect(resolveUpdatePublishSource({ feedUrl: 'https://updates.example.com/feed.json', provider: 'github' })).toEqual({
    kind: 'configured',
    source: { provider: 'github', url: 'https://updates.example.com/feed.json' },
  });
  // A feed that names the version to install is only reached over https, unless it sits on the
  // loopback interface, which a development feed does.
  expect(resolveUpdatePublishSource({ feedUrl: 'http://updates.example.com/feed.json' }).kind).toBe('invalid');
  expect(resolveUpdatePublishSource({ feedUrl: 'http://127.0.0.1:8080/feed.json' }).kind).toBe('configured');
  // A provider the shell does not know is a mistake worth reporting.
  expect(resolveUpdatePublishSource({ feedUrl: 'https://updates.example.com/feed.json', provider: 'ftp' }).kind).toBe('invalid');
});

test('a feed address that carries a signature never reaches the log', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'http://updates.example.com/feed.json?signature=launch-secret' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    checker: { latestVersion: async () => '9.9.9' },
  });

  await updater.check();
  const records = readShellLog(file);
  expect(records[0]?.event).toBe('update.failed');
  expect(JSON.stringify(records)).not.toContain('launch-secret');
});

test('the version that runs is the version the application carries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'package.json');
  await writeFile(file, JSON.stringify({ version: '1.2.3' }));
  // A development checkout reads the application's own manifest.
  expect(resolveShellVersion({ packaged: false, packageJsonPath: file })).toBe('1.2.3');
  // A packaged application reports the version it was built with.
  expect(resolveShellVersion({ packaged: true, packagedVersion: '2.0.0', packageJsonPath: file })).toBe('2.0.0');
});

test('a version on offer is compared with the version that runs', () => {
  expect(isUpdateAvailable('0.1.0', '0.2.0')).toBe(true);
  expect(isUpdateAvailable('0.1.0', '0.1.0')).toBe(false);
  expect(isUpdateAvailable('0.2.0', '0.1.0')).toBe(false);
  // A prerelease is older than the version it leads to.
  expect(isUpdateAvailable('1.0.0-beta', '1.0.0')).toBe(true);
  expect(isUpdateAvailable('1.0.0', '1.0.0-beta')).toBe(false);
});

test('the shell asks its feed later, and a question it gave up never asks anything', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-update-'));
  const file = join(directory, 'desktop-shell.log');
  let asked = 0;
  const updater = createUpdateCoordinator({
    environment: { feedUrl: 'https://updates.example.com/feed.json' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    delayMs: 10,
    checker: { latestVersion: async () => { asked += 1; return '9.9.9'; } },
  });

  updater.start();
  await vi.waitFor(() => expect(asked).toBe(1));

  let askedAgain = 0;
  const givenUp = createUpdateCoordinator({
    environment: { feedUrl: 'https://updates.example.com/feed.json' },
    currentVersion: '0.1.0',
    log: createShellLog(file),
    delayMs: 10,
    checker: { latestVersion: async () => { askedAgain += 1; return '9.9.9'; } },
  });
  givenUp.start();
  givenUp.stop();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(askedAgain).toBe(0);
});
