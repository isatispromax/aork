import { app } from 'electron';
import type { ShellLog } from './log.js';

export interface SingleInstanceOptions {
  log: ShellLog;
  /** What the copy that holds the lock does when another copy of the application starts. */
  focus: () => void;
}

/** The application-level single-instance lock. A second copy of the application does not start
 * a Host: it hands its request to the copy that holds the lock, which brings its window
 * forward, and the second copy leaves. */
export function claimSingleInstance(options: SingleInstanceOptions): boolean {
  const claimed = app.requestSingleInstanceLock();
  options.log.write('shell.singleInstance', { claimed });
  if (!claimed) return false;
  app.on('second-instance', (_event, argv) => {
    options.log.write('shell.secondInstance', { arguments: argv.length });
    options.focus();
  });
  return true;
}
