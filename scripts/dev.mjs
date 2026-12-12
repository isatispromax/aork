import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareDevelopmentLauncher } from '../apps/desktop/scripts/development-launcher.mjs';
import { isDesktopOutput } from './desktop-outputs.mjs';
import { listHostSourceFiles } from './source-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'apps', 'desktop');
const requiredNode = (await readFile(join(root, '.node-version'), 'utf8')).trim();
const args = process.argv.slice(2);
const target = args[0] === 'desktop' || args[0] === 'web' ? args.shift() : 'web';
if (args[0] === '--') args.shift();
if (args.includes('--help') || args.includes('-h')) {
  console.log('用法：./dev [web] [Host 启动参数] 或 ./dev desktop [--data-dir <数据目录>]');
  process.exit(0);
}
if (process.versions.node !== requiredNode) throw new Error('Aork 开发需要 Node ' + requiredNode + '。请使用 ./dev 选择本机已安装的版本。');

const label = '[dev:' + target + ']';
const stopped = new AbortController();
let active;
let buildChild;
let runtimePort;
let desktopExecutable;

function hasOption(name) {
  return args.some(arg => arg === name || arg.startsWith(name + '='));
}
if (target === 'web' && hasOption('--distribution-dir')) {
  throw new Error('./dev 使用本次构建的快照。若要运行指定发行目录，请使用 pnpm start --distribution-dir。');
}
const desktopOptions = target === 'desktop' ? parseArgs({ args, options: { 'data-dir': { type: 'string' } } }).values : {};
const webDefaults = [];
if (!hasOption('--data-dir')) webDefaults.push('--data-dir', join(root, '.aork', 'personal'));
if (!hasOption('--host')) webDefaults.push('--host', '127.0.0.1');
if (!hasOption('--host') && !hasOption('--public-origin')) webDefaults.push('--insecure-loopback');
const statePath = join(root, '.aork');
await mkdir(statePath, { recursive: true });
const snapshots = await mkdtemp(join(statePath, 'dev-' + target + '-'));
let generation = 0;

