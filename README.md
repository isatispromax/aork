<img src="apps/web/public/assets/aork-mark.svg" width="64" height="64" alt="" />

# Aork

Aork 是由插件组成的个人远程 AI 工作台。当前本地实现覆盖工单 02–15：真实 Host、独立插件、公开 UI 装配、dsh 风格的 Token 访问控制、持久化工作区（顶层组织单位，绑定服务器目录）、文件浏览编辑、Agent Profile 与加密手动凭据、Session 历史（可归档，并按闲置天数自动归档）。现已通过实际外部 ACP 测试进程完成 Run 的原子受理、初始化、原生会话创建、持久工作区占用和确认结束。已接通文本 Turn、持久化流式回答、工具报告、持久队列、一致快照与断线重连、权限请求单次响应及真实取消。权限响应完成本地写入只显示“已发送响应”，不表示 Agent 已应用批准。默认发行组合现带 `providers-acp` 插件：Claude Code、Codex、Gemini CLI、Antigravity、CodeBuddy、GitHub Copilot CLI、DeepSeek Harness、Grok Build、Hermes Agent、Kimi Code、MiniMax Code、Oh My Pi、OpenCode、Qoder CLI 与自定义 ACP 命令共 15 种 Agent 类型在服务器上被发现，「设置 → Agent 配置 → 应用管理」在执行宿主上检查版本，并为支持的安装来源提供安装、升级与卸载。已有发行组合可以在「设置 → 插件」启用 `agent-applications`。Git 功能尚未实现；默认组合启动不代表完整产品已完成。

默认组合包含 [Bots 插件](docs/bots.md)，支持独立主目录和文件管理、按需导入、记忆整理、协同群聊、事项转交、Worker 工作树和自动化。已有实例请按说明启用。

## 本机运行

使用 `.node-version` 指定的 **Node 24.22.3** 和 **pnpm 10.30.2**。依赖为精确版本和提交的 lockfile。原生依赖 `better-sqlite3`、`fs-ext` 需要相应 C/C++ 编译工具，不要跨 Node ABI 复用 `node_modules`。

```sh
pnpm install --frozen-lockfile
./dev                  # 启动 Web 开发，修改源码后自动重建并刷新页面
./dev desktop          # 启动桌面开发，修改源码后自动重建并重启桌面
./build                # 检查或构建 dist/
./build desktop        # 构建并验证 Host 输入，打包到 apps/desktop/release/
```

在 macOS 和 Linux 上，两个脚本会查找本机已安装的指定 Node 版本。也可以用 `AORK_NODE` 指定执行文件。在正确的 Node 环境中，等价命令是 `pnpm dev`、`pnpm dev:desktop`、`pnpm build` 和 `pnpm build:desktop`。需要完整重建时加 `--force`。

