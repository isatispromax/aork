// A shared file lock for scripts that assemble the same output from several processes: a `pnpm dev`
// loop, a test run and a manual build can all fire at once, and one builder's `rm` must not delete
// another's half-written output. The lock inode stays in place so the OS, rather than a PID file,
// releases ownership on exit and waiters never compete to replace it.
import { flockSync } from 'fs-ext';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Runs `run(lockFd)` while holding an exclusive non-blocking flock on `lockPath`, retrying until
 * `timeoutMs` has passed. `failureMessage` is thrown once the deadline passes; `waitingMessage` is
 * printed once when a contender is first seen.
 */
export async function withFileLock(lockPath, { failureMessage, waitingMessage, timeoutMs = 120_000 }, run) {
  await mkdir(dirname(lockPath), { recursive: true });
  const lock = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const deadline = Date.now() + timeoutMs;
    let waiting = false;
    for (;;) {
      try { flockSync(lock.fd, 'exnb'); break; }
      catch (error) {
        if (!['EAGAIN', 'EWOULDBLOCK'].includes(error?.code)) throw error;
        if (Date.now() >= deadline) throw new Error(failureMessage);
        if (!waiting && waitingMessage) console.log(waitingMessage);
        waiting = true;
        await delay(150);
      }
    }
    return await run(lock.fd);
  } finally { await lock.close(); }
}
