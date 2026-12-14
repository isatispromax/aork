import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const HOST_SOURCE_DIRS = ['apps/server', 'apps/web', 'packages', 'plugins', 'profiles'];
export const HOST_SOURCE_FILES = [
  '.node-version', '.npmrc', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'tsconfig.json', 'scripts/build.mjs', 'scripts/source-files.mjs', 'scripts/ssh-bundle.mjs',
  'deploy/ssh/bootstrap.sh', 'deploy/ssh/install.sh', 'deploy/ssh/grant.mjs', 'deploy/ssh/update.py', 'deploy/ssh/legacy_stop.py',
];

/** Use the same input paths for build validation and development change detection. */
export async function listHostSourceFiles(root) {
  async function walk(directory) {
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    const paths = await Promise.all(entries.map(entry => {
      if (entry.name === 'node_modules' || entry.name === '.DS_Store') return [];
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return walk(path);
      return entry.isFile() || entry.isSymbolicLink() ? [path] : [];
    }));
    return paths.flat();
  }
  const trees = await Promise.all(HOST_SOURCE_DIRS.map(walk));
  return [...HOST_SOURCE_FILES, ...trees.flat()].sort();
}
