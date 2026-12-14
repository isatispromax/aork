# Agent Profile 与服务器凭据

`agent-profiles` 插件提供 `@aork/contracts/agent` 的 Provider 注册表、Profile 快照及服务器 Credential Broker，并通过 `aork.settings.sections@1` 提供 Agent 设置分组。默认发行组合启用 `providers-acp`，它注册 `claude`、`codex`、`gemini`、下文「自带 ACP 模式的 CLI」里的十一种类型与 `custom`，共 15 个真实 Agent 类型；设置中的空状态表示该插件未启用，而不再表示 Claude 或 Codex 不可用。测试只在临时发行组合中加入可控测试 Provider，不向默认组合加入模拟 Agent。

## Provider 与 Profile

一个 `aork.agent.providers@1` 服务维护多个动态 Provider 定义，Provider 插件声明依赖后调用 `register()` 并在自身生命周期结束时调用返回的 disposer。重复 Provider ID 被拒绝。Provider 定义包含版本、参数校验器、认证方式、检测函数，以及服务器固定的 ACP stdio 启动描述，或者在启动前于执行主机上动态发现启动描述的 `resolveLaunch`；还可声明受管安装来源、登录命令、说明与默认认证方式。浏览器只能提交 Provider ID、声明参数、版本要求、认证方式与凭据引用；任意 `command`、`launch` 或 `stateDirectory` 字段都被拒绝（`custom` 类型的 `command` 与 `args` 是该 Provider 声明的 Profile 参数，经服务器校验后才进入启动描述）。启动描述不进入浏览器查询。

`agents.createProfile` 和 `agents.editProfile` 保存稳定 ID、递增修订及服务器生成的状态目录；编辑要求 `expectedRevision`，并发旧编辑被拒绝。状态目录按 Provider 与 Profile 隔离，不把一种 Provider 的 OAuth 文件交给另一种 Provider。`aork.agent.profiles@1.snapshot()` 返回独立、深冻结的值，包含 Provider 定义版本和凭据引用。Profile 快照不是完整运行快照：运行时准备启动时另外得到启动快照（Profile 修订、Provider 定义版本、检测到的适配器版本、实际启动描述与 Provider 所有者），并随被接受的 Run 一起持久化；运行身份与插件图仍由运行所有者另行保存。

Principal 只选 Agent 类型而不指定 Profile 时，得到该类型的默认 Profile：`origin` 为 `default`，首次使用时创建，使用 Provider 声明的默认认证方式（未声明时依次取服务器账号本机登录、隔离目录登录、无需认证），不带凭据引用；重复请求得到同一个 Profile。`sessions.create` 提交 `providerId` 即使用这个默认 Profile。

`agents.overview` 检测实际注册的 Provider，并显示二进制缺失、版本不匹配、Provider 缺失/检测失败、适配器未安装（可自动安装的类型标为 `adapter-missing` 且 `installable`）、凭据不可用及状态目录故障。登录状态由 Provider 自己观察：服务器账号真实 home 里的登录（`host-login`）、Profile 隔离目录里的登录元数据（`native-oauth`）。没有观察到登录的 Profile 显示“需要先登录”并给出登录命令，新建会话界面的类型菜单也直接给出该命令，不因目录存在就声称已登录。尚未保存任何配置、可自动创建默认 Profile（无参数）且默认认证为本机登录的类型，overview 还会在 Provider 级观察服务器账号本机登录（该类型的 host-login Profile 出现后停止，由其自身行承担同一观察）；未登录时新建会话界面的类型行直接给出登录命令。`native-oauth` 类型（包括仅支持 `native-oauth` 的类型）因登录命令依赖 Profile 自己的状态目录，需先保存配置后再由其配置行观察登录并给出命令。

## 真实 Agent Provider

`providers-acp` 插件是默认发行组合里的真实 Agent 来源。Claude 与 Codex 的 ACP 适配器固定到精确版本（`@agentclientprotocol/claude-agent-acp@0.113.0`、`@agentclientprotocol/codex-acp@2.12.1`），始终运行在 Host 的 Node 上；Gemini CLI 以 `gemini --experimental-acp` 运行，必须先在服务器上装好。

