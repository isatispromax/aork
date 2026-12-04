// Electron 42 and newer ship no install script: `pnpm install` leaves the package without its
// binary, and the binary is only fetched the first time something requires the package. The
// Desktop Shell therefore runs this installer itself, so a fresh checkout needs one command
// instead of a silent download at the first launch.
//
// The mirror is the one this repository's network can reach; ELECTRON_MIRROR overrides it.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve('electron/package.json'));
const version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
const installed = existsSync(join(packageRoot, 'dist', 'version'))
  && readFileSync(join(packageRoot, 'dist', 'version'), 'utf8').replace(/^v/, '') === version;
if (installed) {
  console.log(`Electron ${version} is already installed.`);
  process.exit(0);
}

const mirror = process.env.ELECTRON_MIRROR?.trim() || 'https://npmmirror.com/mirrors/electron/';
const child = spawn(process.execPath, [join(packageRoot, 'install.js')], {
  cwd: packageRoot,
  env: { ...process.env, ELECTRON_MIRROR: mirror },
  stdio: 'inherit',
});
child.once('error', error => {
  console.error(`The Electron installer could not start: ${error.message}`);
  process.exitCode = 1;
});
child.once('exit', code => {
  if (code === 0) console.log(`Electron ${version} is installed.`);
  process.exitCode = code ?? 1;
});
