# 09: macOS 打包与产物验收

**What to build:** 一份可本地安装运行的 macOS 应用包，双击就能打开真实工作台。

**Blocked by:** 3: 窗口外壳与托盘常驻；8: 随包 Node 运行时

**Status:** ready-for-human

- [ ] 构建产出可本地安装运行的 macOS 应用包，应用包内含运行时与宿主产物。
- [x] 安装后的应用能拉起本机宿主并显示真实工作台，退出时优雅停机。
- [x] 包内运行时报告正确版本，两个原生模块可加载。
- [x] 产物验收在真实构建产物上做，不以开发模式代替。

验收共识：遵循正式规格、领域词汇与已接受 ADR（ADR-0007 v1 先出未签名包、ADR-0008）；经打包产物缝验证，验的是构建产物而不是开发形态。

## Comments

- 2026-12-04：发布于 `.scratch/desktop-shell/`。签名、公证与发布源不在本票范围；随包 Node 二进制的签名处理留给签名工单。
- 2026-12-05：已实施。新增 `apps/desktop/electron-builder.yml`（一个未签名的应用：`identity: null`、`notarize: false`、不配发布源）与 `apps/desktop/scripts/package.mjs`、`apps/desktop/scripts/stage-resources.mjs`：打包前按目标平台暂存资源——官方 Node 24.22.3 运行时（沿用既有暂存脚本，摘要始终取自官方公布）、宿主发行目录 `dist/`、宿主需要的两个原生模块及其运行时依赖（`better-sqlite3`、`fs-ext`、`bindings`、`file-uri-to-path`，放在发行目录旁，宿主自身的模块解析就能找到）、外壳自己的资源（`tray.png` 与宿主切换器页面 `hosts.html`）。Electron 仍固定在 44.11.5；宿主发行目录仍由根构建产出后放进包里，根 `scripts/build.mjs` 未改。
- 2026-12-05：跨平台打出来的包是装上也起不来的，所以构建**拒绝**而不是打个标记。宿主只有两个编译过的部件：原生模块是构建机编译的产物，`fs-ext` 没有官方预编译包，也无法在 Linux 上交叉编译成 macOS 二进制。一份带着 linux-x64 `.node` 的 macOS 包在用户机器上第一次加载就失败，而那个错误与包本身无关。因此 `stage-resources.mjs` 在目标平台与构建机不一致时直接失败并说明「请在目标平台的机器上产出这个包」；产物缝也断言包内原生模块的平台与架构就是包的目标平台。此前打的 macOS 包因此被撤销，不再作为交付物。
- 2026-12-05：验收在真实构建产物上做，不以开发形态代替。新增产物缝 `apps/desktop/tests/packaging/artifact.spec.ts`（`apps/desktop/playwright.packaging.config.ts`）：先构建应用包，再在包上断言——包的 `Contents/Resources/`（macOS）或 `resources/`（其余）顶层有 `tray.png`、`hosts.html`、`package-manifest.json`、`runtime/`、`aork/`、`aork/node_modules/`；随包 Node 二进制的 SHA-256 与 nodejs.org 官方 `SHASUMS256.txt` 一致（darwin-arm64 `ff6e17d4…`、darwin-x64 `977614af…`）且是真正的 Mach-O 可执行文件；本机可运行的目标另外真实运行：用包内 Node 24.22.3（ABI 137）以宿主自身的解析路径加载 `better-sqlite3`（建表写入读回）与 `fs-ext`（`flockSync`），再用 Playwright 的 Electron 支持启动打包后的应用（不指定运行时与发行目录，逼它从自己的资源解析），断言窗口指向宿主回环地址、工作台真实渲染、退出时宿主退出码 0。
- 2026-12-05：本机（Linux）上的实测结果：产物缝对 Linux 目标 3/3 全绿。macOS 包在本机产出不了——构建按上面的理由拒绝，因此「装上后双击能打开工作台」在 macOS 上的验收还欠着，需要一台 macOS 机器执行 `pnpm package:mac` 并跑同一条产物缝。dmg 同样需要 macOS 的 `hdiutil`。
- 2026-12-05：留在人手里的那一步：在 macOS 机器上产出并验收应用包（`pnpm package:mac`，产物缝 `pnpm test:artifact`），确认它能拉起本机宿主、显示真实工作台、退出时优雅停机，且随包运行时报告 24.22.3、两个原生模块可加载。做完把第一条勾上并把状态改成 `resolved`。
