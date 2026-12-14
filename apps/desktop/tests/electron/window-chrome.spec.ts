import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readShellLog } from '../../src/log.js';
import { electronBinary, shellEntry, startShell, quitShell } from './shell.js';

const shellLog = (dataDir: string) => readShellLog(join(dataDir, 'logs', 'desktop-shell.log'));

/** The Local Host the shell started, and the session it holds. */
async function hostSession(shell: ElectronApplication, dataDir: string) {
  const records = shellLog(dataDir);
  const hostUrl = records.find(record => record.event === 'host.listening')?.url;
  if (typeof hostUrl !== 'string') throw new Error('The shell reported no Host address.');
  const cookies = await shell.evaluate(({ session }, url) => session.defaultSession.cookies.get({ url }), hostUrl);
  const cookie = cookies[0];
  if (!cookie) throw new Error('The shell holds no session cookie for its Host.');
  return { hostUrl, cookie: `${cookie.name}=${cookie.value}` };
}

/** The user closes the window: the application goes to the tray. */
async function closeWindow(shell: ElectronApplication) {
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
    .toBe(true);
  await shell.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.close(); });
  await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
    .toBe(false);
}

test('the window presents the platform window controls and follows the system colours', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // The shell never pins the colour scheme itself: it follows the system.
    expect(await shell.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system');
    // The shell's own surfaces take the system's colours.
    const systemDark = await shell.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
    const background = await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor());
    expect(background?.toLowerCase()).toBe(systemDark ? '#111114' : '#f5f5f7');
    // The workbench inside the window reads the same scheme the shell does.
    expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(systemDark);

    // The chrome the platform gets: macOS keeps its traffic lights, Windows draws its own
    // controls over the content, Linux has no such overlay and the window carries no frame.
    const chrome = shellLog(dataDir).find(record => record.event === 'window.opened')?.chrome as Record<string, unknown>;
    if (process.platform === 'darwin') expect(chrome).toMatchObject({ titleBarStyle: 'hiddenInset' });
    else if (process.platform === 'win32') expect(chrome).toMatchObject({ titleBarOverlay: true });
    else expect(chrome).toMatchObject({ frame: false });

    // The system changes its mind about the colours: the window follows.
    await shell.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; });
    await expect.poll(() => shellLog(dataDir).filter(record => record.event === 'window.theme' && record.dark === true).length)
      .toBeGreaterThan(0);
    expect((await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor()))?.toLowerCase())
      .toBe('#111114');
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the application menu contains only Aork desktop commands', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    await shell.firstWindow();
    expect(await shell.evaluate(({ app }) => app.name)).toBe('Aork');
    const applicationMenu = await shell.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map(item => ({
      label: item.label,
      roles: item.submenu?.items.filter(child => child.type !== 'separator').map(child => child.label === '工作台配置…' ? child.label : child.role),
    })));
    expect(applicationMenu).toEqual([
      { label: 'Aork', roles: ['about', '工作台配置…', 'quit'] },
      { label: '编辑', roles: ['undo', 'redo', 'cut', 'copy', 'paste', 'selectall'] },
      { label: '窗口', roles: ['close', 'minimize', 'togglefullscreen', 'zoomin', 'zoomout', 'resetzoom'] },
    ]);
    if (process.platform !== 'darwin') {
      const menuBar = await shell.evaluate(({ BrowserWindow }) => {
        const [window] = BrowserWindow.getAllWindows();
        return { autoHide: window?.isMenuBarAutoHide(), visible: window?.isMenuBarVisible() };
      });
      expect(menuBar).toEqual({ autoHide: true, visible: false });
    }
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('settings clear the native macOS window controls at normal and reduced zoom', async () => {
  test.skip(process.platform !== 'darwin', 'macOS traffic lights overlay the web content');
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    const back = settings.getByRole('button', { name: '返回工作台', exact: true });
    const nativeInset = async () => {
      const cssInset = await settings.evaluate(layer => Number.parseFloat(getComputedStyle(layer).paddingTop));
      const zoom = await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor());
      return Math.round(cssInset * zoom);
    };
    await expect.poll(nativeInset).toBe(40);

    await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(0.5));
    await expect.poll(nativeInset).toBe(40);
    const previousWidth = await page.evaluate(() => window.innerWidth);
    await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(900, 640));
    await expect.poll(() => page.evaluate(() => window.innerWidth)).not.toBe(previousWidth);
    await expect.poll(nativeInset).toBe(40);
    await back.click();
    await expect(settings).toBeHidden();
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the window keeps its size, its place and its zoom across a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  let shell = await startShell(dataDir);
  try {
    const page = await shell.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The user moves the window, resizes it and zooms the workbench.
    await shell.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window?.setBounds({ x: 60, y: 40, width: 900, height: 640 });
      window?.webContents.setZoomFactor(1.25);
    });
    // The shell keeps the new place in its own data directory.
    await expect.poll(async () => JSON.parse(await readFile(join(dataDir, 'window-state.json'), 'utf8').catch(() => '{}')))
      .toMatchObject({ bounds: { x: 60, y: 40, width: 900, height: 640 }, zoomFactor: 1.25 });

    await quitShell(shell);
    shell = await startShell(dataDir);
    const restored = await shell.firstWindow();
    await restored.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The window comes back where it was.
    const bounds = await shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds());
    expect(bounds).toMatchObject({ x: 60, y: 40, width: 900, height: 640 });
    // And the workbench comes back at the zoom it was left at.
    await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getZoomFactor()))
      .toBe(1.25);
    await expect(restored.getByRole('button', { name: '切换导航' })).toBeVisible();
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('closing the window leaves the shell and its Host running', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    await shell.firstWindow();
    const { hostUrl, cookie } = await hostSession(shell, dataDir);

    // The user closes the window: the application goes to the tray.
    await closeWindow(shell);
    expect(shellLog(dataDir).some(record => record.event === 'window.resident')).toBe(true);

    // The Host is still there and still answers: the Runs that are going are not interrupted.
    const bootstrap = await fetch(`${hostUrl}/api/bootstrap`, { headers: { Cookie: cookie } });
    expect(bootstrap.status).toBe(200);
    expect(shellLog(dataDir).some(record => record.event === 'host.stopping')).toBe(false);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a second launch brings the window forward instead of starting a second Host', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const shell = await startShell(dataDir);
  try {
    await shell.firstWindow();
    // The user closes the window: the application stays in the tray.
    await closeWindow(shell);

    // The user starts the application again.
    const environment: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
    const second = spawn(electronBinary, ['--no-sandbox', '--disable-dev-shm-usage', shellEntry], {
      env: { ...environment, AORK_DESKTOP_DATA_DIR: dataDir, AORK_DESKTOP_NODE: process.execPath },
      stdio: 'ignore',
    });
    const code = await new Promise<number | null>(resolve => second.once('exit', resolve));

    // The second copy leaves without a Host of its own.
    expect(code).toBe(0);
    expect(shellLog(dataDir).filter(record => record.event === 'host.listening')).toHaveLength(1);
    expect(shellLog(dataDir).some(record => record.event === 'shell.secondInstance')).toBe(true);
    // And the window the user already had comes back.
    await expect.poll(() => shell.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
      .toBe(true);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the tray menu shows a Run that is going', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-desktop-'));
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'aork-workspace-'));
  // An Agent that never answers: its Run stays in flight for as long as the test looks at it.
  const agentPath = join(workspaceDirectory, 'agent.mjs');
  await writeFile(agentPath, "import { createInterface } from 'node:readline';\nfor await (const line of createInterface({ input: process.stdin })) { /* the Run keeps going */ }\n");
  const shell = await startShell(dataDir);
  try {
    await shell.firstWindow();
    const { hostUrl, cookie } = await hostSession(shell, dataDir);
    const bootstrap = await (await fetch(`${hostUrl}/api/bootstrap`, { headers: { Cookie: cookie } })).json() as {
      access: { csrfToken?: string };
      pluginGraphHash: string;
    };
    const command = async (name: string, payload: unknown) => {
      const response = await fetch(`${hostUrl}/api/commands/${name}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: hostUrl,
          'X-Aork-CSRF': bootstrap.access.csrfToken ?? '',
          'X-Aork-Graph': bootstrap.pluginGraphHash,
        },
        body: JSON.stringify({ apiVersion: 1, commandVersion: 1, commandId: crypto.randomUUID(), pluginGraphHash: bootstrap.pluginGraphHash, payload }),
      });
      const body = await response.text();
      expect(response.status, `${name}: ${body}`).toBe(200);
      return JSON.parse(body) as { result: { id: string; state?: string } };
    };

    const workspace = (await command('workspace.create', { workspace: { name: 'Notes', directory: workspaceDirectory } })).result;
    const profile = (await command('agents.createProfile', {
      name: 'Controlled Agent',
      providerId: 'custom',
      parameters: { command: process.execPath, args: agentPath },
      versionRequirement: '*',
      authentication: 'none',
    })).result;
    const session = (await command('sessions.create', { name: 'Research conversation', workspaceId: workspace.id, profileId: profile.id })).result;
    const started = await command('sessions.startRun', { sessionId: session.id });
    expect(started.result.state).toBe('starting');

    // The tray menu shows the Run that is going.
    await expect.poll(() => shellLog(dataDir).filter(record => record.event === 'tray.menu').at(-1)?.running).toBe(1);
    expect(shellLog(dataDir).filter(record => record.event === 'tray.menu').at(-1)?.total).toBe(1);
  } finally {
    await quitShell(shell);
    await shell.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspaceDirectory, { recursive: true, force: true });
  }
});
