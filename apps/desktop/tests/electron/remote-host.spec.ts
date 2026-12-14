import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostStore } from '../../src/hosts.js';
import { readShellLog } from '../../src/log.js';
import { distributionDir, startShell, quitShell } from './shell.js';

/** A real Host process that looks like a remote one: its own data directory, its own port, and
 * the shell reaches it over HTTP with a real launch link — the same route a user would take. */
async function startRemoteHost() {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-remote-'));
  const child = spawn(process.execPath, [
    join(distributionDir, 'server', 'main.mjs'),
    '--data-dir', dataDir,
    '--distribution-dir', distributionDir,
    '--host', '127.0.0.1',
    '--port', '0',
    '--insecure-loopback',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const info = await new Promise<{ url: string; accessUrl: string }>((resolve, reject) => {
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => {
      output += String(chunk);
      const line = output.split('\n').find(entry => entry.includes('host.listening'));
      if (line) resolve(JSON.parse(line) as { url: string; accessUrl: string });
    });
    child.stderr.on('data', chunk => { errors += String(chunk); });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`The remote Host exited before it reported an address. ${errors}`)));
  });
  return {
    url: info.url,
    accessUrl: info.accessUrl,
    async stop() { child.stdin.write('shutdown\n'); await exited; },
  };
}

/** The user opens the shell's own switcher: it is a window the shell draws itself. */
async function openSwitcher(shell: ElectronApplication): Promise<Page> {
  const opened = shell.waitForEvent('window');
  // The key press the user makes: the workbench window answers Ctrl/Cmd+Shift+H.
  await shell.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'H', modifiers: ['control', 'shift'] });
  });
  const page = await opened;
  await page.waitForLoadState('domcontentloaded');
  return page;
}

/** Every file under a directory, read as text. */
async function filesUnder(directory: string): Promise<string[]> {
  const contents: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) contents.push(...await filesUnder(path));
    else contents.push(await readFile(path, 'utf8').catch(() => ''));
  }
  return contents;
}

function shellLog(dataDir: string) {
  return join(dataDir, 'logs', 'desktop-shell.log');
}