Web 开发默认用 `.aork/personal`，桌面开发默认用 `~/.aork/desktop`。可用 `--data-dir` 指定其他数据目录。每次启动会输出本次的构建指纹，一个成功生成的快照对应一个运行实例。构建期间仍可使用上一次成功构建，构建成功后才重启。Web 终端的访问链接打开后，同一标签页会在后续重启时自动刷新。桌面开发会打开本机 Host，已有同数据目录的桌面进程时，请从托盘退出旧进程一次再启动。[桌面开发与打包](docs/desktop/shell.md#启动)

只运行已构建的发行目录时，使用 `pnpm start --data-dir .aork/personal --port 6688 --insecure-loopback`。

本地启动输出中的 `accessUrl` 是当前 Host 的访问链接。打开它，浏览器以 303 跳转到干净的工作台地址并保存 HttpOnly 会话。没有授权的浏览器只看到由所选认证 UI 提供者渲染的访问提示页，应重新打开终端链接；页面没有账号、密码或 Token 输入表单。

默认 Cookie 使用 Secure、HttpOnly、SameSite=Strict、Path=/。`./dev` 默认在回环地址使用 HTTP。直接用 `pnpm start` 启动本机 HTTP 时，需要加 `--insecure-loopback`，只允许绑定 `127.0.0.1`／`::1`。启动配置会持久化；生产启动可用 `--no-insecure-loopback` 关闭明文模式，并通过 `--public-origin https://workbench.example` 固定 HTTPS 公共来源。Cookie 安全标志不依赖可伪造的转发请求头。本轮只在本机 macOS 验证，尚未部署或验收 Linux、HTTPS 代理与远程服务器。

数据目录保存 SQLite、绑定配置及精确 profile。首次启动读取 `profiles/personal-server.json`，之后使用数据库中的组合；显式 `--host`／`--port` 成功启动后会保存。一个数据实例只允许一个 Host 或维护命令取得 OS `flock`；进程暂停不会释放锁，崩溃后由 OS 回收。数据只支持本机文件系统，运行时不要删除或替换 `host.lock`。

运行中的 Host 有一条显式停机通道：向它的标准输入写一行 `shutdown`，它按既有停止语义优雅关闭——停止接单、等待运行停止后才释放工作区占用、关闭存储与传输，然后以成功状态退出并释放数据目录锁，下一个 Host 可以接管同一数据目录。外部信号 SIGINT 与 SIGTERM 触发同一套关闭流程。拉起它的父进程消失时（标准输入通道随之结束），宿主按同一套关闭流程自行停止，不留下占着数据目录锁的孤儿；交互式终端上用户自己结束标准输入（Ctrl-D）不是父进程消失，宿主继续服务。

独立预构建插件可在**首次 Host 启动之前**通过 `pnpm aork plugin install <archive> [--profile <file>] --data-dir <blank-directory>` 安装。安装只增加候选；显式初始 profile 才选择独立布局、扩展、主题与图标。已有数据库或其他历史状态一律拒绝，停止 Host 不能代替完整维护安装。[独立插件说明](docs/plugins.md) 包含作者构建、公开 CLI、Quiet Aork 示例与归档格式。

## 通过 SSH 部署工作台

桌面端打开「Aork → 工作台配置…」，安卓端打开「应用选项 → 通过 SSH 部署工作台」。输入 Linux 服务器地址、SSH 账号和工作台端口，核对主机指纹后即可部署并连接。两端可分别部署，也可以接入同一台远程宿主。已有工作台可在「SSH 配置 → 检查更新」中对比版本并安装客户端内置的新版 Host。[服务器要求与操作说明](docs/ssh-deployment.md)

## 桌面外壳

`apps/desktop` 是 Aork 的桌面外壳，一个 Electron 应用。它把一个窗口指向某个 Host——自己启动的本机宿主，或用户另行部署的远程宿主——加载该 Host 提供的插件 Web UI，自己只提供窗口外壳、托盘常驻、系统通知、深链接、宿主切换、自动更新接线与进程编排。工作台的界面全部由插件经公开契约提供，外壳不持有任何业务界面，不新增 preload 桥，也不引入 IPC 契约。

界面永远来自目标 Host：外壳不打包工作台，远程模式下客户端与服务端没有版本偏差，离线不可用。外壳自己启动本机宿主，用独立的数据目录 `~/.aork/desktop`，与命令行维护所用的目录分开。接入远程宿主只需填一次地址、粘贴一次启动链接，走宿主既有的 Token 交换路由；手动接入的 HTTPS 证书走系统信任链。通过 SSH 部署的工作台单独固定证书并隔离会话。关掉窗口只是收进托盘；从托盘退出时外壳向宿主写一行显式停机指令，宿主按同一套关闭流程优雅停机并释放数据目录锁。v1 只做 macOS，先出未签名包。

[桌面外壳说明](docs/desktop/shell.md) 记录启动、远程接入、退出语义、数据目录、深链接与通知的完整行为。

## 安卓应用与手机浏览器

在电脑上打开「手机接入」，开启局域网接入并生成配对码。使用 Aork 安卓应用扫码，核对两端的六位确认码，在电脑上允许配对。已有可信 HTTPS 地址的 Host 也可以为手机浏览器生成独立邀请。工作区、会话和运行实例由同一个 Host 持有，手机离线或锁屏不会结束任务。

用 Android Studio 打开 `apps/android`，或在仓库根目录执行 `./build android` 构建 Android 10 以上的测试 APK。安装说明、设备管理、网络要求和验收步骤见[移动接入](docs/mobile-access.md)。

## Token 与浏览器授权

每个 Host 运行实例生成 32 字节随机、base64url 编码的启动 Token，只通过本地启动输出给维护者。它不进入公共 bootstrap、诊断、错误、请求 URL 日志、浏览器存储或 WebSocket URL。普通页面刷新保留当前 Token，重启生成新的启动 Token。仅精确根路径 `GET /?token=…` 接受它；比较采用常量时间，成功后只写签名 Cookie 并以 303 跳转到 `./`，同时设置 no-store 和 no-referrer。查询、命令和 WebSocket 不接受 URL Token 作为凭据。

签名密钥与稳定的单实例主体独立持久化。Cookie 包含经 HMAC-SHA256 签名的版本、随机会话 ID、规范来源和时间戳；验证 canonical base64url、签名、来源、签发时间、绝对 30 天有效期及持久会话撤销记录。Cookie 名带来源摘要，不同 localhost 端口不会互相覆盖。相同公共来源上的有效 Cookie 可跨 Host 重启使用；旧启动链接不因此继续有效。已授权浏览器打开过期／错误启动链接，只清理 URL，不重新发放授权。

Aork 保留每浏览器的持久退出：`auth.logout` 在服务端撤销当前会话，刷新／重启后仍拒绝访问。退出响应和匿名 bootstrap／状态响应均不写认证 Cookie，避免迟到响应覆盖之后的新授权；残留的已撤销 HttpOnly Cookie 没有访问权。最多保留 160 个有效浏览器会话，达到容量后拒绝发放新会话，已有会话继续有效；匿名访问不占用会话容量。无效 Token 尝试按实际连接地址每 15 分钟最多 5 次、全局最多 20 次，限流持久化。

Host 强制查询和命令授权，业务插件不能靠声明 `public` 绕过；只保留认证提供者的 `auth.status` 公开查询。命令校验规范 Origin 及会话绑定 CSRF。Token 交换另校验 Host、Origin（若存在）和跨站来源；不从请求 Host 或 X-Forwarded-* 推断允许来源。WebSocket 升级使用 Cookie 并先校验 Origin 和身份；本票尚无事件流，已授权合法升级返回 426。后续事件工单沿用该强制边界。

界面通过公开 `aork.auth.login@1`／`aork.auth.controls@1` 契约装配提示页和退出控件，profile 可选择其他提供者。公开 runtime 提供查询缓存及可撤销轮询订阅；认证失败，或每 5 秒／窗口聚焦检查发现撤销后，会丢弃在途受保护结果、清除缓存、停止订阅并重新显示所选访问提示。仅认证 UI 故障不会撤销其他有效浏览器；认证服务故障则保持拒绝业务访问。

## 工作区

授权后进入工作台。工作区是唯一的顶层组织单位，创建工作区登记服务器上一个已存在的绝对路径目录（要求服务器可读写），同一目录只登记一次，再次添加会回到已有工作区。目录通过应用内自绘的 macOS 风格目录选择器选取：窗口栏（红绿灯关闭即取消）、工具栏返回/前进与当前目录搜索过滤、收藏栏（主目录/桌面/文稿/下载）、「前往文件夹」路径输入（含 `~` 展开，⇧⌘G 聚焦）、默认隐藏 dotfiles 可切换；单击文件夹会向右展开下一列，左侧保留已浏览的层级。↑/↓ 移动选择，←/→ 在列之间移动，「选择」确认当前文件夹，Esc 取消。左栏工具栏的「添加工作区」直接打开该选择器，没有单独的新建表单：确认文件夹即完成登记，工作区以该文件夹命名（需要改名时用「重命名」），随后直接进入该工作区的新建会话；目录不符合要求（如服务器不可写）时错误留在选择器内，可改选其他目录。左栏是 dsh 形态的单一工作区浏览器：工作区行是分组头（文件夹图标，悬停换成折叠箭头，整行点击展开/折叠），会话嵌在各自工作区之下，登记已删除的会话归入末尾的「未分组」；行悬停出现 ···（重命名、删除工作区，右键是同一菜单）与新建会话按钮，停留片刻出示路径卡片（创建时间、复制路径）；视图菜单切换 按工作区 / 按工作区树 / 单列表 与 最近更新 / 手动排序（目录树按注册路径的祖先嵌套，折叠状态记忆）；拖拽行可排序（`workspace.reorder`，服务器持久），落到后代行时由最近的同级祖先接住。重命名要求名称唯一；删除工作区只解除登记，目录与会话历史保留，存在活跃运行时拒绝删除。工作区没有归档态，也没有中央工作区页面：未选中会话时中间就是新建会话界面，其工作区选择器同样可以「添加工作区…」。详细公开命令、回执、事件与持久化边界见[工作区说明](docs/workspace/workspaces.md)。

**升级说明：本次 schema 变更不做数据迁移。** 升级到本版本必须先清空数据目录再重建（旧数据库会因迁移校验不一致拒绝启动）；此前的外部目录登记记录不会保留，需要保留的登记路径请自行备份，重建后通过目录选择器重新登记。本次同时移除了工作区的只读/可读写（access）字段与归档态（`status`、`workspace.archive`），旧记录不做兼容读取。会话插件的原生历史表不再使用，但它的建表语句留在迁移声明里不变，已有数据目录可以继续启动；其中残留的两个已退役界面选择（`aork.sessions.recovery@1`、`aork.sessions.native-history@1`）会报告为诊断，重新应用 profile 即可去掉。

默认工作台是三栏：左栏容器（`aork.workbench.sidebar@1`）是 dsh 形态的单一工作区浏览器（`aork.workspace.navigation@1`）：工作区行是分组头，会话行由 sessions 插件经 `aork.sessions.rows@1` 提供并嵌在各自工作区之下（按工作区/按工作区树/单列表、最近更新/手动拖拽排序、置顶、重命名、复制会话 ID、交接、搜索与 +5 步进分页），工具栏带搜索、视图选项与添加工作区；中间是会话详情，未选中会话时是新建会话界面，右栏容器（`aork.workbench.inspector@1`）由默认停靠外壳（顶部 tab 条、引导页、分屏与浮动，布局按会话保留在浏览器本地）呈现，各插件经 `aork.workbench.inspector-tabs@1` 贡献面板类型，默认发行包带四种：文件、终端、浏览器与预览。终端在所选工作区的目录里运行你自己的登录 shell（支持 macOS 和 Linux 宿主，不占用也不检查工作区占用）；浏览器在带沙箱的框架里浏览 HTTP(S) 页面，地址历史由面板自管并按会话保存在浏览器本地，保存的地址不会自动加载；预览把工作区文件按本来的样子显示——Markdown（消毒后渲染）、带高亮和行号的源码、图片、PDF，以及只在 `sandbox="allow-scripts"` 的隔离框架里渲染的 HTML，Office 与表格文件不预览。右栏的规则见[工作台导航](docs/workbench/navigation-and-reading.md)，终端见[终端面板](docs/workbench/terminal.md)。三个区域都能单独替换容器，并各有自己的扩展点；右栏开关与宽度偏好按区域而非文件命名，旧记录会被兼容读取。

「文件」面板是 dsh 形态的工作区文件页：惰性展开的目录树（首次展开才读取，目录优先、自然排序，`.` 开头的条目默认隐藏，开关按工作区记住）、边输入边出的文件名/路径搜索（结果剪枝成树并高亮，不进入 `.git`、`node_modules` 等目录），顶部是常驻搜索框，其下是根路径与 重新读取 / 更多操作（新建文件、上传文件、复制路径收在该菜单里）。点文件在预览面板里打开；行菜单提供 编辑、下载、复制路径（目录为 新建文件、上传文件到这里、复制路径）。编辑在面板内的编辑器里进行，文本最多 256 KiB，传输最多 8 MiB；越界、目录替换及过期编辑由服务端拒绝。编辑器只显示源码（包括 HTML），下载强制附件；渲染交给预览面板。树的状态按标签保留，切换标签不重新列目录。文件不自动登记为产物或归因于 Agent；真实 Run 持有的工作区占用已接入同一许可。公开资源接口和写入许可边界见[文件说明](docs/workspace/files.md)。

## Agent 配置与凭据

发行包默认带 `providers-acp`，注册 Claude Code、Codex、Gemini CLI、11 种自带 ACP 模式的常用 Agent CLI 与自定义 ACP 命令，共 15 种 Agent 类型（清单见[Agent 配置说明](docs/agents-runtime/profiles-and-credentials.md)）。新建会话界面的输入卡片右侧是 **Agent 类型芯片**：选定一种类型后，它的默认 Profile 在首次使用时自动创建；菜单只列出已检测到的 Agent，缺少适配器时可前往「设置 → Agent 配置 → 应用」安装；服务器账号未登录的类型标为「需要先登录」，其类型行（尚无已保存配置且默认认证为 `host-login` 时）或配置行直接给出登录命令（仅 `native-oauth` 或非本机登录默认的类型需先保存配置），「设置 → Agent」也给出；同一类型仍可在「设置 → Agent」保存多个 Profile。`agent-profiles` 管理 Provider 检测、Profile 校验、脱敏状态和使用独立主密钥加密的手动 API 凭据。主密钥、原生 OAuth 目录和公开接口见[Agent 配置说明](docs/agents-runtime/profiles-and-credentials.md)。

## 会话与历史

新建会话界面是一句按时段的问候、一个工作区芯片和一张输入卡片：工作区芯片仍是可搜索的选择器（可直接「添加工作区…」），未选工作区时输入卡片本身就是工作区选择器，输入卡片的「+」可附加工作区文件、产物版本与本次运行的工具。回车即发送——创建 Session、启动它的 Agent、就绪后套用所选的模式与模型，然后发出首条消息，等待启动期间可以停止；Session 的标题取自这条首条消息。已建成的 Session 可通过 URL、刷新和重启恢复同一身份。界面展示实际 Agent、工作目录和运行状态；目录缺失也不抹去记录。会话行菜单可以置顶、重命名和归档（运行未确认结束时不能归档）；已归档的会话从工作区浏览器移到「设置 → 会话」，顶部 ··· 菜单的「已归档会话…」直达，在那里可以恢复，或点标题打开只读视图。自动归档按「距最后一次活动」的天数判定（发送消息、收到回复、重命名都算活动），默认 7 天，同一处可选不自动归档、1／3／7／14／30 天或自定义 1–3650 天；置顶的会话、运行尚未结束的会话，以及还有排队输入的会话不会自动归档，恢复会话算作一次活动。会话页是居中的阅读列：每轮是用户气泡、过程分组（思考行、计划行、子代理行、工具行；分组完成后折叠为「工作了 N 秒」，工具行展开为输入与输出卡）和助手 Markdown，输入卡片吸底，其上依次是接管输入框的审批卡（拒绝／仅允许／总是允许，Enter 允许、Esc 拒绝）与提问卡（跳过／发送回答）、待发队列与任务停靠条。会话行、创建、详情及输入、消息、工具状态均通过公开契约独立替换。启动回执仅表示受理；ready 仍持有目录写入权，确认进程组与登记任务停止后才释放。浏览器关闭不结束运行，重启后的不确定占用保持阻塞。运行结束后再发送消息会自动启动新的 Run：Agent 支持加载时续接原生会话，否则新建上下文并随首条消息附上近期对话；没有单独的「恢复原生会话」命令。公开接口和边界见[会话说明](docs/sessions/history.md)、[运行生命周期](docs/sessions/run-lifecycle.md)、[原生续接](docs/sessions/native-resume.md)与[文本轮次及取消](docs/sessions/turns.md)。

## 本地维护

先停止 Host，再用同一个数据目录维护：

```sh
pnpm aork doctor --data-dir .aork/personal
pnpm aork profile show --data-dir .aork/personal
pnpm aork profile apply profiles/personal-server.json --data-dir .aork/personal
pnpm aork plugin enable agent-proxy 0.1.0 --data-dir .aork/personal
pnpm aork access rotate --data-dir .aork/personal
pnpm aork access recover --data-dir .aork/personal
```

`doctor` 静态校验清单、SDK、依赖／契约版本、配置、明确授权及 UI 主选择／回退，列出发行包与独立候选，不执行 server 插件。失败保留原 profile 与有效目录；上次被拒绝的候选也可在授权后的“设置 → 插件诊断”查看包名、原因和修复动作。诊断与 bootstrap 隐去私有配置值；配置源文件由维护者保管。`profile apply` 可修复配置、启停与 UI，也可显式首次选择已安装且无需 DDL 的精确候选；不安装或下载新归档。已选 ID 的版本历史永久保留，更换版本或缺失／冲突 schema 会拒绝并要求后续维护。“设置 → 插件管理”提供受保护的配置、启停、界面提供者及扩展排序／显隐。纯 UI 变化只要求刷新，不重启服务器服务。运行服务通过公共生命周期门禁持有明确 idle 的接单屏障，busy／unknown／权威失联均拒绝服务变更。工单 02 的旧 profile 需显式 apply 当前组合或执行 access recover，以纳入新增退出控件契约。

在已初始化的实例里第一次启用需要建表的插件时，先停止 Host，再运行 `plugin enable <id> <version>`，然后正常启动。命令使用已安装的精确版本，将该插件的初始数据库结构和启用状态一并保存，沿用当前实例的配置和授权。已存在的数据库结构按原校验和验证。

`access rotate` 轮换所选认证插件的签名密钥并撤销全部浏览器会话；稳定主体不变。`access rotate` 依据显式服务选择调用当前认证所有者。`access recover` 停用其他认证提供者，恢复当前发行组合默认认证服务绑定、认证 UI 及其回退。Host 只在持有同一实例锁时调用插件声明的独立 `maintenance` 入口，密钥／会话格式由认证插件所有；普通 server 激活已失败时仍可维护。坏掉的包本身需要本地修复，其他 profile 故障先用 doctor/profile apply 处理。维护不提供公网管理、密钥恢复或 Token 读取接口。重启后从新的本地输出取得访问链接。

Token 链接交换流程参考 dsh；每浏览器退出、持久撤销和同锁本地恢复是 Aork 另外保留的要求。没有复制 dsh 的 `/connect` API Peer 通道。

## 验证

```sh
pnpm typecheck
pnpm check:boundaries
pnpm test
pnpm exec playwright install chromium
pnpm test:browser
```

测试经过真实 Host、默认插件、SQLite 和公开 HTTP／本地维护入口。覆盖 Token 错误／重复／合法交换、303 清理、Cookie 属性与来源隔离、跨重启授权和退出撤销、CSRF／Origin／WebSocket 拒绝、限流、会话容量、认证故障与本地恢复。浏览器还检查替代认证 UI、跨标签页缓存／订阅撤销、延迟 bootstrap／状态／退出响应、390px 和可定位故障。每轮浏览器测试创建独立临时数据实例。故障只在复制的真实产物中引入，不增加产品测试后门。进程锁回归会暂停实际 Host 31 秒，再验证第二实例被拒绝及崩溃后可重启。终端的单测在 macOS 和 Linux 上真实启动 shell，验证启动报告、起始尺寸、环境白名单、退出状态、后台任务清扫与强制关闭后的确认。

## 工程边界

| 位置 | 职责 |
| --- | --- |
| `apps/server` | 启动、装配、同锁本地维护分发 |
| `apps/android` | 安卓外壳、配对、设备上的文件选择和下载、后台提醒 |
| `apps/web` | 引导、共享模块加载、访问强制及最小错误兜底 |
| `apps/desktop` | 桌面外壳：窗口、托盘、通知、深链接、自动更新、宿主切换与进程编排；不持有业务界面，不新增 preload 桥与 IPC 契约 |
| `packages/sdk` | 0.1.x 公开 server/client/maintenance 契约与静态校验 |
| `packages/kernel` | 静态图、显式 UI 选择、私有 Cordis 作用域与独立维护入口加载 |
| `packages/storage` | 唯一 SQLite 写连接、WAL、Drizzle、配置及插件作用域状态 |
| `packages/transport-http` | 固定命令／查询／有界字节资源入口、来源与身份强制、内容哈希资产 |
| `packages/ui` | 公开视图组合、主题／图标、缓存／订阅、作用域和错误边界 |
| `plugins/auth-single-user` | 启动 Token、签名 Cookie、单实例主体、持久会话／限流、本地密钥维护、认证 UI |
| `packages/contracts` | 所属领域的公开版本化数据／语义服务契约 |
| `plugins/workspace` | Workspace schema、迁移、Drizzle 编译、目录校验与浏览、文件服务／写入协调、命令与可替换浏览界面 |
| `plugins/plugin-diagnostics` | 受保护的诊断查询、可替换诊断视图及设置扩展 |
| `plugins/bots` | Bot 主页、导入、记忆、事项、群组、Worker、连接器和自动化 |
| `plugins/sessions` | Session 身份、Run／Turn 投影、文本受理、流式消息／工具报告、取消、思考／计划／提问／子代理行、任务停靠条与待发队列及公开会话视图 |
| `plugins/runtime-acp` | ACP initialize／new／prompt／cancel、持久操作意图／事实、活响应通道、真实响应写入观察与有界协议流 |
| `plugins/interactions` | 权限请求投影、一次性响应领取、授权查询／快照及公开可替换卡片／审批表单 |
| `plugins/runner-local` | 受管 POSIX 进程组、受控环境及登记任务的停止确认 |
| `plugins/plugin-management` | 受保护配置／启停／界面组合及可替换管理视图 |
| `plugins/agent-profiles` | Provider 注册、Profile 与不可变值快照、加密手动凭据、Agent 配置入口 |
| `plugins/agent-applications` | 执行宿主上的 Agent 安装检测、版本检查、安装、升级和卸载 |
| `plugins/providers-acp` | Agent 类型目录、执行宿主程序发现与受管安装、登录状态观察 |
| `plugins/workbench` | 默认三栏布局（左栏/中间/右栏容器）、公开 home 子视图、主题与图标 |
| `plugins/terminal` | 右栏终端面板：macOS 和 Linux 上的登录 shell 与伪终端、监督与清扫、输出缓冲与有界读取、生命周期守卫；浏览器端 xterm 屏幕 |
| `plugins/browser` | 右栏浏览器面板：沙箱框架里的 HTTP(S) 页面、面板自管的地址历史（按会话保存在浏览器本地） |
| `plugins/preview` | 右栏预览面板：Markdown（消毒后渲染）、源码着色、图片、PDF、沙箱 HTML，按后缀选择显示方式 |

SDK 不暴露 Cordis、Fastify 或数据库对象，Host 不导入业务插件私有实现；正常视图全部由插件提供。React、React DOM、client SDK 和 UI runtime 使用同一次拆分构建与 import map，插件不捆绑第二份 React。CSS Modules 带插件命名空间；`dist/compatibility.json` 记录实际版本、Node ABI、OS 和 lockfile 校验和。

SDK 保持 0.x，未承诺长期稳定兼容。已实现 Workspace 业务命令、身份＋commandId 回执去重及事务内持久事件；已有实例安装／升级、运行中插件维护或完整界面替换验收尚未完成。可信同源插件不构成恶意代码沙箱。

## 第三方来源与声明

右栏的停靠外壳、会话浏览器与设置层，新建会话与会话界面（问候、输入卡片、思考／计划／提问／子代理行、任务停靠条），以及终端、浏览器、文档预览三种面板，形态取自 deepseek-harness（dsh，MIT 许可，Copyright (c) 2026 DeepSeek）；任务列表、子代理行与时段问候取自 ZCode（Apache-2.0）；ACP 适配器发现、登录 shell 环境与认证重试取自 orca（MIT 许可，Copyright (c) 2026 Lovecast Inc.）与 t3code（MIT 许可）。逐段移植其实现的文件在源码里带有来源声明；其余部分按同一形态为 Aork 重写，不包含这些项目的运行时代码，也没有使用它们的插件框架。

手机配对二维码使用 `qrcode-terminal` 0.12.0 中的 QRCode for JavaScript（MIT，Copyright (c) 2009 Kazuhiko Arase）。安卓外壳使用 ZXing Core 和 OkHttp，在设备上扫码并连接用户选择的 Host。

随插件包打入的第三方库都是纯 JavaScript：`@xterm/xterm` 与 `@xterm/addon-fit`（MIT，终端）、`marked`（MIT）与 `DOMPurify`（MPL-2.0 或 Apache-2.0，Markdown 渲染与消毒）、`highlight.js`（BSD-3-Clause，源码着色）。

工作流阶段轨道改编自 ZCode（Copyright 2026 Z.AI Co., Ltd，Apache-2.0）。会话插件随包附带[许可](plugins/sessions/third-party/zcode/LICENSE)和[移植声明](plugins/sessions/third-party/zcode/NOTICE)。

