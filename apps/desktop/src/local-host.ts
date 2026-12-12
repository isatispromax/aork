import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { ShellLog } from './log.js';

export interface HostListening { url: string; accessUrl: string; dataDir: string }
export interface HostExit { code: number | null; signal: NodeJS.Signals | null }

export interface LocalHostOptions {
  /** The Node runtime the Host runs under. */
  executable: string;
  /** The distribution the Host serves its plugins and web UI from. */
  distributionDir: string;
  /** The Local Host's own data directory. */
  dataDir: string;
  /** Development restarts keep their current browser origin. */
  port?: number;
  log: ShellLog;
  startupTimeoutMs?: number;
}

export interface LocalHost {
  readonly url: string;
  readonly accessUrl: string;
  readonly dataDir: string;
  /** The Host's explicit stop; it releases the data directory lock. */
  stop(): Promise<HostExit>;
  /** Settles when the Host process is gone. */
  readonly exited: Promise<HostExit>;
}

/** The Local Host's startup arguments are fixed: the loopback address, an OS-assigned port,
 * insecure loopback and no public origin — a public origin with an insecure loopback would give
 * the session cookie a name the Host does not issue. */
export function localHostArguments(options: { distributionDir: string; dataDir: string; port?: number }): string[] {
  return [
    join(options.distributionDir, 'server', 'main.mjs'),
    '--data-dir', options.dataDir,
    '--distribution-dir', options.distributionDir,
    '--host', '127.0.0.1',
    '--port', String(options.port ?? 0),
    '--insecure-loopback',
  ];
}

/** Starts the Local Host and waits for the address it reports on its standard output. */
export async function startLocalHost(options: LocalHostOptions): Promise<LocalHost> {
  const timeoutMs = options.startupTimeoutMs ?? 60_000;
  const child = spawn(options.executable, localHostArguments(options), { stdio: ['pipe', 'pipe', 'pipe'] });
  // The shell's log names the process it started: a Local Host that must not linger is
  // found by its pid.
  options.log.write('host.spawned', { pid: child.pid });
  const exited = new Promise<HostExit>(resolveExit => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    diagnostics += String(chunk);
    options.log.write('host.stderr', { text: String(chunk).trim() });
  });
  // The Host may exit before it reads the request; a broken pipe is not the shell's failure.
  child.stdin.on('error', () => {});
  const listening = new Promise<HostListening>((resolveListening, rejectListening) => {
    let buffer = '';
    const timeout = setTimeout(() => rejectListening(new Error(`The Local Host reported no address within ${timeoutMs}ms. ${diagnostics}`)), timeoutMs);
    const fail = (error: Error) => { clearTimeout(timeout); rejectListening(error); };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += String(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) read(line);
        index = buffer.indexOf('\n');
      }
    });
    const read = (line: string) => {
      let record: Record<string, unknown>;
      try { record = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      // The Host's own events are relayed under their own names, so the log reads as one stream.
      const event = typeof record.event === 'string' ? record.event : 'host.event';
      const { event: _event, ...fields } = record;
      options.log.write(event, redactAccessUrl(fields));
      if (event === 'host.listening' && typeof record.url === 'string' && typeof record.accessUrl === 'string') {
        clearTimeout(timeout);
        resolveListening({ url: record.url, accessUrl: record.accessUrl, dataDir: typeof record.dataDir === 'string' ? record.dataDir : options.dataDir });
      }
    };
    child.once('error', error => fail(error instanceof Error ? error : new Error(String(error))));
    child.once('exit', () => fail(new Error(`The Local Host exited before it reported an address. ${diagnostics}`)));
  });
  const host = await listening.catch((error: unknown) => {
    // A Host that never reported an address must not stay behind holding the data directory.
    child.kill('SIGTERM');
    throw error;
  });
  let requested = false;
  return {
    url: host.url,
    accessUrl: host.accessUrl,
    dataDir: host.dataDir,
    exited,
    async stop() {
      if (!requested) {
        requested = true;
        if (child.exitCode === null && child.signalCode === null) child.stdin.write('shutdown\n');
      }
      return exited;
    },
  };
}

/** The launch token changes with every start and is never kept: the log records the access link
 * without it. */
export function redactAccessUrl(fields: Record<string, unknown>): Record<string, unknown> {
  if (typeof fields.accessUrl !== 'string') return fields;
  try {
    const url = new URL(fields.accessUrl);
    if (!url.searchParams.has('token')) return fields;
    url.searchParams.set('token', 'redacted');
    return { ...fields, accessUrl: url.toString() };
  } catch {
    return fields;
  }
}
