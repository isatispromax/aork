/** 外壳手里每个宿主的会话。
 *
 * 会话 Cookie 存在浏览器那样的 Cookie 罐子里，按来源地址各管各的：凭证加密是操作系统的
 * 事情，外壳只按常规做法保存与丢弃。退出登录走宿主既有的撤销语义——宿主先撤销，外壳再丢掉
 * 自己的那一份。 */

import { createHash, randomUUID } from 'node:crypto';

/** Cookie 罐子：外壳读写会话 Cookie 用得到的那一小块。 */
export interface CookieJar {
  /** 某个来源地址上的 Cookie。 */
  get(details: { url: string }): Promise<Array<{ name: string; value: string }>>;
  /** 丢掉一个 Cookie。 */
  remove(url: string, name: string): Promise<void>;
}

/** 外壳手里某个宿主的会话。 */
export interface HostSession {
  name: string;
  value: string;
}

/** 某个宿主会话 Cookie 的名字：名字里带着宿主自己地址的摘要。
 *
 * 明文回环的开发宿主与走系统信任链的宿主各发一种；两种都算。Cookie 本身不记端口，所以两个
 * 住在同一台机器上的宿主会共用一个 Cookie 罐子——名字里的摘要才是区分它们的依据。 */
export function hostSessionCookieNames(origin: string): string[] {
  const digest = createHash('sha256').update(origin).digest('base64url');
  return [`aork_dev_session-${digest}`, `__Host-aork_session-${digest}`];
}

/** 外壳手里某个宿主的会话。罐子里没有就是没有会话。 */
export async function findHostSession(jar: CookieJar, origin: string): Promise<HostSession | undefined> {
  const names = hostSessionCookieNames(origin);
  const cookies = await jar.get({ url: origin });
  const found = cookies.find(cookie => names.includes(cookie.name));
  return found ? { name: found.name, value: found.value } : undefined;
}

/** 退出登录：宿主先撤销会话，外壳再丢掉罐子里的 Cookie。
 *
 * 撤销走宿主既有的命令与来源规则。宿主已经不认识这个会话时，访问本来就被拒绝，外壳只需要把
 * 自己的那一份丢掉。网络上的失败不算撤销成功：服务端的会话还在，外壳就把 Cookie 留着，好让
 * 用户再试一次。 */
export async function revokeHostSession(options: {
  origin: string;
  session: HostSession;
  jar: CookieJar;
}): Promise<void> {
  const cookie = `${options.session.name}=${options.session.value}`;
  const bootstrap = await fetch(new URL('/api/bootstrap', options.origin).toString(), {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!bootstrap.ok) throw new Error(`The Host answered its bootstrap with ${bootstrap.status}.`);
  const body = await bootstrap.json() as { access?: { state?: unknown; csrfToken?: unknown }; pluginGraphHash?: unknown };
  const state = typeof body.access?.state === 'string' ? body.access.state : 'unavailable';
  const csrfToken = typeof body.access?.csrfToken === 'string' ? body.access.csrfToken : undefined;
  const graph = typeof body.pluginGraphHash === 'string' ? body.pluginGraphHash : undefined;
  if (state === 'authenticated' && csrfToken && graph) {
    const response = await fetch(new URL('/api/commands/auth.logout', options.origin).toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // 宿主对写操作要求来源精确匹配：外壳按自己的地址说，不冒充别处。
        Origin: options.origin,
        Cookie: cookie,
        'X-Aork-CSRF': csrfToken,
      },
      body: JSON.stringify({ apiVersion: 1, commandId: randomUUID(), pluginGraphHash: graph, payload: {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 401 说宿主已经不认识这个会话：访问已经被拒绝，撤销也已经生效。
    if (!response.ok && response.status !== 401) throw new Error(`The Host refused the sign out with ${response.status}.`);
    await response.body?.cancel();
  }
  await options.jar.remove(options.origin, options.session.name);
}

/** 外壳等宿主回答的时限。 */
const REQUEST_TIMEOUT_MS = 10_000;
