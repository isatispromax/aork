/** 工作台窗口作为深链接需要的那一小块能力：把窗口带到目标地址。
 *
 * 这里有两件 Electron 的事：同一份文档只改它的片段（`loadURL` 拒绝只差片段的地址），以及
 * 目标宿主必须答话（打不开的宿主是明确的失败，不是一扇开着的空窗）。 */

import { once } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';
import type { DeepLinkWindow } from './deep-link-handler.js';

/** 外壳等目标宿主答话的时限。 */
export const HOST_PROBE_TIMEOUT_MS = 5_000;

export function workbenchWindow(window: BrowserWindow): DeepLinkWindow {
  return {
    isDestroyed: () => window.isDestroyed(),
    show: () => window.show(),
    focus: () => window.focus(),
    async navigate(url: string) {
      const target = new URL(url);
      // The target Host has to answer: an unreachable Host is a clear failure, not a blank window.
      const response = await fetch(`${target.origin}${target.pathname}`, {
        method: 'GET',
        signal: AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS),
      });
      await response.body?.cancel();
      const contents = window.webContents;
      if (contents.isLoading()) await settled(contents);
      const current = address(contents.getURL());
      if (current && current.origin === target.origin && current.pathname === target.pathname) {
        // Electron refuses an address that differs only in the fragment; the workbench reads the
        // fragment itself, so the shell changes the fragment of the document it already shows.
        await contents.executeJavaScript(`location.hash = ${JSON.stringify(target.hash)}`);
        return;
      }
      await window.loadURL(url);
    },
  };
}

/** The window finished loading, or failed to: either way it is not loading any more. */
function settled(contents: WebContents): Promise<void> {
  return Promise.race([
    once(contents, 'did-finish-load').then(() => {}),
    once(contents, 'did-fail-load').then(() => {}),
  ]);
}

function address(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
