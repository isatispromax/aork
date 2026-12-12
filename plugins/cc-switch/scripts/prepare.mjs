import { spawn } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CC_SWITCH_COMMIT, CC_SWITCH_RENDERER_MAX_BYTES, CC_SWITCH_VERSION, ccSwitchDependencyDirectory } from '../src/paths.ts';
import { buildRenderer } from './build-renderer.mjs';

const plugin = fileURLToPath(new URL('../', import.meta.url));
const checkout = resolve(process.argv[2] ?? join(plugin, '../../../cc-switch'));
const buildRoot = resolve(plugin, '../../.aork/cc-switch-build');
const dependencyDirectory = ccSwitchDependencyDirectory();
const debug = process.env.AORK_CC_SWITCH_DEBUG === '1';

async function run(command, args, options = {}) {
  const child = spawn(command, args, { stdio: 'inherit', ...options });
  await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolveExit();
      else reject(new Error(`${command} exited with ${signal ?? code}`));
    });
  });
}

async function prepare() {
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('CC Switch 依赖构建支持 macOS 和 Linux。');
  await mkdir(buildRoot, { recursive: true, mode: 0o700 });
  await mkdir(dirname(dependencyDirectory), { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(buildRoot, 'source-'));
  const staging = await mkdtemp(join(dirname(dependencyDirectory), '.cc-switch-preparing-'));
  const upstream = join(scratch, 'upstream');
  try {
    await mkdir(upstream);
    const tar = join(scratch, 'source.tar');
    await run('git', ['-C', checkout, 'archive', '--output', tar, CC_SWITCH_COMMIT]);
    await run('tar', ['-xf', tar, '-C', upstream]);
    const cargoPath = join(homedir(), '.cargo', 'bin');
    const env = { ...process.env, PATH: `${cargoPath}${delimiter}${process.env.PATH ?? ''}`, CARGO_TARGET_DIR: join(buildRoot, 'target') };
    // macOS 27 rejects proc-macro dylibs stripped by the upstream-pinned Rust 1.95 toolchain.
    if (process.platform === 'darwin' && Number(release().split('.')[0]) >= 27) env.RUSTUP_TOOLCHAIN ??= '1.99.1';
    await run('pnpm', ['install', '--frozen-lockfile'], { cwd: upstream, env });
    const native = join(scratch, 'relay');
    await mkdir(native);
    for (const file of ['index.html', 'relay.js']) await cp(join(plugin, 'native', file), join(native, file));
    const override = JSON.parse(await readFile(join(plugin, 'native/tauri.override.json'), 'utf8'));
    override.build.frontendDist = native;
    const config = join(scratch, 'override.json');
    await writeFile(config, JSON.stringify(override));
    const rendererFile = join(staging, 'renderer.html');
    if (debug) env.CARGO_PROFILE_DEV_DEBUG = '0';
    await buildRenderer(upstream, rendererFile);
    if ((await stat(rendererFile)).size > CC_SWITCH_RENDERER_MAX_BYTES) throw new Error('CC Switch 界面文件超过 Aork 资源大小上限。');
    await run('pnpm', ['exec', 'tauri', 'build', '--ci', '--no-bundle', '--config', config, ...(debug ? ['--debug'] : []), '--', '--locked'], { cwd: upstream, env });
    await cp(join(env.CARGO_TARGET_DIR, debug ? 'debug' : 'release', 'cc-switch'), join(staging, 'cc-switch'));
    await chmod(join(staging, 'cc-switch'), 0o700);
    await cp(join(upstream, 'LICENSE'), join(staging, 'LICENSE'));
    await writeFile(join(staging, 'dependency.json'), JSON.stringify({
      commit: CC_SWITCH_COMMIT, version: CC_SWITCH_VERSION, platform: process.platform, arch: process.arch,
    }));

    // Publish a complete dependency. Keep the previous files usable if the final move fails.
    const backup = `${staging}-previous`;
    const installed = await lstat(dependencyDirectory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (installed) {
      const marker = await readFile(join(dependencyDirectory, 'dependency.json'), 'utf8').then(JSON.parse).catch(() => undefined);
      if (!installed.isDirectory() || typeof marker?.commit !== 'string' || typeof marker?.version !== 'string') {
        throw new Error(`目标目录已有其他数据：${dependencyDirectory}`);
      }
    }
    const replacing = await rename(dependencyDirectory, backup).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    try { await rename(staging, dependencyDirectory); }
    catch (error) {
      if (replacing) await rename(backup, dependencyDirectory);
      throw error;
    }
    if (replacing) await rm(backup, { recursive: true, force: true });
    console.log(`CC Switch ${CC_SWITCH_VERSION} 已准备：${dependencyDirectory}`);
  } finally {
    await Promise.all([rm(scratch, { recursive: true, force: true }), rm(staging, { recursive: true, force: true })]);
  }
}

await prepare();
