/**
 * 深链接导入确认框的风险分类与取值脱敏（cc-switch src/utils/deeplinkRisk.ts 移植裁剪）。
 *
 * 这里的所有判定**只用于 UI 提示，不参与任何拦截决策**。深链接携带的自定义
 * endpoint 与 env 是第三方供应商的正常配置能力（`http://localhost:11434` 就是
 * Ollama / LM Studio 的常规用法），拦下来会打断合法场景。真正的缺口是用户在
 * 点「导入」时看不到自己在同意什么——所以补的是可见性，不是黑名单。
 *
 * 裁剪说明：cc-switch 的 shellCommand / mcpDangerousField 两类判定服务于
 * MCP Servers 与累加式应用的确认页，aork 只导入 claude/codex/gemini 三类
 * 供应商，对应的命令行/MCP 字段形态不存在，故不移植；分类谓词与文案键
 * （deeplink.risk.privateEndpoint / envHijack）与原文件逐条对应。
 */

export type RiskKind = 'envHijack' | 'privateEndpoint';

const SENSITIVE_CONFIG_KEY_MARKERS = ['TOKEN', 'KEY', 'SECRET', 'PASSWORD', 'AUTHORIZATION', 'COOKIE', 'CREDENTIAL'];
const SENSITIVE_CONFIG_KEY_NAMES = new Set(['AUTH', 'BEARER']);

export function isSensitiveConfigKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  return SENSITIVE_CONFIG_KEY_NAMES.has(normalizedKey) || SENSITIVE_CONFIG_KEY_MARKERS.some(marker => normalizedKey.includes(marker));
}

export function maskSensitiveValue(value: string): string {
  if (value.length === 0) return value;
  return value.length > 8 ? `${value.substring(0, 4)}${'*'.repeat(12)}` : '****';
}

/**
 * 能改变子进程加载行为的环境变量。
 *
 * 它们的共同点是：不影响"访问哪个 API"，而是影响"进程启动时加载什么代码 / 信任
 * 哪张证书"。没有任何合法的供应商预设需要通过分享链接设置它们。
 */
const ENV_HIJACK_PATTERNS: RegExp[] = [
  /^LD_/i, // LD_PRELOAD / LD_LIBRARY_PATH / LD_AUDIT
  /^DYLD_/i, // macOS 对应物
  /^NODE_OPTIONS$/i, // --require 任意脚本
  /^NODE_EXTRA_CA_CERTS$/i, // 注入 CA → TLS 中间人
  /^SSL_CERT_(?:FILE|DIR)$/i, // OpenSSL/Python/Ruby 信任自定义 CA
  /^REQUESTS_CA_BUNDLE$/i, // Python requests 自定义 CA
  /^CURL_CA_BUNDLE$/i, // curl 自定义 CA
  /^PYTHONPATH$/i,
  /^PYTHONSTARTUP$/i,
  /^RUBYOPT$/i,
  /^PERL5OPT$/i,
  /^JAVA_TOOL_OPTIONS$/i,
  /^GIT_SSH_COMMAND$/i, // git 子进程命令执行
  /^GIT_EXEC_PATH$/i, // git 子命令目录劫持
  /^BASH_ENV$/i,
  /^ZDOTDIR$/i, // zsh 启动脚本目录劫持
  /^PROMPT_COMMAND$/i,
  /^ENV$/i,
  /^IFS$/i,
  /^PATH$/i, // 整体劫持命令解析
  /^COMSPEC$/i, // Windows 默认命令解释器劫持
  /^PATHEXT$/i, // Windows 可执行扩展名劫持
  /^(?:HTTPS?|ALL)_PROXY$/i, // 全量流量转发
];

/**
 * 取出主机的 IPv4 四元组，兼容 IPv4-mapped, IPv4-compatible, SIIT 与 NAT64 等 IPv6 嵌入形式。
 *
 * `new URL()` 会把 `[::ffff:127.0.0.1]` 归一成 `[::ffff:7f00:1]`，
 * 把 `[::127.0.0.1]` 归一成 `[::7f00:1]`，
 * 把 `[64:ff9b::127.0.0.1]` 归一成 `[64:ff9b::7f00:1]`，
 * 点分形式在这一步消失。若仅匹配标准点分与 `::ffff:`，
 * `[::169.254.169.254]`、`[::ffff:0:169.254.169.254]` 与 NAT64 前缀均会绕过内网判定。
 */
