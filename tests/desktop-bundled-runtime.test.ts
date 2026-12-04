import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeDistribution, runtimeLayout } from '../apps/desktop/src/bundled-runtime.js';
import { resolveHostRuntime, verifyHostRuntime } from '../apps/desktop/src/runtime.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stagingScript = join(repoRoot, 'apps', 'desktop', 'scripts', 'stage-node-runtime.mjs');
const cacheDirectory = join(repoRoot, '.aork', 'node-runtime-cache');
const distributionDirectory = join(repoRoot, 'dist');

/** Runs the staging script the way the build runs it. */
function stage(environment: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', stagingScript], { cwd: repoRoot, env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.once('error', rejectRun);
    child.once('exit', code => resolveRun({ code, output }));
  });
}

let resourcesPath = '';
let executable = '';

beforeAll(async () => {
  resourcesPath = await mkdtemp(join(tmpdir(), 'aork-packaged-'));
  const staged = await stage({ AORK_NODE_RUNTIME_DESTINATION: resourcesPath, AORK_NODE_RUNTIME_CACHE: cacheDirectory });
  if (staged.code !== 0) throw new Error(`The runtime could not be staged. ${staged.output}`);
  executable = runtimeLayout(resourcesPath, process.platform).executable;
}, 900_000);

afterAll(async () => {
  if (resourcesPath) await rm(resourcesPath, { recursive: true, force: true });
});

test('an archive that does not match the published checksum is refused', async () => {
  // A mirror that serves something else than the official archive: the checksum comes from the
  // official publication, so the archive is refused whatever the mirror claims.
  const distribution = nodeDistribution({ platform: process.platform, architecture: process.arch });
  const cached = join(cacheDirectory, distribution.archiveName);
  const official = existsSync(cached) ? new Uint8Array(await readFile(cached)) : new Uint8Array([1, 2, 3]);
  const tampered = Uint8Array.from(official);
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  const server: Server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(Buffer.from(tampered));
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const destination = await mkdtemp(join(tmpdir(), 'aork-tampered-'));
  try {
    const refused = await stage({
      AORK_NODE_RUNTIME_DESTINATION: destination,
      AORK_NODE_RUNTIME_CACHE: join(destination, 'cache'),
      AORK_NODE_RUNTIME_MIRROR: `http://127.0.0.1:${port}/`,
    });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toMatch(/official checksum is [0-9a-f]{64}/);
    expect(existsSync(runtimeLayout(destination, process.platform).executable)).toBe(false);
  } finally {
    server.close();
    await rm(destination, { recursive: true, force: true });
  }
}, 900_000);

test('the packaged application resolves the runtime it carries', async () => {
  const resolved = resolveHostRuntime({ packaged: true, resourcesPath });
  expect(resolved).toEqual({ executable, source: 'bundled' });
  expect(await verifyHostRuntime(resolved.executable)).toBe('24.22.3');
});

test('the Host runs on the staged runtime and loads both native modules', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-staged-host-'));
  const child = spawn(executable, [
    join(distributionDirectory, 'server', 'main.mjs'),
    '--data-dir', dataDir,
    '--distribution-dir', distributionDirectory,
    '--host', '127.0.0.1',
    '--port', '0',
    '--insecure-loopback',
  ], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const listening = await new Promise<string>((resolveListening, rejectListening) => {
      let output = '';
      let errors = '';
      child.stdout.on('data', chunk => {
        output += String(chunk);
        const line = output.split('\n').find(entry => entry.includes('host.listening'));
        if (line) resolveListening(line);
      });
      child.stderr.on('data', chunk => { errors += String(chunk); });
      child.once('error', rejectListening);
      child.once('exit', () => rejectListening(new Error(`The Host exited before it reported an address. ${errors}`)));
    });
    expect(JSON.parse(listening).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // The storage layer loaded its native modules: the database exists and the data directory
    // was locked with the one `fs-ext` provides.
    expect(existsSync(join(dataDir, 'aork.sqlite'))).toBe(true);
  } finally {
    child.stdin.write('shutdown\n');
    await new Promise(resolveExit => child.once('exit', resolveExit));
    await rm(dataDir, { recursive: true, force: true });
  }
}, 120_000);

test('the staged runtime loads the native modules the repository was built against', async () => {
  const loaded = await new Promise<string>((resolveLoaded, rejectLoaded) => {
    const child = spawn(executable, ['-p', "require('better-sqlite3'); require('fs-ext'); process.versions.node + ' ' + process.versions.modules"], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { errors += String(chunk); });
    child.once('error', rejectLoaded);
    child.once('exit', code => code === 0 ? resolveLoaded(output.trim()) : rejectLoaded(new Error(`The staged runtime could not load the native modules: ${errors}`)));
  });
  expect(loaded).toBe('24.22.3 137');
});
