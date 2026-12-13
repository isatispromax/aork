import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installPiAdapter, managedPiAdapter, PI_ACP_VERSION } from '../plugins/cc-switch/src/pi-adapter.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    lstat: (path: string) => path.endsWith('/npm/bin/npm-cli.js') ? { isFile: () => true } : fs.lstat(path),
  };
});

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'aork-pi-acp-')));
  spawn.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function fakeInstall(write: (root: string) => Promise<void>, code = 0) {
  spawn.mockImplementation((_node: string, args: string[]) => {
    const child = new EventEmitter();
    const prefix = args[args.indexOf('--prefix') + 1]!;
    void write(join(prefix, 'node_modules', 'pi-acp')).then(
      () => child.emit('close', code), error => child.emit('error', error),
    );
    return child;
  });
}

async function fixture(root: string, version = PI_ACP_VERSION) {
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'pi-acp', version, bin: { 'pi-acp': 'dist/index.js' } }));
  await writeFile(join(root, 'dist', 'index.js'), '// test');
}

test('installs the pinned release once with private npm configuration and no workspace PATH or lifecycle scripts', async () => {
  vi.stubEnv('PATH', join(home, 'workspace'));
  vi.stubEnv('npm_execpath', join(home, 'workspace', 'npm.js'));
  vi.stubEnv('NODE_OPTIONS', '--require=workspace');
  vi.stubEnv('NPM_TOKEN', 'private');
  fakeInstall(fixture);
  expect(await managedPiAdapter(home)).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  await installPiAdapter(home);
  await installPiAdapter(home);
  expect(spawn).toHaveBeenCalledTimes(1);
  const [node, args, options] = spawn.mock.calls[0]!;
  expect(node).toBe(process.execPath);
  expect(args[0]).toBe(join(dirname(node), '..', 'lib/node_modules/npm/bin/npm-cli.js'));
  expect(args).toEqual(expect.arrayContaining(['install', '--ignore-scripts', '--logs-max=0', 'pi-acp@0.0.36']));
  expect(args).not.toContain('--global');
  expect(args[args.indexOf('--prefix') + 1]).toBe(join(options.cwd, 'prefix'));
  expect(dirname(options.cwd)).toBe(home);
  expect(options).toMatchObject({ shell: false, stdio: 'ignore', env: { HOME: options.cwd, TMPDIR: options.cwd } });
  expect(options.env.PATH).not.toContain('workspace');
  for (const key of ['npm_execpath', 'NODE_OPTIONS', 'NPM_TOKEN']) expect(options.env).not.toHaveProperty(key);
  expect(await readdir(home)).toHaveLength(1);
  expect(await readFile((await managedPiAdapter(home))!, 'utf8')).toBe('// test');
});

test('rejects a partial install, wrong release or symlinked entry and repairs a corrupted release', async () => {
  fakeInstall(fixture, 1);
  await expect(installPiAdapter(home)).rejects.toMatchObject({ code: 'ADAPTER_INSTALL_FAILED' });
  expect(await readdir(home)).toEqual([]);
  fakeInstall(root => fixture(root, '0.0.1'));
  await expect(installPiAdapter(home)).rejects.toThrow('校验失败');
  expect(await readdir(home)).toEqual([]);
  fakeInstall(fixture);
  await installPiAdapter(home);
  const script = (await managedPiAdapter(home))!;
  const other = join(home, 'unrelated.js');
  await writeFile(other, 'unrelated');
  await rm(script);
  await symlink(other, script);
  expect(await managedPiAdapter(home)).toBeUndefined();
  await installPiAdapter(home);
  expect(await managedPiAdapter(home)).toBe(script);
  expect(await readFile(other, 'utf8')).toBe('unrelated');
});

test('hides spawn errors and refuses pre-cancelled installs before spawning', async () => {
  await expect(installPiAdapter(home, AbortSignal.abort())).rejects.toMatchObject({ code: 'ADAPTER_INSTALL_ABORTED' });
  expect(spawn).not.toHaveBeenCalled();
  spawn.mockImplementation(() => { throw new Error('npm token: private'); });
  await expect(installPiAdapter(home)).rejects.toMatchObject({ code: 'ADAPTER_INSTALL_FAILED', message: expect.not.stringContaining('private') });
  expect(await readdir(home)).toEqual([]);
});

test.each(['abort', 'timeout'])('kills the npm process group and cleans temporary files on %s', async mode => {
  const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), { pid: 12345 });
  if (mode === 'timeout') vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { child.emit('close', null); return true; });
  spawn.mockImplementation(() => {
    queueMicrotask(() => controller.abort());
    return child;
  });
  const installing = installPiAdapter(home, mode === 'abort' ? controller.signal : undefined);
  await expect(installing).rejects.toThrow(mode === 'abort' ? '已取消' : '超时');
  expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
  expect(await readdir(home)).toEqual([]);
});
