/** 深链接只在外壳这一层解析：服务器从来看不到它。外壳把一条 `aork://` 链接变成目标宿主
 * URL 上的一个片段——工作台已经理解的那几个键。导航因此只改变 URL，不要求服务器解析深链接。
 *
 * 文法：
 *
 *     aork://<target>/<id>[?<key>=<value>…]
 *
 * `<target>` 是工作台 URL 片段里的一个键（工作区、会话、文件、目录、产物），`<id>` 是它的值，
 * 查询参数是同一次导航要带的其余片段键。片段键的顺序固定，链接因此总是解析成同一个片段。 */

/** 外壳响应的协议。 */
export const DEEP_LINK_SCHEME = 'aork';

/** 深链接可以指名的目标：每一个都是工作台 URL 片段里的一个键。 */
export const DEEP_LINK_TARGETS = ['workspace', 'session', 'file', 'directory', 'artifact'] as const;

/** 工作台已经理解的片段键。深链接只认这些；别的键明确失败，不静默忽略。 */
export const DEEP_LINK_FRAGMENT_KEYS = [
  'workspace',
  'session',
  'reply',
  'file',
  'directory',
  'line',
  'artifact',
  'artifactVersion',
] as const;

export type DeepLinkTarget = (typeof DEEP_LINK_TARGETS)[number];
export type DeepLinkFragmentKey = (typeof DEEP_LINK_FRAGMENT_KEYS)[number];

/** 深链接为什么不能兑现。每一种都说得出是什么不对。 */
export type DeepLinkFailure =
  | 'not-a-link'
  | 'unknown-target'
  | 'malformed'
  | 'unknown-key'
  | 'duplicate-key'
  | 'invalid-value';

export type DeepLinkParse =
  | { ok: true; fragment: string }
  | { ok: false; reason: DeepLinkFailure; detail: string };

export type DeepLinkResolution =
  | { ok: true; url: string; fragment: string }
  | { ok: false; reason: DeepLinkFailure; detail: string };

/** 把一条深链接解析成工作台的 URL 片段。 */
export function parseDeepLink(link: string): DeepLinkParse {
  const text = link.trim();
  const prefix = `${DEEP_LINK_SCHEME}://`;
  if (!text.toLowerCase().startsWith(prefix)) {
    return failure('not-a-link', `深链接必须以 ${prefix} 开头。`);
  }
  const rest = text.slice(prefix.length);
  if (rest.includes('#')) {
    return failure('malformed', '深链接不带片段：片段键写在查询参数里，例如 aork://session/8f1c?workspace=ws-1。');
  }
  const mark = rest.indexOf('?');
  const path = mark < 0 ? rest : rest.slice(0, mark);
  const query = mark < 0 ? '' : rest.slice(mark + 1);
  const slash = path.indexOf('/');
  const target = (slash < 0 ? path : path.slice(0, slash)).toLowerCase();
  if (!isTarget(target)) {
    return failure('unknown-target', `深链接的目标不认识：${target || '（空）'}。目标是 ${DEEP_LINK_TARGETS.join('、')}。`);
  }
  const id = decode(slash < 0 ? '' : path.slice(slash + 1));
  if (id === undefined) {
    return failure('malformed', `深链接的目标 ${target} 不是合法的百分号编码。`);
  }
  if (!id) {
    return failure('malformed', `深链接的目标 ${target} 缺少标识。`);
  }
  const keys = new Map<DeepLinkFragmentKey, string>([[target, id]]);
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const equal = pair.indexOf('=');
    const key = decode(equal < 0 ? pair : pair.slice(0, equal));
    const value = decode(equal < 0 ? '' : pair.slice(equal + 1));
    if (key === undefined || value === undefined) {
      return failure('malformed', '深链接的参数不是合法的百分号编码。');
    }
    if (!isFragmentKey(key)) {
      return failure('unknown-key', `工作台不认识片段键：${key}。`);
    }
    if (keys.has(key)) {
      return failure('duplicate-key', `片段键重复：${key}。`);
    }
    if (!value) {
      return failure('invalid-value', `片段键 ${key} 没有值。`);
    }
    if (key === 'line' && !/^[1-9]\d*$/.test(value)) {
      return failure('invalid-value', `片段键 line 需要一个行号：${value}。`);
    }
    keys.set(key, value);
  }
  // The fragment's order is fixed: the same link always resolves to the same fragment.
  const fragment = DEEP_LINK_FRAGMENT_KEYS
    .flatMap(key => {
      const value = keys.get(key);
      return value === undefined ? [] : [`${key}=${encodeURIComponent(value)}`];
    })
    .join('&');
  return { ok: true, fragment };
}

/** 把一条深链接解析成目标宿主上的 URL。目标宿主是参数：外壳当前连接的是哪个 Host，深链接
 * 就落在哪个 Host 上——本机 Host，或者工单 06 之后用户选中的那个。 */
export function resolveDeepLink(link: string, hostUrl: string): DeepLinkResolution {
  const parsed = parseDeepLink(link);
  if (!parsed.ok) return parsed;
  let base: URL;
  try {
    base = new URL(hostUrl);
  } catch {
    return failure('malformed', `目标宿主的地址无效：${hostUrl}。`);
  }
  // The deep link names a place inside the workbench, not a query on the Host's own address.
  base.search = '';
  base.hash = '';
  return { ok: true, url: `${base.origin}${base.pathname}#${parsed.fragment}`, fragment: parsed.fragment };
}

/** 命令行里那条深链接：操作系统用协议唤起应用时，链接就在应用的参数里。 */
export function deepLinkIn(argv: readonly string[]): string | undefined {
  const prefix = `${DEEP_LINK_SCHEME}://`;
  for (const argument of argv) {
    if (typeof argument !== 'string') continue;
    const text = argument.trim();
    if (text.toLowerCase().startsWith(prefix)) return text;
  }
  return undefined;
}

function failure(reason: DeepLinkFailure, detail: string): { ok: false; reason: DeepLinkFailure; detail: string } {
  return { ok: false, reason, detail };
}

function decode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function isTarget(value: string): value is DeepLinkTarget {
  return (DEEP_LINK_TARGETS as readonly string[]).includes(value);
}

function isFragmentKey(value: string): value is DeepLinkFragmentKey {
  return (DEEP_LINK_FRAGMENT_KEYS as readonly string[]).includes(value);
}
