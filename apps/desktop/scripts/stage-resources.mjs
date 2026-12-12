// The resources a packaged Desktop Shell carries beside its own code: the Node runtime the Local
// Host runs under, the Host distribution it serves, the two native modules the Host requires, and
// the shell's own resources — the tray mark and the pages the shell draws itself.
//
// The runtime comes from the existing staging script, which downloads the official Node
// distribution and verifies it against the checksums Node publishes beside the archive. This
// script decides where the result goes and what else joins it.
//
// The native modules are the Host's own dependencies: the Host's server bundle keeps them
// external, so the package has to carry them or the Local Host cannot start. They live beside
// the Host distribution, where the Host's own module resolution finds them.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledRuntimeRelativePath, readRuntimeRecord } from '../src/bundled-runtime.ts';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..');
const repositoryRoot = resolve(desktopRoot, '..', '..');

/** The Host's native modules: the storage driver and the file lock. Both are built for Node's
 * ABI, which is why the package carries its own runtime (ADR-0008). */
const NATIVE_MODULES = ['better-sqlite3', 'fs-ext'];

/** Runs a script and fails the build when it fails. */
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

/** The package a file belongs to: the nearest directory above it that carries a manifest. */
function packageRootOf(file) {
  let directory = dirname(file);
  for (;;) {
    if (existsSync(join(directory, 'package.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** The name a package is installed under, scoped names included. */
function packageNameOf(root) {
  const name = basename(root);
  const scope = basename(dirname(root));
  return scope.startsWith('@') ? `${scope}/${name}` : name;
}

/** The packages the native modules load at runtime.
 *
 * The set is observed rather than declared: the modules are loaded once and every package they
 * reach is carried. A package lists install-time helpers among its dependencies, and those are
 * never loaded, so they are not carried either. */
function loadedNativeModules() {
  const require = createRequire(join(repositoryRoot, 'package.json'));
  // The storage driver loads its addon when a database is opened, not when it is required.
  new (require('better-sqlite3'))(':memory:').close();
  require('fs-ext');
  const packages = new Map();
  const visited = new Set();
  function collect(module) {
    if (!module || visited.has(module.filename)) return;
    visited.add(module.filename);
    const root = packageRootOf(module.filename);
    if (root) packages.set(packageNameOf(root), root);
    for (const child of module.children) collect(child);
  }
  // Follow the loaded module graph so a module already in cache (for example fs-ext for the
  // package lock) contributes its whole runtime closure too.
  for (const name of NATIVE_MODULES) collect(require.cache[require.resolve(name)]);
  for (const name of NATIVE_MODULES) {
    if (!packages.has(name)) throw new Error(`The native module ${name} was not loaded; the package would be missing it.`);
  }
  return packages;
}

/** Use the Host builder to validate or rebuild dist, then snapshot it while it holds its build lock. */
async function stageDistribution(destination, force) {
  await run(process.execPath, [
    join(repositoryRoot, 'scripts', 'build.mjs'),
    '--if-needed',
    `--snapshot=${destination}`,
    ...(force ? ['--force'] : []),
  ], { cwd: repositoryRoot });
  const fingerprint = JSON.parse(await readFile(join(destination, '.build-fingerprint'), 'utf8'));
  return fingerprint.input;
}

/** The native modules must match the target. Reject the wrong target before staging anything. */
export function assertPackageTarget(platform, architecture) {
  if (process.platform !== platform || process.arch !== architecture) {
    throw new Error(
      `The native modules are built for ${process.platform}-${process.arch}, and a package for `
      + `${platform}-${architecture} needs them built for that platform. Produce this package on a `
      + `${platform}-${architecture} machine.`,
    );
  }
}

/** Stages everything a package for one target carries, and returns what it carries.
 * The destination is the resources directory of the package: the place the shell resolves the
 * runtime, the Host distribution and its own resources from. */
export async function stageResources(options) {
  const { platform, architecture, destination, force } = options;
  const resources = destination;
  assertPackageTarget(platform, architecture);
  // The staging starts empty: a package carries exactly what this build put there.
  await rm(resources, { recursive: true, force: true });
  await mkdir(resources, { recursive: true });

  // The runtime: the official Node distribution for the target, verified against the checksums
  // Node publishes beside the archive. The staging script owns that verification; this one only
  // says where the runtime goes.
  await run(process.execPath, [join(desktopRoot, 'scripts', 'stage-node-runtime.mjs')], {
    env: {
      ...process.env,
      AORK_NODE_RUNTIME_DESTINATION: resources,
      AORK_NODE_RUNTIME_PLATFORM: platform,
      AORK_NODE_RUNTIME_ARCH: architecture,
    },
  });
  const runtime = readRuntimeRecord(resources, platform);
  if (!runtime) throw new Error(`The staged runtime at ${resources} has no record.`);

  // The Host distribution and the native modules it needs.
  const fingerprint = await stageDistribution(join(resources, 'aork'), force);
  const nativeModules = join(resources, 'aork', 'node_modules');
  await mkdir(nativeModules, { recursive: true });
  const closure = loadedNativeModules();
  for (const [name, directory] of closure) {
    await cp(directory, join(nativeModules, name), { recursive: true, dereference: true });
  }

  // The shell's own resources: the tray mark and the pages the shell draws itself. They are
  // carried by name, not one by one, so a page the shell adds later is carried with it. The
  // staged runtime is not one of them: it belongs to the target, not to the shell.
  const shellFiles = readdirSync(join(desktopRoot, 'resources'), { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort();
  for (const name of ['icon.png', 'tray.png', 'tray@2x.png']) {
    if (!shellFiles.includes(name)) throw new Error(`The shell icon ${name} is missing.`);
  }
  for (const name of shellFiles) {
    await cp(join(desktopRoot, 'resources', name), join(resources, name));
  }

  const electron = JSON.parse(await readFile(join(desktopRoot, 'package.json'), 'utf8'));
  const manifest = {
    target: { platform, architecture },
    electron: electron.devDependencies.electron,
    runtime: {
      node: runtime.node,
      platform: runtime.platform,
      architecture: runtime.architecture,
      executable: bundledRuntimeRelativePath(platform),
      record: 'runtime/compatibility.json',
      source: runtime.source,
      sha256: runtime.sha256,
    },
    distribution: {
      directory: 'aork',
      entry: 'aork/server/main.mjs',
      fingerprint,
    },
    nativeModules: {
      directory: 'aork/node_modules',
      // The native modules are build outputs, and the build only stages them for the platform it
      // ran on: a package for another platform is refused before it is built, not annotated
      // afterwards.
      platform: process.platform,
      architecture: process.arch,
      packages: [...closure.keys()].sort(),
    },
    tray: platform === 'darwin' ? 'tray.png' : 'icon.png',
    shell: { files: shellFiles },
  };
  await writeFile(join(resources, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { resources, manifest };
}
