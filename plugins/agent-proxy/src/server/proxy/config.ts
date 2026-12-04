/**
 * 引擎设置解析：插件 configSchema 保存的原始配置 → ProxyEngineSettings。
 *
 * 语义出处（/home/isatis/gh/cc-switch）：
 * - 默认值 = contracts.PROXY_ENGINE_SETTINGS_DEFAULTS（dao/proxy.rs:242-245 +
 *   circuit_breaker.rs 默认），不在本文件重复。
 * - 数值落库前按 AutoFailoverConfigPanel 的范围钳制（contracts.PROXY_SETTING_BOUNDS）；
 *   这里对磁盘上已存在的旧值/手改值做同样的钳制，保证引擎拿到的永远在界内。
 * - 类型不符的字段回落默认值（fail closed 到安全默认），绝不抛错——启动路径
 *   不允许因配置脏数据而失败（kernel 对 activate 抛错会中止整个 Host）。
 */
import { PROXY_ENGINE_SETTINGS_DEFAULTS, PROXY_SETTING_BOUNDS, proxySettingRangeError, type ProxyEngineSettings } from '../../shared/../contracts.js';

/** 与 packages/sdk 导出的 JsonValue 结构等价的最小本地副本（引擎不 import @aork/sdk）。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把任意数钳制进 [min, max]；NaN/Infinity 回落 min。 */
export function clampBoundedNumber(value: JsonValue | undefined, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampBoolean(value: JsonValue | undefined, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampString(value: JsonValue | undefined, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/**
 * 合并插件 configSchema 配置与默认值，产出界内的 ProxyEngineSettings。
 * 返回值恒通过 proxySettingRangeError 校验（可用它断言）。
 */
export function resolveProxyEngineSettings(config: Record<string, JsonValue>): ProxyEngineSettings {
  const defaults = PROXY_ENGINE_SETTINGS_DEFAULTS;
  const settings: ProxyEngineSettings = {
    listenAddress: clampString(config['listenAddress'], defaults.listenAddress),
    listenPort: clampBoundedNumber(config['listenPort'], 0, 65535),
    loggingEnabled: clampBoolean(config['loggingEnabled'], defaults.loggingEnabled),
    failoverEnabled: clampBoolean(config['failoverEnabled'], defaults.failoverEnabled),
    maxRetries: clampBoundedNumber(config['maxRetries'], PROXY_SETTING_BOUNDS.maxRetries[0], PROXY_SETTING_BOUNDS.maxRetries[1]),
    firstByteTimeoutSeconds: clampBoundedNumber(config['firstByteTimeoutSeconds'], PROXY_SETTING_BOUNDS.firstByteTimeoutSeconds[0], PROXY_SETTING_BOUNDS.firstByteTimeoutSeconds[1]),
    streamIdleTimeoutSeconds: clampBoundedNumber(config['streamIdleTimeoutSeconds'], PROXY_SETTING_BOUNDS.streamIdleTimeoutSeconds[0], PROXY_SETTING_BOUNDS.streamIdleTimeoutSeconds[1]),
    nonStreamingTimeoutSeconds: clampBoundedNumber(config['nonStreamingTimeoutSeconds'], PROXY_SETTING_BOUNDS.nonStreamingTimeoutSeconds[0], PROXY_SETTING_BOUNDS.nonStreamingTimeoutSeconds[1]),
    failureThreshold: clampBoundedNumber(config['failureThreshold'], PROXY_SETTING_BOUNDS.failureThreshold[0], PROXY_SETTING_BOUNDS.failureThreshold[1]),
    successThreshold: clampBoundedNumber(config['successThreshold'], PROXY_SETTING_BOUNDS.successThreshold[0], PROXY_SETTING_BOUNDS.successThreshold[1]),
    breakerRecoverySeconds: clampBoundedNumber(config['breakerRecoverySeconds'], PROXY_SETTING_BOUNDS.breakerRecoverySeconds[0], PROXY_SETTING_BOUNDS.breakerRecoverySeconds[1]),
    errorRatePercent: clampBoundedNumber(config['errorRatePercent'], PROXY_SETTING_BOUNDS.errorRatePercent[0], PROXY_SETTING_BOUNDS.errorRatePercent[1]),
    minSamples: clampBoundedNumber(config['minSamples'], PROXY_SETTING_BOUNDS.minSamples[0], PROXY_SETTING_BOUNDS.minSamples[1]),
  };
  if (typeof config['upstreamProxyUrl'] === 'string') {
    const url = (config['upstreamProxyUrl'] as string).trim();
    if (url) settings.upstreamProxyUrl = url;
  }
  const rangeError = proxySettingRangeError(settings);
  if (rangeError) throw new Error(`本地代理配置越界：${rangeError}`);
  return settings;
}

/** 引擎热更新与启动共用：非 Record 输入回落全默认。 */
export function resolveProxyEngineSettingsFromUnknown(value: JsonValue | undefined): ProxyEngineSettings {
  if (!isRecord(value ?? null)) return resolveProxyEngineSettings({});
  return resolveProxyEngineSettings(value as { [key: string]: JsonValue });
}
