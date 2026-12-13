# 独立插件的初始安装

工单 04 在本机 macOS 验证固定 Host 构建后另行交付的 server＋UI ESM 插件。安装器只接受**从未启动过 Host 的空白实例**。安装在第一次启动之前进行；任何 SQLite、认证／浏览器会话、业务／历史、迁移文件或未知状态都使安装失败。停止 Host 不能证明旧工具或进程已停止，不能用本安装器升级已有实例；完整维护安装、备份、迁移与回滚属于工单 34。

## 构建和选择

先完成固定 Host 构建，再单独构建示例。独立构建命令不写 `dist`，安装不修改 Host、默认包或 import map：

```sh
pnpm build
pnpm plugin:build --dir examples/quiet-workbench --out /tmp/quiet.aork-plugin
```

作者包包含 `aork.plugin.json`、`src/server.ts`、`src/client.tsx`，以及可选 `src/maintenance.ts`。manifest 的 server/client/maintenance 指向输出 ESM 文件，CSS 和其他公开资源必须列在 `assets`。默认作者构建会捆绑纯 JS 服务端依赖；运行时只允许 `node:` 内置模块。UI 只外置固定共享入口：`react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom`、`react-dom/client`、`@aork/sdk/client`、`@aork/ui`。不得捆绑另一份 React 或服务端持久化实现。示例使用公开 SDK、作用域状态和服务提供／查询／命令注册，没有引用 Host 私有组件。

只安装候选时，不改变启用组合和所选界面：

```sh
pnpm aork plugin install /tmp/quiet.aork-plugin --data-dir .aork/blank-candidates
```

要在第一次启动时使用它，先从当前发行组合生成显式 profile，保留其他插件及子视图选择：

```sh
node --input-type=module <<'JS'
import { readFile, writeFile } from 'node:fs/promises';
const profile = JSON.parse(await readFile('dist/profiles/personal-server.json', 'utf8'));
profile.plugins.push({ id: 'quiet-workbench', version: '0.1.0', enabled: true });
for (const [contract, provider] of [
  ['aork.workbench.layout@1', 'layout'],
  ['aork.ui.theme@1', 'theme'],
  ['aork.ui.icons@1', 'icons'],
]) profile.ui.providers[contract] = `quiet-workbench:${provider}`;
profile.ui.extensions = [
  { id: 'quiet-workbench:privacy', order: 10, hidden: false },
  { id: 'quiet-workbench:service', order: 20, hidden: false },
  { id: 'quiet-workbench:extra', order: 0, hidden: true },
];
await writeFile('/tmp/quiet-profile.json', JSON.stringify(profile, null, 2));
JS
pnpm aork plugin install /tmp/quiet.aork-plugin --profile /tmp/quiet-profile.json --data-dir .aork/blank-selected
pnpm start --data-dir .aork/blank-selected --port 6688 --insecure-loopback
```

使用终端输出的 Token 访问链接进入。Quiet Aork 是选中的整个主布局，仍通过 `runtime.renderView` 装配默认公开子视图和访问控制。左下设置中的工作台名称经独立服务保存，刷新和 Host 重启均可读取。它验证主布局替换及服务设置，不宣称工单 35 的完整界面契约矩阵已经完成。

安装之前不要运行会打开数据库的 `doctor`／`profile apply`。第一次启动后，`doctor` 会显示 distribution／installed 候选及启用情况。已有实例可显式选择已安装的精确候选并调整配置、启停与 UI。首次建表可使用本地 `plugin enable`。新归档安装、已选 ID 更换版本或已有 schema 升级仍须通过后续维护流程。认证密钥维护仍使用工单 03 的同锁、私有 maintenance 入口。

## 归档与静态拒绝

`.aork-plugin` 是版本 1 的 UTF-8 JSON 归档，根对象为 `{ archiveVersion: 1, members: [...] }`。每个成员为 `{ path, type: "file", data, sha256 }`；data 为规范 base64，sha256 是原始字节的 SHA-256。只允许普通文件，最多 256 个成员、32 MiB 归档、24 MiB 解码内容；不接受链接、目录条目、重复／冲突路径、绝对路径或 `..` 路径。安装器先验证所有成员，再写入暂存目录，检查完整静态图后保存初始 profile。

