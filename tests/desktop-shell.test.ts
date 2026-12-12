import { expect, test, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { permissionSchema } from '@aork/contracts/interaction';
import { publicRunSchema } from '@aork/contracts/runtime';
import { turnSchema } from '@aork/contracts/session';
import { structuredInputSchema } from '@aork/contracts/structured-input';
import { parseSessionCookie, storeSessionCookie } from '../apps/desktop/src/access.js';
import { resolveLocalHostDataDirectory } from '../apps/desktop/src/data-directory.js';
import { createDesktopNotifier } from '../apps/desktop/src/desktop-notifier.js';
import { deepLinkIn, parseDeepLink, resolveDeepLink } from '../apps/desktop/src/deep-link.js';
import { createDeepLinkHandler } from '../apps/desktop/src/deep-link-handler.js';
import type { DeepLinkFailureReport } from '../apps/desktop/src/deep-link-handler.js';
import { createHostStore, hostLabel, normalizeOrigin } from '../apps/desktop/src/hosts.js';
import { findHostSession, revokeHostSession } from '../apps/desktop/src/host-session.js';
import { localHostArguments, redactAccessUrl } from '../apps/desktop/src/local-host.js';
import { exchangeRemoteAccess, resolveRemoteTarget } from '../apps/desktop/src/remote-host.js';
import { parseSwitcherCommand } from '../apps/desktop/src/switcher-command.js';
import { createShellLog, readShellLog } from '../apps/desktop/src/log.js';
import { createNotificationDecider, notificationFor, notificationText } from '../apps/desktop/src/notification.js';
import { bundledRuntimePath, resolveHostRuntime, verifyHostRuntime } from '../apps/desktop/src/runtime.js';
import { isRunInFlight, summarizeRunStatus } from '../apps/desktop/src/run-status.js';
import { sessionAddress } from '../apps/desktop/src/session-lookup.js';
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
  expect(windowChrome('darwin')).toMatchObject({ titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 }, contentInsetTop: 40 });
  expect(windowChrome('win32')).toMatchObject({ frame: false, titleBarOverlay: true });
  expect(windowChrome('linux')).toMatchObject({ frame: false });
  expect(windowChrome('linux').contentInsetTop).toBeUndefined();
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

test('the tray menu shows the workbench, the Hosts to switch between, the Runs that are going and a real exit', () => {
  const items = trayMenuItems({ running: 0, total: 3 });
  expect(items.map(item => item.id)).toEqual(['show', 'switchHost', 'runStatus', 'separator', 'quit']);
  expect(items.find(item => item.id === 'show')).toMatchObject({ label: '显示工作台', enabled: true, action: 'show' });
  expect(items.find(item => item.id === 'switchHost')).toMatchObject({ enabled: true, action: 'switchHost' });
  expect(items.find(item => item.id === 'runStatus')).toMatchObject({ label: '没有正在运行的运行', enabled: false });
  expect(items.find(item => item.id === 'quit')).toMatchObject({ label: '退出 Aork', enabled: true, action: 'quit' });
});

test('the tray menu names the Runs that are going', () => {
  expect(trayMenuItems({ running: 2, total: 4 }).find(item => item.id === 'runStatus')?.label).toBe('正在运行：2 个运行实例');
  expect(trayTooltip({ running: 2, total: 4 })).toContain('2');
  expect(trayTooltip({ running: 0, total: 4 })).toBe('Aork');
});

/** The events the Host publishes carry the contracts' own payloads: the shell reads the same
 * shapes the Sessions and Interactions owners write. */
