/**
 * 二期「接管外部终端」投影（MVP：类型 + 纯读助手 + NOT_AVAILABLE 守卫）。
 *
 * aork MVP 的项目级路由只通过启动环境注入（overrides.ts），完全不修改用户的
 * ~/.claude、~/.codex、~/.gemini；接管外部终端的全局 live 文件是二期能力，届时需要：
 * manifest capabilities 追加 filesystem.write + 分发 profile 显式 grant、
 * 写前意图 live-state.json、首写字节级备份、关键字段局部投影与 SHA-256 乐观锁。
 * 本文件把这些机制的数据形态与纯函数先行落盘（忠实移植，行号对应原文件），二期入口
 * 一律先 requireCapability('filesystem.write') 再抛 TAKEOVER_NOT_AVAILABLE——
 * MVP 无任何写入方，live-state.json 不会存在，maintenance.recoverLive 是安全 no-op。
 *
 * 移植语义出处（/home/isatis/gh/cc-switch）：
 * - live-state.json 文档/模式/写前意图形态：src-tauri/src/mode/state.rs:27-349
 * - 设备状态目录、live-state.json 路径、首写备份目录与命名：src-tauri/src/live/engine.rs:30-56、165-185
 * - 关键字段（「地板」）投影：src-tauri/src/live/floor.rs:18-189（仅 claude/codex/gemini 子集；
 *   Claude Desktop / Antigravity / Stack 未移植，shared/types.ts 同一裁剪纪律）
 * - 崩溃恢复（pending 前滚/丢弃判定）：src-tauri/src/mode/operation.rs:208-293
 *   （MVP 仅实现读侧分类；前滚发布与 target 落定需二期 storage 契约，见
 *   recoverPendingLiveWrites 的守卫）
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { ScopedState } from '@aork/sdk/server';
import type { AgentId } from '../contracts.js';

// ---------------------------------------------------------------------------
// live-state.json 文档形态（mode/state.rs:27-349 的 TypeScript 投影）
// ---------------------------------------------------------------------------

/** state.rs:27 STATE_VERSION。 */
export const TAKEOVER_STATE_VERSION = 1;
/** state.rs:55-58 Mode。 */
export type TakeoverMode = 'direct' | 'proxy';
/** apps 映射的键：aork 只接管三个被驱动的 Agent（cc-switch 的 AppType 子集）。 */
export type TakeoverApp = AgentId;

/** state.rs:62-70 Contract：进入代理时写进客户端文件的契约；退出按 exclusive 精确删除。 */
export interface TakeoverContract {
  version: number;
  /** 契约内容摘要：切换路由时摘要相同，客户端文件就不用动。 */
  key: string;
  /** 契约写进客户端的独有字段；退出代理时按它删除（值相同才删）。 */
  exclusive: Record<string, unknown>;
}

/** state.rs:74-101 ModeState：一个应用的双模式状态。 */
export interface TakeoverModeState {
  mode?: TakeoverMode;
  /** 客户端文件当前是否指向代理（aork 无托盘分离语义，保留字段以对齐文档形态）。 */
  attached: boolean;
  /** 代理模式下路由到的供应商 id；与直连指针互相独立，退出代理时保留。 */
  proxyRoute?: string;
  contract?: TakeoverContract;
}

/** state.rs:225-249 Pending：一次写客户端文件操作的写前意图（崩溃恢复依据）。 */
export interface TakeoverPendingFile {
  path: string;
  /** 写前内容 sha256；缺省表示写前文件不存在。 */
  pre?: string;
  /** 写后内容 sha256；缺省表示这个操作要删掉它。 */
  planned?: string;
  /** 已写好写后内容、等着 rename 的临时文件；删文件时没有。 */
  staged?: string;
}

/** state.rs:252-295 PendingTarget：文件都写完之后要落定的状态。裁剪说明：cc-switch 的
 * written（Grok 模型表）与 stack（聚合模式）段属于未移植功能，aork 只保留直连指针与
 * 模式状态。 */
export interface TakeoverPendingTarget {
  /** 直连指针：切换成功后当前供应商是谁。 */
  pointer?: string;
  /** 有值时整体替换该应用的 mode/attached/proxyRoute/contract。 */
  state?: TakeoverModeState;
}

