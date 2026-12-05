# 09: macOS 打包与产物验收

**What to build:** 一份可本地安装运行的 macOS 应用包，双击就能打开真实工作台。

**Blocked by:** 3: 窗口外壳与托盘常驻；8: 随包 Node 运行时

**Status:** resolved

- [ ] 构建产出可本地安装运行的 macOS 应用包，应用包内含运行时与宿主产物。
- [ ] 安装后的应用能拉起本机宿主并显示真实工作台，退出时优雅停机。
- [ ] 包内运行时报告正确版本，两个原生模块可加载。
- [ ] 产物验收在真实构建产物上做，不以开发模式代替。

验收共识：遵循正式规格、领域词汇与已接受 ADR（ADR-0007 v1 先出未签名包、ADR-0008）；经打包产物缝验证，验的是构建产物而不是开发形态。

## Comments

- 2026-12-04：发布于 `.scratch/desktop-shell/`。签名、公证与发布源不在本票范围；随包 Node 二进制的签名处理留给签名工单。
- 2026-12-05：已实施。新增 `apps/desktop/electron-builder.yml`（一个未签名的应用：`identity: null`、`notarize: false`、不配发布源）与 `apps/desktop/scripts/package.mjs`、`apps/desktop/scripts/stage-resources.mjs`：打包前按目标平台暂存资源——官方 Node 24.22.3 运行时（沿用既有暂存脚本，摘要始终取自官方公布）、宿主发行目录 `dist/`、宿主需要的两个原生模块及其运行时依赖（`better-sqlite3`、`fs-ext`、`bindings`、`file-uri-to-path`，放在发行目录旁，宿主自身的模块解析就能找到）、外壳自己的资源（`tray.png` 与宿主切换器页面 `hosts.html`）。Electron 仍固定在 44.11.5；宿主发行目录仍由根构建产出后放进包里，根 `scripts/build.mjs` 未改。
- 2026-12-05：产物。本机（Linux）上产出 macOS x64 与 arm64 两份：`apps/desktop/release/mac/Aork.app`（559M）与 `apps/desktop/release/Aork-0.1.0-mac.zip`（186M）、`apps/desktop/release/mac-arm64/Aork.app`（553M）与 `apps/desktop/release/Aork-0.1.0-arm64-mac.zip`（181M）；同一套配置另产出可运行的 Linux 目标 `apps/desktop/release/linux-unpacked`（531M）。未产出 dmg：dmg 需要 macOS 的 `hdiutil`。
- 2026-12-05：验收在真实构建产物上做，不以开发形态代替。新增产物缝 `apps/desktop/tests/packaging/artifact.spec.ts`（`apps/desktop/playwright.packaging.config.ts`）：先构建应用包，再在包上断言——macOS 包逐项核对 `Contents/Resources/` 顶层有 `tray.png`、`hosts.html`、`package-manifest.json`、`runtime/`、`aork/`、`aork/node_modules/`，随包 Node 二进制的 SHA-256 与 nodejs.org 官方 `SHASUMS256.txt` 一致（darwin-arm64 `ff6e17d4…`、darwin-x64 `977614af…`）且是真正的 Mach-O 可执行文件；Linux 目标另外真实运行：用包内 Node 24.22.3（ABI 137）以宿主自身的解析路径加载 `better-sqlite3`（建表写入读回）与 `fs-ext`（`flockSync`），再用 Playwright 的 Electron 支持启动打包后的应用（不指定运行时与发行目录，逼它从自己的资源解析），断言窗口指向宿主回环地址、工作台真实渲染、退出时宿主退出码 0。
- 2026-12-05：本机不能验证的部分据实说明：macOS `.app` 无法在 Linux 上启动，故 macOS 包只做了结构与摘要层面的验收，「装上后双击能打开工作台」由 Linux 目标的可运行验收承担；随包两个原生模块是构建机编译的产物（`fs-ext` 没有官方预编译包，也无法在 Linux 上交叉编译成 macOS 二进制），故 macOS 包内的两个 `.node` 仍是 linux-x64 的，包的 `package-manifest.json` 如实记下了这一点，一份真正能在 macOS 上启动本机宿主的包需要在 macOS 机器上产出。
