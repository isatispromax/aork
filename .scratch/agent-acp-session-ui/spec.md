# Agent 的 ACP 接入 + 新建会话/会话界面重构

Status: in-progress
日期：2026-11-28
范围：真实 Agent（Claude Code / Codex / Gemini CLI / 自定义 ACP 命令）开箱可用；新建会话界面与会话界面按 dsh、ZCode 的形态重构，并增加 Agent 类型选择；重点实现任务列表（tasklist）、提问（askquestion）、子代理（subagent）三类内容的界面。
参考：
- ACP 接入：orca（`~/code/multai/orca` 的 `src/main/acp/launch/*`、`protocol/acp-session-setup.ts`、`startup/shell-environment/login-shell-environment.ts`）与 t3code（`~/code/multai/t3code` 的 `packages/provider-acp-registry/src/server/{AcpRegistrySupport,auth,claudeAcp}.ts`）。
- 界面：dsh（`~/code/gh/deepseek-harness/packages/client/{ui-conversation,ui-chat,ui-tool,ui-approval,ui-user-questions,ui-plan,ui-subagent,ui-primitives,ui-agent-preset,ui-model-selection}`）与 ZCode（`~/code/multai/ZCode/packages/ui/src/{ToolCallBlocks,v4}`）。
- 形态与实现直接取自上述项目并按 Aork 的契约改写；逐段移植的文件带来源声明（dsh、orca、t3code 为 MIT，ZCode 为 Apache-2.0）。

不改变 ADR-0001（Agent 独立进程、宿主不含推理循环）、ADR-0004（全部正常界面经公开契约替换）、ADR-0005（Workspace 顶层组织单位）。`runtime-acp` 仍是唯一的 ACP 所有者并继续使用官方 `@agentclientprotocol/sdk`；orca/t3code 的手写传输层不移植。

## Problem Statement

1. **没有可用的真实 Agent**。默认组合不含任何 Provider；`provider-claude`/`provider-codex` 须在服务器私有配置里手填 Node 与适配器的绝对路径，否则休眠；运行时的基础环境写死 `/usr/bin:/bin:/usr/sbin:/sbin`；隔离状态目录没有登录入口；`session/new` 遇到 `-32000` 直接失败。用户在本机已有的 Claude/Codex 登录完全用不上。
2. **真实 Agent 的提问会被拒绝**。Claude 适配器把 `AskUserQuestion` 转成 ACP 表单：单选是 `oneOf` 枚举、多选是 `array`+`anyOf`；Aork 的表单 schema 是 strict 的且只认顶层 `enum`，整张表被 `-32602` 拒绝。
3. **界面是表单而非对话**。新建会话是「名称 + 工作区 + Profile + 创建」表单，创建后还要手动「启动运行」才能发送；会话页是纯文本（无 Markdown），工具报告堆在底部，没有思考、计划、子代理的呈现，原生历史/工具选择/配置项以原生 `<details>`/`<select>` 叠在输入框上方；权限与提问不是输入框接管。
4. **缺少 Agent 类型选择**。dsh 的新建页只有工作区芯片与预设，ZCode 没有类型选择；Aork 要求先去设置里建 Profile。

## Solution

### 一、ACP 接入

| 层 | 改动 | 来源 |
| --- | --- | --- |
| 契约 `agent.ts` | 新认证方式 `host-login`（复用服务器账号的本机登录）；`AgentProvider.resolveLaunch`（启动前动态发现）、`install`（受管安装）；Provider 元数据增加 `description`/`install`/`login`；检测增加 `adapter-missing`（可安装）；`AgentProfilesService.ensureDefault(providerId)` | orca `AcpLaunchSpec`、t3code registry `distribution` |
| SDK | `resolveLoginShellEnvironment()`：`$SHELL -ilc` 读 `env -0`，NUL 分隔、标记定位、缓存、超时回退 `process.env` | orca `login-shell-environment.ts` |
| 运行时 | 基础环境 = 登录 shell 环境的白名单子集（`HOST_LAUNCH_ENVIRONMENT_NAMES`），Provider 计划覆盖其上；`session/new|load` 遇 `-32000` → `authenticate({methodId})` → 重试一次；显式声明 `fs.*: false`、`terminal: false` | orca `setupAcpSession`、t3code `auth.ts` |
| `providers-acp`（新） | 启动规格目录：`claude`（`@agentclientprotocol/claude-agent-acp`）、`codex`（`@agentclientprotocol/codex-acp`）、`gemini`（`gemini --experimental-acp`）、`custom`（Profile 参数给出命令与参数）。解析顺序：插件配置 → 受管安装目录 → 登录 shell PATH + 常见安装目录。受管安装：`npm install --global --prefix <state>/adapters/<id>/<version> pkg@<exact>`，校验 manifest 后记录 | orca `resolveAcpLaunchCommand`、t3code `ensureGlobalPackage` |
| `agent-profiles` | 默认 Profile 按 Provider 惰性创建（`origin:'default'`）；`host-login` 的就绪 = Provider 在真实 HOME 观察到登录元数据；`agents.installAdapter`；`agents.overview` 透出安装状态与登录命令 | orca `loginCommand`、t3code `probe.ts` |

