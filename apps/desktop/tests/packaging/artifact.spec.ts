// The packaged-artifact acceptance seam: the acceptance looks at the package the build
// produced, never at the shape a development checkout runs.
//
// The package is built here unless the environment names one, so the seam always inspects a
// real build artifact. A package for another platform is inspected as far as the machine allows:
// what cannot be run there is skipped with the reason, never assumed.
import { expect, test } from '@playwright/test';
import { _electron } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readShellLog } from '../../src/log.js';

const desktopRoot = resolve(__dirname, '..', '..');
const releaseDirectory = join(desktopRoot, 'release');

/** What the packaging step wrote beside the application. */
interface PackageManifest {
  target: { platform: string; architecture: string };
  electron: string;
  runtime: { node: string; platform: string; architecture: string; executable: string; record: string; source: string; sha256: string };
  distribution: { directory: string; entry: string };
  nativeModules: { directory: string; platform: string; architecture: string; packages: string[] };
  tray: string;
  shell: { files: string[] };
}

interface Artifact {
  /** The application: a `.app` directory on macOS, the unpacked directory elsewhere. */
  application: string;
  /** The resources beside the application, where the shell resolves everything from. */
  resources: string;
  manifest: PackageManifest;
}

let artifact: Artifact;

/** The application inside a build directory: a bundle on macOS, an unpacked directory elsewhere. */
function discover(directory: string, depth = 0): string {
  const entries = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory());
  const bundle = entries.find(entry => entry.name.endsWith('.app'));
  if (bundle) return join(directory, bundle.name);
  const unpacked = entries.find(entry => entry.name.endsWith('-unpacked'));
  if (unpacked) return join(directory, unpacked.name);
  if (depth >= 2) throw new Error(`The packaging produced no application under ${directory}.`);
  for (const entry of entries) {
    try {
      return discover(join(directory, entry.name), depth + 1);
    } catch {
      // Not the application; the next directory is tried.
    }
  }
  throw new Error(`The packaging produced no application under ${directory}.`);
}

/** The application and the resources it carries. */
function describe(application: string): Artifact {
  const resources = application.endsWith('.app')
    ? join(application, 'Contents', 'Resources')
    : join(application, 'resources');
  const manifest = JSON.parse(readFileSync(join(resources, 'package-manifest.json'), 'utf8')) as PackageManifest;
  return { application, resources, manifest };
}

/** The executable the user starts. */
function executableOf(application: string): string {
  if (!application.endsWith('.app')) return join(application, 'aork');
  const directory = join(application, 'Contents', 'MacOS');
  const executable = readdirSync(directory).find(name => !name.endsWith('.txt'));
  if (!executable) throw new Error(`The bundle at ${application} carries no executable.`);
  return join(directory, executable);
}

/** The package under acceptance: the one the environment names, or the one this run builds. */
async function resolveArtifact(): Promise<Artifact> {
  const named = process.env.AORK_DESKTOP_ARTIFACT?.trim();
  if (named) return describe(resolve(named));
  execFileSync(process.execPath, [join(desktopRoot, 'scripts', 'package.mjs')], { cwd: desktopRoot, stdio: 'inherit' });
  return describe(discover(releaseDirectory));
}

/** The acceptance runs what this machine can run. A package for another platform is inspected as
 * far as the machine allows; what cannot run there is skipped with the reason, never assumed. */
function skipWhenNotRunnable(manifest: PackageManifest) {
  if (manifest.target.platform === process.platform) return;
  const reason = `The package runs on ${manifest.target.platform}; this machine runs ${process.platform}.`;
  test.info().annotations.push({ type: 'skip-reason', description: reason });
  console.log(`Skipped: ${reason}`);
  test.skip(true, reason);
}

test.beforeAll(async () => {
  // The build itself takes minutes; the acceptance waits for it.
  test.setTimeout(30 * 60_000);
  artifact = await resolveArtifact();
});

/** The environment the application is started with. The runtime and the distribution are
 * deliberately not named in it: the package has to resolve both from its own resources. */
function inheritedEnvironment(): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) inherited[name] = value;
  delete inherited.AORK_DESKTOP_NODE;
  delete inherited.AORK_DESKTOP_DISTRIBUTION_DIR;
  return inherited;
}