所有文件都必须是 manifest、声明的入口或明确资产。拒绝不兼容 SDK、外部／私有／未声明导入、计算得到的动态导入、未解析 CommonJS 依赖、未知 native addon／原生二进制及另一份 React。因此随包打入的第三方依赖只能是纯 JavaScript：带 `.wasm`、原生模块或需要在运行时解析的 `require` 的包通不过这项校验（文档预览因此不用 pdf.js，代码着色用 highlight.js 而不是依赖 wasm 的引擎）。server 和 maintenance 不进入公开资产；浏览器 ESM、CSS 和资源从当前包内容哈希路径同源加载。`.js` 和 `.mjs` 都使用 JavaScript MIME。CSS 的相对 URL／导入必须留在明确公开资产中，可将 JS、CSS 和图片放在不同包内目录。

这些约束是可验证的打包和组合规则；可信同源插件依然有页面权限，服务端插件依然是受信任代码，不能把它当作恶意代码沙箱。初始安装不运行任何插件入口，也不运行迁移。

## 公开扩展契约

manifest 的 `ui.providers` 声明独占视图候选；只有 profile 的 `ui.providers` 显式选择才能使用。manifest 另可声明 `ui.extensions: [{ id, target, order }]`。扩展 ID 在包内稳定，profile 使用 `plugin-id:extension-id` 设置 `order` 和 `hidden`。排序先按显式 order（未配置时使用声明值），再按完整稳定 ID；安装与注册先后顺序没有选择权。

SDK 0.1.0 支持的扩展目标包括 `aork.workbench.navigation@1`、`aork.workbench.header@1`、`aork.workbench.toolbar@1`、`aork.workbench.menu-items@1`、`aork.workbench.notification-sources@1`、`aork.workbench.rail-sections@1`、`aork.workbench.conversation@1`、`aork.workbench.inspector-tabs@1`、`aork.settings.sections@1`、`aork.agent.settings.sections@1`、`aork.sessions.input-extensions@1` 和 `aork.sessions.draft-actions@1`。作者通过 `context.registerExtension(id, Component)` 注册，通过 `runtime.renderExtensions(target)` 组合。默认工作台与示例使用同一契约；每项扩展有自己的错误边界。主题与语义图标同样由 profile 明确选择，其设置和扩展呈现偏好纳入图哈希。

新建会话和会话输入框都提供 `aork.sessions.draft-actions@1`。扩展从 `@aork/contracts/input` 的 `SessionDraftContext` 读取当前草稿、附件存在状态和禁用状态，通过 `replaceText` 修改草稿。异步操作结束时需检查草稿和会话是否仍匹配。可参考 [Bots 的提及操作](../plugins/bots/src/mention.tsx)。

bootstrap 返回 API、SDK、Host 代次、当前图哈希及内容哈希资产。命令携带当前图哈希；旧图请求得到 `RELOAD_REQUIRED`，处理器不会执行。安装新包不会自动刷新旧页面、自动选择新 UI 或接管已有运行环境。

### 右栏面板类型

`aork.workbench.inspector-tabs@1` 的每个扩展声明一种可以打开的右栏面板类型。清单里可以给类型写：

| 字段 | 含义 |
| --- | --- |
| `label` | 类型的名称，也是标签在正文设置标题之前的标题 |
| `icon` | 语义图标 ID，由所选图标提供者解析 |
| `description` | 开始页上名称下面的一行说明（类型不超过四个时显示） |
| `multiple: true` | 每次打开都是一个独立的标签，以 `tab.content` 为身份；省略时整个区域只有一个实例 |
| `opensWith` | 哪一个选择键出现时打开这个类型，例如 `file`、`preview` |
| `triggerOnly: true` | 只通过 `opensWith` 对应的触发键打开，开始页和新建标签页不列出该类型，空右栏也不自动打开它。已保存的具体详情仍可恢复 |
| `defaultContent` | 多实例面板的默认页标识。改成 `triggerOnly` 后，保留这个标识可在恢复布局时移除旧的默认页 |

