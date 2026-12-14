# Agent 代理与 cc-switch 的对齐维护

## 在 Aork 设置中使用 CC Switch

两个插件都启用时，设置中会同时显示两个入口。它们使用独立的配置和代理端口。

| 要配置的 Agent | 入口 | 适用范围 |
| --- | --- | --- |
| 系统 Agent | Aork 连接与代理 | 使用 Aork 内置页面，管理系统账号、供应商和路由。无桌面的 Linux 宿主也可以使用。 |
| 名称带「cc-switch」后缀的 Agent | CC Switch | 使用上游界面和当前执行主机上的 CC Switch 原生程序。 |

从「设置 → CC Switch」打开上游界面。网页和桌面端都调用当前执行主机上的 CC Switch Tauri 后端。「应用」页支持检查版本、诊断安装位置、安装、升级和卸载以下 17 个 CLI（Qoder 两个版本共用一行）。

- Claude Code、Codex、Gemini CLI、Grok Build、OpenCode、OpenClaw、Hermes Agent、Pi。
- MiniMax Code、Kimi Code、DeepSeek Harness、Antigravity CLI、Oh My Pi、GitHub Copilot CLI、CodeBuddy、Qoder CLI 国际版和国内版。

Qoder 版本和应用排序会保存在 CC Switch 设置中。两版 Qoder 分别使用 `qodercli` 和 `qoderclicn`，都已安装时可在 Aork 独立选择。应用页根据安装状态分组，WorkBuddy 和 ZCode 桌面版只查询状态。供应商编辑、代理接管和普通安装版配置导入仍限于 Claude Code、Codex 和 Gemini CLI。

安装 CodeBuddy 后，在「设置 → Agent 选项 → CC Switch」选择「CodeBuddy · cc-switch」并登录官方账号。新建会话时选择同名 Agent，直接以 `codebuddy --acp` 启动。Aork 只检查独立目录中是否存在登录记录，授权过期时可在失败消息下重新登录并执行 `/login`。支持即时引导的 CodeBuddy 版本也可在运行中发送引导。

OpenClaw 通过 `openclaw acp` 连接 Gateway。首次使用可从登录入口运行 `openclaw onboard`，按提示完成配置并启动同一配置下的 Gateway。Pi 需要 0.99.0 或更高版本和 `pi-acp` 适配器。在「Agent 选项 → 未就绪的 Agent」中点击「安装 ACP 适配器」可安装独立的 `pi-acp@0.0.36`。这两个 Agent 暂不接受 Aork 附加的会话工具，启动前请取消勾选这些工具。

在「设置 → Agent 选项」中，左列按「系统 Agent」和「CC Switch」显示可用 Agent，右列和新会话菜单都只显示已启用且检测可用的 Agent。系统版和 CC Switch 版的同名 Agent 可以独立添加或移除。点击 Agent 名称即可管理登录方式、会话配置和 ACP 适配器。需要安装程序或适配器时，在左列展开「未就绪的 Agent」。原先启用的 Agent 恢复可用后，会重新出现在右列和新会话菜单中。

首次使用，在运行 Aork 的执行主机上准备依赖：

```sh
pnpm cc-switch:prepare /path/to/cc-switch
```

脚本从本地 Git 仓库导出 `c2825a3cba3fc8521dfd5e45bb50772805345022`（4.0.51），将原始前端和 Tauri 后端构建到 Aork 的依赖目录。可以用 `AORK_CC_SWITCH_DEPENDENCY` 指定构建和运行的位置。构建需要 pnpm、Rust 和 Tauri 的平台构建工具。macOS 27 使用 Rust 1.99.1，可用 `rustup toolchain install 1.99.1 --profile minimal` 准备。单个系统账号在同一时间可运行一个 Aork CC Switch 原生后端。

Linux 上运行 Host 的账号需能访问与本机架构匹配的原生依赖。SSH 部署包不含这套可选依赖。可在兼容的 Linux 构建机准备后，将整个依赖目录（含 `cc-switch`、`renderer.html`、`dependency.json` 和许可文件）复制到执行主机的 `${XDG_DATA_HOME:-$HOME/.local/share}/aork/cc-switch`，保留可执行权限。执行主机还需具备 Tauri 运行库。