const uuid = () => crypto.randomUUID();
const sessionId = uuid();
const runPayload = (state: string) => publicRunSchema.parse({
  runId: uuid(), sessionId, generation: 1, hostEpoch: uuid(), state,
  directory: '/srv/work', profileRevision: 1, providerDefinitionVersion: '1.0.0', detectedVersion: '1.0.0',
  runtime: { nodeVersion: '24.22.3', acpSdkVersion: '2.7.0', platform: 'linux', osRelease: '6.1' },
  environment: { inherited: false, names: [] }, pluginGraphHash: 'graph', usedPluginIds: [],
});
const turnPayload = (state: string) => turnSchema.parse({
  id: uuid(), sessionId, runId: uuid(), generation: 1, state, acceptanceOrder: 1, createdAt: new Date().toISOString(),
});
const permissionPayload = (state: string) => permissionSchema.parse({
  id: uuid(), sessionId, runId: uuid(), generation: 1, hostEpoch: uuid(), turnId: uuid(),
  nativeSessionId: 'native-1', requestId: 'request-1', title: '允许执行 ls 吗', options: [{ optionId: 'yes', name: '允许', kind: 'allow' }], state,
});
const questionPayload = (state: string) => structuredInputSchema.parse({
  id: uuid(), sessionId, runId: uuid(), generation: 1, hostEpoch: uuid(), turnId: uuid(),
  nativeSessionId: 'native-1', requestId: 'request-2', title: '选择要发布的分支', state,
  kind: 'structured', source: { method: 'elicitation/create', providerId: 'acp' },
  requestedSchema: { type: 'object', properties: { branch: { type: 'string', title: '分支' } } },
});
const event = (type: string, entityId: string, payload: unknown) => ({ type, entityId, payload });

test('a pending Interaction is announced, an answered one is not', () => {
  const permission = permissionPayload('pending');
  expect(notificationFor(event('interactions.changed', permission.id, permission))).toMatchObject({
    kind: 'interaction', sessionId, title: '待处理交互', detail: '允许执行 ls 吗',
    target: { key: 'interaction', id: permission.id },
  });
  const answered = permissionPayload('responded');
  expect(notificationFor(event('interactions.changed', answered.id, answered))).toBeUndefined();
});

test('a structured question is announced like a permission request', () => {
  const question = questionPayload('pending');
  expect(notificationFor(event('interactions.inputChanged', question.id, question))).toMatchObject({
    kind: 'interaction', sessionId, title: '待处理交互', detail: '选择要发布的分支',
    target: { key: 'input', id: question.id },
  });
  const expired = questionPayload('expired');
  expect(notificationFor(event('interactions.inputChanged', expired.id, expired))).toBeUndefined();
});

test('a Turn is announced when it ends, never while it goes', () => {
  for (const state of ['accepted', 'queued', 'dispatching', 'running', 'cancelling']) {
    const turn = turnPayload(state);
    expect(notificationFor(event('sessions.turnChanged', turn.id, turn))).toBeUndefined();
  }
  const completed = turnPayload('completed');
  const toolOnly = notificationFor(event('sessions.turnChanged', completed.id, completed));
  expect(toolOnly).toMatchObject({
    kind: 'turn', sessionId, title: '执行轮次结束', detail: '已完成',
  });
  expect(toolOnly?.target).toBeUndefined();
  const failed = turnPayload('failed');
  expect(notificationFor(event('sessions.turnChanged', failed.id, failed))).toMatchObject({ kind: 'turn', detail: '失败' });
  const cancelled = turnPayload('cancelled');
  expect(notificationFor(event('sessions.turnChanged', cancelled.id, cancelled))).toMatchObject({ kind: 'turn', detail: '已取消' });
});

test('a Run is announced when it stops or becomes unknown, never while it goes', () => {
  for (const state of ['starting', 'ready', 'stopping']) {
    const run = runPayload(state);
    expect(notificationFor(event('sessions.runChanged', run.runId, run))).toBeUndefined();
  }
  const stopped = runPayload('stopped');
  expect(notificationFor(event('sessions.runChanged', stopped.runId, stopped))).toMatchObject({
    kind: 'run', sessionId, title: '运行实例已结束',
  });
  const unknown = runPayload('unknown');
  expect(notificationFor(event('sessions.runChanged', unknown.runId, unknown))).toMatchObject({
    kind: 'run', sessionId, title: '运行实例状态未知',
  });
});

