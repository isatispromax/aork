/** 切换器页面与外壳之间的话。
 *
 * 页面是外壳自己的页面：它把用户的选择变成一次导航，外壳在主进程里接住这次导航。这里没有
 * preload 桥，也没有 IPC 契约——工作台那一侧什么都不知道，外壳也不碰工作台的界面。 */

import { fileURLToPath } from 'node:url';

/** 切换器能请外壳做的事。 */
export type SwitcherCommand =
  | { action: 'switch'; origin: string }
  | { action: 'connect'; address: string; link: string }
  | { action: 'signout'; origin: string }
  | { action: 'forget'; origin: string };

/** 页面的一次导航说的是哪条命令。不是切换器自己的导航就不是命令。 */
export function parseSwitcherCommand(url: string, pagePath: string): SwitcherCommand | undefined {
  let target: URL;
  try { target = new URL(url); } catch { return undefined; }
  if (target.protocol !== 'file:') return undefined;
  let path: string;
  try { path = fileURLToPath(new URL(target.pathname, 'file:///')); } catch { return undefined; }
  if (path !== pagePath) return undefined;
  const action = target.searchParams.get('action');
  const origin = target.searchParams.get('origin') ?? '';
  if (action === 'switch' || action === 'signout' || action === 'forget') {
    return origin ? { action, origin } : undefined;
  }
  if (action === 'connect') {
    const address = target.searchParams.get('address') ?? '';
    const link = target.searchParams.get('link') ?? '';
    return address || link ? { action: 'connect', address, link } : undefined;
  }
  return undefined;
}
