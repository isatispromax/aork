/** 深链接的处理：外壳收到一条 `aork://` 链接后，把它变成目标宿主 URL 上的导航。
 *
 * 这一层只做三件事：等外壳就绪、解析链接、把窗口带到目标 URL。解析不了或者打不开的链接
 * 明确失败——日志留下记录，界面告诉用户——不静默无反应。 */

import { resolveDeepLink } from './deep-link.js';
import type { DeepLinkFailure } from './deep-link.js';
import type { ShellLog } from './log.js';

/** 深链接从哪里来。 */
export type DeepLinkSource = 'launch' | 'open-url' | 'second-instance';

/** 深链接为什么不能兑现。解析不了的是链接本身，等不到的是外壳、窗口或者宿主。 */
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

/** 深链接导航去的地方：外壳的工作台窗口。 */
export interface DeepLinkWindow {
  isDestroyed(): boolean;
  show(): void;
  focus(): void;
  /** 把窗口带到目标地址。 */
  navigate(url: string): Promise<void>;
}

export interface DeepLinkHandlerOptions {
  log: ShellLog;
  /** 目标宿主：外壳当前连接的 Host。深链接落在它上面，不要求服务器解析深链接。 */
  hostUrl: () => string | undefined;
  /** 目标窗口：外壳打开工作台之后才有。 */
  window: () => DeepLinkWindow | undefined;
  /** 深链接不能兑现时告诉用户。 */
  onFailure: (report: DeepLinkFailureReport) => void;
}

export interface DeepLinkHandler {
  /** 处理一条深链接。外壳还没就绪时它先等着，就绪之后再兑现。 */
  handle(link: string, source: DeepLinkSource): Promise<void>;
  /** 外壳就绪了：等着的那条深链接现在兑现。 */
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
