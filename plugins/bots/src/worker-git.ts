import { lstat, realpath, readdir } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { finished } from 'node:stream/promises';
import { AorkError } from '@aork/sdk';
import type { OwnerDescriptor } from '@aork/sdk/server';
import type { LocalRunner } from '@aork/contracts/runner';
import type { WorkerInfo } from './worker-types.js';

function failed(message: string) {
  return new AorkError('BOT_WORKTREE_FAILED', message, 409);
}

const rootError = '请选择已有提交的 Git 仓库根目录。';
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function workerGit(runner: LocalRunner, owner: OwnerDescriptor) {
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const environment = { PATH: [...path, '/usr/bin', '/bin'].join(delimiter), LC_ALL: 'C' };
  return async (cwd: string, args: string[], message = '无法核实工作树状态，已保留。', read?: (chunk: string) => void) => {
    const handle = runner.spawn(owner, {
      executable: 'git', cwd, environment,
      arguments: ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never',
        '-c', 'submodule.recurse=false', '-c', 'core.untrackedCache=false', ...args],
    });
    let stdout = '';
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      handle.stdin.end();
      handle.stdout.setEncoding('utf8').on('data', (text: string) => {
        if (read) read(text);
        else if (stdout.length < 65536) stdout += text;
      });
      await Promise.race([
        Promise.all([handle.exited, finished(handle.stdout)]),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(failed('Git 操作超时，请检查磁盘和仓库状态。')), 90_000);
        }),
      ]);
      if (handle.exitCode !== 0 || stdout.length > 65536) throw failed(message);
      return stdout.replace(/\r?\n$/, '');
    } finally {
      clearTimeout(timeout);
      if (!(await handle.stop()).confirmed) throw failed('无法确认 Git 已退出。');
    }
  };
}

// Never accept a command, ref, or destination from a prompt.
export async function createWorktree(runner: LocalRunner, owner: OwnerDescriptor, source: string, directory: string, id: string) {
  const git = workerGit(runner, owner);
  const root = await git(source, ['rev-parse', '--show-toplevel'], rootError);
  if (root !== source) throw failed(rootError);
  if (directory.startsWith(source + sep))
    await git(source, ['check-ignore', '--quiet', '--', directory], 'Host 工作树目录位于原仓库内，请先将其加入 .gitignore。');
  const base = await git(source, ['rev-parse', '--verify', 'HEAD^{commit}'], rootError);
  if (!gitHash.test(base)) throw failed(rootError);
  const baseBranch = await git(source, ['rev-parse', '--abbrev-ref', 'HEAD'], rootError);
  const branch = 'aork/worker-' + id;
  const checkoutError = '无法创建独立工作树，请检查仓库权限、磁盘空间与 Git 版本。';
  await git(source, ['worktree', 'add', '--quiet', '-b', branch, '--', directory, base], checkoutError);
  if (await git(directory, ['rev-parse', '--show-toplevel'], checkoutError) !== directory ||
      await git(directory, ['symbolic-ref', '--short', 'HEAD'], checkoutError) !== branch) throw failed(checkoutError);
  return { branch, base, baseBranch };
}

export const workerIdleMs = 7 * 86400000;

export interface WorkerTree {
  source: string;
  directory: string;
  worker: WorkerInfo;
  lastActivity: number;
  identity?: { device: string; inode: string };
}

/** Never delete a branch. A clean checkout is disposable only if all commits remain on its named branch. */
export async function inspectWorkerTree(runner: LocalRunner, owner: OwnerDescriptor, tree: WorkerTree, now = Date.now()) {
  const { source, directory, worker, lastActivity } = tree;
  const keep = (reason: string) => ({ eligible: false, reason });
  if (!worker.managed || worker.takeover || worker.branch !== 'aork/worker-' + worker.id || source === directory)
    return keep('不属于新版 Bot 创建的独立工作树。');
  const git = workerGit(runner, owner);
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory() || await realpath(directory) !== directory ||
      (tree.identity && (String(info.dev) !== tree.identity.device || String(info.ino) !== tree.identity.inode)))
    return keep('工作树目录已变更。');
  const common = await git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (await git(source, ['rev-parse', '--show-toplevel']) !== source ||
      await git(directory, ['rev-parse', '--show-toplevel']) !== directory ||
      common !== await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
    return keep('工作树路径或来源已变化。');
  const admin = await git(directory, ['rev-parse', '--absolute-git-dir']);
  if (dirname(admin) !== join(common, 'worktrees') || await realpath(admin) !== admin ||
      (await readdir(admin)).some(name => /^(?:MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-apply|rebase-merge|sequencer|.*\.lock)$/.test(name)))
    return keep('Git 操作尚未结束，或工作树登记已变化。');
  const ref = 'refs/heads/' + worker.branch;
  const head = await git(directory, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!gitHash.test(head) || await git(directory, ['symbolic-ref', 'HEAD']) !== ref ||
      await git(source, ['rev-parse', '--verify', ref]) !== head) return keep('Worker 分支已切换或不可用。');
  const list = await git(source, ['worktree', 'list', '--porcelain', '-z']);
  const entry = list.split('\0\0').find(record => record.startsWith('worktree ' + directory + '\0'));
  if (!entry || !entry.split('\0').includes('branch ' + ref) || /\0(?:locked|prunable)\b/.test(entry))
    return keep('工作树未登记、已锁定或不可用。');
  const changed = await git(directory, ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none']);
  if (changed) return keep('存在修改、未跟踪文件或被忽略的文件。');
  // A clean status can hide skip-worktree and assume-unchanged entries.
  let carry = '';
  let hidden = false;
  await git(directory, ['ls-files', '-v', '--stage', '-z'], undefined, chunk => {
    const files = (carry + chunk).split('\0');
    carry = files.pop()!;
    if (files.some(file => !file.startsWith('H ') || file.startsWith('H 160000 '))) hidden = true;
  });
  if (hidden || carry) return keep('存在子模块或隐藏索引状态。');
  const committedAt = Number(await git(directory, ['show', '-s', '--format=%ct', 'HEAD'])) * 1000;
  if (worker.managed.baseBranch !== 'HEAD' && head !== worker.base &&
      await git(source, ['rev-parse', '--abbrev-ref', 'HEAD']) === worker.managed.baseBranch &&
      await git(source, ['merge-base', 'HEAD', head]) === head)
    return { eligible: true, reason: '已合入来源分支，保留分支和会话。' };
  if (now - Math.max(committedAt, lastActivity) >= workerIdleMs)
    return { eligible: true, reason: '已闲置 7 天，保留未合入的分支和会话。' };
  return keep('尚未合入，闲置未满 7 天。');
}

export async function removeWorkerTree(runner: LocalRunner, owner: OwnerDescriptor, tree: WorkerTree) {
  const check = await inspectWorkerTree(runner, owner, tree);
  if (!check.eligible) throw failed(check.reason);
  await workerGit(runner, owner)(tree.source, ['worktree', 'remove', '--', tree.directory], 'Git 拒绝移除工作树，目录及分支已保留。');
}
