import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const exec = promisify(execFile);

test('build invalidates changed root config and snapshots a stable distribution after an edit during bundling', async () => {
  const root = process.cwd();
  const fixture = await mkdtemp(join(tmpdir(), 'aork-build-integrity-'));
  try {
    const linked = ['apps/server', 'apps/web/node_modules', 'packages', 'plugins', 'profiles', 'node_modules'];
    for (const path of linked) await mkdir(dirname(join(fixture, path)), { recursive: true });
    await cp(join(root, 'apps/web'), join(fixture, 'apps/web'), {
      recursive: true,
      filter: path => basename(path) !== 'node_modules',
    });
    for (const path of linked) await symlink(join(root, path), join(fixture, path), 'dir');
    const inputs = ['.node-version', '.npmrc', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'scripts/build.mjs', 'scripts/source-files.mjs'];
    for (const path of inputs) await cp(join(root, path), join(fixture, path));

    const run = async () => (await exec(process.execPath, ['scripts/build.mjs', '--if-needed'], { cwd: fixture })).stdout;
    expect(await run()).toContain('Built Host');
    expect(await run()).toContain('skipping the full build');

    const config = join(fixture, 'tsconfig.json');
    const original = await readFile(config, 'utf8');
    await writeFile(config, original + '\n');
    expect(await run()).toContain('Built Host');

    const snapshot = join(fixture, 'snapshot');
    const build = spawn(process.execPath, ['scripts/build.mjs', `--snapshot=${snapshot}`], {
      cwd: fixture, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let edit: Promise<void> | undefined;
    build.stdout.on('data', chunk => {
      output += String(chunk);
      if (!edit && output.includes('building client environment')) {
        edit = writeFile(config, original + '\n\n');
      }
    });
    build.stderr.on('data', chunk => { output += String(chunk); });
    const [exitCode] = await once(build, 'close');
    await edit;
    expect(exitCode, output).toBe(0);
    expect(output).toContain('Build inputs changed during the build; retrying');
    expect(await run()).toContain('skipping the full build');
    expect(await readFile(join(snapshot, '.build-fingerprint'), 'utf8')).toBe(await readFile(join(fixture, 'dist/.build-fingerprint'), 'utf8'));
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
