import type { ShellLog } from './log.js';

/** The execution states a Session's latest Run reports. A Session whose Run never started
 * reports `not-started`; a Run that is still going reports `starting`, `ready` or `stopping`. */
export const RUN_STATES_IN_FLIGHT = ['starting', 'ready', 'stopping'] as const;

/** What the Host's public session overview says about the Runs that are going. */
export interface RunStatus {
  /** The Runs that are still going. */
  running: number;
  /** The Sessions the Host knows about. */
  total: number;
  /** The Runs that are still going. */
  inFlight: Array<{ id: string; name: string; state: string }>;
}

/** Reads the Host's public session overview into the state the tray menu shows. The overview is
 * the Host's own projection, so an unexpected shape only costs the count: it never breaks the
 * shell. */
export function summarizeRunStatus(overview: unknown): RunStatus {
  const sessions = readSessions(overview);
  const inFlight = sessions.filter(entry => isRunInFlight(entry.state));
  return { running: inFlight.length, total: sessions.length, inFlight };
}

/** Whether a Run's public state means the Run is still going. */
export function isRunInFlight(state: string): boolean {
  return (RUN_STATES_IN_FLIGHT as readonly string[]).includes(state);
}

/** Where the shell reads the Run state from: the Host's own public query, with the session the
 * shell already holds. */
export interface RunStatusSource {
  /** The Host's address. */
  origin: string;
  /** The session cookie the Host issued to the shell. */
  cookie: string;
}

/** Asks the Host which Runs are going. The query is the Host's public contract: the shell reads
 * a projection and decides nothing about the Runs themselves. */
export async function fetchRunStatus(source: RunStatusSource): Promise<RunStatus> {
  const response = await fetch(new URL('/api/queries/sessions.overview', source.origin).toString(), {
    headers: { Cookie: source.cookie },
    // A Host that stops answering must not hold the shell's question open forever.
    signal: AbortSignal.timeout(RUN_STATUS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The Host answered the session overview with ${response.status}.`);
  return summarizeRunStatus(await response.json());
}

/** How often the shell asks the Host whether a Run is going. */
export const RUN_STATUS_INTERVAL_MS = 5_000;

/** How long the shell waits for the Host's answer. */
export const RUN_STATUS_TIMEOUT_MS = 10_000;

/** The shell's own reading of the Run state. It asks the Host on an interval; the event stream
 * that would tell it immediately belongs to the notification work. */
export interface RunStatusProbe {
  /** What the shell knows now. */
  readonly current: RunStatus;
  /** Asks the Host now and returns what it answered. */
  refresh(): Promise<RunStatus>;
  /** Starts asking the Host on an interval. */
  start(): void;
  /** Stops asking. */
  stop(): void;
}

export function createRunStatusProbe(options: {
  source: RunStatusSource;
  log: ShellLog;
  onChange: (status: RunStatus) => void;
  intervalMs?: number;
}): RunStatusProbe {
  const intervalMs = options.intervalMs ?? RUN_STATUS_INTERVAL_MS;
  let current: RunStatus = { running: 0, total: 0, inFlight: [] };
  let timer: ReturnType<typeof setInterval> | undefined;
  let asking = false;
  let known = false;
  let lastFailure: string | undefined;

  const refresh = async (): Promise<RunStatus> => {
    // One question at a time: a Host that answers slowly must not pile up questions.
    if (asking) return current;
    asking = true;
    try {
      const status = await fetchRunStatus(options.source);
      const changed = !known || status.running !== current.running || status.total !== current.total;
      current = status;
      known = true;
      lastFailure = undefined;
      if (changed) {
        options.log.write('shell.runStatus', { running: status.running, total: status.total });
        options.onChange(status);
      }
      return status;
    } catch (error) {
      // A Host that keeps failing is reported once, not on every question.
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastFailure) {
        lastFailure = message;
        options.log.write('shell.runStatus.failed', { message });
      }
      return current;
    } finally {
      asking = false;
    }
  };

  return {
    get current() { return current; },
    refresh,
    start() {
      if (timer) return;
      timer = setInterval(() => { void refresh(); }, intervalMs);
      // The timer must not hold the application open on its own.
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

function readSessions(overview: unknown): Array<{ id: string; name: string; state: string }> {
  const sessions = (overview as { sessions?: unknown } | undefined)?.sessions;
  if (!Array.isArray(sessions)) return [];
  const entries: Array<{ id: string; name: string; state: string }> = [];
  for (const entry of sessions) {
    const session = (entry as { session?: { id?: unknown; name?: unknown } } | undefined)?.session;
    const execution = (entry as { execution?: { state?: unknown } } | undefined)?.execution;
    entries.push({
      id: typeof session?.id === 'string' ? session.id : '',
      name: typeof session?.name === 'string' ? session.name : '',
      state: typeof execution?.state === 'string' ? execution.state : 'not-started',
    });
  }
  return entries;
}