适配器按固定顺序查找：插件配置里的显式命令 → 受管安装目录 → 登录 shell 的 PATH 与服务器账号的常见安装目录。显式命令解析不到时被忽略，查找继续。这一顺序只描述适配器：custom 类型的裸命令名只在登录 shell 的 PATH 上解析，不查这些常见安装目录。受管安装由 `agents.installAdapter` 触发：在 `<插件状态>/adapters/<类型>/<版本>` 下执行 `npm install --global --prefix … --ignore-scripts 包@精确版本`，校验 manifest 的包名与版本之后才算安装成功；已有的发布不再拉取，失败的残留目录会被删除。只在服务器上存在的程序（如 Gemini CLI）不支持自动安装。

登录状态只读观察，不读文件内容：Claude 与 Codex 用适配器自己的状态命令（`--cli auth status`、`cli login status`），Gemini 看账号目录下的登录文件是否存在。观察到的只是本机登录元数据，不是远端授权证明。

Agent 在 `session/new` 与原生续接的 `session/load` 走同一条打开路径：两者以 `-32000` 要求先登录时，运行时按 Agent 自述的方式完成认证并各重试一次；重试后仍要求登录则停止运行并给出原因。只能由人在服务器上完成的登录则给出登录命令。

如果 Agent 在 `session/prompt` 返回 `-32000`，Aork 将该轮标为认证失败，按认证方式给出恢复步骤，不保存原始错误内容，也不会自动重发。CodeBuddy 的本机登录记录无法证明授权仍有效。使用官方账号时，可在最近一条失败消息中点击「重新登录 CodeBuddy」，等终端出现输入框后点击「运行 /login」，完成授权再手动发送。使用 API Key 时，请检查所选配置的密钥和服务地址。

### 自带 ACP 模式的 CLI

其余十一种类型是它们自己的 ACP 程序：服务器上已安装的 CLI，加上各自文档给出的 ACP 参数。它们按显式命令、PATH 与常见安装目录的顺序查找，原样运行，不由 Aork 安装；程序缺失时提示里给出官方安装方式。版本探测只问程序自己的 `--version`（带上 ACP 参数会启动会话而不是应答），取输出里第一个语义化版本。

| 类型 | 启动命令 | 认证方式（默认在前） | 登录观察 |
| --- | --- | --- | --- |
| `agy` Antigravity | `agy acp` | `none`、`api-key`（`GEMINI_API_KEY`） | 不观察：登录在系统钥匙串里 |
| `codebuddy` CodeBuddy（WorkBuddy Code CLI 用同一个命令） | `codebuddy --acp` | `host-login`、`api-key`（`CODEBUDDY_API_KEY`） | 各平台的 `CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`。macOS 位于 `~/Library/Application Support`，Windows 位于 `~/AppData/Local`，Linux 位于 `~/.local/share` |
| `copilot` GitHub Copilot CLI | `copilot --acp --stdio` | `none`、`api-key`（`COPILOT_GITHUB_TOKEN`） | 不观察：OAuth 登录在系统钥匙串里 |
| `dsh` DeepSeek Harness | `dsh --profile acp` | `host-login`、`api-key`（`DEEPSEEK_API_KEY`） | `~/.dsh/.credentials.yaml` |
| `grokbuild` Grok Build | `grok agent stdio` | `host-login`、`api-key`（`XAI_API_KEY`） | `~/.grok/auth.json` |
| `hermes` Hermes Agent | `hermes acp` | `host-login` | `~/.hermes/.env` 或 `auth.json` |
| `kimi` Kimi Code | `kimi acp` | `host-login`、`native-oauth`（`KIMI_CODE_HOME`） | 数据目录 `credentials/` 下的任一 JSON 文件 |
| `mcode` MiniMax Code | `mcode acp` | `host-login` | `~/.minimax/auth/prod/<区域>/mcode-public/auth.json` |
| `omp` Oh My Pi | `omp acp` | `none` | 不观察 |
| `opencode` OpenCode | `opencode acp` | `none` | 不观察 |
| `qoder` Qoder CLI | `qodercli --acp` | `none`、`api-key`（`QODER_PERSONAL_ACCESS_TOKEN`） | 不观察 |

`none` 的含义不变：Agent 只得到运行时提供的宿主环境，用服务器账号自己的登录或它自己的凭据配置；未登录时由 Agent 在 ACP 里要求认证。登录无法观察的类型以 `none` 为默认，否则「需要先登录」会一直挡住启动。CLI 的 `api-key` 只把保存的凭据注入该 CLI 文档声明的那个变量，`HOME` 仍是服务器账号的真实目录。只有 Kimi 声明了能搬走整个数据目录的变量，因此只有它支持 `native-oauth`，登录命令是 `env KIMI_CODE_HOME={stateDirectory} kimi login`；其余 CLI 没有可搬走的状态目录，`native-oauth` 档案无法启动。Qoder 国内版可在插件配置里把 `qoder` 的显式命令指向 `qoderclicn`。

