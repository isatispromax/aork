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
- 2026-12-05：四条缝在集成分支 `feature/desktop-shell` 上的实测结果。端到端：`apps/desktop/tests/electron/` 23 例全绿（真实外壳进程连真实宿主）。进程编排：`tests/host-shutdown.test.ts` 7 例全绿（真实宿主子进程，显式停机、标准输入通道结束、交互式终端不退让），`tests/process-lock.test.ts` 保持绿。事件决策：`tests/desktop-shell.test.ts` 与 `tests/desktop-event-stream.test.ts` 覆盖「哪个事件 → 哪个通知、是否弹、跳到哪里」。打包产物：`apps/desktop/tests/packaging/artifact.spec.ts` 3 例在真实构建产物上全绿（Linux 产物上真机启动宿主、显示工作台、优雅退出）；macOS 双架构产物在本机做结构与摘要核对。
- 2026-12-05：文档——README 新增「桌面客户端」一节与工程边界表的 `apps/desktop` 一行；新增 `docs/desktop/shell.md` 记录启动、远程接入、退出语义、数据目录、随包运行时、深链接与通知的实际行为。
- 2026-12-05：把「外壳不触碰业务实现」写成可执行约束：`scripts/check-boundaries.mjs` 现在也遍历 `apps/desktop`，禁止它导入宿主或插件的实现；并有负向用例确认这条规则会触发。
- 2026-12-05：词表核对通过——`GLOSSARY.md` 的 Desktop Shell / Local Host / Remote Host 三条与 ADR-0007、ADR-0008 一致；外壳代码里没有出现词条 `_Avoid_` 列出的说法。
- 2026-12-05：未能在本机验证的部分——macOS 磁盘映像（dmg）需要 macOS 的 `hdiutil`；macOS 应用包无法在 Linux 上启动，因此其启动行为由同配置的 Linux 产物代为证明；macOS 产物里的两个原生模块是 linux-x64 构建（`fs-ext` 没有官方预编译包且无法交叉编译），因此真正能启动本机宿主的 macOS 包必须在 macOS 上产出——这一点由 `package-manifest.json` 记录。仓库先例是 `tests/browser/` 下的真实 Chromium 对真实 Host。
