/**
 * 代理服务生命周期（pkg-shell；server.ts 总装工厂组装）。
 *
 * 移植语义出处（/home/isatis/gh/cc-switch）：
 * - start 幂等/已在运行返回当前信息：src-tauri/src/services/proxy.rs:88-120
 * - 动态端口回写（listenPort=0 → 实际端口落 proxy_config）：proxy.rs:144-164
 * - 启停失败不中断宿主、状态告警：aork 语义（kernel:340-341 activate 抛错会中止
 *   整个 Host，故监听失败必须降级为「激活成功+未监听」，经 agentProxy.status 告警）
 * - stopBlocked=仍有接管时拒绝停服务：src-tauri/src/commands/proxy.rs:44-54
 *   （cc-switch 按 takeover 标志拦截；aork 的对应物是存在 mode='route' 的绑定行，
 *   与设置界面 RoutingSection 的「有路由中绑定不可停」一致）
 * - 有界 drain 停机：src-tauri/src/proxy/server.rs:247-273（5s 超时强制继续的
 *   tokio 对应物；aork 规格为停接受 → 10s 有界 drain → 强制销毁 sockets）
 * - 热更新：九项可调参数/日志/故障转移开关由引擎按请求读取持久化配置，改完即对
 *   下一次 Run 生效，不重启监听（地址/端口变更仍需 stop/start）
 *
 * 与引擎（pkg-engine，src/server/proxy/*）的耦合面：本文件只认 StartProxyServer
 * 的签名与 ProxyServerHandle 的行为契约，由总装注入；禁止 import pkg-protocol /
 * pkg-store 的任何文件。
 */
import { AorkError } from '@aork/sdk';
import type { Disposer, ServerPluginContext } from '@aork/sdk/server';
import type { ProxyEngineSettings } from '../contracts.js';

/** 引擎运行统计（/status 投影的 shell 子集；来自 pkg-engine RunningProxyServer.status()）。 */
export interface ProxyEngineStats {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  activeConnections: number;
}

/** pkg-engine 必须满足的运行中句柄。 */
export interface ProxyServerHandle {
  readonly address: string;
  readonly port: number;
  /** 停接受新连接 → 至多 drainMs 毫秒排空在途请求 → 强制销毁剩余 sockets。
   * 引擎侧实现（对应 server.rs:247-273 的有界停机）；必须幂等且在停机后可安全再调。 */
  close(options?: { readonly drainMs?: number }): Promise<void>;
  /** /health 回环 nonce 自检：向自身回环地址发起 GET /health 并要求原样返回 nonce；
   * resolve(false) 或 reject 都视为自检失败。 */
  healthCheck(nonce: string): Promise<boolean>;
  /** 运行统计（请求总数/成功率分母/活跃连接）；缺省时状态视图显示 0。 */
  stats?(): ProxyEngineStats;
  /** 内存路由指针快照（bindingId → providerId）；缺省时状态视图无「当前命中」可读。 */
  routePointers?(): Array<{ bindingId: string; providerId: string }>;
  /** 热更新引擎运行时设置（超时/熔断/上游代理/日志开关）；缺省 = 引擎自读持久层。 */
  hotUpdate?(config: ProxyEngineSettings): void;
}

export interface ProxyListenConfig {
  readonly address: string;
  /** 0 = 动态分配（内核监听后由引擎回写实际端口）。 */
  readonly port: number;
}

/** pkg-engine 将导出的启动签名；总装传入 engine 的 startProxyServer 与其自有运行时
 * 依赖（适配器注册表、绑定/配置读取、日志落库、事件发布——本模块不感知其形状）。 */
export type StartProxyServer = (options: { address: string; port: number } & Record<string, unknown>) => Promise<ProxyServerHandle>;

export interface ProxyControlStatus {
  running: boolean;
  address?: string;
  port?: number;
  startedAt?: number;
  /** 激活期监听失败的原因（如固定端口 EADDRINUSE）；running=false 时供状态视图告警。 */
  listenError?: string;
  /** 激活后 /health 回环 nonce 自检结果；false = 监听在但回环不可达（如被系统代理劫持）。 */
  selfTestOk?: boolean;
  /** 配置修订号：热更新成功时递增；引擎按请求读最新持久化配置，此值仅供状态视图展示。
   * 引擎 hotUpdate 抛错（自校验越界等）时修订号不推进（configRevision 只在成功时推进）。 */
  configRevision: number;
  /** 最近一次引擎热更新失败的原因；存在时引擎沿用旧运行配置（失败必须可见：
   * hotUpdate 静默吞错曾让保存看起来成功而运行配置没变）。成功热更新后清除。 */
  hotUpdateError?: string;
  /** 存在 mode='route' 的绑定（此时 stop 命令被拒）。 */
  stopBlocked: boolean;
  /** 引擎内存路由指针（bindingId → providerId；current-route-provider 的状态投影源；
   * 未运行/句柄未提供时缺席）。 */
  routePointers?: Array<{ bindingId: string; providerId: string }>;
  /** 引擎运行统计（handle.stats() 的投影；未运行/句柄未提供时缺席）。 */
  totalRequests?: number;
  successRate?: number;
  activeConnections?: number;
}

