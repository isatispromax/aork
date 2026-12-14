/** The little a workbench window needs to serve a deep link: bringing the window to the target
 * address.
 *
 * Two things belong to Electron here: a document only has its fragment changed (`loadURL` refuses
 * an address that differs only in the fragment), and the target Host has to answer — a Host that
 * cannot be opened is an explicit failure, not an open empty window. */

import { once } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';
import type { DeepLinkWindow } from './deep-link-handler.js';
import { fetchHost } from './host-source.js';

/** How long the shell waits for the target Host to answer. */
export const HOST_PROBE_TIMEOUT_MS = 5_000;

export function workbenchWindow(window: BrowserWindow, certificate?: string): DeepLinkWindow {
  return {
    isDestroyed: () => window.isDestroyed(),
    show: () => window.show(),
    focus: () => window.focus(),
    async navigate(url: string) {
      const target = new URL(url);
      // The target Host has to answer: an unreachable Host is a clear failure, not a blank window.
      const response = await fetchHost({ origin: target.origin, certificate }, target.pathname, {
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
