import { execFile } from 'node:child_process';
import semver from 'semver';
import type { AgentLaunchDescription } from '@aork/contracts/agent';
import type { AdapterSpec } from './catalog.js';

/** A version command gets real time to start: the Gemini CLI loads a large bundle before it
 * answers (about 1.2 s on a fast machine), and a slower host needs more. The Profiles owner
 * allows a detection eight seconds in total. */
export const versionTimeoutMilliseconds = 5000;
/** Kept under the three seconds the Profiles owner allows one login observation. */
export const loginTimeoutMilliseconds = 2500;
const outputLimit = 4096;

export interface ProbeResult { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly missing: boolean }

const failed: ProbeResult = Object.freeze({ exitCode: null, stdout: '', stderr: '', missing: false });

/** Bounded subprocess probe. Only the mapped outcome leaves this Plugin; raw stderr, spawn
 * errors and account data never reach diagnostics or events. A probe that times out or is
 * aborted is killed hard, so a program that ignores SIGTERM cannot hold detection open. */
export function probe(executable: string, arguments_: readonly string[], environment: Readonly<Record<string, string>>, timeout: number, signal?: AbortSignal): Promise<ProbeResult> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(failed); return; }
    let settled = false;
    let child: ReturnType<typeof execFile> | undefined;
    const settle = (value: ProbeResult) => { if (!settled) { settled = true; signal?.removeEventListener('abort', abort); resolve(value); } };
    const abort = () => { try { child?.kill('SIGKILL'); } catch { /* already gone */ } settle(failed); };
    try {
      child = execFile(executable, [...arguments_], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, env: { ...environment } }, (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | undefined)?.code;
        settle({ exitCode: !error ? 0 : typeof code === 'number' ? code : null, stdout: typeof stdout === 'string' ? stdout.slice(0, outputLimit) : '', stderr: typeof stderr === 'string' ? stderr.slice(0, outputLimit) : '', missing: code === 'ENOENT' });
      });
      child.on('error', () => settle(failed));
    } catch { settle(failed); return; }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** The Adapter's own version, or undefined when its program is missing, fails or prints
 * something that is not the version the spec expects. */
export async function versionOf(spec: AdapterSpec, launch: AgentLaunchDescription, environment: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string | undefined> {
  // A command-kind Adapter's launch arguments never join the probe: they start the ACP server
  // instead of answering. An npm Adapter's arguments locate its entry and always lead.
  const commandScript = spec.server.kind === 'command' && launch.executable === process.execPath && /\.(?:[cm]?js)$/.test(launch.arguments[0] ?? '');
  const versionPrefix = spec.server.kind === 'npm' ? launch.arguments : commandScript ? launch.arguments.slice(0, 1) : [];
  const arguments_ = [...versionPrefix, ...spec.version.arguments];
  const result = await probe(launch.executable, arguments_, environment, versionTimeoutMilliseconds, signal);
  if (result.exitCode !== 0) return undefined;
  // stdout is read first; a CLI that announces its version on stderr is answered all the same.
  for (const line of [...result.stdout.split('\n'), ...result.stderr.split('\n')]) {
    const match = spec.version.pattern.exec(line.trim());
    const version = match ? semver.valid(match[1]!) : null;
    if (version) return version;
  }
  return undefined;
}
