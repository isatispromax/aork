/** 远程宿主的接入：用户填一次地址、粘贴一次启动链接，外壳就走宿主既有的 Token 交换路由。
 *
 * 授权路径没有第二条：启动 Token → 精确根路径上的交换 → 签名 Cookie。远程宿主与本机宿主走同
 * 一条路，宿主因此不必为桌面端多开一个口子。 */

import { exchangeAccessToken } from './access.js';
import type { SessionCookie } from './access.js';
import { normalizeOrigin } from './hosts.js';

/** 一次远程接入要用的两样东西。 */
export interface RemoteTarget {
  /** 远程宿主的来源地址。 */
  origin: string;
  /** 宿主根路径上的访问链接：启动 Token 在它的查询参数里。 */
  accessUrl: string;
}

/** 把用户填的地址与粘贴的启动链接合成一次接入。
 *
 * 启动链接必须是宿主根路径上的那一条：Token 交换就发生在那个路由上，别处不行。链接的来源必
 * 须与填的地址一致——不然外壳会拿一台机器的链接去开另一台机器。 */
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

/** 换一张签名 Cookie：走宿主既有的交换路由，一次，不重试。
 *
 * 宿主不信任转发头，代理之后所有远程客户端共用一个限流桶：外壳因此绝不自动重试交换。 */
export async function exchangeRemoteAccess(target: RemoteTarget): Promise<SessionCookie> {
  return exchangeAccessToken(target.accessUrl);
}
