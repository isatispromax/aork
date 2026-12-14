import { SHARED_CLIENT_IMPORTS } from '../packages/sdk/src/shared.ts';
import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';
import { constants } from 'node:fs';
import { access, mkdir, writeFile, readFile, rm, cp, rename, readdir, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, basename, dirname, relative, join, isAbsolute, sep } from 'node:path';
import { release as osRelease, availableParallelism } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { listHostSourceFiles } from './source-files.mjs';
import { stageSshBundle } from './ssh-bundle.mjs';
import { withFileLock } from './with-file-lock.mjs';

if (process.versions.node !== '24.22.3') throw new Error('Build requires Node 24; see .node-version');
const root = process.cwd();
// The build assembles a sibling directory and swaps it in at the end: a concurrent test or Host
// never observes a missing or half-written dist, and a failed build leaves the previous one standing.
const out = resolve(root, 'dist.next');
const distribution = resolve(root, 'dist');
const previous = resolve(root, 'dist.previous');

// Incremental plumbing: `--if-needed` skips the build only when every input byte matches the run
// that produced the current dist — all sources under apps/packages/plugins/profiles, the build
// script and the SDK shared-import list it reads, the root manifest, the lockfile, the Node
// version — and the recorded output manifest still matches dist byte for byte, so an externally
// edited or truncated dist is never treated as fresh. `--force` or AORK_FORCE_BUILD=1 overrides a skip.
const FINGERPRINT_VERSION = 2;
const MAX_BUILD_ATTEMPTS = 3;
const FORCE = process.argv.includes('--force') || process.env.AORK_FORCE_BUILD === '1';
const IF_NEEDED = process.argv.includes('--if-needed');
const SNAPSHOT = process.argv.find(argument => argument.startsWith('--snapshot='))?.slice('--snapshot='.length);
if (SNAPSHOT !== undefined) {
  const inside = directory => {
    const path = relative(directory, SNAPSHOT);
    return !path || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  if (!isAbsolute(SNAPSHOT) || [distribution, out, previous].some(inside)) {
    throw new Error('--snapshot requires an absolute destination outside the dist build directories.');
  }
}

const PLUGINS = ['auth-single-user', 'workbench', 'workspace', 'plugin-diagnostics', 'plugin-management', 'agent-profiles', 'runner-local', 'runtime-acp', 'providers-acp', 'interactions', 'tools', 'workspace-tools', 'sessions', 'artifacts', 'browser', 'preview', 'terminal', 'agent-proxy', 'agent-applications', 'cc-switch', 'bots'];

// A `pnpm dev` loop, a `pnpm test` and a manual build can all fire at once; they must not assemble
// or swap dist.next concurrently, or one builder's `rm(dist.next)` deletes another's half-written
// plugins and a partial dist gets published.
const buildLockPath = resolve(root, '.aork/dist-build.lock');
const withBuildLock = run => withFileLock(buildLockPath, { failureMessage: 'Another build still holds the dist lock.' }, run);

const hashFile = async path => createHash('sha256').update(await readFile(path)).digest();

async function sourceFingerprint() {
  const loadedInputs = new Set(['scripts/build.mjs', 'scripts/source-files.mjs', 'scripts/ssh-bundle.mjs', 'packages/sdk/src/shared.ts', 'pnpm-lock.yaml']);
  const loaded = createHash('sha256');
  const hash = createHash('sha256');
  hash.update(`fingerprints-v${FINGERPRINT_VERSION}\nnode:${process.versions.node}\ntarget:${process.platform}-${process.arch}\n`);
  for (const path of await listHostSourceFiles(root)) {
    const digest = await hashFile(join(root, path));
    hash.update(path).update('\0').update(digest);
    if (loadedInputs.has(path)) loaded.update(path).update('\0').update(digest);
  }
  return { input: hash.digest('hex'), loaded: loaded.digest('hex') };
}

async function outputManifest(directory) {
  const outputs = {};
  async function walk(dir, prefix) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`);
      else if (!entry.isFile()) throw new Error(`Unexpected artifact at ${full}`);
      else if (prefix || entry.name !== '.build-fingerprint') outputs[`${prefix}${entry.name}`] = (await hashFile(full)).toString('hex');
    }
  }
  await walk(directory, '');
  return outputs;
}

async function distributionIsFresh(inputHash) {
  try {
    const recorded = JSON.parse(await readFile(resolve(distribution, '.build-fingerprint'), 'utf8'));
    if (recorded?.version !== FINGERPRINT_VERSION || recorded?.input !== inputHash) return false;
    const outputs = await outputManifest(distribution);
    const expected = recorded.outputs ?? {};
    const names = Object.keys(outputs);
    if (names.length !== Object.keys(expected).length) return false;
    // Completeness: every built-in plugin's manifest and server bundle plus the well-known
    // entrypoints must be present, so a dist that lost entries to an interrupted or racing build
    // can never be accepted as fresh even if its own fingerprint file claims otherwise.
    for (const id of PLUGINS) {
      const manifest = JSON.parse(await readFile(resolve(root, 'plugins', id, 'aork.plugin.json'), 'utf8'));
      const prefix = `plugins/${id}/${manifest.version}/`;
      const files = ['aork.plugin.json', manifest.server, manifest.client, manifest.maintenance, ...(manifest.assets ?? []), ...(manifest.executables ?? [])].filter(Boolean);
      if (!files.every(name => Object.hasOwn(outputs, prefix + name))) return false;
    }
    for (const required of ['compatibility.json', 'server/main.mjs', 'web/index.html', 'runtime/import-map.json', 'profiles/personal-server.json', 'deploy/bootstrap.sh', 'deploy/aork-ssh.tar.gz']) if (!(required in outputs)) return false;
    return names.every(name => expected[name] === outputs[name]);
  } catch { return false; }
}

// Bounded parallelism: each esbuild/Vite call runs its own native build service, so overlapping
// the runtime, the seventeen plugins, the Host server and the web build uses the real cores
// while the per-plugin validation order stays exactly as before.
async function pooled(items, limit, run) {
  const lanes = [];
  let index = 0;
  let failure;
  const lane = async () => {
    while (index < items.length && failure === undefined) {
      const item = items[index++];
      try { await run(item); } catch (error) { failure ??= error; }
    }
  };
  const concurrency = Math.max(1, Math.min(limit, items.length));
  for (let slot = 0; slot < concurrency; slot++) lanes.push(lane());
  await Promise.all(lanes);
  if (failure !== undefined) throw failure;
}

const shared = [...SHARED_CLIENT_IMPORTS];
const imports = {};
const sharedRequire = createRequire(pathToFileURL(resolve(root, 'apps/web/package.json')));
function commonJsFacade(name) {
  const names = Object.keys(sharedRequire(name)).filter(key => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) && key !== 'default');
  return `import value from '${name}'; export default value; export const { ${names.join(', ')} } = value;`;
}
const runtimeEntries = new Map([
  ['react', commonJsFacade('react')],
  ['react/jsx-runtime', commonJsFacade('react/jsx-runtime')],
  ['react/jsx-dev-runtime', commonJsFacade('react/jsx-dev-runtime')],
  ['react-dom', commonJsFacade('react-dom')],
  ['react-dom/client', commonJsFacade('react-dom/client')],
  ['@aork/sdk/client', "export * from '@aork/sdk/client'"],
  ['@aork/ui', "export * from '@aork/ui'"],
]);
// One split build owns every shared dependency, so React has exactly one module identity.
async function buildRuntime() {
  const runtimeBuild = await esbuild({
    entryPoints: Object.fromEntries([...runtimeEntries.keys()].map(name => [name.replaceAll(/[^a-z0-9]/g, '-'), `aork-runtime:${name}`])),
    outdir: resolve(out, 'runtime'), bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022',
    jsx: 'automatic', minify: true, metafile: true, entryNames: '[name]-[hash]', chunkNames: 'shared-[hash]',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'shared-runtime-entries', setup(build) {
      build.onResolve({ filter: /^aork-runtime:/ }, args => ({ path: args.path.slice('aork-runtime:'.length), namespace: 'runtime-entry' }));
      build.onLoad({ filter: /.*/, namespace: 'runtime-entry' }, args => ({ contents: runtimeEntries.get(args.path), resolveDir: resolve(root, 'apps/web') }));
    } }],
  });
  for (const [file, metadata] of Object.entries(runtimeBuild.metafile.outputs)) {
    if (!metadata.entryPoint) continue;
    const name = metadata.entryPoint.slice('runtime-entry:'.length);
    imports[name] = `/runtime/${file.split('/').at(-1)}`;
  }
  await writeFile(resolve(out, 'runtime/import-map.json'), JSON.stringify({ imports }));
}

async function buildPlugin(id) {
  const directory = resolve(root, 'plugins', id);
  const manifest = JSON.parse(await readFile(resolve(directory, 'aork.plugin.json'), 'utf8'));
  const target = resolve(out, 'plugins', id, manifest.version);
  await mkdir(target, { recursive: true });
  await esbuild({ entryPoints: [resolve(directory, 'src/server.ts')], outfile: resolve(target, manifest.server), bundle: true, format: 'esm', platform: 'node', target: 'node24' });
  for (const entry of manifest.executables ?? []) await esbuild({ entryPoints: [resolve(directory, 'src', entry.replace(/\.m?js$/, '.ts'))], outfile: resolve(target, entry), bundle: true, format: 'esm', platform: 'node', target: 'node24' });
  if (manifest.maintenance) await esbuild({ entryPoints: [resolve(directory, 'src/maintenance.ts')], outfile: resolve(target, manifest.maintenance), bundle: true, format: 'esm', platform: 'node', target: 'node24' });
  if (manifest.client) {
    const clientBuild = await esbuild({ metafile: true, entryPoints: [resolve(directory, 'src/client.tsx')], outfile: resolve(target, manifest.client), bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic', external: shared, minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false, plugins: [{ name: 'plugin-css-namespace', setup(build) {
      build.onResolve({ filter: /\.module\.css$/ }, args => ({ path: `${id}-${createHash('sha256').update(relative(directory, resolve(args.resolveDir, args.path))).digest('hex').slice(0, 12)}-${basename(args.path)}`, namespace: 'plugin-css', pluginData: { file: resolve(args.resolveDir, args.path) } }));
      build.onLoad({ filter: /.*/, namespace: 'plugin-css' }, async args => ({ contents: await readFile(args.pluginData.file, 'utf8'), loader: 'local-css' }));
    } }] });
    for (const output of Object.values(clientBuild.metafile.outputs)) for (const dependency of output.imports) {
      if (dependency.external && !shared.includes(dependency.path)) throw new Error(`${id} imports unsupported shared entry ${dependency.path}`);
    }
    if (Object.keys(clientBuild.metafile.inputs).some(path => /drizzle-orm|plugins[\\/][^\\/]+[\\/]src[\\/]persistence[\\/]/.test(path))) throw new Error(`${id} bundled private server persistence into its client`);
    if (Object.keys(clientBuild.metafile.inputs).some(path => /node_modules[\\/]react(?:-dom)?[\\/]/.test(path))) throw new Error(`${id} bundled a duplicate React runtime`);
  }
  for (const asset of manifest.assets ?? []) {
    const destination = resolve(target, asset);
    try { await access(destination); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(dirname(destination), { recursive: true });
      await cp(resolve(directory, asset), destination);
    }
  }
  await cp(resolve(directory, 'aork.plugin.json'), resolve(target, 'aork.plugin.json'));
}

async function copyProfiles() {
  await mkdir(resolve(out, 'profiles'), { recursive: true });
  await cp(resolve(root, 'profiles/personal-server.json'), resolve(out, 'profiles/personal-server.json'));
}

async function buildServer() {
  await esbuild({ entryPoints: [resolve(root, 'apps/server/src/main.ts')], outfile: resolve(out, 'server/main.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'node24', external: ['better-sqlite3', 'fs-ext'], banner: { js: "import { createRequire as __aorkCreateRequire } from 'node:module'; const require = __aorkCreateRequire(import.meta.url);" } });
}

async function buildWeb() {
  await viteBuild({ configFile: false, root: resolve(root, 'apps/web'), build: { outDir: resolve(out, 'web'), emptyOutDir: true, target: 'es2022', rollupOptions: { external: shared } } });
}

async function installedVersion(name, workspace) {
  const require = createRequire(pathToFileURL(resolve(root, workspace, 'package.json')));
  let directory = dirname(require.resolve(name));
  while (directory !== dirname(directory)) {
    try { const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8')); if (manifest.name === name) return manifest.version; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    directory = dirname(directory);
  }
  throw new Error(`Cannot locate installed version of ${name}`);
}

async function stageDistribution(inputHash) {
  await rm(out, { recursive: true, force: true });
  await mkdir(resolve(out, 'runtime'), { recursive: true });
  const tasks = [buildRuntime, ...PLUGINS.map(id => () => buildPlugin(id)), copyProfiles, buildServer, buildWeb];
  await pooled(tasks, Math.min(8, availableParallelism()), task => task());
  const dependencyVersions = {};
  const DEPENDENCIES = [['@deepseek-ai/cordis', 'packages/kernel'], ['fastify', 'packages/transport-http'], ['react', 'apps/web'], ['react-dom', 'apps/web'], ['better-sqlite3', 'packages/storage'], ['drizzle-orm', 'packages/storage'], ['fs-ext', 'packages/storage'], ['zod', 'packages/sdk'], ['typescript', '.'], ['vite', '.'], ['vitest', '.'], ['@playwright/test', '.'], ['@agentclientprotocol/sdk', 'plugins/runtime-acp'], ['@modelcontextprotocol/server', 'plugins/tools'], ['acorn', 'packages/kernel']];
  await Promise.all(DEPENDENCIES.map(async ([name, workspace]) => { dependencyVersions[name] = await installedVersion(name, workspace); }));
  const pluginVersions = await Promise.all(PLUGINS.map(async id => {
    const manifest = JSON.parse(await readFile(resolve(root, 'plugins', id, 'aork.plugin.json'), 'utf8'));
    return `${id}@${manifest.version}`;
  }));
  await writeFile(resolve(out, 'compatibility.json'), JSON.stringify({ node: process.versions.node, nodeAbi: process.versions.modules, platform: process.platform, architecture: process.arch, osRelease: osRelease(), sdk: '0.1.0', api: 1, dependencies: dependencyVersions, plugins: pluginVersions, shared, lockfileSha256: createHash('sha256').update(await readFile(resolve(root, 'pnpm-lock.yaml'))).digest('hex') }, null, 2));
  await stageSshBundle(root, out, inputHash);
  const outputs = await outputManifest(out);
  await writeFile(resolve(out, '.build-fingerprint'), JSON.stringify({ version: FINGERPRINT_VERSION, input: inputHash, outputs }));
}

async function publishDistribution() {
  // The final swap keeps dist continuously present as far as possible: move the old dist aside
  // with one rename instead of a slow recursive delete, rename the new one in, and only then
  // delete the previous tree. A failure putting the new tree in place restores the old one.
  await rm(previous, { recursive: true, force: true });
  try { await rename(distribution, previous); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await rename(out, distribution); }
  catch (error) { await rename(previous, distribution).catch(() => {}); throw error; }
  await rm(previous, { recursive: true, force: true });
}

async function copySnapshot() {
  if (SNAPSHOT === undefined) return;
  // The destination is reserved exclusively before copying, so a failed copy can remove only
  // the directory this build just created. Keep the build lock through the copy.
  await mkdir(SNAPSHOT);
  try { await cp(distribution, SNAPSHOT, { recursive: true }); }
  catch (error) { await rm(SNAPSHOT, { recursive: true, force: true }); throw error; }
}

await withBuildLock(async () => {
  let source = await sourceFingerprint();
  try {
    for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt += 1) {
      const reused = IF_NEEDED && !FORCE && await distributionIsFresh(source.input);
      let failure;
      if (!reused) {
        try { await stageDistribution(source.input); }
        catch (error) { failure = error; }
      }

      // The bundlers consume many files over time. Do not assign a pre-build fingerprint
      // to mixed-generation output when a save lands before the build finishes.
      const after = await sourceFingerprint();
      if (after.input !== source.input) {
        if (after.loaded !== source.loaded) throw new Error('Build scripts or loaded dependencies changed during the build. Run the build again.');
        console.log('Build inputs changed during the build; retrying with the latest sources.');
        source = after;
        continue;
      }
      if (failure) throw failure;
      if (!reused) await publishDistribution();
      await copySnapshot();
      const revision = source.input.slice(0, 12);
      if (reused) console.log(`dist already matches the current sources; skipping the full build (${revision}).`);
      else console.log(`Built Host, browser bootstrap, shared runtime and default plugin ESM artifacts (${revision}).`);
      return;
    }
    throw new Error('Build inputs kept changing. The previous distribution was kept.');
  } finally { await rm(out, { recursive: true, force: true }); }
});