test('an event the shell has no rule for is never announced', () => {
  const message = { id: uuid(), turnId: uuid(), role: 'agent', sequence: 1, text: '你好' };
  expect(notificationFor(event('sessions.messageAdded', message.id, message))).toBeUndefined();
  expect(notificationFor(event('sessions.queueChanged', sessionId, { sessionId, dispatchPaused: true }))).toBeUndefined();
});

test('the same fact is announced once', () => {
  const decider = createNotificationDecider();
  const turn = turnPayload('completed');
  expect(decider.consider(event('sessions.turnChanged', turn.id, turn))).toMatchObject({ kind: 'turn' });
  expect(decider.consider(event('sessions.turnChanged', turn.id, turn))).toBeUndefined();
  // Another Turn of the same Session is its own fact.
  const other = turnPayload('completed');
  expect(decider.consider(event('sessions.turnChanged', other.id, other))).toMatchObject({ kind: 'turn' });
});

test('a notice names the Session it belongs to', () => {
  const turn = turnPayload('completed');
  const request = notificationFor(event('sessions.turnChanged', turn.id, turn))!;
  expect(notificationText(request, '研究对话')).toEqual({ title: '执行轮次结束', body: '「研究对话」：已完成' });
  expect(notificationText(request)).toEqual({ title: '执行轮次结束', body: '已完成' });
});

test('a notice opens the Session at its own workbench address', () => {
  expect(sessionAddress('http://127.0.0.1:6693', { sessionId: 'b', workspaceId: 'a' })).toBe('http://127.0.0.1:6693/#workspace=a&session=b');
  expect(sessionAddress('http://127.0.0.1:6693/', { sessionId: 'b' })).toBe('http://127.0.0.1:6693/#session=b');
});

/** The shell's own notices, with the platform's notice and the window standing in. */
function notifierFixture(focused: boolean) {
  const notices: Array<{ title: string; body: string; click?: () => void }> = [];
  const opened: string[] = [];
  const records: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const notifier = createDesktopNotifier({
    log: { file: 'shell.log', write: (event, fields = {}) => { records.push({ event, fields }); } },
    isFocused: () => focused,
    describe: async sessionId => ({ sessionId, workspaceId: 'workspace-1', name: '研究对话' }),
    openSession: address => { opened.push(sessionAddress('http://127.0.0.1:6693', address)); },
    showNotice: (title, body) => {
      const notice: { title: string; body: string; click?: () => void } = { title, body };
      notices.push(notice);
      return { onClick: handler => { notice.click = handler; } };
    },
  });
  return { notifier, notices, opened, records };
}

test('a notice is asked for only while the window is in the background', async () => {
  const background = notifierFixture(false);
  background.notifier.announce({ kind: 'turn', sessionId: 'session-1', title: '执行轮次结束', detail: '已完成', key: 'turn:1:completed' });
  await vi.waitFor(() => { expect(background.notices).toHaveLength(1); });
  expect(background.notices[0]).toMatchObject({ title: '执行轮次结束', body: '「研究对话」：已完成' });
  expect(background.records.find(record => record.event === 'notification.requested')?.fields).toMatchObject({ kind: 'turn', sessionId: 'session-1' });

  const foreground = notifierFixture(true);
  foreground.notifier.announce({ kind: 'turn', sessionId: 'session-1', title: '执行轮次结束', detail: '已完成', key: 'turn:1:completed' });
  await vi.waitFor(() => { expect(foreground.records.length).toBe(0); });
  expect(foreground.notices).toHaveLength(0);
});

test('clicking a notice opens the Session it belongs to', async () => {
  const fixture = notifierFixture(false);
  fixture.notifier.announce({ kind: 'run', sessionId: 'session-1', title: '运行实例已结束', detail: '', key: 'run:1:stopped' });
  await vi.waitFor(() => { expect(fixture.notices).toHaveLength(1); });
  fixture.notices[0]?.click?.();
  expect(fixture.opened).toEqual(['http://127.0.0.1:6693/#workspace=workspace-1&session=session-1']);
});