Host 有 `DISPLAY` 或 `WAYLAND_DISPLAY` 时直接启动原生程序。X11 会话优先使用显式的 `XAUTHORITY`，未设置时沿用宿主账号可读的 `~/.Xauthority`。无桌面的 Linux 需要在 Host 的 `PATH` 中提供 `xvfb-run`、`Xvfb` 和 `xauth`，Aork 会通过 `xvfb-run -a` 启动隐藏窗口，虚拟显示使用独立的鉴权文件。页面会区分依赖缺失、版本或平台不匹配、虚拟显示不可用等情况。补齐依赖后点击「重试」，若修改了 Host 启动环境变量，请先重启 Host。

内嵌版的 CC Switch 随 Aork 依赖升级，模型定价仍通过原生后端同步 models.dev。

已有 Host 数据目录时，在该 Host 停止后执行 `pnpm aork plugin enable cc-switch 0.1.0 --grant process.spawn --data-dir <directory>`，再启动 Host。新 Host 的默认 Profile 已包含该授权。

新建会话时，选择带「cc-switch」后缀的 Agent，使它使用 CC Switch 保存的配置。Claude Code 和 Codex 所需的 ACP 适配器，可在「Agent 选项」中安装。CC Switch 的数据库和 Agent 配置放在插件的数据目录中，供应商需要在这套配置里设置。

已有普通安装版 CC Switch 时，可从「设置 → CC Switch」选择「读取普通安装的配置」。Aork 读取执行主机当前账号的 `~/.cc-switch` 或普通版设置的自定义数据目录，并在 Aork 的独立配置中应用 Claude Code、Codex 和 Gemini CLI 的供应商及可用连接。随后新建带 `cc-switch` 后缀的会话即可使用这些设置。普通版调整后再次读取可刷新来源副本，Aork 自建供应商仍可使用。

读取使用执行主机的 `sqlite3` 命令。macOS 使用系统自带的版本，Linux 需将 `sqlite3` 安装到 `PATH` 中。

两套程序各自管理自己的数据和代理端口。供应商里保存的 API Key 随供应商读取，普通版的登录会话、OAuth 授权、日志和代理接管恢复文件留在原处。需要沿用执行主机已登录的官方账号时，可在 Aork 选择对应 Agent 的「服务器账号登录」配置。

嵌入方式及维护位置见 [cc-switch 插件目录](../plugins/cc-switch/)。CC Switch 无法启动时，可通过提示中的链接前往「Aork 连接与代理」配置系统 Agent。切换入口不会迁移已有供应商或凭据。

`plugins/agent-proxy` 的界面和本地代理引擎移植自 cc-switch。这份文档记录两边怎么对应、移植时遵守哪些约定、aork 宿主有哪些 cc-switch 没有的接缝，以及哪些功能有意没对齐。要新增或修改一个从 cc-switch 移植来的功能，先读这里。

- 参考版本：cc-switch 本地克隆 `/home/isatis/gh/cc-switch`，`main` @ `55f5db0`（上游 `farion1231/cc-switch`）。
- 最后核对：2026-12-05，aork `main` @ `1b700dc`（含当时的未提交改动）。

## 0. Aork 连接与代理

