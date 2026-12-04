import { expect, test } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSessionCookie, storeSessionCookie } from '../apps/desktop/src/access.js';
import { resolveLocalHostDataDirectory } from '../apps/desktop/src/data-directory.js';
import { deepLinkIn, parseDeepLink, resolveDeepLink } from '../apps/desktop/src/deep-link.js';
import { createDeepLinkHandler } from '../apps/desktop/src/deep-link-handler.js';
import type { DeepLinkFailureReport } from '../apps/desktop/src/deep-link-handler.js';
import { localHostArguments, redactAccessUrl } from '../apps/desktop/src/local-host.js';
import { bundledRuntimePath, resolveHostRuntime, verifyHostRuntime } from '../apps/desktop/src/runtime.js';
import { isRunInFlight, summarizeRunStatus } from '../apps/desktop/src/run-status.js';
import { shellTheme } from '../apps/desktop/src/theme.js';
import { trayMenuItems, trayTooltip } from '../apps/desktop/src/tray-menu.js';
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

// ===== 深链接 aork://（工单 05）=====

test('a deep link names one target and nothing else', () => {
  expect(parseDeepLink('aork://session/8f1c')).toEqual({ ok: true, fragment: 'session=8f1c' });
});

test('a deep link carries the other fragment keys the workbench understands', () => {
  expect(parseDeepLink('aork://session/8f1c?workspace=ws-1&reply=act-2')).toEqual({
    ok: true,
    fragment: 'workspace=ws-1&session=8f1c&reply=act-2',
  });
});

test('a file deep link keeps its path and its line', () => {
  expect(parseDeepLink('aork://file/docs/readme.md?workspace=ws-1&line=12')).toEqual({
    ok: true,
    fragment: 'workspace=ws-1&file=docs%2Freadme.md&line=12',
  });
});

test('an artifact deep link names the version it shows', () => {
  expect(parseDeepLink('aork://artifact/art-1?workspace=ws-1&artifactVersion=v-2')).toEqual({
    ok: true,
    fragment: 'workspace=ws-1&artifact=art-1&artifactVersion=v-2',
  });
});

test('a deep link that names a target the shell does not know is refused', () => {
  expect(parseDeepLink('aork://colour/blue')).toMatchObject({ ok: false, reason: 'unknown-target' });
});

test('a malformed deep link is refused', () => {
  expect(parseDeepLink('https://aork.example.com/session/8f1c')).toMatchObject({ ok: false, reason: 'not-a-link' });
  expect(parseDeepLink('aork://session')).toMatchObject({ ok: false, reason: 'malformed' });
  expect(parseDeepLink('aork://session/%zz')).toMatchObject({ ok: false, reason: 'malformed' });
  expect(parseDeepLink('aork://session/8f1c#workspace=ws-1')).toMatchObject({ ok: false, reason: 'malformed' });
});

test('a deep link that names a fragment key the workbench does not know is refused', () => {
  expect(parseDeepLink('aork://session/8f1c?colour=blue')).toMatchObject({ ok: false, reason: 'unknown-key' });
});

test('a fragment key the workbench cannot use is refused', () => {
  expect(parseDeepLink('aork://session/8f1c?workspace=')).toMatchObject({ ok: false, reason: 'invalid-value' });
  expect(parseDeepLink('aork://file/notes.md?line=first')).toMatchObject({ ok: false, reason: 'invalid-value' });
  expect(parseDeepLink('aork://session/8f1c?session=other')).toMatchObject({ ok: false, reason: 'duplicate-key' });
});

test('a deep link resolves against the host the shell is connected to', () => {
  expect(resolveDeepLink('aork://session/8f1c', 'http://127.0.0.1:41895/')).toEqual({
    ok: true,
    url: 'http://127.0.0.1:41895/#session=8f1c',
    fragment: 'session=8f1c',
  });
});

test('a deep link resolves against any host the shell points at', () => {
  expect(resolveDeepLink('aork://session/8f1c', 'https://aork.example.com/base/')).toEqual({
    ok: true,
    url: 'https://aork.example.com/base/#session=8f1c',
    fragment: 'session=8f1c',
  });
});

test('the deep link is found among the arguments the application was started with', () => {
  expect(deepLinkIn(['/usr/bin/aork', '--flag', 'aork://session/8f1c'])).toBe('aork://session/8f1c');
  expect(deepLinkIn(['/usr/bin/aork', '--flag'])).toBeUndefined();
});

test('a deep link that arrives before the shell is ready waits for it', async () => {
  const opened: string[] = [];
  const handler = createDeepLinkHandler({
    log: { file: 'test', write: () => {} },
    hostUrl: () => 'http://127.0.0.1:41895/',
    window: () => ({
      isDestroyed: () => false,
      show: () => {},
      focus: () => {},
      navigate: async (url: string) => { opened.push(url); },
    }),
    onFailure: () => { throw new Error('the deep link should have been honoured'); },
  });
  const waiting = handler.handle('aork://session/8f1c', 'launch');
  expect(opened).toEqual([]);
  await handler.ready();
  await waiting;
  expect(opened).toEqual(['http://127.0.0.1:41895/#session=8f1c']);
});

test('a deep link that cannot be honoured fails loudly instead of doing nothing', async () => {
  const failures: DeepLinkFailureReport[] = [];
  const opened: string[] = [];
  const handler = createDeepLinkHandler({
    log: { file: 'test', write: () => {} },
    hostUrl: () => 'http://127.0.0.1:41895/',
    window: () => ({
      isDestroyed: () => false,
      show: () => {},
      focus: () => {},
      navigate: async (url: string) => { opened.push(url); },
    }),
    onFailure: report => { failures.push(report); },
  });
  await handler.ready();
  await handler.handle('aork://colour/blue', 'open-url');
  expect(failures).toMatchObject([{ reason: 'unknown-target', source: 'open-url' }]);
  expect(opened).toEqual([]);
});

test('a host that cannot be reached fails loudly instead of doing nothing', async () => {
  const failures: DeepLinkFailureReport[] = [];
  const handler = createDeepLinkHandler({
    log: { file: 'test', write: () => {} },
    hostUrl: () => 'http://127.0.0.1:41895/',
    window: () => ({
      isDestroyed: () => false,
      show: () => {},
      focus: () => {},
      navigate: async () => { throw new Error('ERR_CONNECTION_REFUSED'); },
    }),
    onFailure: report => { failures.push(report); },
  });
  await handler.ready();
  await handler.handle('aork://session/8f1c', 'second-instance');
  expect(failures).toMatchObject([{ reason: 'host-unreachable', source: 'second-instance' }]);
});
