---
status: accepted
---

# 桌面外壳包裹插件 Web UI，不新增业务界面与授权边界

2026-12-04：为 Aork 增加桌面外壳。两个参考项目形态相反：ZCode 在桌面内自带渲染层与进程内后端（约 748 个 IPC 通道），deepseek-harness 则是包住同一个 Web 应用的 Electron 外壳。选后者——桌面外壳是一个 Electron 应用（`apps/desktop`），把一个窗口指向某个 Host（自己启动的 Local Host，或用户提供的 Remote Host），加载该 Host 提供的插件 Web UI，自己只提供窗口、托盘、通知、深链接、自动更新与进程编排。这是 ADR-0004 的直接应用：业务界面仍全部由插件经公开契约提供，外壳不持有任何业务 UI，ADR-0001／0002／0003／0005／0006 均不变。

UI 永远来自目标 Host：`apps/server/src/host.ts:117-124` 的 bootstrap 把插件产物地址、UI provider 与 import map 全部绑在 Host 自己的插件图上，外壳在缺少 Host 时渲染不出工作台。因此远程模式不打包 UI、不存在客户端与服务端的版本偏差、离线不可用。授权沿用现有 token→cookie 路径：外壳读 Local Host 子进程 stdout 的 `accessUrl`，或让用户粘贴一次 Remote Host 的启动链接，完成 `GET /?token=…` 交换后把签名 Cookie 存进该来源的 Electron session partition（Cookie 本身 30 天有效且跨 Host 重启可用，启动 token 每次启动都变所以不存 token）。外壳与渲染器共享同一会话，`auth.logout` 撤销后外壳的事件流收到 `access` 帧即停止通知。不新增 preload 桥与 IPC 契约：目录选择器继续用应用内自绘的公开视图，通知由外壳自己在主进程用 `ws` 订阅公开事件流（先取快照拿到合法 cursor，再开 `/api/events?cursor&streamId&graph`，自行合成 `Origin` 与 `Cookie` 头），因此没有任何业务界面需要调用原生能力。Host 切换器由外壳自绘——「连哪个 Host」是外壳关注点，不是工作台业务界面。

唯一的 server 改动是给 Host 加一个显式停机通道（向标准输入写一行停机指令，或进程间消息），外壳用它请求优雅关闭，macOS 继续兼容 SIGINT 与 SIGTERM：Workspace Claim 只有确认相关执行停止后才能释放，而外部信号在 Windows 上不触发宿主的关闭处理器。同一条通道的末尾也是停机信号——标准输入流结束时宿主按同一套关闭流程自行停机，因为 Electron 不把 SIGINT 与 SIGTERM 交给主进程的 JavaScript，外壳被信号杀死时来不及写停机指令。区分靠通道的类型：只有父进程握着的管道或套接字才意味着父进程没了，终端与重定向的普通文件都不是。

## 考虑过的替代方案

原生桌面界面（ZCode 形态）要重写全部工作台界面，并正面撞上 ADR-0004「全部正常界面通过公开契约替换」，需要一条新 ADR 修订它。新增 desktop 认证提供者（dsh 形态：主进程铸凭据经私有 IPC 交给 Host 签发 Cookie）在架构上成立——授权服务本就插件化、profile 可选提供者——但要动限流、会话容量、CSRF 与来源规范化这块仓库里风险最高的区域，等桌面形态验证后再评估。自定义协议代理（`aork://` 拦截并转发）要处理 Chromium 对非 http 源上 Cookie、SameSite 与 Origin 的复杂行为，而直接加载 Host 的 http(s) 源能让现有 Origin／CSRF／Cookie／WebSocket 规则原样成立。桌面内安装升级独立插件要求 Host 已停、排空全部 Run、迁移并重启（ADR-0002 明说首版不承诺无停机安装），在桌面里编排「停 Host → 安装 → 重启」是独立一块工作，v1 走 CLI 指向同一数据目录。系统原生目录对话框需要新 UI provider、preload 桥与桌面发行组合，并修订 GLOSSARY 的 Directory Picker 词条（该词条明确 _Avoid_ 系统原生文件对话框）；它在 Local Host 模式下技术上成立，在 Remote Host 模式下不成立，v1 不引入。均拒绝。

## 后果

离线不可用，桌面端不引入本地缓存工作台。已知风险不改代码、记为后续工单：Host 未开 `trustProxy`，`request.ip` 是套接字对端，代理后所有远程客户端共用每 15 分钟 5 次的无效 token 桶，因此外壳绝不能自动重试 token 交换；WebSocket 的 5 秒 ACK 期限在真实 WAN 上偏紧，外壳必须能处理 `resync` 并重新取快照；外壳的事件流占用每身份 32 条配额中的 1 条。v1 只做 macOS：Windows 有五个产品级硬阻塞，其中 `plugins/runner-local/src/process.ts:48` 在 win32 拒绝启动任何进程、Run 完全不可用，这些阻塞作为独立工单排在 Windows 桌面之前。签名、公证与更新源另立项，v1 先出未签名可运行包，外壳按可更新设计（更新检查点与业务窗口隔离）。本决策尚无实现验证。