async function desktopSources(directory) {
  const files = [];
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || isDesktopOutput(path)) continue;
    if (entry.isDirectory()) files.push(...await desktopSources(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function sourceStamp() {
  let files;
  try {
    files = await listHostSourceFiles(root);
    if (target === 'desktop') files.push('apps/desktop/package.json', ...await desktopSources('apps/desktop/src'),
      ...await desktopSources('apps/desktop/scripts'), ...await desktopSources('apps/desktop/resources'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const stamps = await Promise.all(files.sort().map(async path => {
    try {
      const info = await stat(join(root, path), { bigint: true });
      return [path, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
    } catch (error) {
      if (error.code === 'ENOENT') return path + '/missing';
      throw error;
    }
  }));
  return createHash('sha256').update(stamps.join('\0')).digest('hex');
}

function build(script, { args: scriptArgs = [], env = process.env } = {}) {
  return new Promise(resolveBuild => {
    const child = spawn(process.execPath, [join(root, script), ...scriptArgs], {
      cwd: root, env, stdio: 'inherit', detached: process.platform !== 'win32',
    });
    buildChild = child;
    child.once('error', error => console.error(label, error.message));
    child.once('close', code => {
      buildChild = undefined;
      resolveBuild(code === 0);
    });
  });
}

function launch(distribution, shellEntry) {
  const shell = target === 'desktop';
  const executable = shell ? desktopExecutable : process.execPath;
  const command = shell ? [shellEntry] : [
    join(distribution, 'server/main.mjs'), ...webDefaults, ...args,
    '--distribution-dir', distribution, '--dev-reload', ...(runtimePort ? ['--port', runtimePort] : []),
  ];
  const env = shell ? {
    ...process.env,
    AORK_DESKTOP_DEV: '1',
    AORK_DESKTOP_NODE: process.execPath,
    AORK_DESKTOP_DISTRIBUTION_DIR: distribution,
    AORK_DESKTOP_RESOURCES_DIR: join(desktop, 'resources'),
    ...(runtimePort ? { AORK_DESKTOP_DEV_PORT: runtimePort } : {}),
    ...(desktopOptions['data-dir'] ? { AORK_DESKTOP_DATA_DIR: resolve(root, desktopOptions['data-dir']) } : {}),
  } : process.env;
  const child = spawn(executable, command, {
    cwd: root, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'inherit'],
  });
  let markReady;
  const ready = new Promise(resolveReady => { markReady = resolveReady; });
  const exited = new Promise(resolveExit => {
    child.once('error', error => { console.error(label, error.message); });
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  child.stdin.on('error', () => {});
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    console.log(line);
    try {
      const event = JSON.parse(line);
      if (event.event === (shell ? 'desktop.ready' : 'host.listening') && typeof event.url === 'string') markReady(event.url);
    } catch { /* Non-JSON child output does not signal readiness. */ }
  });
  return { child, ready, exited, shutdown: undefined, distribution };
}

function shutdown(runtime) {
  if (!runtime) return Promise.resolve();
  if (!runtime.shutdown) {
    const warning = setTimeout(() => console.warn(label, '仍在等待宿主结束运行并释放数据目录。'), 10_000);
    runtime.child.stdin.end('shutdown\n');
    runtime.shutdown = runtime.exited.finally(() => clearTimeout(warning));
  }
  return runtime.shutdown;
}

function stop() {
  if (stopped.signal.aborted) return;
  stopped.abort();
  buildChild?.kill('SIGTERM');
  void shutdown(active);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);

async function refresh(expected, distribution) {
  console.log(label, '检查构建产物…');
  if (!await build('scripts/build.mjs', { args: ['--if-needed', '--snapshot=' + distribution] })) {
    if (!stopped.signal.aborted) console.error(label, 'Host 构建失败，等待下次源码修改。');
    return;
  }
  if (stopped.signal.aborted) return;
  if (target === 'desktop' && !desktopExecutable) {
    if (!await build('apps/desktop/scripts/ensure-electron-runtime.mjs')) {
      if (!stopped.signal.aborted) console.error(label, '桌面运行时准备失败，等待下次源码修改。');
      return;
    }
    const runtime = createRequire(join(desktop, 'package.json'))('electron');
    desktopExecutable = await prepareDevelopmentLauncher(runtime, snapshots);
  }
  const shellEntry = join(distribution, 'desktop/main.cjs');
  if (target === 'desktop' && !await build('apps/desktop/scripts/build.mjs', { env: { ...process.env, AORK_DESKTOP_SHELL_OUT: shellEntry } })) {
    if (!stopped.signal.aborted) console.error(label, '桌面外壳构建失败，等待下次源码修改。');
    return;
  }
  if (stopped.signal.aborted || await sourceStamp() !== expected) return;
  const { input } = JSON.parse(await readFile(join(distribution, '.build-fingerprint'), 'utf8'));
  if (target === 'web' && active?.fingerprint === input) return;
  if (active) {
    console.log(label, '新构建就绪，正在重启…');
    await shutdown(active);
    await rm(active.distribution, { recursive: true, force: true });
    active = undefined;
  }
  if (stopped.signal.aborted || await sourceStamp() !== expected) return;

  const runtime = active = launch(distribution, shellEntry);
  runtime.fingerprint = input;
  let timeout;
  const url = await Promise.race([
    runtime.ready,
    runtime.exited.then(() => undefined),
    new Promise(resolveTimeout => { timeout = setTimeout(() => resolveTimeout(undefined), 65_000); }),
  ]);
  clearTimeout(timeout);
  if (stopped.signal.aborted) return;
  if (!url) throw new Error('启动未就绪，请查看上面的错误。');
  runtimePort = new URL(url).port;
  console.log(label, '就绪 ' + url + ' · 构建 ' + input.slice(0, 12));
  void runtime.exited.then(({ code, signal }) => {
    if (runtime.shutdown || stopped.signal.aborted) return;
    if (code !== 0 || signal) {
      console.error(label, '进程异常退出（' + (signal ?? code ?? '无法启动') + '）。');
      process.exitCode = 1;
    }
    stopped.abort();
  });
}

try {
  let observed;
  while (!stopped.signal.aborted) {
    const stamp = await sourceStamp();
    if (stamp && observed !== stamp) {
      observed = stamp;
      const distribution = join(snapshots, String(++generation));
      try { await refresh(stamp, distribution); }
      finally {
        if (active?.distribution !== distribution) await rm(distribution, { recursive: true, force: true });
      }
    }
    await delay(700, undefined, { signal: stopped.signal });
  }
} catch (error) {
  if (!stopped.signal.aborted || error.name !== 'AbortError') {
    console.error(label, error.message);
    process.exitCode = 1;
  }
} finally {
  await shutdown(active);
  await rm(snapshots, { recursive: true, force: true });
}
