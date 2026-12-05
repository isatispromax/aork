/** What the switcher page says to the shell.
 *
 * The page is the shell's own page: it turns the user's choice into a navigation, which the shell
 * catches in the main process. There is no preload bridge here and no IPC contract — the
 * workbench side knows nothing about it, and the shell does not touch the workbench's interface. */

import { fileURLToPath } from 'node:url';

/** What the switcher can ask the shell to do. */
export type SwitcherCommand =
  | { action: 'switch'; origin: string }
  | { action: 'connect'; address: string; link: string }
  | { action: 'signout'; origin: string }
  | { action: 'forget'; origin: string };

/** Which command a navigation of the page says. A navigation that is not the switcher's own is
 * not a command. */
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
