# 10: 四缝整体验收与文档

**What to build:** 桌面外壳作为一个整体被验收，四条验收缝在集成分支上全绿，文档与代码一致。

**Blocked by:** 3: 窗口外壳与托盘常驻；4: 系统通知；5: 深链接 aork://；6: 远程 Host 接入与 Host 切换器；7: 自动更新接线；8: 随包 Node 运行时；9: macOS 打包与产物验收

**Status:** resolved

- [x] 四条验收缝全绿：端到端、进程编排、事件决策、打包产物。
- [x] README 的工程边界表加入桌面外壳一行，说明它的职责边界。
- [x] README 与新增文档说明桌面外壳的使用方式：启动、远程接入、退出语义、数据目录位置。
- [x] 词表与已接受 ADR 一致：桌面外壳、宿主、本机宿主、远程宿主。
- [x] 不引入任何业务界面或 preload 桥；外壳不出现新的公开契约。

验收共识：遵循正式规格、领域词汇与已接受 ADR（ADR-0004 全部正常界面可替换、ADR-0007、ADR-0008）；四条缝都在真实宿主、真实插件与真实持久化上验证外部行为。

## Comments

- 2026-12-04：发布于 `.scratch/desktop-shell/`。文档归属已确认并入本票，不单独立票。
- 2026-12-05：四条缝在集成分支 `feature/desktop-shell` 上的实测结果（评审修复之后重跑）。端到端：`apps/desktop/tests/electron/` 23 例全绿（真实外壳进程连真实宿主）。进程编排：`tests/host-shutdown.test.ts` 与 `tests/process-lock.test.ts` 覆盖真实宿主子进程的显式停机、标准输入通道结束、交互式终端不退让与数据目录锁。事件决策：`tests/desktop-shell.test.ts` 与 `tests/desktop-event-stream.test.ts` 覆盖「哪个事件 → 哪个通知、是否弹、跳到哪里」，加上端到端缝里「点通知 → 打开对应会话」这一条真实跳转。打包产物：`apps/desktop/tests/packaging/artifact.spec.ts` 3 例在真实构建产物上全绿（Linux 产物上真机启动宿主、显示工作台、优雅退出），并断言包内原生模块的平台与架构就是包的目标平台。全量回归：单元 17 文件 249 通过 5 跳过，集成 45 文件 472 通过。
- 2026-12-05：文档——README 新增「桌面外壳」一节与工程边界表的 `apps/desktop` 一行；新增 `docs/desktop/shell.md` 记录启动、远程接入、退出语义、数据目录、随包运行时、深链接与通知的实际行为。
- 2026-12-05：把「外壳不触碰业务实现」写成可执行约束：`scripts/check-boundaries.mjs` 现在也遍历 `apps/desktop`，禁止它导入宿主或插件的实现；并有负向用例确认这条规则会触发。
- 2026-12-05：词表核对通过——`GLOSSARY.md` 的 Desktop Shell / Local Host / Remote Host 三条与 ADR-0007、ADR-0008 一致；外壳代码里没有出现词条 `_Avoid_` 列出的说法。
- 2026-12-05：未能在本机验证的部分——macOS 磁盘映像（dmg）需要 macOS 的 `hdiutil`；macOS 应用包无法在 Linux 上启动，因此其启动行为由同配置的 Linux 产物代为证明；真正能启动本机宿主的 macOS 包必须在 macOS 上产出——宿主只有两个编译过的部件（`better-sqlite3` 与 `fs-ext`），它们是构建机编译的产物，`fs-ext` 没有官方预编译包也无法交叉编译，一份带着别处编译的原生模块的包在用户机器上第一次加载就失败。因此构建在目标平台与构建机不一致时直接失败，而不是产出这样一份包再在清单里记一笔；此前打出来的 macOS 包已被撤销，不再作为交付物。仓库先例是 `tests/browser/` 下的真实 Chromium 对真实 Host。
- 2026-12-05：四缝的统一跑法补上：根脚本 `pnpm test:desktop`（端到端缝）与 `pnpm test:artifact`（产物缝）走 `scripts/desktop-tests.mjs`，Linux 无显示器时自动用 Xvfb。此前根脚本一条命令都到不了这两条缝，「四缝全绿」没有单一口径。
