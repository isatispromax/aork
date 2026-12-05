/** Where the shell finds a Session: the Host's own public view of it. The shell never guesses a
 * Workspace and never reads a business table — it asks the Host the same question the workbench
 * asks. */

/** Where the shell reads from. */
export interface SessionSource {
  /** The Host's address. */
  origin: string;
  /** The session cookie the Host issued to the shell. */
  cookie: string;
}

/** One Session, as the Host knows it. */
export interface SessionAddress {
  /** The Session itself. */
  sessionId: string;
  /** The Workspace the Session belongs to. The workbench reads it out of the address. */
  workspaceId?: string;
  /** The Session's name, as the Host has it. */
  name?: string;
}

/** How long the shell waits for the Host's answer. */
const SESSION_LOOKUP_TIMEOUT_MS = 10_000;

/** The Host's own view of one Session: the Workspace it belongs to and the name it has. A
 * Session the Host no longer lists is not an error: the shell simply has no address for it. */
export async function findSession(source: SessionSource, sessionId: string): Promise<SessionAddress | undefined> {
  const response = await fetch(new URL('/api/queries/sessions.overview', source.origin).toString(), {
    headers: { Cookie: source.cookie },
    signal: AbortSignal.timeout(SESSION_LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The Host answered the session overview with ${response.status}.`);
  const session = readSession(await response.json(), sessionId);
  if (!session) return undefined;
  return {
    sessionId,
    ...(typeof session.workspaceId === 'string' ? { workspaceId: session.workspaceId } : {}),
    ...(typeof session.name === 'string' && session.name.length > 0 ? { name: session.name } : {}),
  };
}

/** The workbench address of one Session: the Workspace it belongs to and the Session itself.
 * The workbench compares the Session's own Workspace with the one in the address, so a Session
 * without its Workspace is not shown as the Session it is. */
export function sessionAddress(origin: string, address: SessionAddress): string {
  const values = new URLSearchParams();
  if (address.workspaceId) values.set('workspace', address.workspaceId);
  values.set('session', address.sessionId);
  return `${origin.replace(/\/+$/, '')}/#${values.toString()}`;
}

/** The Session the Host's overview lists under this identity. */
function readSession(overview: unknown, sessionId: string): { workspaceId?: unknown; name?: unknown } | undefined {
  const sessions = (overview as { sessions?: unknown } | undefined)?.sessions;
  if (!Array.isArray(sessions)) return undefined;
  for (const entry of sessions) {
    const session = (entry as { session?: { id?: unknown; workspaceId?: unknown; name?: unknown } } | undefined)?.session;
    if (session?.id !== sessionId) continue;
    return { workspaceId: session.workspaceId, name: session.name };
  }
  return undefined;
}
