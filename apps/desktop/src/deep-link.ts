/** A deep link is parsed only at the shell's own layer: the server never sees it. The shell turns
 * an `aork://` link into a fragment on the target Host's URL — the keys the workbench already
 * understands. The navigation therefore only changes the URL; the server never has to parse a deep
 * link.
 *
 * The grammar:
 *
 *     aork://<target>/<id>[?<key>=<value>…]
 *
 * `<target>` is one key of the workbench's URL fragment (workspace, session, file, directory,
 * artifact) and `<id>` is its value; the query parameters carry the remaining fragment keys of the
 * same navigation. The order of the fragment keys is fixed, so a link always resolves to the same
 * fragment.
 *
 * The provider-import target is the one navigation that carries a payload instead of naming a
 * place: `<id>` is the whole import query of the link (the parameter shape shared with the
 * cc-switch provider links — `resource=provider&app=claude&name=…`), percent-encoded as the id.
 * The fragment lands on the agent-proxy settings section, where the import confirm dialog reads
 * the `provider` key out of the URL fragment itself; no server contract, no cross-plugin event
 * channel. Build these links with `providerDeepLinkImport`. */

/** The protocol the shell answers to. */
export const DEEP_LINK_SCHEME = 'aork';

/** The targets a deep link may name: each of them is a key of the workbench's URL fragment. */
export const DEEP_LINK_TARGETS = ['workspace', 'session', 'file', 'directory', 'artifact', 'provider'] as const;

/** The workbench settings section the provider-import fragment lands on: the agent-proxy plugin's
 * settings extension, in the workbench's qualified `plugin:extension` form. */
export const PROVIDER_DEEP_LINK_SECTION = 'agent-proxy:agent-proxy';

/** The fragment keys the workbench already understands. A deep link knows only these; any other
 * key fails explicitly instead of being ignored in silence. */
export const DEEP_LINK_FRAGMENT_KEYS = [
  'workspace',
  'session',
  'reply',
  'file',
  'directory',
  'line',
  'artifact',
  'artifactVersion',
  'provider',
  'settings',
] as const;

export type DeepLinkTarget = (typeof DEEP_LINK_TARGETS)[number];
export type DeepLinkFragmentKey = (typeof DEEP_LINK_FRAGMENT_KEYS)[number];

/** Why a deep link cannot be honoured. Each of them says what is wrong with it. */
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

/** Parses a deep link into the workbench's URL fragment. */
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
  // The provider-import link keeps its whole payload in the id (one opaque, percent-encoded
  // value). A query on such a link has no meaning — the payload's own parameters must never be
  // mistaken for fragment keys, so it fails explicitly instead of being guessed at.
  if (target === 'provider') {
    if (query) {
      return failure('malformed', '供应商导入链接不带查询参数：导入参数整体写在目标标识里（见 providerDeepLinkImport）。');
    }
    if (!payloadLooksLikeQuery(id)) {
      return failure('malformed', '供应商导入链接的目标标识是一段导入参数（如 resource=provider&app=claude&…），需先整体百分号编码。');
    }
    // The import dialog lives in the agent-proxy settings section: the link opens it.
    keys.set('settings', PROVIDER_DEEP_LINK_SECTION);
  }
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

/** Parses a deep link into a URL on the target Host. The target Host is a parameter: whichever
 * Host the shell is connected to is the one the deep link lands on — the Local Host, or the
 * Remote Host the user picked. */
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

/** The deep link in the command line: when the operating system wakes the application through
 * the protocol, the link is among the application's own arguments. */
export function deepLinkIn(argv: readonly string[]): string | undefined {
  const prefix = `${DEEP_LINK_SCHEME}://`;
  for (const argument of argv) {
    if (typeof argument !== 'string') continue;
    const text = argument.trim();
    if (text.toLowerCase().startsWith(prefix)) return text;
  }
  return undefined;
}

/** Builds a provider-import deep link. `parameters` carries the import query exactly as it is
 * shared (the cc-switch provider-link parameter shape: `resource`, `app`, `name`, `endpoint`,
 * `apiKey`, `model`, `homepage`, `notes`, `icon`, `iconUrl`, `enabled`, `apiFormat`, `config`,
 * `configFormat`); the whole query is percent-encoded into the target id. */
export function providerDeepLinkImport(parameters: Readonly<Record<string, string>>): string {
  const payload = Object.entries(parameters)
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return `${DEEP_LINK_SCHEME}://provider/${encodeURIComponent(payload)}`;
}

/** A decoded provider payload must look like a query (`key=value[&key=value…]`); anything else is
 * rejected at parse time instead of surfacing later as a silent empty dialog. */
function payloadLooksLikeQuery(payload: string): boolean {
  if (!payload || /[\s?#]/.test(payload)) return false;
  return payload.split('&').every(pair => {
    const equal = pair.indexOf('=');
    return equal > 0 && pair.slice(0, equal).length > 0;
  });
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
