import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { Workspace } from '@aork/contracts/workspace';
import { z } from 'zod';

export function requireOrdinary(workspace: Workspace) {
  if (workspace.managedBy) throw new AorkError('WORKSPACE_MANAGED', '请在 Bots 中管理此主目录。', 409);
}

function changed(): never {
  throw new AorkError('BOT_HOME_CHANGED', 'Bot 主目录已变更或包含符号链接，无法继续。', 409);
}

/** Resolve the Host's own data path once. Neither a replaced root nor an existing Bot
 * directory may become the destination of a new reservation. */
export function managedStorage(base: string) {
  const root = join(realpathSync(dirname(base)), basename(base));
  const bots = join(root, 'bots');
  const identities = new Map<string, bigint>();
  async function ensureDirectory(directory: string) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stats = await lstat(directory, { bigint: true });
    if (!stats.isDirectory() || await realpath(directory) !== directory) changed();
    if (identities.has(directory) && identities.get(directory) !== stats.ino) changed();
    identities.set(directory, stats.ino);
  }
  function reserved(directory: string) {
    const first = relative(root, directory).split(sep)[0]?.toLowerCase();
    return directory === root || first === 'bots' || !!first?.startsWith('worker-');
  }
  return {
    root, bots, reserved,
    async reserveHome(id: string) {
      if (!z.uuid().safeParse(id).success) throw new AorkError('BOT_HOME_INVALID', 'Bot 标识无效。', 400);
      await ensureDirectory(root);
      await ensureDirectory(bots);
      const directory = join(bots, id);
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AorkError('BOT_HOME_EXISTS', 'Bot 目录已存在，请保留旧文件并分配新目录。', 409);
        throw error;
      }
      const identity = await lstat(directory, { bigint: true });
      // Only a bounded identity check runs in the registration transaction, after
      // callers have populated the files and before the Workspace can be used.
      function verify() {
        try {
          const current = lstatSync(directory, { bigint: true });
          if (!identity.isDirectory() || !current.isDirectory() || current.ino !== identity.ino ||
              current.dev !== identity.dev || realpathSync(directory) !== directory) changed();
          for (const [path, inode] of identities) if (lstatSync(path, { bigint: true }).ino !== inode) changed();
        } catch { changed(); }
      }
      verify();
      return { directory, verify };
    },
    isWorker(workspace: Workspace) {
      return dirname(workspace.directory) === root && /^worker-[a-zA-Z0-9]{6}$/.test(basename(workspace.directory));
    },
    assertSelectable(directory: string) {
      if (reserved(directory)) {
        throw new AorkError('WORKSPACE_MANAGED', '该目录由 Host 管理，请在 Bots 中访问。', 409);
      }
    },
  };
}