保留的边界：浏览器只提交 Provider ID、参数、认证方式与凭据引用，不能给出命令（`custom` 的命令是服务器端 Profile 参数，经 Provider 校验后进入启动描述，不进入任何浏览器投影以外的位置）；秘密只经一次性授权在 spawn 回调里解析；适配器固定精确版本；`custom` 的命令必须位于登录 shell PATH 或为绝对路径。

### 二、契约与运行时（为界面供数）

- `timelineMessageSchema.role` 增加 `thought`；消息与工具报告带会话内单调 `order`，时间线按到达顺序交错呈现。
- `toolDisplaySchema` 增加 `name` 与 `detail`：`plan`（任务列表快照）、`question`（表单提问及回答）、`subagent`（Agent/Task 调用：名称、描述、提示、后台标记、结果）、`link`（授权链接）。
- `sessionTimelineSchema.plan`：最近一次计划状态，供输入框上方的任务停靠条。
- `structured-input`：字符串字段接受 `oneOf`/`anyOf` 枚举选项（`{const,title,description?}`）；新增 `array` 字段（`items` 为枚举）；内容值接受有界的字符串数组。
- `sessions.create` 接受 `providerId`（使用该类型的默认 Profile），`name` 可省略并标记 `autoTitle`，首条被受理的输入把会话命名为其首行。

### 三、界面

**新建会话（Hero）**：标题（按时段问候）+ 工作区芯片行 + 输入卡片（dsh `EmptyHero`/`HeroShell`/`InputBar` 形态）。未选工作区时卡片虚线描边并充当工作区选择触发器。输入卡片工具栏：左侧「+」（上下文：附件/产物/工具），右侧 **Agent 类型芯片**（改造 dsh `AgentPresetSeat`：每个类型一行「名称 + 状态描述」，多 Profile 时子菜单；未安装可一键安装；未登录给出登录命令）、模式芯片与模型芯片（来自该类型最近一次协商结果：Sessions 按类型在服务端记录，经 `sessions.agentOptions` 读取；本标签页的缓存只作后备），以及发送/停止。回车即发送：创建会话（类型 → 默认 Profile）→ 启动 Run → 就绪后按缓存的模式/模型配置 → 自动发出首条消息；标题取首条消息。

**会话界面**：居中阅读列；每轮 = 用户气泡（右对齐）→ 过程分组（工具行、思考行、计划行；运行中展开并流光，完成后折叠为「工作了 N 秒」）→ 助手 Markdown → 轮次尾部（复制、用量）。输入卡片吸底，上方依次是任务停靠条、待发队列、审批/提问接管卡、跳到最新按钮。工具行是 dsh `ToolRow`/`DisclosureRow` 的 24px 流程行：图标 + 标题 + 点 + 截断摘要，展开为输入/输出卡。

- **tasklist**：ACP `plan` 更新与 `TodoWrite` 类工具调用 → 计划行（「已完成 x/y · 当前任务」）+ 输入框上方的任务停靠条（dsh `TodoPanel`，默认折叠，状态点区分待办/进行中/完成）。
- **askquestion**：表单 elicitation → 输入框接管卡（问题、选项芯片：单选为单选、`array` 为多选、自由文本字段为输入框、「其他」）、[跳过][发送回答]；时间线中留下「提问 → 回答」记录卡（dsh `AskQuestionCard`、ZCode `ask-question`）。
- **subagent**：`Agent`/`Task` 工具调用与适配器的 `subagent_update` → 带彩色头像的子代理行（名称、描述；运行中流光；展开显示提示与结果）（ZCode `agent`）。运行时在 `initialize` 声明 `subagents: {}` 并经 `@agentclientprotocol/sdk/unstable` 仅放行 `subagent_update` 变体，按子会话 id 原位建立并更新子代理行（`cancelled`/`unknown` 保持现有四态契约映射为 `failed` 并以文本前缀注明）；声明 `subagents` 后 Claude 适配器进入原生子代理模式，改由 `subagent_update` 与子会话消息表达；原生子会话的消息流浏览仍属 Out of Scope，子代理行不展开子会话流。
- **审批**：权限请求接管输入框（dsh `ApprovalCard`：警示条 + 标题 + 选项，[拒绝][仅允许][总是允许]），Enter 允许、Esc 拒绝。

## 验收边界

- 单元：适配器解析顺序与受管安装；登录 shell 环境解析；`host-login` 就绪；默认 Profile 惰性创建；`-32000` 认证重试；`oneOf`/`array` 表单；计划/提问/子代理事实与有序时间线；自动命名。
- 浏览器：Hero 选类型与工作区后回车建会话并发送；类型菜单的安装/登录状态；会话页的思考行、工具行、任务停靠条、提问接管卡、子代理行、审批接管卡、队列与跳到最新；窄屏；深色主题。
- 文档：`README.md`、`docs/agents-runtime/profiles-and-credentials.md`、`docs/sessions/history.md`、`docs/sessions/turns.md`。

## Out of Scope

ACP v2；ACP 注册表在线浏览（`custom` 已覆盖任意命令）；交互式终端登录（给出登录命令）；原生子会话浏览；适配器自动升级。
