import { readFileSync } from 'node:fs';
import type { ShellLog } from './log.js';

/** The updater: where the shell looks for a newer version of itself, whether one is there, and
 * what it does about it.
 *
 * The decision logic is free of Electron, so it can be reasoned about and tested on its own.
 * The shell reads its own version, asks the feed it was configured with and records what it
 * found out — nothing else. The check never reaches the workbench window and never touches the
 * Host, so a Run that is going is not interrupted by it.
 *
 * v1 ships an unsigned package with no publish source. The updater is wired, but it has
 * nothing to ask: without a source it never touches the network and never writes a record.
 * The signing work brings the publish source, and with it the standard updater's own reader
 * takes the place of the one below — the decisions above it stay as they are. */

/** The kinds of feed a publish source can be. v1 reads one: the shell's own minimal document.
 * The signing work brings the publish source, and with it the kinds that have readers of their
 * own — until then a kind the shell does not know is reported rather than guessed at. */
export const UPDATE_PROVIDERS = ['generic'] as const;

export type UpdateProvider = (typeof UPDATE_PROVIDERS)[number];

/** Where the shell reads a newer version of itself from. */
export interface UpdatePublishSource {
  /** The kind of feed the source is. */
  provider: UpdateProvider;
  /** The feed's address. */
  url: string;
}

/** The environment a publish source is named in. */
export interface UpdateEnvironment {
  /** The feed's address. */
  feedUrl?: string;
  /** The kind of feed it is. */
  provider?: string;
}

/** What the shell's environment says about a publish source. */
export type UpdateConfiguration =
  | { kind: 'configured'; source: UpdatePublishSource }
  /** No source at all: the updater has nothing to ask, and stays idle. */
  | { kind: 'absent' }
  /** A source the shell cannot use: a mistake worth recording, not a reason to stop. */
  | { kind: 'invalid'; message: string };

/** The publish source the shell is configured with. */
export function resolveUpdatePublishSource(environment: UpdateEnvironment): UpdateConfiguration {
  const address = environment.feedUrl?.trim();
  if (!address) return { kind: 'absent' };
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    // The address itself is not repeated: a feed may carry a signature in its query.
    return { kind: 'invalid', message: 'The configured update feed is not an address.' };
  }
  // A feed that names the version to install is only reached over https, unless it sits on the
  // loopback interface, which a development feed does.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    return { kind: 'invalid', message: 'The configured update feed must be reached over https.' };
  }
  const provider = resolveProvider(environment.provider);
  if (!provider) {
    return { kind: 'invalid', message: `The update provider ${environment.provider} is not one the shell knows.` };
  }
  return { kind: 'configured', source: { provider, url: url.toString() } };
}

function resolveProvider(name: string | undefined): UpdateProvider | undefined {
  if (!name) return 'generic';
  const normalized = name.trim().toLowerCase();
  return isUpdateProvider(normalized) ? normalized : undefined;
}

function isUpdateProvider(value: string): value is UpdateProvider {
  return (UPDATE_PROVIDERS as readonly string[]).includes(value);
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** The version the shell runs. A packaged application reports its own; a development checkout
 * reads the application's manifest beside its bundle. */
export function resolveShellVersion(environment: {
  /** Whether the application runs as a packaged one. */
  packaged: boolean;
  /** The version Electron reports for a packaged application. */
  packagedVersion?: string;
  /** The application's own manifest. */
  packageJsonPath?: string;
}): string {
  if (environment.packaged && environment.packagedVersion) return environment.packagedVersion;
  try {
    const manifest = JSON.parse(readFileSync(environment.packageJsonPath ?? '', 'utf8')) as { version?: unknown };
    if (typeof manifest.version === 'string' && manifest.version.trim()) return manifest.version.trim();
  } catch {
    // The manifest is not there: the fallback below answers.
  }
  return environment.packagedVersion ?? '0.0.0';
}

/** Whether a newer version than the one that runs is on offer. */
export function isUpdateAvailable(currentVersion: string, latestVersion: string): boolean {
  return compareVersions(latestVersion, currentVersion) > 0;
}

/** Compares two dotted versions: a negative number means the first one is older. A version with
 * a prerelease suffix is older than the same version without one. */
export function compareVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return comparePrerelease(left, right);
}

function versionParts(version: string): number[] {
  const core = version.trim().split(/[-+]/)[0] ?? '';
  return core.split('.').map(part => {
    const value = Number.parseInt(part, 10);
    return Number.isFinite(value) ? value : 0;
  });
}

function comparePrerelease(left: string, right: string): number {
  const leftSuffix = prereleaseOf(left);
  const rightSuffix = prereleaseOf(right);
  if (leftSuffix === undefined && rightSuffix === undefined) return 0;
  // The release is newer than the prerelease that leads to it.
  if (leftSuffix === undefined) return 1;
  if (rightSuffix === undefined) return -1;
  if (leftSuffix === rightSuffix) return 0;
  return leftSuffix < rightSuffix ? -1 : 1;
}

