// The Desktop Shell builds its own main process bundle: the Host's build fingerprint and the
// distribution contract belong to the Host and its consumers, so the shell stays beside them.
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = process.env.AORK_DESKTOP_SHELL_OUT ?? resolve(root, 'dist/main.js');
if (!isAbsolute(outfile)) throw new Error('AORK_DESKTOP_SHELL_OUT must be an absolute path.');
await mkdir(dirname(outfile), { recursive: true });
await build({
  entryPoints: [resolve(root, 'src/main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'warning',
});
console.log('Built the Desktop Shell main process.');
