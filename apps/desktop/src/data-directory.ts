import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface DataDirectoryEnvironment {
  /** The user's home directory. */
  home?: string;
  /** A directory the caller names explicitly; a test uses a temporary one. */
  override?: string;
}

/** The Local Host's own data directory. It is separate from the directory the command line
 * maintains, so the Desktop Shell and a maintenance command never reject each other. */
export function resolveLocalHostDataDirectory(environment: DataDirectoryEnvironment = {}): string {
  if (environment.override) return resolve(environment.override);
  return join(environment.home ?? homedir(), '.aork', 'desktop');
}
