/** The Host's explicit shutdown channel.
 *
 * A maintainer asks a running Host to stop by writing one line to its standard input;
 * the Host then closes exactly as it does for SIGINT and SIGTERM. External signals do
 * not reach the close handler on every platform, and a Workspace Claim may only be
 * released once the related execution has actually stopped — a hard kill would leave
 * the Claim blocked. The channel is always available: a parent process writes the
 * request line and waits for the Host to exit.
 *
 * The channel carries the opposite news as well. A parent that starts a Host keeps the
 * writing end of the channel open; when that parent dies the kernel closes it and the
 * Host reads the end of its standard input. A Host that outlived its parent would keep
 * the data directory lock — and every Workspace Claim behind it — so the end of the
 * channel closes the Host through the very same flow: one close, one exit code, one
 * stopping semantic.
 */

import { fstatSync } from 'node:fs';

/** The line a parent process writes to ask a running Host to stop. */
export const SHUTDOWN_REQUEST = 'shutdown';

/** The running Host the channel closes; the same handle the signal handlers close. */
export interface ShutdownTarget { close(): Promise<void> }

/** Whether the standard input is a channel a parent process holds open.
 *
 * A parent gives its Host a pipe — on Unix a socket pair — and keeps the writing end:
 * only the death of that parent closes the channel. A terminal belongs to the user: the
 * end of it is the user pressing Ctrl-D, not a dead parent, and the terminal's own
 * hangup is what tells the Host the terminal is gone. A regular file or a character
 * device such as /dev/null reaches its end on its own terms and has no parent behind
 * it, so a Host started that way keeps serving.
 */
function isParentChannel(stdin: { isTTY?: boolean; fd: number }): boolean {
  if (stdin.isTTY) return false;
  try {
    const stats = fstatSync(stdin.fd);
    return stats.isFIFO() || stats.isSocket();
  } catch {
    return false;
  }
}

/** Installs the external signals and the standard input channel on a running Host. */
export function installShutdownChannel(host: ShutdownTarget) {
  const stdin = process.stdin;
  let requested = false;
  /** Releases the channel so a closing Host is never held open by its own reader. */
  function release() { try { stdin.pause(); stdin.destroy(); } catch { /* the channel is already closed */ } }
  const request = () => {
    if (requested) return;
    requested = true;
    console.log(JSON.stringify({ event: 'host.stopping' }));
    void host.close().then(() => { process.exitCode = 0; release(); }).catch(error => { console.error(error.message); process.exitCode = 1; release(); });
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => request());
  let pending = '';
  stdin.setEncoding('utf8');
  stdin.on('data', chunk => {
    pending += chunk;
    let index = pending.indexOf('\n');
    while (index >= 0) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (line.trim() === SHUTDOWN_REQUEST) request();
      index = pending.indexOf('\n');
    }
    // A line that never ends must not grow the buffer without bound.
    if (pending.length > 65_536) pending = '';
  });
  // The channel ended. A request that ended without a trailing newline is still a request.
  stdin.on('end', () => {
    const asked = pending.trim() === SHUTDOWN_REQUEST;
    pending = '';
    if (asked) { request(); return; }
    // The channel ended without a request: the parent that held it is gone, and a Host
    // that outlives its parent would keep the data directory lock.
    if (isParentChannel(stdin)) request();
  });
  // A closed or unreadable channel is not a shutdown reason; the Host keeps serving.
  stdin.on('error', () => {});
  // The parent may be gone, and the end of its log channel with it: a broken log must not
  // keep the Host from closing.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  // The channel alone must not keep the Host alive.
  if (typeof stdin.unref === 'function') stdin.unref();
  return request;
}
