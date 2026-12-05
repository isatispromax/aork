/** The shell reuses the Host's own authorization path: the launch token in the access link is
 * exchanged for the signed session cookie the Host issues, and nothing else. */

export type SameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

export interface SessionCookie {
  name: string;
  value: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: SameSite;
  /** When the cookie expires, in milliseconds since the epoch. */
  expiresAt?: number;
}

/** The part of the Electron session's cookie jar the shell writes into. */
export interface SessionCookieStore {
  set(details: {
    url: string;
    name: string;
    value: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite: SameSite;
    expirationDate?: number;
  }): Promise<void>;
}

/** The Host's access link turns its launch token into a signed session cookie. The request comes
 * from the main process, so it carries no Origin and no cross-site marker: the Host accepts it. */
export async function exchangeAccessToken(accessUrl: string): Promise<SessionCookie> {
  const response = await fetch(accessUrl, { redirect: 'manual' });
  const header = response.headers.getSetCookie()[0];
  if (!header) throw new Error(`The Host access link returned no session cookie (status ${response.status}).`);
  return parseSessionCookie(header);
}

/** The cookie the Host issued, with the attributes it issued it under. */
export function parseSessionCookie(header: string): SessionCookie {
  const [pair, ...attributes] = header.split(';').map(part => part.trim());
  const separator = pair?.indexOf('=') ?? -1;
  if (!pair || separator < 1) throw new Error('The Host issued a malformed session cookie.');
  const name = pair.slice(0, separator);
  const value = pair.slice(separator + 1);
  let path = '/';
  let httpOnly = false;
  let secure = false;
  let sameSite: SameSite = 'unspecified';
  let expiresAt: number | undefined;
  for (const attribute of attributes) {
    const [key, raw] = splitAttribute(attribute);
    switch (key.toLowerCase()) {
      case 'path': path = raw || '/'; break;
      case 'httponly': httpOnly = true; break;
      case 'secure': secure = true; break;
      case 'samesite': sameSite = sameSiteOf(raw); break;
      case 'max-age': {
        const seconds = Number(raw);
        if (Number.isFinite(seconds)) expiresAt = Date.now() + seconds * 1000;
        break;
      }
      default: break;
    }
  }
  return { name, value, path, httpOnly, secure, sameSite, ...(expiresAt !== undefined ? { expiresAt } : {}) };
}

/** The session cookie enters the Electron session for the Host's origin, with the attributes the
 * Host issued it under: the window and the shell then share the Host's own session. */
export async function storeSessionCookie(store: SessionCookieStore, cookie: SessionCookie, origin: string): Promise<void> {
  await store.set({
    url: origin,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    ...(cookie.expiresAt !== undefined ? { expirationDate: Math.floor(cookie.expiresAt / 1000) } : {}),
  });
}

function splitAttribute(attribute: string): [string, string | undefined] {
  const separator = attribute.indexOf('=');
  if (separator < 0) return [attribute, undefined];
  return [attribute.slice(0, separator), attribute.slice(separator + 1)];
}

function sameSiteOf(value: string | undefined): SameSite {
  const normalized = value?.toLowerCase();
  if (normalized === 'none') return 'no_restriction';
  if (normalized === 'lax') return 'lax';
  if (normalized === 'strict') return 'strict';
  return 'unspecified';
}
