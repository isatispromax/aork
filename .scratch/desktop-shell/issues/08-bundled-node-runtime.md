# 08: 随包 Node 运行时

**What to build:** 发布包内携带一份确定版本的 Node 运行时，本机宿主用它作为普通 Node 子进程运行，运行时版本不会在用户机器上漂移。

**Blocked by:** 2: 外壳骨架：拉起本机 Host 并加载工作台

**Status:** resolved

- [x] 按平台取得一份确定版本的 Node 运行时，校验摘要后随包分发；构建期可重复执行，摘要不符即失败。
- [x] 随包运行时报告的版本与宿主要求的固定版本一致，且用它启动的宿主能加载存储与锁两个原生模块。
- [x] 外壳在发布形态下解析到随包运行时，开发形态下解析到显式指定的运行时；解析结果对外可见可诊断。
- [x] 运行时与它的来源信息记入应用的兼容性摘要，便于排查。

验收共识：遵循正式规格、领域词汇与已接受 ADR（ADR-0008 本机 Host 随包携带独立 Node 24.22.3 运行时）；宿主源码零改动，既有运行时版本精确校验原样通过。

## Comments

- 2026-12-04：发布于 `.scratch/desktop-shell/`。摘要校验必须用官方公布的校验值，不信任镜像提供的摘要。
- 2026-12-05：已合入 `feature/desktop-shell`（合并提交 `c45aeb6`）。`apps/desktop/scripts/stage-node-runtime.mjs` 从官方发行物取件，用官方公布的 `SHASUMS256.txt` 校验（镜像只能提供压缩包，摘要永远来自官方发布页），暂存到 `<resources>/runtime/node/` 并写出 `runtime/compatibility.json`。解析在 `apps/desktop/src/runtime.ts` 与 `bundled-runtime.ts`：发布形态只用随包运行时，开发形态用显式指定的或 `PATH` 上的运行时。
- 2026-12-05：实测更正 ADR-0008 的一条理由——Electron 44.11.5 内嵌的 Node 版本号恰好是 24.22.3，但 ABI 是 149，而宿主两个原生模块是 ABI 137，加载失败；因此「放宽版本校验」不成立，ADR-0008 改为如实陈述 ABI 重建矩阵与开发／发布二进制分叉。
- 2026-12-05：验证——`tests/desktop-bundled-runtime.test.ts` 用本地 HTTP 服务提供压缩包，验证摘要不符即失败、镜像提供的摘要不被采信、暂存后可重复执行；`tests/desktop-runtime.test.ts` 验证发布形态与开发形态的解析。工单 09 的产物缝进一步在真实构建产物上验证：随包运行时报告 24.22.3 / ABI 137，两个原生模块由随包运行时经宿主自身的解析加载成功。
