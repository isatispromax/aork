import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

/** The Host hard-checks this exact runtime before it serves anything (apps/server/src/main.ts). */
export const HOST_NODE_VERSION = '24.22.3';

/** Where the Local Host's runtime comes from. */
export type RuntimeSource = 'explicit' | 'search-path' | 'bundled';

export interface RuntimeEnvironment {
  /** A packaged application carries its runtime; a development checkout does not. */
  packaged: boolean;
  /** The packaged application's resources directory. */
  resourcesPath?: string;
  /** A runtime the developer or a test names explicitly. */
  explicit?: string;
  /** The PATH a development checkout may search for a runtime. */
  searchPath?: string;
  platform?: NodeJS.Platform;
}

export interface ResolvedRuntime { executable: string; source: RuntimeSource }

/** The bundled runtime's place inside a packaged application; the packaged runtime lands here. */
export function bundledRuntimePath(resourcesPath: string, platform: NodeJS.Platform = process.platform): string {
  return join(resourcesPath, 'runtime', 'node', 'bin', platform === 'win32' ? 'node.exe' : 'node');
}

/** The runtime the Local Host runs under: an explicitly named one, a development checkout's own
 * Node, or the runtime the packaged application carries. */
export function resolveHostRuntime(environment: RuntimeEnvironment): ResolvedRuntime {
  const platform = environment.platform ?? process.platform;
  if (environment.explicit) return { executable: resolve(environment.explicit), source: 'explicit' };
  if (!environment.packaged) {
    const found = findRuntimeOnPath(environment.searchPath ?? '', platform);
    if (found) return { executable: found, source: 'search-path' };
    throw new Error('The Desktop Shell needs a Node runtime for the Local Host. Name one with AORK_DESKTOP_NODE, or put Node on PATH.');
  }
  const bundled = bundledRuntimePath(environment.resourcesPath ?? '', platform);
  if (!existsSync(bundled)) throw new Error(`The packaged Desktop Shell carries no Node runtime at ${bundled}.`);
  return { executable: bundled, source: 'bundled' };
}

function findRuntimeOnPath(searchPath: string, platform: NodeJS.Platform): string | undefined {
  const binary = platform === 'win32' ? 'node.exe' : 'node';
  for (const directory of searchPath.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, binary);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* the next directory may hold the runtime */ }
  }
  return undefined;
}

/** The runtime's own Node version; the Host refuses to start on anything else. */
export async function verifyHostRuntime(executable: string): Promise<string> {
  let output: string;
  try {
    output = await new Promise<string>((resolveOutput, rejectOutput) => {
      execFile(executable, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 15_000 }, (error, stdout) => {
        if (error) rejectOutput(error); else resolveOutput(stdout);
      });
    });
  } catch {
    throw new Error(`The Local Host runtime ${executable} did not report a Node version.`);
  }
  const version = output.trim();
  if (version !== HOST_NODE_VERSION) throw new Error(`The Local Host runtime ${executable} is Node ${version}; Aork requires exactly ${HOST_NODE_VERSION}.`);
  return version;
}
