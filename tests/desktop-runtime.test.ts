import { expect, test } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertArchiveChecksum,
  bundledRuntimePath,
  nodeDistribution,
  parseChecksums,
  readRuntimeRecord,
  runtimeLayout,
  runtimeRecord,
  sha256Hex,
} from '../apps/desktop/src/bundled-runtime.js';

/** The shape of the official publication: one SHA-256 per file. */
const OFFICIAL_CHECKSUMS = [
  '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2  node-v24.22.3-linux-x64.tar.gz',
  'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f  node-v24.22.3-win-x64.zip',
].join('\n');

test('the packaged runtime is the Node version the Host requires', () => {
  const distribution = nodeDistribution({ platform: 'linux', architecture: 'x64' });
  expect(distribution.version).toBe('24.22.3');
  expect(distribution.archiveName).toBe('node-v24.22.3-linux-x64.tar.gz');
  expect(distribution.archiveUrl).toBe('https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz');
  expect(distribution.checksumsUrl).toBe('https://nodejs.org/dist/v24.22.3/SHASUMS256.txt');
  expect(distribution.format).toBe('tar.gz');
});

test('the Windows runtime is a zip and runs as node.exe', () => {
  const distribution = nodeDistribution({ platform: 'win32', architecture: 'x64' });
  expect(distribution.archiveName).toBe('node-v24.22.3-win-x64.zip');
  expect(distribution.format).toBe('zip');
  expect(bundledRuntimePath('C:\\Aork\\resources', 'win32')).toBe(join('C:\\Aork\\resources', 'runtime', 'node', 'bin', 'node.exe'));
});

test('a platform the shell ships no runtime for fails the build', () => {
  expect(() => nodeDistribution({ platform: 'sunos', architecture: 'x64' })).toThrow(/ships no Node 24\.22\.3 runtime/);
});

test('the checksum is the one the official publication states', () => {
  const checksums = parseChecksums(OFFICIAL_CHECKSUMS);
  expect(checksums.get('node-v24.22.3-linux-x64.tar.gz')).toBe('061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2');
  expect(checksums.get('node-v24.22.3-win-x64.zip')).toBe('e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f');
});

test('an archive that does not match the published checksum is refused', () => {
  const expected = '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2';
  expect(() => assertArchiveChecksum({ archiveName: 'node-v24.22.3-linux-x64.tar.gz', expected, actual: expected })).not.toThrow();
  expect(() => assertArchiveChecksum({ archiveName: 'node-v24.22.3-linux-x64.tar.gz', expected, actual: sha256Hex(new Uint8Array([1, 2, 3])) }))
    .toThrow(/The archive node-v24\.22\.3-linux-x64\.tar\.gz has the SHA-256 [0-9a-f]{64}; the official checksum is 061ec3e3/);
});

test('a mirror may serve the archive but never the checksum', () => {
  const distribution = nodeDistribution({ platform: 'linux', architecture: 'x64', mirror: 'https://mirror.example/node/v24.22.3/' });
  expect(distribution.archiveUrl).toBe('https://mirror.example/node/v24.22.3/node-v24.22.3-linux-x64.tar.gz');
  expect(distribution.checksumsUrl).toBe('https://nodejs.org/dist/v24.22.3/SHASUMS256.txt');
});

test('the staged runtime sits where the resolver looks for it', () => {
  const layout = runtimeLayout('/opt/Aork.app/Contents/Resources', 'linux');
  expect(layout.directory).toBe(join('/opt/Aork.app/Contents/Resources', 'runtime'));
  expect(layout.executable).toBe(join('/opt/Aork.app/Contents/Resources', 'runtime', 'node', 'bin', 'node'));
  expect(layout.record).toBe(join('/opt/Aork.app/Contents/Resources', 'runtime', 'compatibility.json'));
});

test('the record says which runtime the application carries and where it came from', async () => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'aork-runtime-record-'));
  const distribution = nodeDistribution({ platform: 'linux', architecture: 'x64' });
  const record = runtimeRecord({ distribution, sha256: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2', node: '24.22.3', nodeAbi: '137' });
  expect(record).toEqual({
    node: '24.22.3',
    nodeAbi: '137',
    platform: 'linux',
    architecture: 'x64',
    executable: join('runtime', 'node', 'bin', 'node'),
    source: 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz',
    checksums: 'https://nodejs.org/dist/v24.22.3/SHASUMS256.txt',
    sha256: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2',
  });
  await mkdir(join(resourcesPath, 'runtime'), { recursive: true });
  await writeFile(join(resourcesPath, 'runtime', 'compatibility.json'), JSON.stringify({ runtime: record }));
  expect(readRuntimeRecord(resourcesPath, 'linux')).toEqual(record);
});

test('a checkout that stages no runtime has no record to read', async () => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'aork-runtime-empty-'));
  expect(readRuntimeRecord(resourcesPath, 'linux')).toBeUndefined();
});