test('clicking a completed reply notice opens the exact reply in the workbench', async () => {
  const turn = turnPayload('completed');
  const activityId = uuid();
  const decider = createNotificationDecider();
  const request = decider.consider(event('sessions.replyCompleted', turn.id, { sessionId, turnId: turn.id, activityId }))!;
  expect(decider.consider(event('sessions.turnChanged', turn.id, turn))).toBeUndefined();
  const fixture = notifierFixture(false);
  fixture.notifier.announce(request);
  await vi.waitFor(() => { expect(fixture.notices).toHaveLength(1); });
  fixture.notices[0]?.click?.();
  expect(fixture.opened).toEqual([
    `http://127.0.0.1:6693/#workspace=workspace-1&session=${sessionId}&reply=${activityId}`,
  ]);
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
  expect(resolveUpdatePublishSource({ feedUrl: 'https://updates.example.com/feed.json' })).toEqual({
    kind: 'configured',
    source: { provider: 'generic', url: 'https://updates.example.com/feed.json' },
  });
  // A feed that names the version to install is only reached over https, unless it sits on the
  // loopback interface, which a development feed does.
  expect(resolveUpdatePublishSource({ feedUrl: 'http://updates.example.com/feed.json' }).kind).toBe('invalid');
  expect(resolveUpdatePublishSource({ feedUrl: 'http://127.0.0.1:8080/feed.json' }).kind).toBe('configured');
  // A provider the shell does not know is a mistake worth reporting. v1 reads one kind of feed:
  // the others come with the publish source that brings their own reader.
  expect(resolveUpdatePublishSource({ feedUrl: 'https://updates.example.com/feed.json', provider: 'ftp' }).kind).toBe('invalid');
  expect(resolveUpdatePublishSource({ feedUrl: 'https://updates.example.com/feed.json', provider: 'github' }).kind).toBe('invalid');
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

// ===== 远程宿主与宿主切换（工单 06）=====

test('the address the user types becomes the Host origin', () => {
  expect(normalizeOrigin('aork.example.com')).toBe('https://aork.example.com');
  expect(normalizeOrigin('https://aork.example.com/')).toBe('https://aork.example.com');
  expect(normalizeOrigin('http://127.0.0.1:6693')).toBe('http://127.0.0.1:6693');
});

test('an address the shell cannot use says what is wrong with it', () => {
  expect(() => normalizeOrigin('')).toThrow(/address/i);
  expect(() => normalizeOrigin('aork.example.com/workbench')).toThrow(/path/i);
  expect(() => normalizeOrigin('ftp://aork.example.com')).toThrow(/http/i);
  expect(() => normalizeOrigin('https://user:secret@aork.example.com')).toThrow(/user/i);
});

test('the shell names a Host after the host it runs on', () => {
  expect(hostLabel('https://aork.example.com')).toBe('aork.example.com');
  expect(hostLabel('http://127.0.0.1:6693')).toBe('127.0.0.1:6693');
});

test('the shell remembers the Hosts it was told about', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-hosts-'));
  const file = join(directory, 'hosts.json');
  const store = createHostStore(file);
  expect(store.read()).toEqual({ hosts: [] });
  store.write({
    selected: 'https://aork.example.com',
    hosts: [{ origin: 'https://aork.example.com', label: 'aork.example.com', kind: 'remote' }],
  });
  // The list survives a restart of the application: it is a file in the shell's own directory.
  expect(createHostStore(file).read()).toEqual({
    selected: 'https://aork.example.com',
    hosts: [{ origin: 'https://aork.example.com', label: 'aork.example.com', kind: 'remote' }],
  });
});

test('a host list the shell cannot read costs it the list, not the application', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-hosts-'));
  const file = join(directory, 'hosts.json');
  await writeFile(file, 'not a host list');
  expect(createHostStore(file).read()).toEqual({ hosts: [] });
  await writeFile(file, JSON.stringify({ hosts: [{ origin: 'not an origin', kind: 'remote' }] }));
  expect(createHostStore(file).read()).toEqual({ hosts: [] });
});

