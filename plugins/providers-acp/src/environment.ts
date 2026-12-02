import { access, readdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/** At most this many Node versions of one version manager join the search. */
const versionManagerLimit = 16;

function versionNumbers(name: string): number[] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined;
}

/** One bin directory per installed Node of a version manager, newest release first. */
async function versionManagerDirectories(versionsDirectory: string, suffix: string): Promise<string[]> {
  let names: string[];
  try { names = (await readdir(versionsDirectory, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch { return []; }
  return names
    .sort((left, right) => {
      const a = versionNumbers(left); const b = versionNumbers(right);
      if (a && b) return b[0]! - a[0]! || b[1]! - a[1]! || b[2]! - a[2]! || right.localeCompare(left);
      if (a || b) return a ? -1 : 1;
      return right.localeCompare(left);
    })
    .slice(0, versionManagerLimit)
    .map(name => join(versionsDirectory, name, suffix));
}

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

/** Per-user program directories searched after PATH: where the common package managers and Node
 * version managers of `home` put their programs, then the system package managers. Only existing
 * directories are returned, so a lookup never probes a place nothing was installed to. */
export async function installDirectories(home: string | undefined): Promise<string[]> {
  if (!home || !isAbsolute(home) || home.includes('\0')) return [];
  const candidates = [
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'bin'),
    // pnpm's global bin directory: ~/Library/pnpm on macOS, ~/.local/share/pnpm elsewhere.
    process.platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.npm', 'bin'),
    ...(await versionManagerDirectories(join(home, '.nvm', 'versions', 'node'), join('bin'))),
    ...(await versionManagerDirectories(join(home, '.fnm', 'node-versions'), join('installation', 'bin'))),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const existing: string[] = [];
  for (const candidate of candidates) if (await isDirectory(candidate)) existing.push(candidate);
  return existing;
}

/** A regular file, following symbolic links; false when absent or of another kind. */
export async function isRegularFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

/** A regular file the server account may execute directly. */
export async function isExecutableFile(path: string): Promise<boolean> {
  if (!(await isRegularFile(path))) return false;
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

export type FileTest = (path: string) => Promise<boolean>;

/** The directories a bare command name is looked up in: the PATH entries left to right, then
 * `extraDirectories`. Empty and relative entries are left out: a lookup never depends on the
 * working directory. */
export function searchDirectories(pathEnvironment: string | undefined, extraDirectories: readonly string[]): string[] {
  return [...(pathEnvironment ?? '').split(delimiter), ...extraDirectories].filter(directory => directory && isAbsolute(directory));
}

/** The first acceptable file named `command` in the directories `searchDirectories` yields.
 * The answer is the real path, so a linked bin resolves to its target. */
export async function findOnPath(command: string, pathEnvironment: string | undefined, extraDirectories: readonly string[] = [], accept: FileTest = isRegularFile): Promise<string | undefined> {
  // Only a bare name is looked up; a separator would address a file relative to one entry.
  if (!command || /[\\/\0]/.test(command) || command === '.' || command === '..') return undefined;
  for (const directory of searchDirectories(pathEnvironment, extraDirectories)) {
    const candidate = join(directory, command);
    try { if (await accept(candidate)) return await realpath(candidate); } catch { /* unusable entry */ }
  }
  return undefined;
}

/** Splits a configured command line into argv the way a POSIX shell tokenizes it: single quotes
 * keep everything literal, double quotes keep everything but `\"` and `\\`, and a backslash
 * outside quotes escapes the next character. Nothing is expanded: the result is spawned
 * directly. Rejects NUL, an unterminated quote and a trailing backslash. */
export function splitCommandLine(value: string): string[] {
  if (value.includes('\0')) throw new Error('Command line contains NUL');
  const argv: string[] = [];
  let token = '';
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote === "'") {
      if (character === "'") quote = undefined; else token += character;
    } else if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === '\\' && (value[index + 1] === '"' || value[index + 1] === '\\')) token += value[++index]!;
      else token += character;
    } else if (character === "'" || character === '"') { quote = character; started = true; }
    else if (character === '\\') {
      if (index + 1 >= value.length) throw new Error('Command line ends with an escape');
      token += value[++index]!; started = true;
    } else if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
      if (started) { argv.push(token); token = ''; started = false; }
    } else { token += character; started = true; }
  }
  if (quote !== undefined) throw new Error('Command line has an unterminated quote');
  if (started) argv.push(token);
  return argv;
}
