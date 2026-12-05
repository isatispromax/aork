// Runs the Desktop Shell's own test suites from the repository root.
//
// The end-to-end seam and the packaged-artifact seam live in apps/desktop and have their own
// Playwright configurations; nothing in the root scripts reached them, so "the four seams are
// green" had no single command behind it.
//
// A headless Linux machine has no display: the suites then run under Xvfb. Everywhere else —
// and on a Linux machine that already has one — they run directly.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const desktop = join(root, 'apps', 'desktop');

/** The suite the arguments ask for: the end-to-end seam, or the packaged-artifact one. */
const artifact = process.argv.includes('--artifact');
const configuration = artifact ? 'playwright.packaging.config.ts' : 'playwright.config.ts';
const suite = artifact ? 'the packaged-artifact seam' : 'the end-to-end seam';

/** Whether this machine needs a virtual display to run a GUI suite. */
function needsVirtualDisplay() {
  if (process.platform !== 'linux') return false;
  if (process.env.DISPLAY) return false;
  return existsSync('/usr/bin/xvfb-run') || existsSync('/usr/local/bin/xvfb-run');
}

function run(command, arguments_) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, arguments_, { stdio: 'inherit', cwd: desktop });
    child.once('error', rejectRun);
    child.once('exit', code => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} exited with ${code}.`));
    });
  });
}

const playwright = join(root, 'node_modules', '.bin', 'playwright');
const arguments_ = ['test', `--config=${configuration}`];

console.log(`Running ${suite}.`);
if (needsVirtualDisplay()) {
  console.log('No display on this machine: the suite runs under Xvfb.');
  await run('xvfb-run', ['-a', playwright, ...arguments_]);
} else {
  await run(playwright, arguments_);
}
