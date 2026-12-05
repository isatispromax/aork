import { execFile } from 'node:child_process';
import { build as esbuild } from 'esbuild';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Fixture plugins and the controlled MCP agent are static: their sources only change when this
 * repository changes, yet the old fixtures re-ran scripts/plugin-build.mjs / esbuild for every
 * sessionHost(), re-paying a full Node + esbuild start (~100-170ms) dozens of times per run. This
 * helper builds each one once per process and once per machine (keyed by a SHA-256 over the
 * sources and the builder inputs), then hands out the exact bytes a fresh build would produce —
 * callers keep writing them to their own temporary paths, so a test that mutates an archive copy
 * keeps mutating its own copy and can never observe another test's bytes. Set
 * AORK_FIXTURE_CACHE=0 to always rebuild. */
const CACHE_VERSION = 1;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cacheDirectory = join(tmpdir(), `aork-fixture-builds-v${CACHE_VERSION}`);
const memory = new Map<string, string>();
const disabled = process.env.AORK_FIXTURE_CACHE === '0';

async function digestOf(directory: string): Promise<string> {
  const hash = createHash('sha256');
  async function walk(prefix: string, current: string): Promise<void> {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(`${prefix}${entry.name}/`, full);
      else if (entry.isFile()) hash.update(`${prefix}${entry.name}\0${await readFile(full)}`);
    }
  }
  await walk('', directory);
  return hash.digest('hex');
}

const fileDigest = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const packageVersion = async (name: string) => JSON.parse(await readFile(resolve(root, 'node_modules', name, 'package.json'), 'utf8')).version as string;

const archiveBuilderDigest = async () => createHash('sha256').update(['plugin-build', await fileDigest(resolve(root, 'scripts/plugin-build.mjs')), await fileDigest(resolve(root, 'packages/sdk/src/shared.ts')), await packageVersion('esbuild')].join('\0')).digest('hex');
const bundleBuilderDigest = async () => createHash('sha256').update(['esbuild-bundle', await packageVersion('esbuild'), await packageVersion('@modelcontextprotocol/client')].join('\0')).digest('hex');

async function cachedBuild(key: string, extension: string, build: (temporary: string) => Promise<void>): Promise<string> {
  const final = join(cacheDirectory, `${key}${extension}`);
  if (!disabled) {
    const hit = memory.get(key) ?? await readFile(final, 'utf8').catch(() => undefined);
    if (hit !== undefined) { memory.set(key, hit); return hit; }
  }
  await mkdir(cacheDirectory, { recursive: true });
  const pending = join(cacheDirectory, `pending-${process.pid}-${randomUUID()}${extension}`);
  try {
    await build(pending);
    const contents = await readFile(pending, 'utf8');
    if (!disabled) { await rename(pending, final).catch(() => rm(pending, { force: true })); memory.set(key, contents); }
    else await rm(pending, { force: true });
    return contents;
  } catch (error) { await rm(pending, { force: true }).catch(() => {}); throw error; }
}

/** Builds the fixture plugin archive via `scripts/plugin-build.mjs --dir <sourceDirectory>` and
 * returns its JSON contents. The builder is deterministic, so identical sources always yield
 * identical bytes and a cached archive is indistinguishable from a fresh one — including its
 * declared member hashes. */
export async function fixtureArchive(sourceDirectory: string): Promise<string> {
  const [sourceDigest, builder] = await Promise.all([digestOf(resolve(root, sourceDirectory)), archiveBuilderDigest()]);
  return cachedBuild(`${sourceDigest}-${builder}`, '.aork-plugin', async temporary => {
    await run(process.execPath, ['scripts/plugin-build.mjs', '--dir', sourceDirectory, '--out', temporary], { cwd: root });
  });
}

/** Bundles a fixture TypeScript entry with esbuild (bundle/esm/node/node24 plus the
 * Host-compatible createRequire banner) and returns the JavaScript a fresh bundle contains. */
export async function fixtureBundle(entry: string): Promise<string> {
  const [sourceDigest, builder] = await Promise.all([fileDigest(resolve(root, entry)), bundleBuilderDigest()]);
  return cachedBuild(`bundle-${sourceDigest}-${builder}`, '.mjs', async temporary => {
    await esbuild({ entryPoints: [resolve(root, entry)], outfile: temporary, bundle: true, format: 'esm', platform: 'node', target: 'node24', banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } });
  });
}
