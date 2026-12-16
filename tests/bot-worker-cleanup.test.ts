import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { LocalRunner } from '@aork/contracts/runner';
import type { OwnerDescriptor } from '@aork/sdk/server';
import { managedProcess } from '../plugins/runner-local/src/process.js';
import { createWorktree, inspectWorkerTree, removeWorkerTree, workerIdleMs } from '../plugins/bots/src/worker-git.js';

const execute = promisify(execFile);
const owner = {} as OwnerDescriptor;
const runner: LocalRunner = { spawn: (_owner, launch) => managedProcess(launch, () => {}) };
let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });

async function sandbox() {
  root = await realpath(await mkdtemp(join(tmpdir(), 'aork-worker-safety-')));
  const source = join(root, 'repo');
  const directory = join(root, 'worker-test');
  const git = async (cwd: string, ...args: string[]) => (await execute('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ], { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
  await git(root, 'init', '-q', '-b', 'main', source);
  await writeFile(join(source, 'file.txt'), 'original');
  await writeFile(join(source, '.gitignore'), 'ignored.txt\n');
  await git(source, 'add', '.');
  await git(source, 'commit', '-qm', 'initial');
  const id = randomUUID();
  const { base, branch, baseBranch } = await createWorktree(runner, owner, source, directory, id);
  const worker = { id, base, branch, providerId: 'test', sourceSessionId: randomUUID(),
    managed: { homeSessionId: randomUUID(), targetId: randomUUID(), baseBranch } };
  const tree = { source, directory, worker, lastActivity: Date.now() };
  const later = Date.now() + workerIdleMs + 1000;
  return { git, source, directory, tree, later, check: () => inspectWorkerTree(runner, owner, tree, later) };
}

test('managed cleanup refuses ignored, untracked, locked and assume-unchanged content, even after the idle period', async () => {
  const { git, source, directory, tree, check, later } = await sandbox();
  expect((await inspectWorkerTree(runner, owner, tree)).eligible).toBe(false);
  expect((await check()).eligible).toBe(true);
  const { managed, ...legacy } = tree.worker;
  expect((await inspectWorkerTree(runner, owner, { ...tree, worker: legacy }, later)).eligible).toBe(false);
  for (const name of ['ignored.txt', 'mine.txt']) {
    await writeFile(join(directory, name), 'do not prune');
    expect((await check()).eligible).toBe(false);
    await rm(join(directory, name));
  }
  await git(source, 'worktree', 'lock', directory);
  expect((await check()).eligible).toBe(false);
  await git(source, 'worktree', 'unlock', directory);
  await git(directory, 'update-index', '--assume-unchanged', 'file.txt');
  await writeFile(join(directory, 'file.txt'), 'keep my changes');
  expect((await check()).eligible).toBe(false);
  await expect(removeWorkerTree(runner, owner, tree)).rejects.toMatchObject({ code: 'BOT_WORKTREE_FAILED' });
  expect(await readFile(join(directory, 'file.txt'), 'utf8')).toBe('keep my changes');
});

test('a clean merged checkout can be removed without deleting its branch or source', async () => {
  const { git, source, directory, tree } = await sandbox();
  await writeFile(join(directory, 'file.txt'), 'new');
  await git(directory, 'commit', '-am', 'worker');
  expect((await inspectWorkerTree(runner, owner, tree)).eligible).toBe(false);
  await git(source, 'merge', '--ff-only', tree.worker.branch);
  expect((await inspectWorkerTree(runner, owner, tree)).eligible).toBe(true);
  await removeWorkerTree(runner, owner, tree);
  await expect(readFile(join(directory, 'file.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(source, 'file.txt'), 'utf8')).toBe('new');
  expect(await git(source, 'rev-parse', tree.worker.branch)).toBe(await git(source, 'rev-parse', 'HEAD'));
});

test('after seven idle days removal preserves a unique unmerged commit under the original Worker branch', async () => {
  const { source, directory, tree, git } = await sandbox();
  await writeFile(join(directory, 'file.txt'), 'unmerged');
  await execute('git', ['commit', '-am', 'old unmerged work'], { cwd: directory, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  } });
  const sha = await git(directory, 'rev-parse', 'HEAD');
  expect((await inspectWorkerTree(runner, owner, tree)).eligible).toBe(false);
  const old = { ...tree, lastActivity: Date.now() - workerIdleMs - 1000 };
  await removeWorkerTree(runner, owner, old);
  expect(await git(source, 'rev-parse', tree.worker.branch)).toBe(sha);
  expect(await git(source, 'show', tree.worker.branch + ':file.txt')).toBe('unmerged');
  expect(await readFile(join(source, 'file.txt'), 'utf8')).toBe('original');
});
