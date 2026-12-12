# 38: 自动续接原生会话并移除显式恢复

**What to build:** 会话的下一次 Run 由系统自动续接原生会话；续接不了时在同一 Run 内新建原生上下文，并随首条输入附上近期对话。移除显式的恢复命令、恢复视图和独立的原生历史投影。

**Blocked by:** 23: 按能力恢复原生会话

**Status:** resolved

- [x] `sessions.startRun` 把会话最近一个带原生绑定的已停止 Run 交给运行时；运行时决定加载还是新建，并在 Run 上以 `nativeResume` 报告。
- [x] Agent 未声明 `loadSession`，或对 `session/load` 给出确定性拒绝（非 -32000）时，同一 Run 内回退到 `session/new`；传输丢失或认证后仍要求登录时照旧停止 Run。
- [x] 去掉版本钉死、Provider 状态探测（`inspectNativeSession`）与回放暂存；加载期间回放的历史不进入时间线，加载期间的权限与提问请求被取消且不留下待办。不加载的启动照旧应答这类请求。
- [x] 原生上下文不是延续的 Run 上，首条派发的输入带上近期对话（复用分叉的 `portableTranscript` 与前缀）；已保存的输入不变，本轮完成一轮后不再附带。
- [x] 续接成功的 Run 上，旧 Run 的排队输入继续时不再要求确认新上下文；回退后的 Run 上仍要求。
- [x] 移除 `sessions.recoverNative`、`aork.sessions.recovery@1`、`aork.sessions.native-history@1`、`sessions.nativeHistory` 及读写原生历史表的代码；发行组合、SDK 已知契约与旧包夹具同步。
- [x] 不做空闲自动释放，不自动重发不确定的输入。

规格用户故事：39, 40, 41。

验收共识：遵循正式规格、领域词汇与已接受 ADR（含全界面公开替换契约 ADR-0004）；使用真实 Host、插件和持久化，经浏览器或公开命令/查询/事件及维护入口验证外部行为。ACP 协议替身仅用于外部 Agent 与故障控制，真实 Agent 验收不得被替代。

## Answer — 2026-12-12

**为什么改。** 工单 23 的显式恢复要求 Provider 实现 `inspectNativeSession`，而默认的 15 种 Agent 类型都没有实现，`sessions.recoverNative` 实际始终被拒绝。用户要求对齐 t3code：续接由系统自动完成，显式恢复没有效果，移除。

**做了什么。** 续接成为会话下一次 Run 的默认行为。Sessions 只判断会话是否有更早的带原生绑定的 Run，并把那个 Run 的 ID 交给运行时；运行时读取自己保存的原生会话 ID，Agent 声明 `loadSession` 就调 `session/load`，否则直接 `session/new`。加载被确定性拒绝时在同一个 Run 内落到 `session/new`。结果以 Run 上的 `nativeResume`（`resumed`，或带原因的 `fallback`）公开，界面据此显示一行状态。没有版本钉死，也没有对原生存储的预先探测。

原生上下文不是延续的 Run，首条派发的输入带上近期对话。判定与分叉共用同一套：沿 `nativeRecoveredFrom` 回溯，最近一个已完成 Turn 不在原生连续的 Run 上才带。只含用户与 Agent 的消息文本，64 KiB 预算，不声称无损。

**对规格的有意修改。** 原规格写的是「无法原生恢复时创建关联新 Session，可由用户选择携带」。本票在同一 Session 内增加了自动续带历史；上下文交接命令不变，仍只带用户选择的内容进入关联的新 Session。术语表新增「原生续接」与「续带历史」两个概念区分二者。故事 39–41 与验收表对应两行已改写。

**没有做的取舍。** 没有引入 t3code 的空闲自动释放：规格写明 Agent 不自动休眠，而且 Aork 看不到 Agent 自己起的后台进程，按 2 分钟释放会把它们连带杀掉。也没有做重启后自动续跑被打断的轮次。

**兼容性。** 会话插件的迁移声明保持不变：原生历史表不再有任何代码读写，但创建它们的第 7 版建表语句原样保留。这与 ADR-0005/0006「改写声明、清空重建」的做法不同，是有意的——改写会让已有数据目录全部校验失败，本票开发期间就曾因此让维护者正在运行的实例激活失败。声明了 `aork.sessions.recovery@1` 或 `native-history@1` 的旧会话包不再通过预检；旧包升级夹具按 ADR-0006 退役 `navigation` 的做法做了适配。已保存的发行组合若仍选着这两个契约，每次启动报告 `UI_CONTRACT_INCOMPATIBLE`，重新应用 profile 即可去掉。记录见 `docs/sessions/native-resume.md`。

**验证。** 只在本机 macOS 上做过，受控的外部 ACP 进程是唯一的替身，不是真实 Claude/Codex、Linux 或远程部署验收。

- 类型检查通过。
- `tests/native-resume.test.ts` 的 8 个用例经真实 Host 覆盖：自动续接；不支持加载与加载被拒两种回退及续带历史；进程丢失、认证后仍要求登录时停止运行；加载期间回放的历史不进入时间线，其间的权限与表单请求被取消；上一轮运行未核实前阻塞、核实后续接；排队输入在续接与回退两种 Run 上的继续规则。
- 宿主测试 69 个文件、784 个用例，分 7 批运行：779 通过，5 失败。失败都在本票没有触及的文件里——`bootstrap` 2 个（默认发行组合在开工前的基线里已含 `cc-switch`，用例写死 19 个插件）；`dev-build-fingerprint` 1 个（夹具没有复制未跟踪的 `scripts/with-file-lock.mjs`）；`host-shutdown` 1 个（用例自己的终端探针 10 秒超时，那一步不涉及宿主）；`plugin-lifecycle` 1 个（断言 `agent-proxy` 清单含某个设置扩展，基线清单里没有）。整套一次性运行时 vitest 主进程会堆内存耗尽，第一批与续接无关的文件 50 秒内就让主进程超过 2 GB；分批后不再出现。
- 浏览器测试 170 个：167 通过，3 失败，都在 `negotiated-input.spec.ts`——用例按旧名称查找「Research model」选项按钮，模型芯片被并行的改动换掉了这个名称，用例没有跟上。`run-lifecycle.spec.ts` 改为验证已结束的运行由下一条消息重新启动、恢复控件不存在，通过。
- `pnpm check:boundaries` 报 `apps/desktop/scripts/package.mjs imports fs-ext`；该文件与开工前的基线一致，不是本票引入。

## Comments

- 2026-12-12：验证时遇到一个既有的时序问题，没有在本票处理。页面加载后的头几秒内，输入框仍按加载时的运行状态行事：此时结束运行并立即发送，它会直接调用 `sessions.sendText` 并得到 `RUN_NOT_READY`，约两秒后自行恢复。页面每次加载会开约 20 条快照订阅，全部建立要 4 秒左右。`run-lifecycle` 浏览器用例因此先等输入框反映已暂停的队列，再发送。