这些类型的启动参数与认证方式取自各自的官方文档和 ACP 注册表，登录文件的位置取自各自文档或 cc-switch 的实现。本机只在已安装的 MiniMax Code 上核对过 `mcode acp` 与 `--version`，没有用任何真实账号跑过会话。ZCode 桌面版只提供安装检测。启用 [CC Switch 插件](../agent-proxy-cc-switch.md)后，还可选择 `cc-switch.openclaw`（通过 `openclaw acp` 连接 Gateway）和 `cc-switch.pi`（通过 `pi-acp` 启动指定的 Pi，版本取自 `pi --version`）。这两个 Agent 暂不接受会话级 MCP 服务器。

## 认证方式

契约里的认证方式有四种，各自决定状态目录与凭据的含义：

| 方式 | 状态目录 | 凭据 |
| --- | --- | --- |
| `none` | 不用于登录 | 不引用任何服务器凭据；Agent 只得到运行时提供的宿主环境。自定义 ACP 命令类型只支持这一种；登录无法观察的 CLI 以它为默认认证 |
| `api-key` | Claude 与 Codex 把状态目录名（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`）指向 Profile 自己的目录，`HOME` 指向该目录下的 `home` 子目录；Gemini 与其余 CLI 不声明状态目录名 | 引用一个服务器加密保存的手动凭据；它在 spawn 的回调里由凭据代理解密，并一次性注入 Provider 声明的注入名（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY` 之一，或该 CLI 文档声明的变量） |
| `native-oauth` | 同上，登录保存在 Profile 自己的状态目录里；CLI 里只有 Kimi 支持这种方式 | 不用服务器凭据；是否就绪由 Provider 在该目录中观察到的登录元数据决定；因登录命令依赖 Profile 自己的状态目录，仅 `native-oauth` 类型尚无配置时不在类型行显示登录状态与命令，需先保存配置 |
| `host-login` | 状态目录不参与登录，Agent 得到的是服务器账号真实 home 里的 `HOME` | 不用服务器凭据；服务器账号尚未登录时，Profile 显示“需要先登录”并给出登录命令，新建会话界面的类型菜单也直接给出该命令（尚无配置、无参数且默认认证为 `host-login` 的类型行同样直接给出） |

## 手动 API 凭据

「Aork 连接与代理」中的供应商、CodeBuddy 网关和 Agent 登录配置共用同一凭据库。未配置 `masterKeyFile` 且凭据库为空时，第一次保存 API Key 会在运行 Host 的系统账号下创建独立的 32 字节随机主密钥。密钥目录是 `~/.aork-keys/`（权限 `0700`），文件为 `<SHA-256 指纹>.key`（权限 `0600`）。每个 Host 独立生成，数据库只记录用于找回密钥的指纹。只打开设置或使用账号登录不会创建文件。

**迁移与备份时请单独保管密钥。** 默认密钥随宿主账号保存。迁移数据时需要将对应密钥文件原名放到新账号的密钥目录，并核对所有者和权限。保留宿主数据目录而丢失密钥会导致旧凭据无法解密。Host 已经记录了密钥指纹或存有凭据时，即使找不到原文件也不会自动生成替代密钥。

如需自行管理，可在首次保存前准备一个独立的 **32 字节二进制主密钥文件**。已显式指定 `masterKeyFile` 时只读取该文件。将自动生成的主密钥迁移到显式路径时，文件必须与原指纹相符，否则 Host 会拒绝读写凭据。文件只能由运行 Host 的系统用户读取，不能是符号链接，权限不得向 group/other 开放。文件应在数据和备份目录之外独立管理。下面的示例使用 `wx`，拒绝覆盖已有密钥。

```sh
node -e "require('node:fs').writeFileSync('/absolute/private/aork-master.key',require('node:crypto').randomBytes(32),{mode:0o600,flag:'wx'})"
```

在私有 Distribution Profile 中为 `agent-profiles` 增加配置，然后在 Host 停止时通过公开 `profile apply` 应用，并重启：

```json
{"id":"agent-profiles","version":"0.1.0","enabled":true,"config":{"masterKeyFile":"/absolute/private/aork-master.key"}}
```

凭据库的 `ready` 表示已加载主密钥或可尝试首次初始化。已保存的凭据标为 `ready` 表示宿主能在本地解密它，远端授权仍需实际使用时验证。

