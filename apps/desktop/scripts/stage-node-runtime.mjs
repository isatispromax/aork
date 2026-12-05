// The packaged Desktop Shell carries its own Node runtime: the Host's two native modules
// (`better-sqlite3` and `fs-ext`) are built for Node's ABI, and Electron's Node has another one
// (ADR-0008). This script obtains the pinned runtime from the official Node distribution, checks
// it against the checksums Node publishes beside the archive, and lays it out where the resolver
// looks for it.
//
// A mirror may serve the archive — the official distribution is slow on some networks — but the
// checksum always comes from the official publication, so a mirror can never make its own
// archive acceptable.
//
// The script is re-runnable: a verified archive is kept in a cache, and a runtime that is
// already staged and still matches the published checksum is left alone.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertArchiveChecksum,
  nodeDistribution,
  parseChecksums,
  runtimeLayout,
  runtimeRecord,
  sha256Hex,
} from '../src/bundled-runtime.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');

/** Where the runtime is staged: the application's resources directory, which a packaged
 * application carries as `<resources>/runtime/node/bin/node`. */
const destination = resolve(process.env.AORK_NODE_RUNTIME_DESTINATION || join(root, 'apps', 'desktop', 'resources'));
/** Where the verified archive is kept between runs. */
const cacheDirectory = resolve(process.env.AORK_NODE_RUNTIME_CACHE || join(root, '.aork', 'node-runtime-cache'));
/** A mirror of the official distribution; the checksums never come from one. */
const mirror = process.env.AORK_NODE_RUNTIME_MIRROR?.trim() || undefined;
/** The platform the runtime is staged for; a build for another platform stages that one. */
const platform = process.env.AORK_NODE_RUNTIME_PLATFORM || process.platform;
const architecture = process.env.AORK_NODE_RUNTIME_ARCH || process.arch;

async function fetchBytes(url, timeoutMs) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`The download of ${url} failed: ${response.status} ${response.statusText}.`);
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchText(url, timeoutMs) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`The download of ${url} failed: ${response.status} ${response.statusText}.`);
  return response.text();
}

function run(command, arguments_) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, arguments_, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { errors += String(chunk); });
    child.once('error', rejectRun);
    child.once('exit', code => {
      if (code === 0) resolveRun(output);
      else rejectRun(new Error(`${command} exited with ${code}. ${errors.trim() || output.trim()}`));
    });
  });
}

/** The platform's own archiver: bsdtar on macOS and Windows, GNU tar on Linux. Both read the
 * Node archive's gzip format; the Windows distribution is a zip, which bsdtar reads as well. */
async function unpack(archive, into) {
  try {
    await run('tar', ['-xf', archive, '-C', into]);
  } catch (error) {
    await run('unzip', ['-q', archive, '-d', into]).catch(() => { throw error; });
  }
}

/** What the staged runtime says about itself: the version the Host requires and the ABI the
 * native modules are built for. */
async function runtimeReport(executable) {
  const output = await run(executable, ['-p', 'JSON.stringify({node: process.versions.node, abi: process.versions.modules})']);
  return JSON.parse(output);
}

async function digestOfFile(path) {
  try {
    return sha256Hex(new Uint8Array(await readFile(path)));
  } catch {
    return undefined;
  }
}

async function main() {
  const distribution = nodeDistribution({ platform, architecture, mirror });
  const layout = runtimeLayout(destination, distribution.platform);
  console.log(`The packaged runtime is Node ${distribution.version} for ${distribution.platform}-${distribution.architecture}: ${distribution.archiveName}`);

  // The published checksums. The archive may come from a mirror; its digest may not.
  const published = parseChecksums(await fetchText(distribution.checksumsUrl, 120_000));
  const expected = published.get(distribution.archiveName);
  if (!expected) throw new Error(`The official checksums at ${distribution.checksumsUrl} do not list ${distribution.archiveName}.`);

  // The archive: the cache first, then the download. Only a verified archive enters the cache.
  const cachedArchive = join(cacheDirectory, distribution.archiveName);
  let archivePath = cachedArchive;
  if (await digestOfFile(cachedArchive) !== expected) {
    const bytes = await fetchBytes(distribution.archiveUrl, 900_000);
    assertArchiveChecksum({ archiveName: distribution.archiveName, expected, actual: sha256Hex(bytes) });
    await mkdir(cacheDirectory, { recursive: true });
    const temporary = `${cachedArchive}.${randomUUID()}`;
    await writeFile(temporary, bytes);
    await rename(temporary, cachedArchive);
  } else {
    console.log(`The verified archive is already cached at ${cachedArchive}.`);
  }

  // A runtime that is already staged and still matches the published checksum is left alone.
  const staged = await (async () => {
    try {
      const record = JSON.parse(await readFile(layout.record, 'utf8')).runtime;
      if (record?.sha256 !== expected || record?.node !== distribution.version) return false;
      await stat(layout.executable);
      return true;
    } catch {
      return false;
    }
  })();
  if (staged) {
    const report = distribution.platform === process.platform ? await runtimeReport(layout.executable) : undefined;
    if (!report || report.node === distribution.version) {
      console.log(`Node ${distribution.version} is already staged at ${layout.executable}.`);
      return;
    }
  }

  // The runtime itself: the archive holds one directory, which becomes the runtime's own.
  await mkdir(layout.directory, { recursive: true });
  const staging = join(layout.directory, `.staging-${randomUUID()}`);
  await mkdir(staging, { recursive: true });
  try {
    await unpack(archivePath, staging);
    const entries = await readdir(staging);
    if (entries.length !== 1) throw new Error(`The archive ${distribution.archiveName} holds ${entries.length} top-level entries; the runtime's own directory was expected.`);
    await rm(join(layout.directory, 'node'), { recursive: true, force: true });
    await rename(join(staging, entries[0]), join(layout.directory, 'node'));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  // The staged runtime has to be the one the Host accepts.
  const report = distribution.platform === process.platform ? await runtimeReport(layout.executable) : undefined;
  if (report && report.node !== distribution.version) {
    throw new Error(`The staged runtime at ${layout.executable} reports Node ${report.node}; ${distribution.version} was staged.`);
  }
  const record = runtimeRecord({
    distribution,
    sha256: expected,
    ...(report ? { node: report.node, nodeAbi: report.abi } : {}),
  });
  await writeFile(layout.record, `${JSON.stringify({ runtime: record }, null, 2)}\n`);
  console.log(`Staged Node ${record.node}${record.nodeAbi ? ` (ABI ${record.nodeAbi})` : ''} at ${layout.executable}.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
