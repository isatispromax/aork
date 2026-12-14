/** The session the shell holds for each Host.
 *
 * The session cookies live in a cookie jar like a browser's, and each origin keeps its own:
 * encrypting the credentials is the operating system's business, and the shell stores and drops
 * them the usual way. A sign out follows the Host's own revocation semantics — the Host revokes
 * first, and then the shell drops its own copy. */

import { randomUUID } from 'node:crypto';
import { fetchHost, hostSessionCookieNames } from './host-source.js';
import type { HostAddress } from './host-source.js';

export { hostSessionCookieNames };

/** The cookie jar: the part of it the shell needs to read and write session cookies. */
export interface CookieJar {
  /** The cookies on one origin address. */
  get(details: { url: string }): Promise<Array<{ name: string; value: string }>>;
  /** Drops one cookie. */
  remove(url: string, name: string): Promise<void>;
}

/** A Host's session as the shell holds it. */
export interface HostSession {
  name: string;
  value: string;
}

/** A Host's session as the shell holds it. Not in the jar means no session. */
export async function findHostSession(jar: CookieJar, origin: string): Promise<HostSession | undefined> {
  const names = hostSessionCookieNames(origin);
  const cookies = await jar.get({ url: origin });
  const found = cookies.find(cookie => names.includes(cookie.name));
  return found ? { name: found.name, value: found.value } : undefined;
}

/** A sign out: the Host revokes the session first, and then the shell drops the cookie from the
 * jar.
 *
 * The revocation goes through the Host's own command and its own origin rules. When the Host does
 * not know the session any more, the access is refused already and the shell only has to drop its
 * own copy. A failure on the network is not a successful revocation: the session on the server is
 * still there, so the shell keeps the cookie and lets the user try again. */
export async function revokeHostSession(options: HostAddress & {
  session: HostSession;
  jar: CookieJar;
}): Promise<void> {
  const cookie = `${options.session.name}=${options.session.value}`;
  const bootstrap = await fetchHost(options, '/api/bootstrap', {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!bootstrap.ok) throw new Error(`The Host answered its bootstrap with ${bootstrap.status}.`);
  const body = await bootstrap.json() as { access?: { state?: unknown; csrfToken?: unknown }; pluginGraphHash?: unknown };
  const state = typeof body.access?.state === 'string' ? body.access.state : 'unavailable';
  const csrfToken = typeof body.access?.csrfToken === 'string' ? body.access.csrfToken : undefined;
  const graph = typeof body.pluginGraphHash === 'string' ? body.pluginGraphHash : undefined;
  if (state === 'authenticated' && csrfToken && graph) {
    const response = await fetchHost(options, '/api/commands/auth.logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // The Host requires an exact origin match for a write: the shell speaks with its own
        // address and does not pretend to be somewhere else.
        Origin: options.origin,
        Cookie: cookie,
        'X-Aork-CSRF': csrfToken,
      },
      body: JSON.stringify({ apiVersion: 1, commandId: randomUUID(), pluginGraphHash: graph, payload: {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // A 401 says the Host does not know the session any more: the access is refused already and
    // the revocation has taken effect.
    if (!response.ok && response.status !== 401) throw new Error(`The Host refused the sign out with ${response.status}.`);
    await response.body?.cancel();
  }
  await options.jar.remove(options.origin, options.session.name);
}

/** How long the shell waits for the Host to answer. */
const REQUEST_TIMEOUT_MS = 10_000;
