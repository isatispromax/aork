import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const repoRoot = resolve(__dirname, '..', '..', '..', '..');

/** The suite needs three things: the Electron binary, the shell's own bundle and the Host
 * distribution the Local Host serves. The shell's bundle is built first, so the Host's own
 * freshness check sees the final bytes and does not rebuild once more. */
export default function globalSetup() {
  execFileSync(process.execPath, [join(repoRoot, 'apps/desktop/scripts/ensure-electron-runtime.mjs')], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/' },
  });
  execFileSync(process.execPath, [join(repoRoot, 'apps/desktop/scripts/build.mjs')], { stdio: 'inherit' });
  execFileSync(process.execPath, [join(repoRoot, 'scripts/build.mjs'), '--if-needed'], { stdio: 'inherit', cwd: repoRoot });
}
