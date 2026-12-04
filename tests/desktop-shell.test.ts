import { expect, test } from 'vitest';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSessionCookie, storeSessionCookie } from '../apps/desktop/src/access.js';
import { resolveLocalHostDataDirectory } from '../apps/desktop/src/data-directory.js';
import { localHostArguments, redactAccessUrl } from '../apps/desktop/src/local-host.js';
import { bundledRuntimePath, resolveHostRuntime, verifyHostRuntime } from '../apps/desktop/src/runtime.js';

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