test('the package carries the runtime, the Host distribution and the tray mark', () => {
  const { resources, manifest } = artifact;
  // The runtime the Local Host runs under, and the record that says where it came from.
  expect(existsSync(join(resources, manifest.runtime.executable))).toBe(true);
  expect(existsSync(join(resources, manifest.runtime.record))).toBe(true);
  // The Host distribution: its entry point, the plugins it serves and the web UI it hands out.
  expect(existsSync(join(resources, manifest.distribution.entry))).toBe(true);
  expect(existsSync(join(resources, manifest.distribution.directory, 'plugins'))).toBe(true);
  expect(existsSync(join(resources, manifest.distribution.directory, 'web', 'index.html'))).toBe(true);
  // The native modules the Host requires.
  for (const name of manifest.nativeModules.packages) {
    expect(existsSync(join(resources, manifest.nativeModules.directory, name))).toBe(true);
  }
  // The shell's own resources sit at the top of the resources, where the shell resolves them:
  // the tray mark and the page the Host switcher draws.
  expect(manifest.shell.files).toEqual(expect.arrayContaining(['icon.png', 'tray.png', 'tray@2x.png', 'hosts.html']));
  expect(manifest.tray).toBe(manifest.target.platform === 'darwin' ? 'tray.png' : 'icon.png');
  if (manifest.target.platform === 'darwin') {
    const installedIcon = readFileSync(join(resources, 'icon.icns'));
    expect(installedIcon.equals(readFileSync(join(desktopRoot, 'build', 'icon.icns')))).toBe(true);
  }
  for (const name of manifest.shell.files) {
    expect(existsSync(join(resources, name))).toBe(true);
  }
  // The Electron version is the pinned one.
  expect(manifest.electron).toBe('44.11.5');
  // The native modules are the Host's only compiled parts: a package that carries the wrong
  // ones cannot start its Local Host. The build refuses to stage them for another platform, so
  // they always match the package.
  expect(manifest.nativeModules.platform).toBe(manifest.target.platform);
  expect(manifest.nativeModules.architecture).toBe(manifest.target.architecture);
});

test('the packaged runtime is the locked Node and loads the Host native modules', () => {
  const { resources, manifest } = artifact;
  skipWhenNotRunnable(manifest);
  const runtime = join(resources, manifest.runtime.executable);
  const report = JSON.parse(execFileSync(runtime, ['-p', 'JSON.stringify({node: process.versions.node, abi: process.versions.modules})'], { encoding: 'utf8' })) as { node: string; abi: string };
  expect(report.node).toBe(manifest.runtime.node);
  expect(report.node).toBe('24.22.3');
  // The native modules are loaded the way the Host loads them: from the Host's own entry point.
  const host = join(resources, manifest.distribution.entry);
  const loaded = execFileSync(runtime, ['-e', `
    const { createRequire } = require('node:module');
    const fromHost = createRequire(${JSON.stringify(host)});
    const Database = fromHost('better-sqlite3');
    const database = new Database(':memory:');
    database.exec('create table probe(a integer)');
    database.prepare('insert into probe values (?)').run(7);
    const row = database.prepare('select a from probe').get();
    const lock = fromHost('fs-ext');
    console.log(JSON.stringify({ row: row.a, lock: typeof lock.flockSync }));
  `], { encoding: 'utf8' });
  expect(JSON.parse(loaded)).toEqual({ row: 7, lock: 'function' });
});

test('the packaged application brings up the Local Host, shows the workbench and stops gracefully', async () => {
  const { application, manifest } = artifact;
  skipWhenNotRunnable(manifest);
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'aork-artifact-')));
  let application_: ElectronApplication | undefined;
  try {
    // The package is started as the user starts it: no runtime and no distribution is named, so
    // the application has to resolve both from its own resources.
    application_ = await _electron.launch({
      executablePath: executableOf(application),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      env: { ...inheritedEnvironment(), AORK_DESKTOP_DATA_DIR: dataDir },
      timeout: 120_000,
    });
    const page = await application_.firstWindow();
    // The window points at the Local Host itself, not at the access link that carries the token.
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 60_000 });
    expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The Host's own workbench rendered: its navigation is there and the login shell is not.
    await expect(page.getByRole('button', { name: '切换导航' })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('heading', { name: '需要工作台访问链接' })).toHaveCount(0);

    const log = join(dataDir, 'logs', 'desktop-shell.log');
    const records = readShellLog(log);
    // The resources the shell resolves from sit at Contents/Resources inside a macOS bundle and
    // at resources in the unpacked layout: the log names them the way the package lays them out.
    const carriedResources = application.endsWith('.app') ? join('Contents', 'Resources') : 'resources';
    // The Local Host runs under the runtime the package carries, not one found on the machine.
    const runtime = records.find(record => record.event === 'shell.runtime');
    expect(runtime?.source).toBe('bundled');
    expect(String(runtime?.executable)).toContain(join(carriedResources, 'runtime', 'node', 'bin'));
    expect(String(runtime?.version)).toBe('24.22.3');
    // The Host serves the distribution the package carries.
    expect(String(records.find(record => record.event === 'shell.started')?.distributionDir)).toContain(join(carriedResources, 'aork'));
    expect(records.find(record => record.event === 'host.listening')?.dataDir).toBe(dataDir);

    // The user leaves the application.
    const closed = application_.waitForEvent('close').catch(() => {});
    await application_.evaluate(({ app }) => { app.quit(); }).catch(() => {});
    await closed;
    application_ = undefined;
    // The Host took its explicit stop: it exited cleanly and left nothing behind.
    const stopped = readShellLog(log);
    expect(stopped.some(record => record.event === 'host.stopping')).toBe(true);
    expect(stopped.find(record => record.event === 'host.exited')?.code).toBe(0);
  } finally {
    if (application_) await application_.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
