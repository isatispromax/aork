import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';

interface UpdateTarget {
  /** On success, admission stays closed until shutdown. */
  prepareForUpdate(): Promise<boolean>;
}

const STOP = 'stop\n';

/** A single bounded request over the SSH installation's private Unix socket.
 * The updater waits for running.lock to be released even after an idle reply. */
export function handleUpdateRequest(socket: Socket, host: UpdateTarget, shutdown: () => void) {
  socket.setTimeout(3000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  let pending = '';
  const truncated = () => socket.end('unsafe\n');
  function receive(chunk: Buffer) {
    pending += chunk.toString('latin1');
    if (pending.length < STOP.length && STOP.startsWith(pending)) return;
    socket.off('data', receive);
    socket.off('end', truncated);
    if (pending !== STOP) { socket.end('unsafe\n'); return; }
    void host.prepareForUpdate().then(idle => {
      if (!idle) { socket.end('active\n'); return; }
      // Never reopen admissions if the SSH client goes away after acceptance.
      socket.end('idle\n');
      shutdown();
    }, () => socket.end('unsafe\n'));
  }
  socket.on('data', receive);
  socket.once('end', truncated);
}

async function clearStaleSocket(path: string) {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (!prior) return;
  if (!prior.isSocket() || prior.uid !== process.getuid?.()) throw new Error('Invalid SSH update socket');
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    const busy = () => { probe.destroy(); reject(new Error('SSH update socket is in use')); };
    probe.once('connect', busy);
    probe.setTimeout(1000, busy);
    probe.once('error', error => (error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? resolve() : reject(error));
  });
  const current = lstatSync(path);
  if (!current.isSocket() || current.ino !== prior.ino || current.dev !== prior.dev) throw new Error('SSH update socket changed');
  unlinkSync(path);
}

/** Only the SSH launcher opts in. A relative path keeps long home directories
 * below the Linux sockaddr_un path limit. No web route or remote port is added. */
export async function listenForSshUpdate(host: UpdateTarget, shutdown: () => void, path = './update.sock') {
  await clearStaleSocket(path);
  const server = createServer({ allowHalfOpen: true }, socket => handleUpdateRequest(socket, host, shutdown));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      try { chmodSync(path, 0o600); resolve(); }
      catch (error) { server.close(); reject(error); }
    });
  });
  return () => server.close();
}