function prereleaseOf(version: string): string | undefined {
  return /-([0-9A-Za-z.-]+)$/.exec(version.trim())?.[1];
}

/** What a check found out. */
export type UpdateCheckOutcome =
  /** There was no publish source: nothing was asked, nothing was found. */
  | { kind: 'idle' }
  /** The feed offers the version that runs. */
  | { kind: 'current'; version: string }
  /** The feed offers a newer version. */
  | { kind: 'available'; version: string }
  /** The feed could not be read, or could not be used. */
  | { kind: 'failed'; message: string };

/** What the shell does about what a check found out. `none` means it says nothing at all. */
export type UpdateAction =
  | { kind: 'none' }
  | { kind: 'record'; version: string }
  | { kind: 'offer'; version: string }
  | { kind: 'report'; message: string };

/** The decision the shell acts on. */
export function decideUpdateAction(outcome: UpdateCheckOutcome): UpdateAction {
  switch (outcome.kind) {
    case 'idle': return { kind: 'none' };
    case 'current': return { kind: 'record', version: outcome.version };
    case 'available': return { kind: 'offer', version: outcome.version };
    case 'failed': return { kind: 'report', message: outcome.message };
  }
}

/** Asks a publish source which version it offers. The standard updater's own reader takes this
 * place when the signing work brings one. */
export interface UpdateChecker {
  latestVersion(source: UpdatePublishSource): Promise<string>;
}

/** How long the shell waits for the feed to answer. */
export const UPDATE_TIMEOUT_MS = 10_000;

/** Reads the version the feed offers. The feed document is the shell's own minimal shape —
 * `{ "version": "0.2.0" }` — until the publish source brings the standard updater's feed. */
export async function fetchLatestVersion(source: UpdatePublishSource): Promise<string> {
  const response = await fetch(source.url, {
    headers: { Accept: 'application/json' },
    // A feed that never answers must not hold the shell's question open forever.
    signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The update feed answered with ${response.status}.`);
  const document = await response.json() as { version?: unknown };
  const version = typeof document?.version === 'string' ? document.version.trim() : '';
  if (!version) throw new Error('The update feed offers no version.');
  return version;
}

/** How long the shell waits before it asks the feed. */
export const UPDATE_CHECK_DELAY_MS = 30_000;

export interface UpdateCoordinatorOptions {
  /** The environment the publish source is named in. */
  environment: UpdateEnvironment;
  /** The version that runs. */
  currentVersion: string;
  log: ShellLog;
  /** How the feed is asked. */
  checker?: UpdateChecker;
  /** How long the shell waits before it asks. */
  delayMs?: number;
}

/** The shell's own update path. It asks one question, away from the window, and records the
 * answer in the log. */
export interface UpdateCoordinator {
  /** Asks the feed now and records what it found out. */
  check(): Promise<UpdateCheckOutcome>;
  /** Asks the feed later, without holding the shell's startup up. */
  start(): void;
  /** Gives up the scheduled question. */
  stop(): void;
}

export function createUpdateCoordinator(options: UpdateCoordinatorOptions): UpdateCoordinator {
  const checker = options.checker ?? { latestVersion: fetchLatestVersion };
  let timer: ReturnType<typeof setTimeout> | undefined;

  const ask = async (): Promise<UpdateCheckOutcome> => {
    const configuration = resolveUpdatePublishSource(options.environment);
    // No publish source: there is nothing to ask, and nothing to say.
    if (configuration.kind === 'absent') return { kind: 'idle' };
    if (configuration.kind === 'invalid') return { kind: 'failed', message: configuration.message };
    try {
      const version = await checker.latestVersion(configuration.source);
      if (!isUpdateAvailable(options.currentVersion, version)) return { kind: 'current', version };
      return { kind: 'available', version };
    } catch (error) {
      // A feed that cannot be read is a record in the log, never a failure of the shell.
      return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  };

  const check = async (): Promise<UpdateCheckOutcome> => {
    const outcome = await ask();
    const action = decideUpdateAction(outcome);
    switch (action.kind) {
      // Nothing configured, nothing found: the log stays silent.
      case 'none': break;
      case 'record': options.log.write('update.current', { version: action.version }); break;
      case 'offer': options.log.write('update.available', { version: action.version }); break;
      case 'report': options.log.write('update.failed', { message: action.message }); break;
    }
    return outcome;
  };

  return {
    check,
    start() {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void check(); }, options.delayMs ?? UPDATE_CHECK_DELAY_MS);
      // The question must not hold the application open on its own.
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
