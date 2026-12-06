# Agent 代理与 cc-switch 的对齐维护

`plugins/agent-proxy` 的界面和本地代理引擎移植自 cc-switch。这份文档记录两边怎么对应、移植时遵守哪些约定、aork 宿主有哪些 cc-switch 没有的接缝，以及哪些功能有意没对齐。要新增或修改一个从 cc-switch 移植来的功能，先读这里。

- 参考版本：cc-switch 本地克隆 `/home/isatis/gh/cc-switch`，`main` @ `55f5db0`（上游 `farion1231/cc-switch`）。
- 最后核对：2026-12-05，aork `main` @ `1b700dc`（含当时的未提交改动）。

## 0. Agent 配置工作区

从「设置 → Agent 配置」进入。侧栏的「应用」负责执行宿主上的程序，Agent 页面负责其连接方式和供应商。「运行配置」管理会话选用的 Agent Profile，包括版本要求、启动参数、登录方式和凭据引用。供应商页面可以直接打开该 Agent 的运行配置。使用旧设置链接或桌面端供应商导入链接时，工作台仍会定位到对应页面。

| 操作 | 生效规则 |
| --- | --- |
| 安装、升级、卸载 | 以宿主实际启动的程序为准。Claude Code 和 Codex 显示 ACP 适配器版本。自动操作按已验证的安装来源执行，卸载确认显示目标路径和命令。 |
| 服务器账号登录、隔离登录、无需认证 | 运行使用 Profile 指定的登录态或认证方式。 |
| API Key，官方直连 | 使用 Profile 选择的凭据和 Agent 默认端点。 |
| API Key，指定供应商直连 | 使用绑定的供应商端点，以及该供应商配置的凭据。工作区覆盖优先于全局默认。 |
| API Key，本地路由 | Agent 连接宿主代理，由代理选择上游并读取上游凭据。工作区覆盖优先于全局默认。 |

Claude Code、Codex 和 Gemini CLI 的 API Key Profile 支持供应商绑定。运行配置与供应商引用同一个加密凭据库，凭据按 Agent 隔离。查看或切换引用时，界面只读凭据名称和状态。即使为工作区指定了供应商，API Key Profile 仍需要有效的基础凭据，供继承或切换到官方直连时使用。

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
- **模型下拉浮层可能被编辑页盖住。** `ModelDropdown` portal 到 body 时没带 `.apScope`，`--ap-z-dropdown` 读不到会落成 `z-index: auto`，低于编辑页的 1000，内边距和圆角也会归零。这是读代码得出的，没有在界面上核实过。

## 8. 维护本文档

- 对齐状态变了，改 §2 的对应行和 §7。
- 踩到新的定位或样式坑，加进 §6，写清现象、原因、正确做法。
- 重新核对 cc-switch 时，更新文首的提交哈希。
- §2 只列已核对过出处的功能。没把握的对应关系不要凭印象补，先读两边的文件头注释。