面板正文经 `context.registerExtension(id, Component)` 注册，渲染时收到 `@aork/contracts/workbench` 的 `InspectorTabContext`：布局上下文，加上 `tab`——`id`、`sessionId`、`kind`、`content?`、`floating`，只在标签关闭时中止的 `signal`，`open(trigger, content, { replace? })`、`close()` 与 `setTitle()`。它是纯呈现上下文，每次布局渲染都会重建，所以副作用以 `tab.id` 或 `tab.content` 为键而不是对象本身。切换到别的标签、收起右栏、切换会话都会卸载正文，但不中止 `signal`；只有标签关闭才中止——正文据此结束它拥有的东西（一个页面、一个进程），并丢掉为之保留的状态。`open` 只点名触发键而不点名别的插件：内容会交给所有声明了该 `opensWith` 的已安装类型。

默认发行包的开始页提供文件、终端、浏览器和预览。点击工作流图、会话记录或运行进度中的具体 Agent，右栏会打开对应的详情标签。`plugins/browser` 是不带服务端的最小例子，右栏的完整规则见[工作台导航](workbench/navigation-and-reading.md)。

文件视图使用独立公开 `aork.workspace.files@1` 契约，由 workspace 插件的 `files-section` 扩展——`aork.workbench.inspector-tabs@1` 上的「文件」面板类型——经 `runtime.renderView` 组合。文件视图收到的 `FilesViewContext` 在作为右栏面板显示时带 `tab`，它据此经 `tab.open('preview', path)` 请求预览，而不引用预览插件。独立提供者通过通用 `runtime.resource` 访问 workspace 所有的文件接口；替换界面不会改变目录或写入许可。参见[文件契约](workspace/files.md)。

## 兼容性、配置和明确授权（05）

清单和 profile 使用以下公开字段；旧 manifestVersion 1 包省略新增字段时保留单实例、无可选依赖及固定共享运行时的默认语义：

| 位置 | 字段 | 约束 |
| --- | --- | --- |
| manifest | `version` / `sdkRange` | 精确 SemVer / 可满足的 SDK 范围 |
| manifest | `dependencies: [{ id, range, optional? }]` | 必需包必须启用；可选包不存在可继续，存在时仍检查版本；必需与存在的可选边均检测环 |
| manifest | `requires`, `optionalRequires`, `provides` | 精确 `service.id@主版本`；必需服务缺失或只有其他主版本时拒绝；可选服务缺失不阻止启动；同契约同时为 server／UI 必需依赖时，必需语义优先 |
| manifest | `serviceModes: { "service.id@1": "multi-provider" }` | 省略为 singleton；同契约多个提供者须全部声明 multi-provider |
| profile | `services: { "service.id@1": "plugin-id" }` | 同契约多个启用提供者时必须明确选择，包括 Host 使用的认证服务；`context.service<T>(id)` 只返回该选择，不按注册顺序覆盖 |
| manifest | `configSchema` | Ajv 8.20.0 严格 draft-07 schema；只接受同步 schema，拒绝异步 `$async` validator；不加载远程引用、不转换数据、不注入默认值；配置省略时用 `{}` 验证 |
| profile 插件选择 | `config` | 服务端 `context.config` 的只读 JSON 快照；bootstrap／诊断隐藏其值，已认证插件管理可读取和编辑，完整原始配置仍应保管在维护者 profile 文件 |
| manifest / profile 插件选择 | `capabilities` / `grants` | 声明申请不等于授权；每项申请必须被当前 Host 支持并显式出现在该插件 grants 中，未声明 grant 也拒绝 |
| manifest UI | `runtime: { react, sdk }` | 可选 SemVer 范围，须满足 Host 共享 React 19.2.4 / SDK 0.1.0 |
| manifest UI 提供者／扩展 | `requires`, `capabilities` | 检查公开服务契约及已声明且获准的能力；提供者契约、扩展目标与稳定 ID 先静态校验 |
| profile UI | `fallbacks: { "ui.contract@1": "plugin-id:provider-id" }` | 回退也须为已启用、精确兼容的明确选择；渲染、加载或注册失败只采用该回退，无可用回退则呈现局部错误 |

