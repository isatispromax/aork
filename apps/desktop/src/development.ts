import { fstatSync } from 'node:fs';
import { createInterface } from 'node:readline';

/** The dev supervisor keeps a pipe open while it owns the shell. A parent exit and
 * an explicit shutdown both go through the normal Desktop quit flow. */
export function listenForDevelopmentShutdown(quit: () => void): void {
  let requested = false;
  const request = () => {
    if (requested) return;
    requested = true;
    quit();
  };
  process.on('SIGINT', request);
  process.on('SIGTERM', request);

  const input = process.stdin;
  try {
    const stats = fstatSync(input.fd);
    if (!stats.isFIFO() && !stats.isSocket()) return;
  } catch {
    return;
  }
  const commands = createInterface({ input, crlfDelay: Infinity });
  commands.on('line', line => { if (line.trim() === 'shutdown') request(); });
  commands.once('close', request);
  commands.once('error', request);
}
