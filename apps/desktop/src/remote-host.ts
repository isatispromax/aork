/** Reaching a Remote Host: the user enters an address once and pastes a launch link once, and the
 * shell goes through the Host's own Token exchange route.
 *
 * There is no second authorization path: launch Token → exchange on the exact root path → signed
 * Cookie. A Remote Host and the Local Host take the same road, so the Host opens no second door
 * for the desktop. */

import { exchangeAccessToken } from './access.js';
import type { SessionCookie } from './access.js';
import { normalizeOrigin } from './hosts.js';

/** The two things one remote connection needs. */
export interface RemoteTarget {
  /** The Remote Host's origin address. */
  origin: string;
  /** The access link on the Host's root path: the launch Token is in its query parameters. */
  accessUrl: string;
}

/** Turns the address the user entered and the pasted launch link into one connection.
 *
 * The launch link must be the one on the Host's root path: the Token exchange happens on that
 * route and nowhere else. The link's origin must match the address that was entered — otherwise
 * the shell would open one machine with another machine's link. */
export function resolveRemoteTarget(address: string, launchLink: string): RemoteTarget {
  const text = launchLink.trim();
  if (!text) throw new Error('Please paste the launch link of the remote Host.');
  let link: URL;
  try { link = new URL(text); } catch { throw new Error(`The launch link cannot be read: ${launchLink}`); }
  if (link.protocol !== 'https:' && link.protocol !== 'http:') throw new Error('The launch link must be http or https.');
  if (link.username || link.password) throw new Error('The launch link must not carry a user name or a password.');
  if (link.pathname !== '/') throw new Error('The launch link must be the access link on the root path of the Host.');
  const tokens = link.searchParams.getAll('token');
  if (tokens.length !== 1 || !tokens[0]) throw new Error('The launch link carries no launch token.');
  const origin = normalizeOrigin(link.origin);
  if (address.trim()) {
    const expected = normalizeOrigin(address);
    if (expected !== origin) throw new Error(`The launch link comes from ${origin}, not from ${expected}.`);
  }
  return { origin, accessUrl: `${origin}/?token=${encodeURIComponent(tokens[0])}` };
}

/** Trades in one signed Cookie: through the Host's own exchange route, once, without a retry.
 *
 * The Host does not trust forwarding headers, so behind a proxy every remote client shares one
 * rate-limit bucket: the shell therefore never retries the exchange on its own. */
export async function exchangeRemoteAccess(target: RemoteTarget): Promise<SessionCookie> {
  return exchangeAccessToken(target.accessUrl);
}