当前 Host 能力表为 `diagnostics.read`、`plugins.manage`、`filesystem.read`、`filesystem.write`。文件能力供工作区文件服务实施，实际目录范围与写入占用检查仍由所属服务强制；能力清单不构成文件系统或进程沙箱。插件不能提供 Host 保留的 `aork.plugins.diagnostics@1` 服务来获得权限。

同一包的提供者／扩展 ID 不可重复，profile 扩展偏好不可指向未知或重复项。独占视图必须显式选择；安装多个候选不会触发切换。配置或权限失败发生在入口导入之前。独立作者构建拒绝 Host／其他插件私有实现、Fastify、Cordis、数据库驱动及 `node:sqlite`；公开 SDK 和 `@aork/contracts/*` 是跨所有权调用入口。纯 JS 查询构造不等于打开数据库连接。预构建产物仍受归档导入规则约束；源码检查无法证明被任意第三方打包器嵌入的所有代码来源，可信插件边界保持不变。

## 受保护的诊断界面

默认 `plugin-diagnostics` 通过 `aork.plugins.diagnostics@1` 公开服务读取只读图摘要，通过已认证 `plugins.diagnostics` query 返回结果。它提供可替换的同名 UI 契约与设置扩展；默认工作台的“设置”对话框组合 `aork.settings.sections@1`，没有增加插件独立导航或 Host 固定管理页面。未认证查询仍由 Host 拒绝。

被拒绝的初始安装或 profile apply 把一条安全报告保存在实例的 `plugin-preflight.json`，同时保留原 profile 和有效目录。报告包含包、版本、故障代码、契约原因与修复动作；`doctor` 及授权后的“设置 → 插件诊断”均显示它。报告不包含配置值、数据派生的配置键、解析失败的输入、异常 cause、启动 Token 或认证密钥。已有报告不使从未启动的实例失去初始安装资格，维护者可修正归档／profile 后重新安装；运行 doctor 会打开数据库，因此仍应在所有初始安装完成之后运行。

## 配置、生命周期与界面组合

默认 `plugin-management` 拥有已认证 `plugins.management` 查询及 `plugins.configure`、`plugins.setEnabled`、`plugins.compose` 命令，通过明确声明并授权的 `plugins.manage` 访问 Host 保留机制。插件不能提供 `aork.plugins.management@1` 来绕过权限；SDK accessor 同时检查声明与实际 grants。它提供同名 UI 契约作为设置扩展；设置按钮和对话框本身通过 `aork.settings@1` 替换。管理界面损坏只显示局部错误，不撤销认证或停止其他服务器能力。

配置使用同步 configSchema 校验，包括停用插件；没有 schema 的插件只接受空对象。未知命令字段、无效值和未声明配置均拒绝。已认证管理查询可读取当前配置，bootstrap 和诊断仍隐藏配置值。清单包含全部已验证的发行及安装候选；首次选择必须明确 ID 与精确版本。启用不会自动补发 grants 或启用依赖；停用会一并停用依赖消费者。停用当前 UI 提供者前须先选定其他提供者，或声明兼容回退。历史状态、OwnerRepository 和工作区目录均保留。

每个 server Plugin 的 Cordis scope 拥有服务、查询、命令、资源、effects 和释放函数；SDK 显式捕获同步或异步释放失败，关闭受影响入口并保留安全诊断。清理失败或部分回滚失败会保持整个受影响依赖闭包关闭，禁止继续破坏性修改。停止、依赖撤销和激活中途失败走同一释放路径。重配置只处理变化插件及其消费者；异步命令、查询和资源的 owner lease 会覆盖实际执行与清理，HTTP 客户端断开也不提前释放物理写入。失败释放候选作用域并恢复先前有效图，profile 保持原值。不替换模块文件，不执行 HMR。任意 Node 资源仍由可信插件作者通过 `context.effect` 纳入释放。