test('the address and the launch link name the same remote Host', () => {
  expect(resolveRemoteTarget('https://aork.example.com', 'https://aork.example.com/?token=launch-secret')).toEqual({
    origin: 'https://aork.example.com',
    accessUrl: 'https://aork.example.com/?token=launch-secret',
  });
  // The address may be left out: the launch link names the Host itself.
  expect(resolveRemoteTarget('', 'https://aork.example.com/?token=launch-secret').origin).toBe('https://aork.example.com');
});

test('a launch link from another Host is refused', () => {
  expect(() => resolveRemoteTarget('https://aork.example.com', 'https://other.example.com/?token=launch-secret')).toThrow(/other\.example\.com/);
});

test('a link that is not the Host access link is refused', () => {
  expect(() => resolveRemoteTarget('', 'https://aork.example.com/workbench?token=launch-secret')).toThrow(/root/i);
  expect(() => resolveRemoteTarget('', 'https://aork.example.com/')).toThrow(/token/i);
  expect(() => resolveRemoteTarget('', 'https://aork.example.com/?token=one&token=two')).toThrow(/token/i);
});

test('the exchange goes to the Host access route once, and the shell never asks again', async () => {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url ?? '');
    response.writeHead(303, { 'Set-Cookie': 'aork_dev_session-abc=xyz; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000' });
    response.end();
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const cookie = await exchangeRemoteAccess({ origin: `http://127.0.0.1:${port}`, accessUrl: `http://127.0.0.1:${port}/?token=launch-secret` });
    expect(cookie).toMatchObject({ name: 'aork_dev_session-abc', value: 'xyz' });
    // The Host sees the access route, once: behind a proxy every remote client shares one rate
    // limit bucket, so the shell must not retry the exchange on its own.
    expect(asked).toEqual(['/?token=launch-secret']);
  } finally {
    server.close();
  }
});

test('the session in the cookie jar is the Host session', async () => {
  // The cookie carries a digest of the Host's own address: two Hosts on one machine share the
  // cookie jar, and the shell must not hand one Host's session to another.
  const jar = {
    get: async (details: { url: string }) => details.url.startsWith('http://127.0.0.1')
      ? [
        { name: 'aork_dev_session-qoxdpxO56B4EMmY7mch-5YgeJmnRfIuLY_BesalvmX0', value: 'xyz' },
        { name: 'aork_dev_session-KPx3cbhetiINEUN99SUBx2etWsCZjoO7MiK6EWYZMJU', value: 'other' },
      ]
      : [],
    remove: async () => {},
  };
  expect(await findHostSession(jar, 'http://127.0.0.1:6693')).toEqual({
    name: 'aork_dev_session-qoxdpxO56B4EMmY7mch-5YgeJmnRfIuLY_BesalvmX0',
    value: 'xyz',
  });
  // Another Host has its own session: the shell never hands one Host's session to another.
  expect(await findHostSession(jar, 'http://127.0.0.1:46673')).toEqual({
    name: 'aork_dev_session-KPx3cbhetiINEUN99SUBx2etWsCZjoO7MiK6EWYZMJU',
    value: 'other',
  });
  expect(await findHostSession(jar, 'https://aork.example.com')).toBeUndefined();
});

test('signing out asks the Host to revoke the session and then drops the cookie', async () => {
  const asked: Array<{ line: string; origin: string | undefined; csrf: string | undefined }> = [];
  const server = createServer((request, response) => {
    asked.push({
      line: `${request.method} ${request.url}`,
      origin: request.headers.origin,
      csrf: request.headers['x-aork-csrf'] as string | undefined,
    });
    if (request.url === '/api/bootstrap') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ access: { state: 'authenticated', csrfToken: 'csrf-token' }, pluginGraphHash: 'graph-hash' }));
      return;
    }
    if (request.url === '/api/commands/auth.logout') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ result: { signedOut: true } }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const removed: string[] = [];
  try {
    await revokeHostSession({
      origin,
      session: { name: 'aork_dev_session-abc', value: 'xyz' },
      jar: { get: async () => [], remove: async (_url, name) => { removed.push(name); } },
    });
    // The revocation goes through the Host's own command, under the Host's own origin rule.
    expect(asked.map(entry => entry.line)).toEqual(['GET /api/bootstrap', 'POST /api/commands/auth.logout']);
    expect(asked[1]?.origin).toBe(origin);
    expect(asked[1]?.csrf).toBe('csrf-token');
    // The shell's own copy of the session goes with it.
    expect(removed).toEqual(['aork_dev_session-abc']);
  } finally {
    server.close();
  }
});

