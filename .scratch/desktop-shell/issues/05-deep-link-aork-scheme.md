# 05: 深链接 aork://

**What to build:** 用户在其他应用里用 `aork://` 唤起桌面端，直接落到某个工作区或会话。

**Blocked by:** 2: 外壳骨架：拉起本机 Host 并加载工作台

**Status:** resolved

- [x] `aork://` 深链接唤起或聚焦桌面窗口，并导航到目标宿主 URL 的对应片段（工作区、会话、文件与行、产物等既有片段键）。
- [x] 深链接可以在应用未运行时唤起它，并在宿主就绪后完成导航。
- [x] 目标不存在、片段无法识别或目标宿主不可达时给出明确失败，不静默无反应。
- [x] 导航只改变 URL，不要求服务器解析深链接。

验收共识：遵循正式规格、领域词汇与已接受 ADR（ADR-0007 深链接只在外壳层解析）；经端到端缝验证。

## Comments

- 2026-12-04：发布于 `.scratch/desktop-shell/`。
- 2026-12-05：已合入 `feature/desktop-shell`（合并提交 `db6f921`）。深链接只在外壳层解析：`apps/desktop/src/deep-link.ts` 把链接改写成目标宿主 URL 上的片段，`deep-link-handler.ts` 负责等待宿主就绪与失败报告。目标宿主是参数（`hostUrl: () => host?.url`），工单 06 之后它指向用户选中的那个宿主。
- 2026-12-05：实测发现 Electron 拒绝带 fragment 的 `loadURL`（`ERR_FAILED`），因此导航改为改写当前文档的 `location.hash`，只改变 URL，服务器仍然看不到深链接。
- 2026-12-05：验证——单元测试 `tests/desktop-shell.test.ts` 覆盖链接解析与失败原因；端到端测试 `apps/desktop/tests/electron/deep-link.spec.ts`（5 例）用真实外壳进程验证启动唤起、`open-url`、第二实例唤起与不可达时的明确失败。