/** state.rs:226-236 PendingOperation。published 的语义：已经开始发布（换进第一个文件
 * 之前记下）；恢复时据它决定前滚还是丢弃。 */
export interface TakeoverPendingOperation {
  op: string;
  files: TakeoverPendingFile[];
  target: TakeoverPendingTarget;
  published: boolean;
}

/** state.rs:156-200 AppLiveState（裁剪 written/stack 段）。 */
export interface TakeoverAppLiveState {
  mode?: TakeoverMode;
  attached: boolean;
  proxyRoute?: string;
  contract?: TakeoverContract;
  pending?: TakeoverPendingOperation;
}

/** state.rs:30-37 LiveState：不认识的字段读写时原样保留（此处用 index 签名承载）。 */
export interface LiveStateDocument {
  version: number;
  apps: Partial<Record<TakeoverApp, TakeoverAppLiveState>>;
  [extra: string]: unknown;
}

/** state.rs:203-222 操作名（字符串而非枚举：旧版本读到新版本操作名也能照常前滚或丢弃）。
 * 裁剪 STACK/CATALOG（聚合模式未移植）。 */
export const TAKEOVER_OPS = { SWITCH: 'switch', APPLY: 'apply', ENTER: 'enter', EXIT: 'exit', DETACH: 'detach', ATTACH: 'attach', ROUTE: 'route' } as const;

// ---------------------------------------------------------------------------
// 设备状态目录与首写备份（live/engine.rs:30-56、165-185）
// ---------------------------------------------------------------------------

/** engine.rs:44-46：live-state.json 的路径（device root 下）。 */
export function liveStatePath(root: string): string {
  return join(root, 'live-state.json');
}

/** engine.rs:53-55：首写字节级备份目录 `<root>/backups/live-first-write/`。 */
export function firstWriteBackupDir(root: string): string {
  return join(root, 'backups', 'live-first-write');
}

/** engine.rs:87-92：十六进制 SHA-256。 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** engine.rs:82-84：文件内容的 hash；文件不存在是 undefined。 */
export function contentDigest(bytes: Uint8Array | undefined): string | undefined {
  return bytes === undefined ? undefined : sha256Hex(bytes);
}

/** engine.rs:171-177：首写备份文件名——以文件绝对路径的 sha256 前 12 hex 为键，
 * 旁边同名 `.source` 记原路径；每文件只备份一次。 */
export function firstWriteBackupName(absolutePath: string): { backup: string; marker: string } {
  const key = sha256Hex(new TextEncoder().encode(absolutePath)).slice(0, 12);
  const name = absolutePath.split('/').at(-1) ?? 'file';
  return { backup: `${key}-${name}`, marker: `${key}-${name}.source` };
}

/** engine.rs:165-185 ensure_first_write_backup：该文件第一次经引擎写入前留一份原文件
 * 字节级备份（0600）；写前文件不存在时只记 `.source`，以后也不再备份。 */
export function ensureFirstWriteBackup(root: string, absolutePath: string, current: Uint8Array | undefined): void {
  const directory = firstWriteBackupDir(root);
  mkdirSyncPrivate(directory);
  const { backup, marker } = firstWriteBackupName(absolutePath);
  const backupPath = join(directory, backup);
  const markerPath = join(directory, marker);
  if (readFileSyncIfExists(markerPath) !== undefined) return;
  if (current !== undefined) writeFileSyncPrivate(backupPath, current);
  writeFileSyncPrivate(markerPath, new TextEncoder().encode(absolutePath));
}

// ---------------------------------------------------------------------------
// 关键字段（「地板」）投影（live/floor.rs；回答：请求发到哪、凭什么鉴权、哪个模型名、
// 说哪种协议。关键字段完全归供应商所有，切换时一律清空再写目标值；其余键归用户和客户端）
// ---------------------------------------------------------------------------

