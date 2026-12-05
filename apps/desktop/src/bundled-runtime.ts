import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The Node version the Host hard-checks before it serves anything (apps/server/src/main.ts).
 * The runtime the packaged application carries is the same version, so the Host's own check
 * passes unchanged and the shell needs no version negotiation. */
export const HOST_NODE_VERSION = '24.22.3';

/** The runtime the packaged application carries. It is a plain Node runtime: the Host's two
 * native modules are built for Node's ABI, and Electron's Node has a different one (ADR-0008). */
export interface NodeDistribution {
  /** The Node version the distribution carries. */
  version: string;
  /** The platform the distribution is built for. */
  platform: NodeJS.Platform;
  /** The architecture the distribution is built for, in Node's own naming. */
  architecture: string;
  /** The official archive's file name. */
  archiveName: string;
  /** Where the archive is fetched from: the official distribution, or a mirror of it. */
  archiveUrl: string;
  /** Where the published checksums come from: the official distribution, never a mirror. */
  checksumsUrl: string;
  /** The archive's format: the Windows distribution ships as a zip. */
  format: 'tar.gz' | 'zip';
}

/** The distributions the shell can carry. A platform without one fails the build instead of
 * shipping an application whose Host cannot start. */
const DISTRIBUTIONS: Record<string, { architecture: string; format: 'tar.gz' | 'zip' }> = {
  'darwin-arm64': { architecture: 'arm64', format: 'tar.gz' },
  'darwin-x64': { architecture: 'x64', format: 'tar.gz' },
  'linux-arm64': { architecture: 'arm64', format: 'tar.gz' },
  'linux-x64': { architecture: 'x64', format: 'tar.gz' },
  'win32-arm64': { architecture: 'arm64', format: 'zip' },
  'win32-x64': { architecture: 'x64', format: 'zip' },
};

/** Node's own distributions name their architectures differently from the running process. */
const ARCHITECTURES: Record<string, string> = {
  x64: 'x64',
  arm64: 'arm64',
  arm: 'armv7l',
  ia32: 'ia32',
  ppc64: 'ppc64',
  s390x: 's390x',
};

/** Node's own distributions name the Windows platform without its suffix. */
const DISTRIBUTION_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = { win32: 'win' };

/** The distribution a platform needs: the official archive, and the official publication that
 * says what the archive's digest is. */
export function nodeDistribution(options: { version?: string; platform?: NodeJS.Platform; architecture?: string; mirror?: string } = {}): NodeDistribution {
  const version = options.version ?? HOST_NODE_VERSION;
  const platform = options.platform ?? process.platform;
  const requested = options.architecture ?? process.arch;
  const architecture = ARCHITECTURES[requested];
  const distribution = architecture ? DISTRIBUTIONS[`${platform}-${architecture}`] : undefined;
  if (!distribution) throw new Error(`Aork ships no Node ${version} runtime for ${platform}-${requested}.`);
  const archiveName = `node-v${version}-${DISTRIBUTION_PLATFORMS[platform] ?? platform}-${distribution.architecture}.${distribution.format}`;
  const official = `https://nodejs.org/dist/v${version}/`;
  // A mirror may serve the archive; the checksums always come from the official publication,
  // so a mirror can never make its own archive acceptable.
  const base = options.mirror ? `${options.mirror.replace(/\/+$/, '')}/` : official;
  return {
    version,
    platform,
    architecture: distribution.architecture,
    archiveName,
    archiveUrl: `${base}${archiveName}`,
    checksumsUrl: `${official}SHASUMS256.txt`,
    format: distribution.format,
  };
}

/** The published checksums: the official document lists one SHA-256 per file, as
 * `<digest>  <file name>`. */
export function parseChecksums(document: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const line of document.split('\n')) {
    const entry = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (entry?.[1] && entry[2]) checksums.set(entry[2], entry[1]);
  }
  return checksums;
}

/** A file's SHA-256, in the hexadecimal form the official publication uses. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The archive must match the digest the official publication gives it. A mirror may serve the
 * archive, but it never gets to say what the archive's digest is. */
export function assertArchiveChecksum(options: { archiveName: string; expected: string; actual: string }): void {
  if (options.expected === options.actual) return;
  throw new Error(`The archive ${options.archiveName} has the SHA-256 ${options.actual}; the official checksum is ${options.expected}. The runtime is refused.`);
}

/** Where the packaged runtime lives inside the application's resources. */
export interface RuntimeLayout {
  /** The directory the runtime occupies. */
  directory: string;
  /** The runtime's executable. */
  executable: string;
  /** The runtime's own record: what the application knows about the runtime it carries. */
  record: string;
}

/** The runtime's place inside the application's resources, relative to them. */
export function bundledRuntimeRelativePath(platform: NodeJS.Platform = process.platform): string {
  return join('runtime', 'node', 'bin', platform === 'win32' ? 'node.exe' : 'node');
}

/** The runtime's place inside a packaged application; the packaged runtime lands here. */
export function bundledRuntimePath(resourcesPath: string, platform: NodeJS.Platform = process.platform): string {
  return join(resourcesPath, bundledRuntimeRelativePath(platform));
}

/** Everything the packaged application needs to know about where its runtime is. */
export function runtimeLayout(resourcesPath: string, platform: NodeJS.Platform = process.platform): RuntimeLayout {
  return {
    directory: join(resourcesPath, 'runtime'),
    executable: bundledRuntimePath(resourcesPath, platform),
    record: join(resourcesPath, 'runtime', 'compatibility.json'),
  };
}

/** What the application knows about the runtime it carries: the version and the ABI the native
 * modules must match, and where the runtime came from. */
export interface RuntimeRecord {
  /** The Node version the runtime reports. */
  node: string;
  /** The Node ABI the runtime provides: the number the native modules are built for. */
  nodeAbi?: string;
  /** The platform the runtime is built for. */
  platform: string;
  /** The architecture the runtime is built for. */
  architecture: string;
  /** The runtime's place inside the application's resources, relative to them. */
  executable: string;
  /** Where the archive was fetched from. */
  source: string;
  /** Where the published checksums came from. */
  checksums: string;
  /** The official SHA-256 of the archive the runtime was taken from. */
  sha256: string;
}

/** The record the staging writes beside the runtime it staged. */
export function runtimeRecord(options: {
  distribution: NodeDistribution;
  sha256: string;
  node?: string;
  nodeAbi?: string;
}): RuntimeRecord {
  return {
    node: options.node ?? options.distribution.version,
    ...(options.nodeAbi ? { nodeAbi: options.nodeAbi } : {}),
    platform: options.distribution.platform,
    architecture: options.distribution.architecture,
    executable: bundledRuntimeRelativePath(options.distribution.platform),
    source: options.distribution.archiveUrl,
    checksums: options.distribution.checksumsUrl,
    sha256: options.sha256,
  };
}

/** The record of the runtime a packaged application carries; a checkout without one has none. */
export function readRuntimeRecord(resourcesPath: string, platform: NodeJS.Platform = process.platform): RuntimeRecord | undefined {
  try {
    const content = JSON.parse(readFileSync(runtimeLayout(resourcesPath, platform).record, 'utf8')) as { runtime?: RuntimeRecord };
    return content.runtime;
  } catch {
    return undefined;
  }
}
