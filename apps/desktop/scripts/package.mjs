// Builds the Desktop Shell's application package.
//
// Build the Host and the shell from this checkout, then package them with the runtime and
// native modules for the target. One electron-builder configuration describes every target.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../../scripts/with-file-lock.mjs';
import { assertPackageTarget, stageResources } from './stage-resources.mjs';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..');
const packageRoot = join(desktopRoot, '.package');

/** The targets the shell can be packaged for, and the platform each one runs on. */
const TARGETS = {
  mac: { platform: 'darwin', builder: 'mac' },
  linux: { platform: 'linux', builder: 'linux' },
};

function option(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find(argument => argument.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

/** Runs a command and fails the build when it fails. */
function run(command, arguments_, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, arguments_, { stdio: 'inherit', ...options });
    child.once('error', rejectRun);
    child.once('exit', code => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} exited with ${code}.`));
    });
  });
}

/** The release directory is shared. Keep the lock inode in place so the OS releases ownership. */
const withPackageLock = buildPackage => withFileLock(join(packageRoot, 'package.lock'), {
  failureMessage: 'Another Desktop build still holds the release lock.',
  waitingMessage: 'Waiting for the current Desktop package build.',
}, buildPackage);

const requested = option('target', process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : undefined);
const target = Object.hasOwn(TARGETS, requested) ? TARGETS[requested] : undefined;
if (!target) throw new Error(`Aork packages for ${Object.keys(TARGETS).join(' and ')}; ${requested} is not one of them.`);
const architecture = option('arch', process.arch);
assertPackageTarget(target.platform, architecture);
await withPackageLock(async lockFd => {
  const stage = await mkdtemp(join(packageRoot, `${target.platform}-${architecture}-`));
  const resources = join(stage, 'resources');
  const shell = join(stage, 'shell');
  try {
    console.log(`Packaging the Desktop Shell for ${target.platform}-${architecture}.`);
    const staged = await stageResources({ platform: target.platform, architecture, destination: resources, force: process.argv.includes('--force') });
    console.log(`Staged the resources at ${staged.resources}.`);

    await run(process.execPath, [join(here, 'build.mjs')], {
      cwd: desktopRoot,
      env: { ...process.env, AORK_DESKTOP_SHELL_OUT: join(shell, 'main.js') },
    });

    // Keep a copy of the lock descriptor in the process that writes release/, even if this
    // launcher is interrupted. v1 is unsigned, so nothing is notarized.
    await run(process.execPath, [
      require.resolve('electron-builder/cli.js'),
      '--config', join(desktopRoot, 'electron-builder.yml'),
      `--${target.builder}`,
      `--${architecture}`,
    ], {
      cwd: desktopRoot,
      stdio: ['inherit', 'inherit', 'inherit', lockFd],
      env: {
        ...process.env,
        AORK_PACKAGE_STAGE: relative(desktopRoot, resources),
        AORK_PACKAGE_SHELL: relative(desktopRoot, shell),
        CSC_IDENTITY_AUTO_DISCOVERY: 'false',
        ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/',
        ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR ?? 'https://npmmirror.com/mirrors/electron-builder-binaries/',
      },
    });
  } finally { await rm(stage, { recursive: true, force: true }); }
});

console.log(`The artifacts for ${target.platform}-${architecture} are under ${join(desktopRoot, 'release')}.`);
