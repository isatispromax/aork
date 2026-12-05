/** The Host's public projection of its Sessions.
 *
 * Two readers ask the Host for it: the shell's own Session lookup, and the Run state the tray
 * menu shows. It is one document and one route, so it is fetched here once — the readers keep
 * their own timings and their own reading of it. */

import type { HostSource } from './host-source.js';

/** How long the shell waits for the Host's answer. */
export const SESSION_OVERVIEW_TIMEOUT_MS = 10_000;

/** The Host's own view of its Sessions, as the document it answers with. */
export async function fetchSessionOverview(source: HostSource): Promise<unknown> {
  const response = await fetch(new URL('/api/queries/sessions.overview', source.origin).toString(), {
    headers: { Cookie: source.cookie },
    // A Host that stops answering must not hold the shell's question open forever.
    signal: AbortSignal.timeout(SESSION_OVERVIEW_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The Host answered the session overview with ${response.status}.`);
  return response.json();
}
