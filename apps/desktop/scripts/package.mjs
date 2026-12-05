// Builds the Desktop Shell's application package.
//
// The build is two steps: the resources the package carries are staged for the target, and then
// electron-builder turns the shell's own code and those resources into an application. The
// staging is per target — the runtime, the Host distribution and the native modules are the
// ones that target runs on — while one configuration describes every target.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageResources } from './stage-resources.mjs';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..');

/** The targets the shell can be packaged for, and the platform each one runs on. */
const TARGETS = {
  mac: { platform: 'darwin', builder: 'mac' },
  linux: { platform: 'linux', builder: 'linux' },
};

/** The architecture each target builds for by default: the machine's own. */
const DEFAULT_ARCHITECTURES = { darwin: 'arm64', linux: 'x64' };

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

const requested = option('target', process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : undefined);
const target = TARGETS[requested];
if (!target) throw new Error(`Aork packages for ${Object.keys(TARGETS).join(' and ')}; ${requested} is not one of them.`);
const architecture = option('arch', DEFAULT_ARCHITECTURES[target.platform] ?? process.arch);
// The staging directory is named relative to the shell's own directory: electron-builder resolves
// the resources against the project directory before it expands the macro.
const stageName = join('.package', `${target.platform}-${architecture}`);
const stage = join(desktopRoot, stageName);

console.log(`Packaging the Desktop Shell for ${target.platform}-${architecture}.`);

// The resources: the runtime, the Host distribution, the native modules and the tray mark.
const staged = await stageResources({ platform: target.platform, architecture, destination: stage });
console.log(`Staged the resources at ${staged.resources}.`);

// The application. v1 is unsigned, so no identity is looked for and nothing is notarized.
await run(process.execPath, [
  require.resolve('electron-builder/cli.js'),
  '--config', join(desktopRoot, 'electron-builder.yml'),
  `--${target.builder}`,
  `--${architecture}`,
], {
  cwd: desktopRoot,
  env: {
    ...process.env,
    AORK_PACKAGE_STAGE: stageName,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR ?? 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  },
});

// What the build produced, so the acceptance can find the artifact without guessing its name.
const release = join(desktopRoot, 'release');
await mkdir(release, { recursive: true });
const indexPath = join(release, 'artifacts.json');
const index = await readFile(indexPath, 'utf8').then(content => JSON.parse(content)).catch(() => ({}));
const key = `${target.platform}-${architecture}`;
index[key] = { ...(index[key] ?? {}), manifest: staged.manifest };
await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
console.log(`The artifacts for ${key} are under ${relative(desktopRoot, release)}.`);