export interface ProxyControlDependencies {
  /** 仅用 effect 登记「插件停用 → 有界停机」；由 server.ts 传入激活期 context。 */
  context: Pick<ServerPluginContext, 'effect'>;
  /** pkg-engine 的 startProxyServer（见 StartProxyServer）。 */
  startServer: StartProxyServer;
  /** 当前监听配置（proxy_config 单行的地址/端口投影；引擎同样经它做热读）。 */
  listenConfig: () => ProxyListenConfig;
  /** 当前完整代理设置（hotUpdate 推送给引擎句柄；缺省时热更新只递增修订号）。 */
  readSettings?: () => ProxyEngineSettings;
  /** 存在 route 绑定的工作区数（store 计数）；>0 时 stop 命令被拒。 */
  routeBindingCount: () => number;
  /** listenPort=0 时的实际端口回写（proxy_config + context.state）；总装实现。 */
  persistPort?: (port: number) => void;
  /** 状态变化回调（发布 agentProxy.proxyStateChanged / 刷新快照）；总装实现。 */
  onStateChange?: (status: ProxyControlStatus) => void;
  /** 停机 drain 上限；缺省 10s（规格值）。 */
  drainMs?: number;
}

/** 组装代理服务的启停控制；server.ts 在 activate 期调用并注册 queries/commands。 */
export function createProxyControl(dependencies: ProxyControlDependencies): ProxyControl {
  const drainMs = dependencies.drainMs ?? 10_000;
  let handle: ProxyServerHandle | undefined;
  let startedAt: number | undefined;
  let listenError: string | undefined;
  let selfTestOk: boolean | undefined;
  let hotUpdateError: string | undefined;
  let configRevision = 0;
  let starting: Promise<ProxyControlStatus> | undefined;
  let stopping: Promise<void> | undefined;

  const status = (): ProxyControlStatus => {
    const base: ProxyControlStatus = { running: handle !== undefined, configRevision, stopBlocked: dependencies.routeBindingCount() > 0 };
    const warnings = {
      ...(listenError !== undefined ? { listenError } : {}),
      ...(selfTestOk !== undefined ? { selfTestOk } : {}),
      ...(hotUpdateError !== undefined ? { hotUpdateError } : {}),
    } as Partial<ProxyControlStatus>;
    if (handle) {
      const stats = handle.stats?.();
      const routePointers = handle.routePointers?.();
      const successRate = stats && stats.totalRequests > 0 ? Math.round((stats.successRequests / stats.totalRequests) * 1000) / 10 : undefined;
      return {
        ...base,
        ...warnings,
        address: handle.address,
        port: handle.port,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(routePointers !== undefined ? { routePointers } : {}),
        ...(stats ? { totalRequests: stats.totalRequests, activeConnections: stats.activeConnections, ...(successRate !== undefined ? { successRate } : {}) } : {}),
      };
    }
    return { ...base, ...warnings };
  };

  /** 状态回调出口。silent 用于插件内部装配路径（激活期自动监听、宿主停机 effect）：
   * durable 事件流是 Host 全局的有界序列，内部装配不得向它发布事件（否则全新数据
   * 目录的事件基线从插件装配开始漂移，快照游标与保留窗口的公开语义随之失真）；
   * UI 对运行状态的感知来自 observeSnapshot 首读与轮询兜底，用户显式启停命令
   * （stop/restart/hotUpdate）的回调照常发布。 */
  const notify = (options: { silent?: boolean | undefined } = {}): void => {
    if (options.silent) return;
    try { dependencies.onStateChange?.(status()); } catch { /* 状态回调失败不反噬启停本身 */ }
  };

  /** 有界停机；永不 throw（effect 清理路径绝不允许失败——kernel 会升级为
   * PLUGIN_CLEANUP_FAILED 并拉倒受影响服务）。并发安全：停机进行中时后续调用
   * 等待同一次 drain，而不是各自再关一遍。宿主停机（effect 路径）传 notify:false：
   * Host 都在关闭，无 UI 需要刷新，且不得推进全局事件序列。 */
  const shutdown = async (options: { notify?: boolean } = {}): Promise<void> => {
    const current = handle;
    if (!current) {
      if (stopping) await stopping;
      return;
    }
    handle = undefined;
    startedAt = undefined;
    selfTestOk = undefined;
    stopping = current.close({ drainMs }).catch(() => { /* 已有监听器接管失败详情；停机目标已达成 */ }).finally(() => { stopping = undefined; });
    await stopping;
    notify({ silent: options.notify === false });
  };

  const control: ProxyControl = {
    /** 尽力而为启动：任何失败都降级为「未监听 + listenError」，绝不抛出
     * （kernel:340-341 任一插件 activate 抛错会中止整个 Host 启动）。幂等：已运行
     * 直接返回当前状态（proxy.rs:112-120）。silent:true = 激活期自动监听（内部装配），
     * 不发布状态回调——见 notify 的注释。 */
    async start(options: { silent?: boolean } = {}) {
      if (handle) return status();
      if (starting) return starting;
      starting = (async () => {
        const config = dependencies.listenConfig();
        listenError = undefined;
        selfTestOk = undefined;
        try {
          const started = await dependencies.startServer({ address: config.address, port: config.port });
          // listenPort=0：把内核分配的实际端口回写持久层（proxy.rs:144-164）。回写失败
          // 等同本次启动失败：停掉句柄、降级为未监听，避免「注入端口 ≠ 落库端口」漂移。
          if (config.port === 0 && dependencies.persistPort) {
            try { dependencies.persistPort(started.port); }
            catch (error) {
              await started.close({ drainMs: 0 }).catch(() => {});
              listenError = error instanceof Error ? error.message : String(error);
              notify({ silent: options.silent });
              return status();
            }
          }
          handle = started;
          startedAt = Date.now();
          // /health 回环 nonce 自检（尽力而为，3s 封顶）：失败不改变监听状态，只在状态视图告警。
          const nonce = createNonce();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            selfTestOk = await Promise.race([
              started.healthCheck(nonce).catch(() => false),
              new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), SELF_TEST_TIMEOUT_MS); }),
            ]);
          } catch { selfTestOk = false; }
          finally { if (timer) clearTimeout(timer); }
          notify({ silent: options.silent });
          return status();
        } catch (error) {
          // EADDRINUSE 等监听失败：激活成功 + 未监听；route 绑定由 overrides 的
          // AGENT_PROXY_UNAVAILABLE(503) fail-closed 兜底。
          listenError = error instanceof Error ? error.message : String(error);
          notify({ silent: options.silent });
          return status();
        } finally {
          starting = undefined;
        }
      })();
      return starting;
    },

    /** 用户命令停机：存在 route 绑定时拒绝（commands/proxy.rs:44-54 语义）；未运行报错。
     * 插件停用不走此路径（effect 直接 shutdown，不受 stopBlocked 限制）。 */
    async stop() {
      if (dependencies.routeBindingCount() > 0) throw new AorkError('AGENT_PROXY_STOP_BLOCKED', '仍有项目正在使用本地路由；请先将相关项目恢复直连，或使用「全部回到直连」后再停止代理服务', 409);
      if (!handle) {
        if (stopping) { await stopping; return; }
        throw new AorkError('AGENT_PROXY_NOT_RUNNING', '代理服务未运行', 409);
      }
      await shutdown();
    },

    /** 热更新：九项可调参数/日志开关/故障转移开关/上游代理立即推给运行中的引擎
     *（hotUpdate 不重置熔断、不重启监听）；仅监听地址/端口需要 stop/start。
     * 总装在 updateProxyConfig 提交后调用。引擎 hotUpdate 抛错（自校验越界等）时
     * 保留旧运行配置：失败原因落 status.hotUpdateError 供状态视图展示、修订号不
     * 推进（configRevision 只在成功时推进），不再静默吞错。 */
    hotUpdate() {
      const next = dependencies.readSettings?.();
      let failureText: string | undefined;
      if (next !== undefined && handle?.hotUpdate !== undefined) {
        try {
          handle.hotUpdate(next);
        } catch (error) {
          failureText = error instanceof Error ? error.message : String(error);
        }
      }
      hotUpdateError = failureText;
      if (failureText === undefined) configRevision += 1;
      notify();
    },

    status,

    /** 当前实际监听端口；undefined = 未监听（overrides 据此 fail closed）。 */
    listenPort() {
      return handle?.port;
    },

    stopBlocked() {
      return dependencies.routeBindingCount() > 0;
    },

    /** 无条件重启监听（重绑地址/端口）：不受 stopBlocked 限制——监听参数变更的
     * 「保存并重启」在存在路由绑定时也必须可用。停机失败降级为启动失败告警。 */
    async restart() {
      await shutdown();
      return control.start();
    },
  };

  // 插件停用/宿主关闭：停接受 → 10s 有界 drain → 强制销毁 sockets。返回 promise 供
  // kernel 在清理期等待；shutdown 自身永不 reject。停机结果不发布状态回调：这是
  // 插件内部装配/Host 生命周期的收尾，不是用户可见的状态迁移（见 notify 注释）。
  dependencies.context.effect((): Disposer => () => shutdown({ notify: false }));

  return control;
}

/** 健康自检等待上限：引擎未按时应答即按自检失败处理，避免 start 被挂起的自检拖死。 */
const SELF_TEST_TIMEOUT_MS = 3000;

/** /health 自检 nonce：不可预测，防把自检端点当探测器。 */
function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export interface ProxyControl {
  /** silent:true 用于激活期自动监听（插件内部装配）：不发布状态回调。 */
  start(options?: { silent?: boolean }): Promise<ProxyControlStatus>;
  stop(): Promise<void>;
  /** 停机后重新监听（不受 stopBlocked 限制；监听地址/端口变更的唯一生效路径）。 */
  restart(): Promise<ProxyControlStatus>;
  hotUpdate(): void;
  status(): ProxyControlStatus;
  listenPort(): number | undefined;
  stopBlocked(): boolean;
}