/** floor.rs:18-26 Claude Code 的协议选择器（CLAUDE_CODE_USE_ 不能按前缀匹配）。 */
export const CLAUDE_PROTOCOL_SELECTORS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD'] as const;
/** floor.rs:30 整个前缀都属于连接和鉴权的环境变量前缀。 */
export const CLAUDE_FLOOR_ENV_PREFIXES = ['ANTHROPIC_', 'AWS_', 'VERTEX_REGION_'] as const;
/** floor.rs:33-44 按名字列出的 Claude 关键字段。 */
export const CLAUDE_FLOOR_ENV_KEYS = ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS'] as const;
/** floor.rs:60-80 Claude settings.json 顶层关键字段。 */
export const CLAUDE_FLOOR_TOP = ['apiKeyHelper', 'apiBaseUrl', 'primaryModel', 'smallFastModel', 'apiKey', 'model', 'fallbackModel', 'modelOverrides', 'modelPicker', 'advisorModel', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh'] as const;

/** floor.rs:50-57：Claude `env` 键是否关键字段。 */
export function claudeFloorEnv(key: string): boolean {
  return CLAUDE_FLOOR_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
    || (CLAUDE_PROTOCOL_SELECTORS as readonly string[]).includes(key)
    || (CLAUDE_FLOOR_ENV_KEYS as readonly string[]).includes(key)
    || (key.startsWith('CLAUDE_CODE_SKIP_') && key.endsWith('_AUTH'));
}

/** floor.rs:82-84：Claude settings.json 顶层键是否关键字段。 */
export function claudeFloorTop(key: string): boolean {
  return (CLAUDE_FLOOR_TOP as readonly string[]).includes(key);
}

/** floor.rs:121-139 Codex config.toml 顶层关键字段。 */
export const CODEX_FLOOR_TOP = ['model_provider', 'openai_base_url', 'model', 'review_model', 'model_reasoning_effort', 'plan_mode_reasoning_effort', 'disable_response_storage', 'model_catalog_json', 'experimental_bearer_token', 'base_url', 'wire_api'] as const;
/** floor.rs:142-147 嵌在用户自己的表里的 Codex 模型名：只清这几个键，表里其他键不动。 */
export const CODEX_FLOOR_NESTED = [['agents', 'default_subagent_model'], ['agents', 'default_subagent_reasoning_effort'], ['memories', 'extract_model'], ['memories', 'consolidation_model']] as const;
/** floor.rs:150 cc-switch/aork 写进 Codex live 的供应商表。 */
export const CODEX_PROVIDER_TABLE = ['model_providers', 'custom'] as const;

/** floor.rs:165-185：Gemini CLI `.env` 键是否关键字段（GOOGLE_ 整前缀；GEMINI_ 只认枚举）。 */
export function geminiFloorEnv(key: string): boolean {
  return key.startsWith('GOOGLE_') || (['GEMINI_API_KEY', 'GEMINI_MODEL', 'GEMINI_API_KEY_AUTH_MECHANISM', 'GEMINI_CLI_CUSTOM_HEADERS', 'GEMINI_DEFAULT_AUTH_TYPE', 'GEMINI_CLI_USE_COMPUTE_ADC', 'CODE_ASSIST_ENDPOINT', 'CODE_ASSIST_API_VERSION'] as readonly string[]).includes(key);
}

/** floor.rs:188-189 Gemini CLI settings.json 的关键字段键路径。 */
export const GEMINI_FLOOR_SETTINGS = [['security', 'auth', 'selectedType'], ['model', 'name']] as const;

// ---------------------------------------------------------------------------
// 读侧助手（MVP 可用；二期写入与恢复在此基础上展开）
// ---------------------------------------------------------------------------

/** state.rs:415-423 apps_with_pending：有未完成操作的应用。 */
export function pendingApps(document: LiveStateDocument): TakeoverApp[] {
  return (Object.entries(document.apps) as [TakeoverApp, TakeoverAppLiveState][]).filter(([, app]) => app.pending !== undefined).map(([app]) => app);
}

/** 读 live-state.json。不存在返回 undefined；内容损坏时按 state.rs:312-324 挪到一旁
 * （`live-state.json.corrupt-<时间戳>`）并返回 undefined——这是插件自己的状态文件，
 * 里面只有未完成操作的意图，从空状态开始是安全的。其他读错误抛
 * TAKEOVER_STATE_UNREADABLE。同步实现：维护入口与恢复判定都要求同步。 */
export function readLiveStateDocument(root: string): LiveStateDocument | undefined {
  const path = liveStatePath(root);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return undefined;
    throw new AorkError('TAKEOVER_STATE_UNREADABLE', `接管状态文件不可读：${path}`, 503);
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as Partial<LiveStateDocument>;
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.apps !== 'object' || parsed.apps === null) throw new TypeError('apps missing');
    return { version: typeof parsed.version === 'number' ? parsed.version : TAKEOVER_STATE_VERSION, apps: parsed.apps as LiveStateDocument['apps'] };
  } catch {
    const aside = `${path}.corrupt-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`;
    try { renameSync(path, aside); } catch { /* 挪不动就留在原地；下次恢复再试 */ }
    return undefined;
  }
}