test('a Host that no longer knows the session needs no revocation, only a forgotten cookie', async () => {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ access: { state: 'unauthenticated' }, pluginGraphHash: 'graph-hash' }));
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const removed: string[] = [];
  try {
    await revokeHostSession({
      origin: `http://127.0.0.1:${port}`,
      session: { name: 'aork_dev_session-abc', value: 'xyz' },
      jar: { get: async () => [], remove: async (_url, name) => { removed.push(name); } },
    });
    expect(asked).toEqual(['GET /api/bootstrap']);
    expect(removed).toEqual(['aork_dev_session-abc']);
  } finally {
    server.close();
  }
});

test('a revocation the Host refuses leaves the session where it is', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/api/bootstrap') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ access: { state: 'authenticated', csrfToken: 'csrf-token' }, pluginGraphHash: 'graph-hash' }));
      return;
    }
    response.writeHead(500).end();
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const removed: string[] = [];
  try {
    await expect(revokeHostSession({
      origin: `http://127.0.0.1:${port}`,
      session: { name: 'aork_dev_session-abc', value: 'xyz' },
      jar: { get: async () => [], remove: async (_url, name) => { removed.push(name); } },
    })).rejects.toThrow(/500/);
    // The session is still alive on the Host: the shell keeps its copy so the user can try again.
    expect(removed).toEqual([]);
  } finally {
    server.close();
  }
});

test('the switcher page names a command the shell carries out', () => {
  const page = '/opt/aork/hosts.html';
  expect(parseSwitcherCommand(`file://${page}?action=switch&origin=https%3A%2F%2Faork.example.com`, page)).toEqual({
    action: 'switch',
    origin: 'https://aork.example.com',
  });
  expect(parseSwitcherCommand(`file://${page}?action=connect&address=aork.example.com&link=https%3A%2F%2Faork.example.com%2F%3Ftoken%3Dx`, page)).toEqual({
    action: 'connect',
    address: 'aork.example.com',
    link: 'https://aork.example.com/?token=x',
  });
  expect(parseSwitcherCommand(`file://${page}?action=signout&origin=https%3A%2F%2Faork.example.com`, page)).toEqual({
    action: 'signout',
    origin: 'https://aork.example.com',
  });
});

test('a navigation that is not the switcher page is not a command', () => {
  const page = '/opt/aork/hosts.html';
  expect(parseSwitcherCommand('https://aork.example.com/', page)).toBeUndefined();
  expect(parseSwitcherCommand('file:///opt/aork/other.html?action=switch&origin=x', page)).toBeUndefined();
  expect(parseSwitcherCommand(`file://${page}?action=unknown`, page)).toBeUndefined();
  expect(parseSwitcherCommand(`file://${page}?action=switch`, page)).toBeUndefined();
});

test('the shell makes no certificate exception of its own', async () => {
  // A remote Host's certificate goes through the system trust chain: the shell makes no
  // exception for one Host and never ignores certificate errors globally.
  const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'desktop', 'src');
  for (const file of await readdir(directory)) {
    if (!file.endsWith('.ts')) continue;
    const source = await readFile(join(directory, file), 'utf8');
    expect(source, file).not.toMatch(/rejectUnauthorized\s*:\s*false/);
    expect(source, file).not.toMatch(/certificate-error/);
    expect(source, file).not.toMatch(/NODE_TLS_REJECT_UNAUTHORIZED/);
    expect(source, file).not.toMatch(/setCertificateVerifyProc/);
    expect(source, file).not.toMatch(/ignore-certificate-errors/);
  }
});