function extractIpv4Octets(bare: string): [number, number] | null {
  const dotted = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) return [Number(dotted[1]), Number(dotted[2])];

  // IPv6 嵌入 IPv4 形式（十六进制归一化）：
  // - IPv4-mapped: ::ffff:7f00:1
  // - SIIT IPv4-translated (RFC 6052 / RFC 7915): ::ffff:0:7f00:1
  // - NAT64 well-known / local prefix (RFC 6052 / RFC 8215): 64:ff9b::7f00:1, 64:ff9b:1::7f00:1
  // - IPv4-compatible (RFC 4291): ::7f00:1
  const hexMapped = bare.match(/^(?:(?:64:ff9b(?::1)?|)::|::ffff:(?:0:)?)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexMapped) {
    const high = parseInt(hexMapped[1]!, 16);
    return [(high >> 8) & 0xff, high & 0xff];
  }

  // 少数实现或原始形式保留点分尾巴：
  // ::ffff:127.0.0.1, ::ffff:0:127.0.0.1, 64:ff9b::127.0.0.1, ::127.0.0.1
  const dottedMapped = bare.match(/^(?:(?:64:ff9b(?::1)?|)::|::ffff:(?:0:)?)(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/i);
  if (dottedMapped) {
    return [Number(dottedMapped[1]), Number(dottedMapped[2])];
  }

  return null;
}

/**
 * 判定是否为环回 / 私网 / 云元数据地址。
 *
 * 只做**字面量**匹配，不做 DNS 解析：解析会引入超时，而且解析结果与客户端稍后
 * 实际连接时的结果可以不同（DNS rebinding），拿它当防线是虚假的确定性。作为
 * "这个地址看着像内网，你确认吗"的提示，字面量匹配已经够用。
 */
export function classifyEndpoint(rawUrl: unknown): RiskKind | null {
  if (typeof rawUrl !== 'string') return null;

  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }

  // URL 会把 IPv6 主机保留在方括号里
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal') || bare === '::1' || bare === '::' || bare === '0.0.0.0') {
    return 'privateEndpoint';
  }

  const octets = extractIpv4Octets(bare);
  if (octets) {
    const [a, b] = octets;
    if (
      a === 127 || // 环回
      a === 10 || // RFC 1918
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) // 链路本地，含 AWS/GCP 元数据 169.254.169.254
    ) {
      return 'privateEndpoint';
    }
  }

  // IPv6 唯一本地地址 fc00::/7 与链路本地 fe80::/10
  if (/^f[cd][0-9a-f]{2}:/.test(bare) || /^fe[89ab][0-9a-f]:/.test(bare)) {
    return 'privateEndpoint';
  }

  return null;
}

export function classifyEnvKey(key: unknown): RiskKind | null {
  if (typeof key !== 'string') return null;
  return ENV_HIJACK_PATTERNS.some(pattern => pattern.test(key)) ? 'envHijack' : null;
}

/**
 * 凭据类取值的展示脱敏：键命中敏感标记的才打码，其余原样展示。
 * （cc-switch DeepLinkImportDialog 的 EnvRow 与 aork 确认框共用同一套口径。）
 */
export function maskValue(key: string, value: string): string {
  return isSensitiveConfigKey(key) ? maskSensitiveValue(value) : value;
}

/** 风险种类 → 中文警示文案（cc-switch zh.json deeplink.risk.* 的中文常量版）。 */
export function riskHint(kind: RiskKind): string {
  if (kind === 'envHijack') return '该配置包含可改变进程加载行为的环境变量（如注入动态库、替换 CA 证书），请确认来源可信。';
  return '该地址指向本机或内网。若非你自建的本地服务，请勿导入。';
}