首次保存 API Key 时，若宿主没有配置主密钥且凭据库为空，Aork 会自动创建独立密钥。已有密钥丢失时请恢复原文件。备份和迁移步骤见[手动 API 凭据](agents-runtime/profiles-and-credentials.md#手动-api-凭据)。

从「设置 → Aork 连接与代理」选择 Agent。Claude Code、Codex、Gemini CLI 和 CodeBuddy 的「官方直连」显示执行主机的账号状态和登录入口。前三种 Agent 在「路由」页统一管理供应商，可直连选定的供应商或设置路由目标。CodeBuddy 通过「管理网关」编辑兼容网关。侧栏的「应用」管理执行主机上的程序。

| 操作 | 生效规则 |
| --- | --- |
| 安装、升级、卸载 | 以宿主实际启动的程序为准。Claude Code 和 Codex 显示 ACP 适配器版本。自动操作按已验证的安装来源执行，卸载确认显示目标路径和命令。 |
| 服务器账号登录、隔离登录、无需认证 | 运行使用 Profile 指定的登录态或认证方式。 |
| API Key，官方直连 | 使用所选登录方式已保存的官方 API 凭据和 Agent 默认端点。 |
| API Key，指定供应商直连 | 使用绑定的供应商端点，以及该供应商配置的凭据。工作区覆盖优先于全局默认。 |
| API Key，本地路由 | Agent 连接宿主代理，由代理选择上游并读取上游凭据。工作区覆盖优先于全局默认。 |

新建会话选择「当前连接」时，Claude Code、Codex 和 Gemini CLI 使用工作区的连接设置。指定供应商直连使用供应商自己的凭据，本地路由在转发时读取上游凭据。官方直连可以沿用 Agent 账号，也可以在会话中选择保存的官方 API Key 登录方式。

CodeBuddy 提供官方账号直连和兼容网关直连。在新建会话的 CodeBuddy 菜单中选择已保存的供应商，启动时会将网关地址和对应 API Key 交给 CodeBuddy。这个网关需要兼容 CodeBuddy 的 Chat 协议。登录设置和供应商共用加密凭据库，按 Agent 隔离。 [CodeBuddy 环境变量说明](https://www.codebuddy.cn/docs/cli/env-vars)

模型获取对照本地 cc-switch `c2825a3`。Claude 按 Key 类型选择 Bearer 或 Anthropic 原生鉴权，Gemini 原生目录接受带前缀或不带前缀的模型名，Genesis 兼容网关补上聊天模型筛选。Aork 的供应商表单可以在保存前填写新 Key 或引用已有的服务器凭据获取模型。

CodeBuddy 重新登录会打开官方终端。等输入框出现后，点击「运行 /login」并按提示完成授权。执行主机的内置终端不可用时，可以手动运行 CodeBuddy，再在它的输入框中运行 `/login`。 [CodeBuddy 斜杠命令](https://www.codebuddy.cn/docs/cli/slash-commands)

应用页参考 cc-switch 的已安装与未安装分组、检查更新、全部升级、重复路径和卸载确认。连接页继续使用 Aork 的主题与设置层。Aork 托管程序和已验证的 npm 全局安装支持自动管理，其他来源按原安装方式处理。 [cc-switch 应用页源码](https://github.com/farion1231/cc-switch/blob/193fd5017104bb692a495a16c5cbed7bca65a7a1/src/components/apps/AppsPage.tsx)

## 1. 两个代码库怎么对照

| 内容 | cc-switch | aork |
| --- | --- | --- |
| 界面 | `src/components/**`、`src/hooks`、`src/utils`、`src/config`、`src/App.tsx` | `plugins/agent-proxy/src/ui/**`、`src/client.tsx` |
| 文案 | `src/i18n/locales/zh.json` | `src/ui/text.ts`（`PROXY_UI_TEXT`） |
| 引擎 | Rust，`src-tauri/src/proxy/**` | `src/server/proxy/**` |
| 引擎启停 | `src-tauri/src/services/proxy.rs`、`src-tauri/src/commands/proxy.rs` | `src/server/proxyControl.ts` |
| 存储与写命令 | `src-tauri/src/database/schema.rs`、`database/dao/**`、`src/App.tsx` 的复制编排 | `src/persistence/repository.ts`、`src/server/store.ts`、`src/server/bindings.ts` |
| 两端共用的类型与常量 | `src/types/**` | `src/contracts.ts`、`src/shared/**` |

aork 这边几乎每个文件的头注释都标了 cc-switch 的出处文件和行号。行号会随 cc-switch 更新漂移，对不上时按符号名或 zh.json 的键重新定位。

## 2. 功能对应表

状态一栏的含义：**已对齐**是结构和交互照搬，只有该行写明的不同；**部分**是主干已移植，有整段没移植。有意不做的集中在 §7。

| 功能 | cc-switch | aork | 状态与差异 |
| --- | --- | --- | --- |
| 页面骨架（左栏、页头、内容区） | `shell/Sidebar.tsx`、`shell/AppPageHeader.tsx`、`hooks/useSidebarCollapsed.ts`、`hooks/useSidebarStatus.ts` | `ui/AgentProxySettings.tsx`、`ui/AgentSidebar.tsx` | 已对齐。左栏收成图标轨在 `useSideNavCollapsed`，左栏的模式药丸和红点在 `agentNavItems`。左栏上方还有宿主的设置导航和面包屑，见 §4 |
| 连接模式页签 | `providers/mode/ModeTabs.tsx` | `ui/shared.tsx` 的 `ModeTabs` | 已对齐。「聚合」格禁用，见 §7 |
| 模式切换编排、通知槽、确认框 | `providers/mode/SwitchModePanel.tsx`、`ModeDialog.tsx`、`hooks/useModeActions.ts` | `ui/AgentProxySettings.tsx`、`ui/SwitchModePanel.tsx` | 直连、路由已对齐；聚合分支未移植 |
| 路由设置抽屉、故障转移参数 | `providers/mode/RouteSettingsSheet.tsx`、`proxy/AutoFailoverConfigPanel.tsx` | `ui/AgentProxySettings.tsx`（`Sheet`）、`ui/FailoverConfigPanel.tsx` | 已对齐。读取失败时字段禁用，cc 仍可编辑 |
| 供应商列表与卡片 | `providers/ProviderList.tsx`、`ProviderCard.tsx`、`ProviderCardActions.tsx`、`ProviderEmptyState.tsx`、`presentation.ts`、`hooks/useDragSort.ts`、`hooks/useStreamCheck.ts` | `ui/` 下同名文件；卡片投影在 `ui/shared.tsx`（`buildSwitchSections`、`queueMoveSortUpdates`） | 已对齐。裁掉额度查询、OAuth 账号行、用量脚本段和右侧额度列 |
| 新增 / 编辑供应商外壳 | `providers/AddProviderDialog.tsx`、`EditProviderDialog.tsx`、`common/FullScreenPanel.tsx`、`lib/unsavedChanges.ts` | `client.tsx`（`ProvidersSection`）、`ui/shared.tsx`（`EditorFullScreenPanel`、`useUnsavedChangesTracker`、`useEscapePanel`） | 已对齐。编辑页的定位方式和 cc 不同，见 §4 |
| 供应商表单 | `forms/ProviderForm.tsx`、`BasicFormFields.tsx`、`BillingMultiplierField.tsx`、`CustomUserAgentField.tsx`、`modelMetadataFill.ts`、`hooks/useModelMetadataFill.ts` | `ui/ProviderForm.tsx` | 已对齐。基础信息、倍率、UA 预设并入同一个文件 |
| 各 Agent 的字段 | `forms/ClaudeFormFields.tsx`、`CodexFormFields.tsx`、`GeminiFormFields.tsx`、`ApiKeyInput.tsx`、`FetchedModelPicker.tsx`、`LocalProxyRequestOverridesField.tsx`、`EndpointSpeedTest.tsx` | `ui/fields/` 下同名文件；`shared/ModelDropdown.tsx` 并入 `ModelInputWithFetch.tsx`，`FetchedModelPicker` 的勾选弹层在 `CodexFormFields.tsx`；请求覆盖是 `RequestOverridesField.tsx` | 已对齐。托管 OAuth 段和聚合布局裁掉 |
| 配置编辑器 | `forms/CommonConfigEditor.tsx`、`CodexConfigEditor.tsx`、`CodexConfigSections.tsx`、`GeminiConfigEditor.tsx`、`GeminiConfigSections.tsx`、`InactiveFieldsPanel.tsx` | `ui/ConfigEditors.tsx` | 已对齐。CodeMirror 换成手写的 `JsonCodeEditor` |
| 预设选择器 | `forms/ProviderPresetSelector.tsx`、`presetStep.tsx`、`presetGroups.ts` | `ui/ProviderPresetSelector.tsx`；分组、搜索、排序在 `ui/shared.tsx` | 已对齐。统一供应商行和需要账号登录的预设禁选 |
| 图标 | `IconPicker.tsx`、`ProviderIconBox.tsx`、`icons/extracted/index.ts` | `ui/IconPicker.tsx`、`ui/brandIcons.tsx` | 部分。只有内联 SVG |
| 深链接导入 | `DeepLinkImportDialog.tsx`、`utils/deepLinkConfigPreview.ts`、`deeplinkRisk.ts`、`src-tauri/src/deeplink/` | `ui/DeepLinkImportDialog.tsx` | 部分。只支持供应商资源和三个 Agent |
| 本地路由、出站代理设置页 | `settings/sections/RoutingSection.tsx`、`settings/GlobalProxySettings.tsx`、`hooks/useProxyStatus.ts`、`hooks/useGlobalProxy.ts` | `ui/RoutingSection.tsx`、`ui/GlobalProxySettings.tsx` | 已对齐。aork 多一个「端口 0 = 动态分配」 |
| 请求日志 | `usage/`（UsageDashboard、RequestLogTable、TablePagination、RequestDetailPanel、requestLogColumns.ts） | `ui/RequestLogs.tsx` | 已对齐。没有定价引擎，成本列显示「未定价」 |
| 供应商增删改切换 | `hooks/useProviderActions.ts`、`src/App.tsx` 的复制编排、`database/dao/failover.rs` | `ui/useProviderActions.ts`、`server/store.ts` | 已对齐 |
| 转发管线 | `proxy/forwarder.rs`、`proxy/forwarder/headers.rs`、`response_processor.rs`、`handler_context.rs` | `server/proxy/forwarder.ts`、`auth.ts`、`responseProcessor` | 已移植。协议适配器的现状以 `server/proxy/transform/` 为准，`contracts.ts` 头注释里的「二期」说明可能已过时 |
| 供应商路由与熔断 | `proxy/provider_router.rs`、`proxy/circuit_breaker.rs` | `server/proxy/router.ts`、`circuitBreaker.ts` | 已移植 |
| 上游分发 | `proxy/http_client.rs` | `server/proxy/upstream.ts` | 已移植 |
| 监听与路由表 | `proxy/server.rs`、`loopback_probe.rs`、`browser_guard.rs`、`types.rs` | `server/proxy/server.ts`、`guard.ts` | 已移植。业务路由是 `/b/<bindingId>/<agent>/…` |
| 引擎启停 | `services/proxy.rs`、`commands/proxy.rs` | `server/proxyControl.ts` | 已移植。启动失败不抛错，只告警，见 §3 |
| 测速 | `services/speedtest.rs` | `server/speedtest.ts`、`ui/EndpointSpeedTest.tsx` | 已移植 |
| 存储 | `database/schema.rs`、`database/dao/proxy.rs` | `persistence/repository.ts` | 已移植。表结构有几处有意不同，见该文件头注释 |
| 启动注入 | 写客户端配置文件 | `shared/launchOverrides.ts`、`server/overrides.ts`、`server/bindings.ts` | 架构不同。aork 不写客户端配置文件，改为给会话注入环境变量；真实密钥留在宿主，配置里只有 `PROXY_MANAGED` 占位符 |
| 路由能力判定 | `utils/providerCapabilities.ts`、`utils/routingReason.ts` | `shared/providerCapabilities.ts` | 适配副本，去掉了 Copilot 和托管账号身份 |

## 3. 移植约定

### 依赖替换

cc-switch 的界面依赖在 aork 插件里都不可用，按下表替换。替换后的实现集中在 `ui/shared.tsx`，样式集中在 `ui/proxy.module.css`。

| cc-switch 用的 | aork 的做法 |
| --- | --- |
| Tailwind 类 | CSS Module；间距、圆角、控件高度用 `--ap-*` 变量或字面 px |
| Radix（Dialog、Select、DropdownMenu、Switch、Checkbox） | 原生 `<dialog>`、`<select>`、`<details>`，`role="switch"` 按钮，原生 checkbox |
| lucide 图标 | 内联 SVG |
| framer-motion | CSS 过渡和 `@starting-style`；关闭动画由组件延迟卸载 |
| TanStack Query | `runtime.query`、`runtime.command`，加轮询和快照事件 |
| react-hook-form | 受控 state，提交时用 zod 校验 |
| i18next | `ui/text.ts` 的中文常量 |
| sonner | `ui/shared.tsx` 的 toast 总线，页面组件挂一次 `ToastHost` |
| Tauri 命令与事件 | 插件自己的 query、command、durable command、快照 |

界面保留下来的第三方依赖只有 `@dnd-kit/core`、`@dnd-kit/sortable`、`smol-toml`、`zod`；服务端另有 `drizzle-orm`，只出现在 `persistence/repository.ts`。清单见 `plugins/agent-proxy/package.json`。

### 必须遵守的规则

- **颜色只用 `--aork-*` 令牌。** 令牌定义在 `plugins/workbench/src/client.tsx` 的 `light` 和 `dark` 两张表里，新增一个要两张表都加。
- **`--ap-*` 只在三个根上有效**：`.agentProxyPage`、`.toastHost`、`.apScope`。用 `createPortal` 挂到 `document.body` 的浮层，根元素必须带 `.apScope`，否则读不到变量，内边距和圆角会全部归零。
- **body 上的浮层用字面层级**，取值见 §4。页面内的 `--ap-z-menu`、`--ap-z-dropdown` 只在不离开页面 DOM 时有效。
- **头注释写明三件事**：出处（`源：<cc 路径>`）、裁掉了什么、为什么裁。zh.json 的键名和条目名（如 `dialog-visual`）原样留在注释里，方便回查。
- **浏览器和 Node 共用的代码只放 `contracts.ts` 和 `shared/`**，这两个位置不依赖宿主。
- **服务端红线**：明文 API Key 不写进插件表（`PLAINTEXT_KEY_FORBIDDEN`）；`PROXY_MANAGED` 占位符不能出站；解析不了的数据一律拒绝；`activate` 期间不抛错，否则会中止整个宿主启动，失败要降级成告警。
- **插件之间不 import 实现。** 插件客户端只能引用共享入口（见 `packages/sdk/src/shared.ts` 的 `SHARED_CLIENT_IMPORTS`），不能引用别的插件或宿主的代码，构建脚本会拒绝。

## 4. aork 宿主接缝

这些是 cc-switch 没有的东西。cc-switch 自己就是一个窗口应用，aork 的界面则嵌在宿主的设置层里。

### 设置层的结构

```
settingsLayer（fixed，层级 70）
├─ settingsNav        宿主的设置导航，268px；窗口窄于 900px 时收成 68px
└─ settingsPanel      内衬 14px
   ├─ settingsBreadcrumb   「设置 › Agent 代理」
   └─ settingsContent      overflow: auto —— 整页滚动发生在这里
      └─ settingsColumn    默认最宽 880px、居中；窄于 900px 时内衬 14px
         └─ agent-proxy 页面根
```

实现在 `plugins/workbench/src/client.tsx` 的 `SettingsLayer` 和 `plugins/workbench/src/workbench.module.css`。

- **铺满面板**：页面根带 `data-settings-layout="wide"`，宿主据此取消内容列的居中限宽。不挂这个属性，页面就会漂在面板正中。
- **整页滚动**：cc-switch 的列表在内容区内部滚动，aork 是整个设置面板滚动。所以页头（`top: 0`）、模式行（`top: 52px`）、左栏行组（`top: 0`）都用 `position: sticky` 固定。换页时用 `resetPageScroll` 把滚动容器归零。
- **列的内衬**：宿主列左右各 24px（窄窗口 14px）。两栏骨架用等值的负 margin 把底色铺到列两侧，改内衬时两处要一起改。

### 手机触屏操作

Aork 连接与代理在宽度小于 800px 时把导航分为两组横向滚动的选项，小于 600px 时供应商编辑器全屏显示。内嵌的 CC Switch 保留上游 900×600 最小窗口。手机上用外层的左右按钮或滑杆平移画面，内嵌页面及未提交的表单保持挂载。

### 编辑页怎么定位

cc-switch 的 `FullScreenPanel` 用 `createPortal` 挂进 `<main id="content-area">`，再 `absolute; inset: 0` 铺满它。aork 的宿主没有这个节点，而且整页滚动，内容区常比视口高，照搬的话底栏会掉到视口外。

aork 的做法：页面层把右栏内容区的元素经插槽上下文的 `contentArea` 交给 `EditorFullScreenPanel`，面板仍然 portal 到 body、`position: fixed`，四边由 `useContentAreaInset` 按内容区的可见区域量出来写成行内 insets。不传 `contentArea` 时铺满视口。

### 层级

从低到高，body 上的浮层一律写死数值：

| 层 | z-index |
| --- | --- |
| 宿主设置层 | 70 |
| 页面内的菜单、下拉（`--ap-z-menu`、`--ap-z-dropdown`） | 120、200 |
| 编辑页、测速全屏面板 | 1000 |
| 右侧抽屉 `Sheet` | 1100 |
| 说明卡 `hoverCard` | 1200 |
| 悬停提示胶囊 `hoverTip::after` | 1300 |
| toast | 1400 |
| 确认框（原生 `<dialog>`） | 浏览器顶层 |

从编辑页里打开的浮层必须高于 1000。

### 其它接缝

- **ESC 关闭**走 `useEscapePanel`：按打开顺序压栈，一次 ESC 只关栈顶那层；子弹层（确认框、下拉）消费过的不响应；焦点在输入框里时不响应。
- **未保存登记**走 `useUnsavedChangesTracker`。导航入口先调 `confirmUnsavedLeave`，有改动就弹确认框。供应商分区通过 `registerEditorCloser` 把关闭入口登记给页面层，切 Agent 和切模式页签之前都会先过它。
- **带参查询**只能走快照：`runtime.query` 不接受参数，筛选和分页用 `runtime.snapshot` 或 `observeSnapshot`。
- **CSS Module 的类名在构建期加前缀**（`agent-proxy-<hash>-`），JS 里只能经 `styles.xxx` 取。CSS 里不能用 `url()` 数据图，构建闸门会拒绝。
- **会输入中文的文本框用 `ImeSafeInput`**（`TextField` 内部已经用它）。直接写 `<input>` 的话，输入法的组合输入会被父级重渲染打断。

## 5. 对齐一个功能的步骤

1. **找对应文件。** 先看 aork 文件头注释里的出处，再到 cc-switch 克隆里读原实现。找不到出处时，用界面文案到 `zh.json` 搜键，再搜用到这个键的组件。
2. **记下 cc 的数值。** Tailwind 类换算成 px（`gap-4` 是 16，`h-9` 是 36），和 aork 现值逐项比对。不要凭观感改数值。
3. **按 §3 的约定改。** 涉及宿主接缝的，对照 §4。
4. **过一遍检查清单**：
   - 绝对定位的图标或按钮，定位基准是不是它所装饰的控件本身
   - `flex` 简写所在容器的主轴方向
   - 新写的规则和既有规则谁的优先级高，同优先级时谁在后面
   - 窄窗口（内容区约 680px）下会不会折行、溢出或重叠
   - 深色主题、减弱动效、键盘操作和读屏文字
   - portal 到 body 的浮层有没有带 `.apScope`，层级是否够高
5. **验证。** `pnpm typecheck`、`pnpm test:fast`、`pnpm build`，然后在界面上和 cc-switch 并排看一遍。
6. **更新本文档**，见 §8。

## 6. 定位与样式上踩过的坑

这些都真实出过问题。改动相关位置时对照检查。

| 现象 | 原因 | 正确做法 |
| --- | --- | --- |
| 编辑页铺满整个窗口 | `EditorFullScreenPanel` 找 cc 的 `#content-area`，找不到就回落成 `inset: 0` | 由页面层显式交出内容区元素，见 §4 |
| 左栏离设置导航隔一大段空白 | 宿主内容列最宽 880px 居中，宽窗口下两侧留白 | 页面根声明 `data-settings-layout="wide"` |
| 搜索框的放大镜骑在左边框上 | 放大镜相对带 16px 内衬的外层容器定位在 `left: 10px`，输入框从 16px 才开始 | 给输入框包一层相对定位的壳，图标相对输入框定位 |
| 选预设步的分类栏占了一半宽度 | `.presetPickerBody` 是横向 flex，分类栏上的 `flex: 1` 作用在宽度上，盖掉了 168px 定宽 | 定宽栏不写 `flex`；高度靠 `align-items: stretch` 的默认拉伸 |
| 生效的模式页签没有颜色 | `.segmentedItemSelected` 写在 `.modeSegment_*` 之后，同优先级后者胜；悬停规则优先级更高 | 覆盖规则要排在被覆盖规则之后，或抬高特异度；悬停另写一条 |
| 确认框的「取消」显示系统按钮样式 | 描边按钮只定义了颜色，单独使用时缺少基础尺寸、圆角和字体 | 实心与描边按钮在 CSS 中共享基础样式，各自应用主题配色 |
| 获取模型后，下拉列表被供应商编辑页盖住 | 下拉挂到 `body` 后失去了插件样式作用域，原来的层级也低于编辑页 | 给下拉根加 `.apScope`，层级设在编辑页之上 |

## 7. 未对齐清单

### 有意裁剪

- **聚合模式。** `BindingMode` 里的 `'stack'` 只是预留类型：服务端存储和命令的 schema 不接受它，界面上的「聚合」格禁用。要补上的是 cc-switch 的 `StackSettingsSheet`、`StackSubagentFields`、卡片动作 `stackAdd` / `stackRemove` / `stackSetDefault`、表单的聚合布局，以及引擎侧的聚合路由。已确认另立项。
- **托管账号与 OAuth 登录。** aork 没有托管登录能力。对应 cc 的 `AuthSettingsPanel`、各表单的 OAuth 段、`ProviderCardAccountLines`、`ManagedAccountRemoveDialog`。需要账号登录的预设在选预设步禁选。
- **统一供应商。** 需要跨应用存储和同步引擎。对应 cc 的 `UniversalProviderFormModal`、`UniversalProviderPanel`，入口行禁选。
- **实时编辑客户端配置文件与三方比较。** aork 不写客户端配置文件。对应 cc 的 `LiveEditConflictDialog`，以及 `EditProviderHost`、`editProviderStore`。
- **额度、用量脚本、定价。** 对应 cc 的额度查询、`useMoneyFormat`、`useAutoExchangeRates`、用量同步按钮。
- **「我的图标」库与位图图标。** 没有图标存储契约；位图条目不随插件打包，查不到时回落首字母。
- **其它 Agent 的表单。** aork 只有 claude、codex、gemini 三个 Agent，cc 里其余应用的 `*ProviderForm` 都不在范围内。
- **cc-switch 的其它功能域。** MCP、Skills、提示词、会话、备份导入导出、托盘等不属于 agent-proxy。
- **深链接的 Codex TOML 白名单重组**（cc 的 `codex_link`）没有对应实现。

### 已知缺口

- **切走宿主设置项会丢草稿。** 编辑供应商时点宿主设置导航的其它项，插件被直接卸载，未保存的修改不经确认就丢。cc-switch 对这种离开有确认；aork 宿主侧没有给插件留闸口。

## 8. 维护本文档

- 对齐状态变了，改 §2 的对应行和 §7。
- 踩到新的定位或样式坑，加进 §6，写清现象、原因、正确做法。
- 重新核对 cc-switch 时，更新文首的提交哈希。
- §2 只列已核对过出处的功能。没把握的对应关系不要凭印象补，先读两边的文件头注释。