/** 列出仍待恢复的接管操作（maintenance action='recoverLive' 的读侧）。
 * 每项 = 应用 + 操作名 + 涉及文件数。 */
export function inspectPendingLiveWrites(root: string): Array<{ app: TakeoverApp; op: string; files: number }> {
  const document = readLiveStateDocument(root);
  if (!document) return [];
  return pendingApps(document).map(app => {
    const pending = document.apps[app]?.pending;
    return { app, op: pending?.op ?? 'unknown', files: pending?.files.length ?? 0 };
  });
}

// ---------------------------------------------------------------------------
// 二期入口守卫（MVP：一律 NOT_AVAILABLE）
// ---------------------------------------------------------------------------

/** 二期接管所需的宿主能力；当前 manifest capabilities=[]，必须先在清单与本分发
 * profile grants 中补齐才能启用（见模块 notes）。 */
export const TAKEOVER_CAPABILITY = 'filesystem.write';
/** activate 期由总装登记插件状态目录（maintenance 无 directories，只能经 ScopedState 取）。 */
export const TAKEOVER_STATE_KEY = 'takeover.stateDirectory';

/** activate 期记录插件状态目录，供 maintenance（无激活上下文）定位 live-state.json。 */
export function noteTakeoverStateDirectory(state: ScopedState, pluginStateDirectory: string): void {
  state.set(TAKEOVER_STATE_KEY, pluginStateDirectory);
}

function takeoverUnavailable(): AorkError {
  return new AorkError('TAKEOVER_NOT_AVAILABLE', '接管外部终端为二期能力：当前版本通过启动环境注入实现项目级路由，不修改用户全局 live 配置', 503);
}

export interface TakeoverOperationInput {
  app: TakeoverApp;
  /** 进入代理时的路由目标供应商；退出操作不需要。 */
  routeProviderId?: string;
}

/** 二期：进入代理模式——客户端文件写成代理契约（controller.rs:861-963 enter 语义）。
 * MVP 守卫：先验能力，再抛 NOT_AVAILABLE。 */
export function enterProxyTakeover(context: { requireCapability(capability: string): void }, _input: TakeoverOperationInput): never {
  context.requireCapability(TAKEOVER_CAPABILITY);
  throw takeoverUnavailable();
}

/** 二期：退出代理模式——客户端写回直连指针供应商，路由保留（controller.rs:1016-1027）。 */
export function exitProxyTakeover(context: { requireCapability(capability: string): void }, _input: TakeoverOperationInput): never {
  context.requireCapability(TAKEOVER_CAPABILITY);
  throw takeoverUnavailable();
}

/** 二期：崩溃恢复——按 live-state.json 的 pending 前滚或丢弃（operation.rs:208-293）。
 * 判定规则：published=false 且没有任何文件到达 planned → 丢弃（删临时文件、清 pending）；
 * 否则前滚（At::Pre 且 staged 校验通过的文件先补首写备份再 rename 发布，然后落定
 * target、清 pending）。MVP 守卫：文件级前滚需要与 store 的 target 落定（直连指针/
 * 模式状态）同一事务语义，二期随接管一起落地。 */
export function recoverPendingLiveWrites(context: { requireCapability(capability: string): void }, root: string): never {
  context.requireCapability(TAKEOVER_CAPABILITY);
  void root;
  throw takeoverUnavailable();
}

// ---------------------------------------------------------------------------
// 私有文件系统助手（engine.rs 的 0600 语义）
// ---------------------------------------------------------------------------

function mkdirSyncPrivate(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function readFileSyncIfExists(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeFileSyncPrivate(path: string, bytes: Uint8Array): void {
  writeFileSync(path, bytes, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* umask 之下 mode 已收紧；chmod 失败不回滚 */ }
}
