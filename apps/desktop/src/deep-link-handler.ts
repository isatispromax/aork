/** What the shell does with a deep link: once it receives an `aork://` link, it turns it into a
 * navigation on the target Host's URL.
 *
 * This layer does three things and no more: wait for the shell to be ready, parse the link and
 * bring the window to the target URL. A link that cannot be parsed or opened fails explicitly —
 * the log keeps the record and the interface tells the user — it never fails silently. */

import { resolveDeepLink } from './deep-link.js';
import type { DeepLinkFailure } from './deep-link.js';
import type { ShellLog } from './log.js';

/** Where a deep link comes from. */
export type DeepLinkSource = 'launch' | 'open-url' | 'second-instance';

/** Why a deep link cannot be honoured. A link that cannot be parsed is at fault itself; one that
 * cannot be waited for is missing the shell, the window or the Host. */
export type DeepLinkFailureReason =
  | DeepLinkFailure
  | 'no-host'
  | 'no-window'
  | 'host-unreachable';

export interface DeepLinkFailureReport {
  reason: DeepLinkFailureReason;
  detail: string;
  link: string;
  source: DeepLinkSource;
}

/** Where a deep link navigates: the shell's workbench window. */
export interface DeepLinkWindow {
  isDestroyed(): boolean;
  show(): void;
  focus(): void;
  /** Brings the window to the target address. */
  navigate(url: string): Promise<void>;
}

export interface DeepLinkHandlerOptions {
  log: ShellLog;
  /** The target Host: the Host the shell is connected to. The deep link lands on it, and the
   * server is never asked to parse a deep link. */
  hostUrl: () => string | undefined;
  /** The target window: it exists only once the shell has opened the workbench. */
  window: () => DeepLinkWindow | undefined;
  /** Tells the user when a deep link cannot be honoured. */
  onFailure: (report: DeepLinkFailureReport) => void;
}

export interface DeepLinkHandler {
  /** Handles one deep link. While the shell is not ready it waits, and is honoured once the
   * shell is. */
  handle(link: string, source: DeepLinkSource): Promise<void>;
  /** The shell is ready: the deep link that waited for it is honoured now. */
  ready(): Promise<void>;
}

export function createDeepLinkHandler(options: DeepLinkHandlerOptions): DeepLinkHandler {
  const waiting: Array<{ link: string; source: DeepLinkSource }> = [];
  let ready = false;

  const fail = (reason: DeepLinkFailureReason, detail: string, link: string, source: DeepLinkSource) => {
    options.log.write('deeplink.failed', { reason, detail, link, source });
    options.onFailure({ reason, detail, link, source });
  };

  const apply = async (link: string, source: DeepLinkSource) => {
    const hostUrl = options.hostUrl();
    if (!hostUrl) {
      fail('no-host', '外壳还没有连上宿主，深链接无处可去。', link, source);
      return;
    }
    const resolved = resolveDeepLink(link, hostUrl);
    if (!resolved.ok) {
      fail(resolved.reason, resolved.detail, link, source);
      return;
    }
    const window = options.window();
    if (!window) {
      fail('no-window', '外壳还没有打开窗口，深链接无处可去。', link, source);
      return;
    }
    // The link brings the workbench to the front: it is a place the user asked to see.
    window.show();
    window.focus();
    try {
      await window.navigate(resolved.url);
      options.log.write('deeplink.handled', { source, url: resolved.url, fragment: resolved.fragment });
    } catch (error) {
      fail('host-unreachable', `目标宿主打不开：${resolved.url}（${message(error)}）`, link, source);
    }
  };

  return {
    async handle(link: string, source: DeepLinkSource) {
      if (!ready) {
        options.log.write('deeplink.queued', { source, link });
        waiting.push({ link, source });
        return;
      }
      await apply(link, source);
    },
    async ready() {
      if (ready) return;
      ready = true;
      const queued = waiting.splice(0);
      for (const entry of queued) await apply(entry.link, entry.source);
    },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