test('only an existing SSH workbench at its original address offers update checks', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const certificate = execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-subj', '/CN=test', '-addext', 'subjectAltName=IP:192.168.10.8', '-keyout', join(dataDir, 'key.pem')],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    createHostStore(join(dataDir, 'shell', 'hosts.json')).write({ hosts: [{
      label: 'Test Host', origin: 'https://192.168.10.8:6688', kind: 'remote', certificate,
      systemSsh: { host: 'dev_box', user: '', sshPort: 0 },
    }] });
    const switcher = await openSwitcher(shell);
    const check = switcher.getByRole('button', { name: '检查更新' });
    await switcher.getByRole('button', { name: '通过 SSH 部署' }).click();
    await expect(check).toBeHidden();
    await switcher.getByRole('button', { name: 'SSH 配置' }).click();
    await expect(switcher.locator('#server')).toHaveValue('dev_box');
    await expect(check).toBeVisible();
    // Exercise the real check action without making a network connection.
    await switcher.locator('#server').fill('bad;host');
    await check.click();
    await expect(switcher.getByRole('status')).toContainText('SSH 服务器');
    await switcher.evaluate(() => {
      const api = window as typeof window & { showVersions(remote: string, local: string): void };
      api.showVersions('0.1.0+111111111111', '0.1.0+222222222222');
    });
    await expect(switcher.getByText('0.1.0+111111111111')).toBeVisible();
    await expect(switcher.getByText('0.1.0+222222222222')).toBeVisible();
    await switcher.locator('#port').fill('6689');
    await expect(switcher.locator('#versions')).toBeHidden();
    await expect(check).toBeHidden();
    await switcher.locator('#port').fill('6688');
    await expect(check).toBeVisible();
    await switcher.locator('#ip').fill('192.168.10.9');
    await expect(check).toBeHidden();
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the shell connects to a remote Host and shows that Host workbench', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const remote = await startRemoteHost();
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    const switcher = await openSwitcher(shell);
    // The switcher is the shell's own page: it draws the Hosts the shell knows.
    await expect(switcher.locator('#hosts li')).toHaveCount(1);
    await expect.poll(() => switcher.locator('h1 img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

    const manifest = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    await expect(switcher.locator('#version')).toHaveText('桌面端 v' + manifest.version);
    await switcher.getByRole('button', { name: '通过 SSH 部署' }).click();
    await expect(switcher.locator('#auth')).toHaveValue('system');
    await expect(switcher.locator('#secret')).toBeHidden();
    await expect(switcher.locator('#identity')).toBeHidden();
    await switcher.locator('#server').fill('dev_box');
    // Read the same payload as the main process without connecting to a real SSH server.
    const deployment = () => switcher.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>('#ssh')!;
      if (!form.checkValidity()) throw new Error('Deployment form is incomplete.');
      const api = window as typeof window & { takeDeployment(): unknown; deploymentStatus(message: string, busy: boolean): void };
      const config = api.takeDeployment();
      api.deploymentStatus('', false);
      return config;
    });
    const defaults = { system: true, host: 'dev_box', user: '', sshPort: 0, address: '', port: 6688 };
    expect(await deployment()).toEqual(defaults);
    await switcher.locator('#sshPort').fill('2222');
    await switcher.locator('#user').fill('deploy');
    expect(await deployment()).toEqual({ ...defaults, user: 'deploy', sshPort: 2222 });
    await switcher.locator('#auth').selectOption('password');
    await expect(switcher.locator('#sshPort')).toHaveValue('22');
    await expect(switcher.locator('#port')).toHaveValue('6688');
    await switcher.locator('#secret').fill('previous-secret');
    await switcher.locator('#auth').selectOption('system');
    expect(await deployment()).toEqual(defaults);
    await switcher.locator('#auth').selectOption('password');
    await expect(switcher.locator('#secret')).toHaveValue('');
    await switcher.locator('#server').fill('bad;host');
    await switcher.locator('#user').fill('deploy');
    await switcher.locator('#secret').fill('unique-invalid-input-secret');
    await switcher.getByRole('button', { name: '部署并连接' }).click();
    await expect(switcher.getByRole('status')).toContainText('SSH 服务器');
    await expect(switcher.locator('#secret')).toHaveValue('');
    expect(switcher.url()).not.toContain('unique-invalid-input-secret');
    await switcher.getByRole('button', { name: '连接已有工作台' }).click();
    // The user fills in the remote Host address and pastes its launch link.
    await switcher.fill('input[name="address"]', remote.url);
    await switcher.fill('input[name="link"]', remote.accessUrl);
    await switcher.click('button[type="submit"]');

    // The window loads the remote Host's workbench, not the access link.
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();
    expect(page.url()).not.toContain('token=');

    const records = readShellLog(shellLog(dataDir));
    expect(records.find(record => record.event === 'shell.host.connected')?.origin).toBe(remote.url);
    expect(records.filter(record => record.event === 'shell.host.selected').at(-1)?.origin).toBe(remote.url);

    // The launch token changes with every start and is never kept: it is in no file the shell
    // wrote, not in the log either.
    const token = new URL(remote.accessUrl).searchParams.get('token')!;
    for (const contents of await filesUnder(dataDir)) expect(contents).not.toContain(token);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await remote.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the shell remembers the Hosts and switches the workbench between them', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const remote = await startRemoteHost();
  const other = await startRemoteHost();
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const local = new URL(page.url()).origin;

    let switcher = await openSwitcher(shell);
    await switcher.fill('input[name="address"]', remote.url);
    await switcher.fill('input[name="link"]', remote.accessUrl);
    await switcher.click('button[type="submit"]');
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);

    // A second remote Host: the shell remembers both of them.
    switcher = await openSwitcher(shell);
    await switcher.fill('input[name="address"]', other.url);
    await switcher.fill('input[name="link"]', other.accessUrl);
    await switcher.click('button[type="submit"]');
    await expect.poll(() => page.url()).toBe(`${other.url}/`);

    // The switcher now knows all three Hosts, and the remote one is the one the window shows.
    switcher = await openSwitcher(shell);
    await expect(switcher.locator('#hosts li')).toHaveCount(3);
    await expect(switcher.getByText(remote.url)).toBeVisible();
    await expect(switcher.getByText(other.url)).toBeVisible();

    // Back to the Local Host.
    await switcher.locator('#hosts li', { hasText: local }).getByText('切换').click();
    await expect.poll(() => page.url()).toBe(`${local}/`);

    // And to the first remote Host again: the session is still there.
    switcher = await openSwitcher(shell);
    await switcher.locator('#hosts li', { hasText: remote.url }).getByText('切换').click();
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible();

    const records = readShellLog(shellLog(dataDir));
    const selected = records.filter(record => record.event === 'shell.host.selected').map(record => record.origin);
    expect(selected).toEqual([local, remote.url, other.url, local, remote.url]);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await remote.stop();
    await other.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a development run uses the Local Host and a normal restart restores the remote session', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const remote = await startRemoteHost();
  let shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const switcher = await openSwitcher(shell);
    await switcher.fill('input[name="address"]', remote.url);
    await switcher.fill('input[name="link"]', remote.accessUrl);
    await switcher.click('button[type="submit"]', { noWaitAfter: true });
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);
    const exchanges = readShellLog(shellLog(dataDir)).filter(record => record.event === 'shell.host.connected').length;
    await quitShell(shell);
    await shell.close().catch(() => {});

    // Development always opens the Host built by the current checkout, without clearing the
    // remote Host the user expects to return to in a normal launch.
    const hostsFile = join(dataDir, 'shell', 'hosts.json');
    const remembered = await readFile(hostsFile, 'utf8');
    shell = await startShell(dataDir, [], { AORK_DESKTOP_DEV: '1' });
    const development = await shell.firstWindow();
    await expect(development.getByRole('button', { name: '切换导航' })).toBeVisible();
    expect(new URL(development.url()).origin).not.toBe(remote.url);
    expect(await readFile(hostsFile, 'utf8')).toBe(remembered);
    await quitShell(shell);
    await shell.close().catch(() => {});

    // The application comes back: the signed session cookie is in the browser's own store, so
    // the user does not paste the launch link again.
    shell = await startShell(dataDir);
    const restarted = await shell.firstWindow();
    await expect.poll(() => restarted.url()).toBe(`${remote.url}/`);
    await expect(restarted.getByRole('button', { name: '切换导航' })).toBeVisible();
    const records = readShellLog(shellLog(dataDir));
    expect(records.filter(record => record.event === 'shell.host.connected').length).toBe(exchanges);
    expect(records.filter(record => record.event === 'shell.host.selected').at(-1)?.origin).toBe(remote.url);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await remote.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('signing out of a remote Host revokes the session on that Host', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const remote = await startRemoteHost();
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    let switcher = await openSwitcher(shell);
    await switcher.fill('input[name="address"]', remote.url);
    await switcher.fill('input[name="link"]', remote.accessUrl);
    await switcher.click('button[type="submit"]');
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);

    // The session the shell holds for that Host. The cookie carries a digest of the Host's own
    // address, so the Local Host's cookie is not the remote Host's session.
    const cookies = await shell.evaluate(async ({ session }, origin: string) => {
      const found = await session.defaultSession.cookies.get({ url: origin });
      return found.map(cookie => ({ name: cookie.name, value: cookie.value }));
    }, remote.url);
    const digest = createHash('sha256').update(remote.url).digest('base64url');
    const session = cookies.find(cookie => cookie.name === `aork_dev_session-${digest}`)!;
    expect(session).toBeTruthy();
    const accepted = await fetch(remote.url, { headers: { Cookie: `${session.name}=${session.value}` } });
    expect(accepted.status).toBe(200);

    // The user signs out of that Host.
    switcher = await openSwitcher(shell);
    await switcher.locator('#hosts li', { hasText: remote.url }).getByText('退出登录').click();
    await expect.poll(() => readShellLog(shellLog(dataDir)).some(record => record.event === 'shell.host.signedOut')).toBe(true);

    // The Host revoked the session: that Host refuses the access from now on.
    const refused = await fetch(remote.url, { headers: { Cookie: `${session.name}=${session.value}` } });
    expect(refused.status).toBe(401);
    // And the window shows the access it no longer has.
    await expect.poll(() => page.url()).toBe(`${remote.url}/`);
    await expect(page.getByRole('heading', { name: '需要工作台访问链接' })).toBeVisible();
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await remote.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