此配置仅在服务器激活时读取，不从 bootstrap、普通查询或 doctor/profile show 返回。新 API 凭据从 Settings 的密码输入框提交，成功后清空。已有秘密没有读取或预填接口。不要把秘密放进 Provider 参数或名称等公开元数据。

`agents.storeCredential` 在事务前以 AES-256-GCM 加密，使用独立随机 nonce，并认证凭据引用、Provider ID 与封装版本。数据库只保存密文和非秘密元数据。主密钥只留在服务器插件内存并在关闭时清零。`aork.agent.credentials@1.resolveApiKey()` 只给声明依赖的可信服务器消费者返回必要明文，禁止将其写入任何浏览器投影、日志或事件；同进程可信插件不是恶意代码沙箱。

缺失、错误长度、过宽权限或无法打开的主密钥文件使手动存储/解析以 `CREDENTIAL_KEY_UNAVAILABLE` 拒绝，Settings 显示缺钥；不丢弃秘密后假装成功。从一开始就使用显式文件的凭据库没有自动密钥指纹。将其更换成不同的有效主密钥不会解密旧数据，旧引用显示 `unreadable`；恢复原密钥并重启可恢复读取。本票没有主密钥轮换或丢失恢复功能，不能用重新生成密钥代替恢复。

原生 OAuth 文件只承诺服务器生成目录的 owner-only 保护（0700），不声称 Aork 加密了 Agent 自己写入的文件。目录失去保护或被重定向后报告不可用。

受管 Agent 运行在受控的子进程环境中：基础环境取服务器账号的登录 shell 环境（`$SHELL -ilc` 读 `env -0`），只保留 `HOST_LAUNCH_ENVIRONMENT_NAMES` 固定白名单里的名字，宿主环境的其余部分一概不继承；Provider 的启动计划覆盖其上的同名变量。凭据不进入任何持久化的环境快照：接受 Run 时签发的一次性授权只带环境变量名，真正的手动凭据在 spawn 回调里由凭据代理同步解密并注入，注入后立即清空。

## 公开命令与持久性

| 接口 | 行为 |
| --- | --- |
| `GET /api/queries/agents.overview` | Provider 检测、脱敏 Profile、凭据元数据和状态 |
| `agents.storeCredential` | 保存新手动凭据；结果仅含引用/名称/Provider/类型 |
| `agents.createProfile` | 校验并保存 Profile，创建专用状态目录 |
| `agents.editProfile` | 按预期修订编辑；已取得的快照与旧回执保持原值 |
| `agents.installAdapter` | 按 Provider ID 把适配器装进受管目录；不支持自动安装的类型拒绝；完成后返回该 Provider 的最新检测结果 |
| `GET /api/receipts/:commandId` | 返回已提交的不可变脱敏回执 |
| `GET /api/events` | 有序脱敏变更事件 |

三个持久化变更命令（`agents.storeCredential`、`agents.createProfile`、`agents.editProfile`）复用 Host 的身份+commandId 去重和短同步事务：领域状态、结果、事件、回执同时提交。指纹是规范 wire JSON 的 SHA-256，不保存原始凭据载荷。相同内容重试返回原回执，内容变化冲突；启动 Token 或签名密钥轮换保留稳定主体及实体/回执身份。状态目录准备在事务外，失败或并发重复准备可能留下未引用目录，保留而不自动删除。`agents.installAdapter` 是显式的维护动作，在事务之外取回程序，不改动任何持久状态，完成后返回该 Provider 的最新检测结果。

真实 Host/HTTP 测试覆盖实际 SQLite/WAL/数据文件中不存在已知测试明文、服务器 broker 可用、重启、缺钥/错钥恢复、Schema/参数/版本/凭据错误、原生目录保护、旧快照及回执。浏览器测试覆盖公开 Settings 的创建、编辑、刷新、重启与窄屏。所有验证均在本机 macOS，未部署远程服务。已验证的是真实 Host、真实 SQLite、真实 ACP 线上跑的可控适配器替身（`initialize` 与 `session/new` 由替身应答，登录状态由替身自己的登录文件决定），以及适配器查找顺序、受管安装、登录观察、默认 Profile 的惰性创建与受控子进程环境；CLI Agent 类型以替身程序覆盖启动参数、版本探测、登录文件观察，以及 `host-login` 与 `api-key` 两种档案下真实 Run 得到的环境；没有执行任何真实云账号的登录（Claude、Codex、Gemini 的真实 OAuth 均未进行），也没有跑过真实的 Agent 账号。