`plugins.compose` 接受完整公开 `profile.ui`，持久化明确兼容的 provider／fallback 及扩展稳定 ID 的顺序与显隐。主题和图标使用 `aork.ui.theme@1`／`aork.ui.icons@1`。纯 UI 组合不重启认证、工作区或 Agent 服务，不响应 Interaction，不删除数据。变化生成新图版本；旧页面命令和携带旧图版本的查询得到 `RELOAD_REQUIRED`。客户端激活失败或撤销时先使公开 context 失效，迟到注册无法复活贡献；浏览器撤销注册、订阅、监听、样式和临时资源并要求刷新；刷新重新读取 bootstrap、身份和状态。

公开 `context.lifecycleGuard(authority)` 供后续运行服务接入。`authority.acquireChange(affectedPluginIds)` 必须原子持有运行接单屏障，返回 `{state:'idle'|'busy'|'unknown', release}`，保持至 reconfigure 或回滚结束；只有明确 idle 才继续。SDK 请求 lease 同时阻止受影响插件有异步工作时释放作用域。运行权威首次出现前仅表示尚无已接入托管运行；出现过的权威 ID 持久保存，缺失、异常、未知或 busy 均拒绝服务变更，不根据 TTL 或心跳推断停止。释放屏障异常时受影响入口保持关闭并产生安全诊断。这里未启动真实 Run，不能作为运行中排空验收；工单 11／31 将接通 Run、Claim 和完整排空。

全部正常 UI 不可用时，停止 Host 后用维护者保存的完整 profile 执行 `pnpm aork profile apply <file> --data-dir <directory>` 再启动。维护入口取得同一 OS 独占锁，校验静态图后读取公开 persistence 声明，以 allowMigrations:false 绑定现有模式；不调用 activate，不执行 DDL，失败保留原 profile。它可恢复已有组合或首次选定已安装且无需迁移的候选。Host 在 SQLite 同一事务保存 profile 及曾选择的 ID／版本历史；删除 profile 条目也不能绕过版本维护门禁。已有状态但没有可确认版本历史的新 ID 拒绝接管。冲突 schema、新归档安装和已有 ID 更换版本仍属于后续维护工单。首次成功启动之后的普通启动沿用已存在的 schema。诊断 profile 省略配置，不能代替维护者保管的完整源文件。可信同源 UI 和 server 插件不是恶意代码沙箱。

已初始化的实例可以在停止 Host 后使用 `pnpm aork plugin enable <id> <version> --data-dir <directory>` 启用已安装的精确版本。该命令在同一实例锁下验证组合，沿用现有配置和授权，在同一个 SQLite 事务内为指定插件初始化 schema 并保存启用状态。有迁移记录的插件会按现有的版本和校验和验证。正常启动 Host 后加载插件。

本机 CLI 还支持 `pnpm aork plugin enable <id> <version> --data-dir <directory> --on-restart`，限默认发行组合中无需能力授权的插件，不接受 `--grant`。它只写入一份包含目标 ID、版本和包哈希的本地请求，不连接正在运行的数据库。每个数据目录同时只能有一份请求。需要取消时，在重启前移除该目录的 `plugin-enable-on-restart.json` 即可。

下次启动时，Host 取得实例锁后、激活插件前消费一次请求，按离线启用规则检查已存组合和插件表。包内容发生变化或检查失败时，保留原组合，将原因写入预检报告。以前的失败报告不会触发自动启用，已有表升级仍需独立维护。

已有实例安装新归档、升级版本（34）及全部业务界面独立替换验收（35）仍待后续工单。

`access rotate` 按当前显式授权服务选择派发，独立认证提供者的密钥维护不会误发给包顺序中的第一个插件。`access recover` 在不导入普通入口的情况下识别并停用其他认证服务提供者，恢复发行版默认服务绑定、登录／退出视图及其回退，再调用默认提供者的私有恢复入口；若剩余组合还有其他静态错误，则不保存新 profile。
