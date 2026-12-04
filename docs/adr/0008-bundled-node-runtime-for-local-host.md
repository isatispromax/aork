---
status: accepted
---

# 本机 Host 随包携带独立 Node 24.22.3 运行时

2026-12-04：`apps/server/src/main.ts:11` 硬校验 `process.versions.node === '24.22.3'`，`packages/storage` 依赖 `better-sqlite3@12.6.2` 与 `fs-ext@2.1.1`。两者都是经典 V8/NAN addon，磁盘上实测导出 `node_register_module_v137`（ABI 137，即 Node 24）。实测 Electron 44.11.5 在 `ELECTRON_RUN_AS_NODE=1` 下报告 Node 24.22.3、ABI 149、V8 15.2.124.45-electron.0：版本号恰好吻合，但 `ELECTRON_RUN_AS_NODE` 只改入口模式、不改 ABI，这两个 addon 在它下面实际加载失败。决定随安装包携带一份 SHA-256 锁定的真 Node 24.22.3（按平台下载、校验、随 `extraResources` 分发，参照 deepseek-harness 的 `scripts/primary-runtime/lock.json` 与 `prepare.ts`），本机 Host 作为普通 Node 子进程运行。这样 aork 源码零改动，`main.ts:11` 的精确校验原样通过，Electron 的 ABI 与 Host 无关，开发形态与发布形态跑同一个运行时。

## 考虑过的替代方案

用 Electron 自带的 Node 并对两个 addon 做 `electron-rebuild`（ZCode 对 node-pty 的做法）：每次升级 Electron 都要重建两个 NAN addon，开发形态与发布形态跑的是不同的原生模块二进制；这条路的版本校验问题倒是不存在——实测 Electron 44.11.5 的 Node 版本号正好是 24.22.3，不必放宽 `main.ts:11`。但 ABI 重建矩阵与开发／发布形态的二进制分叉仍然成立，收益只是省下安装包里的运行时体积。去掉这两个 ABI 脆弱的原生模块：deepseek-harness 与 ZCode 都走到了这一步（内置 `node:sqlite` 加 Node-API 原语），能彻底消除 ABI 矩阵，但那是存储层改动——`packages/storage` 的 Drizzle 驱动、WAL 与 ADR-0003 的单库事务语义都要重新验证——范围远超桌面客户端，留作后续评估。均拒绝。

## 后果

安装包体积增加，构建期多一步按平台下载与校验。随包的 Node 二进制位于应用 `Resources` 下，签名与公证阶段需要单独确认（deepseek-harness 对其 primary runtime 使用了 `signIgnore`，公证前要复核）。一旦未来把 `better-sqlite3` 与 `fs-ext` 换成内置或 Node-API 原语，这份运行时就可以省掉。本决策尚无实现验证。
