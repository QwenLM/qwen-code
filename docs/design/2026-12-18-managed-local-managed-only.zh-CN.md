# 纯 Managed 本地模式（`qwen serve --managed --managed-only`）

[English](2026-12-18-managed-local-managed-only.md) | [简体中文](2026-12-18-managed-local-managed-only.zh-CN.md)

状态：已实现
日期：2026-12-18

## 背景与动机

`qwen serve --managed` 会启动仅限本机回环的 Java Managed Agent 控制面、嵌入式 Runtime Broker 和拉取模式 Hosted Harness，并在前面叠加一个完整的 `runQwenServe` Node Local Daemon 作为融合前门（参见 `docs/design/2026-10-20-managed-local-serve.zh-CN.md`、`docs/design/2026-12-15-managed-local-frontdoor-parity.zh-CN.md`）。

对于希望用 Managed Agent 本地模式**彻底替代**旧 Node Daemon 长期常驻的用户，双轨融合架构存在不必要的资源开销和心智负担：

1. **冗余的旧 Node Daemon 进程开销**：`runQwenServe` 会构建完整的 `WorkspaceRegistry`、加载 `~/.qwen/daemon/workspaces/<hash>.json`、扫描 `~/.qwen/projects` JSONL 转录历史、初始化旧 ACP bridge 与工作区服务，并同时挂载整套旧 Daemon 路由。
2. **双轨界面与运维心智负担**：WebShell 同时展示 Local Daemon 与 Managed 两套工作区和会话，两侧数据面并不对称（Local 读 `~/.qwen/projects`，Managed 用嵌入式 H2 与隔离的 `worker-home/`），用户还需要理解只属于旧 Daemon 的调优参数（`--workspace`、`--max-sessions`、`--event-ring-*` 等）。
3. **缺少纯本地单轨入口**：现有的 `--managed-web-config` 网关（`managed-web-serve.ts`）虽然是纯 Managed（`managedOnly: true`），但它是面向外部部署的前端网关，假定 Java 服务由外部运维托管，且刻意绝不挂载本地诊断路由（`/managed/local/ops/*`）。

## 目标与非目标

### 目标

1. 新增 `--managed-only`（需与 `--managed` 组合），启用轻量级纯 Managed 本地网关（`packages/serve/src/managed-local-gateway.ts`），**绝不调用 `runQwenServe`**、不构建 `WorkspaceRegistry`、不启动旧 ACP bridge、不扫描 `~/.qwen/projects`。
2. 对非法组合实行 fail-closed：单独传 `--managed-only` 不带 `--managed` 时立即报错；启用 `--managed-only` 时拒绝所有仅属于旧 Local Daemon 轨的参数，同时保留网络、TLS、认证、CORS、UI 与 Managed Local 相关选项。
3. 完整保持 Managed Local 安全不变量（强制 Bearer 认证、Java/Harness/Broker 严格绑定 loopback、HTTPS TLS 支持、loopback Host 白名单、scheme 感知的 Origin/CORS 与 WebSocket CSWSH 校验），并保证外部独立网关 `--managed-web-config` 依然绝不暴露 `/managed/local/ops/*`。
4. 保持与 `qwen daemon` 发现记录及健康/状态探活的兼容（`/health`、`/daemon/status`、`$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json` 及 `managedLocal.managedOnly: true`）。
5. 当 `/managed/boot` 返回 `localOpsAvailable: true` 时，在 WebShell 纯 Managed 侧栏提供一个克制、低占屏的本地服务状态图标按钮，点击通过共享 `Dialog` 原语打开现有的 `ManagedLocalOpsCard`；同时确保外部独立网关 `--managed-web-config` 界面零变化。

### 非目标

- 不改变默认双轨模式 `qwen serve --managed`（不传 `--managed-only`）的任何行为。
- 不重做 `qwen daemon` 生命周期命令与双轨前门。`packages/serve/src/support/commands/daemon.ts` 与 `packages/serve/src/run-qwen-serve.ts` 由同批提交的 [`qwen daemon` 生命周期设计](2026-12-18-managed-local-daemon-lifecycle.zh-CN.md)改动；本模式只新增这些命令要回放的发现标记与选项。
- 不改变 Java 控制面存储后端（H2 / 外部数据库）、Hosted Harness 生命周期或 Managed Local 运行时下载解析机制。
- 不将旧 `~/.qwen/projects` JSONL 会话自动导入 Managed H2。

## 架构设计

### 1. CLI 参数与 fail-closed 校验

- `packages/serve/src/types.ts`：在 `ServeArgs` 中新增 `'managed-only'?: boolean`。
- `packages/serve/src/support/commands/serve.ts`：注册 `--managed-only`（boolean，默认 `false`）；当仅传 `--managed-only` 而未传 `--managed` 时立即 fail-closed 输出 `qwen serve: --managed-only requires --managed.` 并以退出码 1 终止。
- `packages/serve/src/fast-path.ts`：对不在其极简允许集合内的参数直接返回 `{ kind: 'fallback' }`，因此 `--managed --managed-only` 直接回退到完整 `serveCommand`，不向 fast-path 闭包引入任何重依赖。
- `packages/serve/src/managed-local-frontdoor-options.ts`：
  - 将 `--managed-only` 加入 `SUPPORTED_MANAGED_LOCAL_FLAGS`，在 `ManagedLocalServeOptions` 中增加 `managedOnly?: boolean`。
  - 定义 `SUPPORTED_MANAGED_ONLY_FLAGS`：`--managed`、`--managed-only`、`--managed-data-dir`、`--managed-approval-mode`、`--reset-local-storage`、`--no-reset-local-storage`、`--managed-db-url`、`--managed-db-username`、`--managed-db-password`、`--managed-db-password-file`、`--port`、`--hostname`、`--tls-cert`、`--tls-key`、`--allow-origin`、`--token`、`--require-auth`、`--web`、`--open`、`--no-open`、`--open-with-auth`、`--no-open-with-auth`、`--token-qr`、`--no-token-qr`、`--channel`、`--workspace`。
  - 当 `--managed-only` 启用时，原始参数校验（`validateManagedLocalFlags`）与 argv/编程式配置校验（`buildManagedLocalServeOptionsFromArgv`、`validateManagedLocalFrontDoorConfig`）均会 fail-closed 拒绝所有仅属于旧 Local Daemon 轨的选项（`--conversations-dir`、`--scratch-root`、`--openai-logging-dir`、`--http-bridge`、`--max-sessions`、`--max-total-sessions`、`--max-sessions-per-child`、`--max-pending-prompts-per-session`、`--max-connections`、`--max-sse-connections`、`--event-ring-*`、`--compacted-replay-max-bytes`、`--max-journal-*`、`--load-admission` / `--no-load-admission`、`--mcp-client-budget`、`--mcp-budget-mode`、`--memory-budget-mb`、`--memory-pressure-mode`、`--child-heap-mode`、`--prompt-deadline-ms`、`--writer-idle-timeout-ms`、`--channel-idle-timeout-ms`、`--idle-acp-reclaim-after-ms`、`--initialize-timeout-ms`、`--session-restore-timeout-ms`、`--session-reap-interval-ms`、`--session-idle-timeout-ms`、`--session-prompt-settled-close-grace-ms`、`--permission-response-timeout-ms`、`--rate-limit*`），错误信息明确指出 `--managed-only` 不启动旧 Local Daemon。支持重复指定显式 `--workspace` 目录：路径会被规范化，校验首尾空白、跨符号链接的歧义 `..` 解析与末级符号链接，去重并拒绝嵌套；省略该参数不会导入启动目录或历史。

### 2. 轻量纯 Managed 本地网关（`managed-local-gateway.ts`）

当 `options.managedOnly === true` 时，`runManagedLocalServe` 按上述纯 Managed 规则校验显式 `--workspace` 路径，跳过旧 `runQwenServe`，并将规范化后的显式路径作为 `managedOnlyWorkspaces` 传入 `startManagedLocalGateway(...)`，同时在标准输出中明确打印 `Mode: managed-only (no legacy local daemon)`。

#### 中间件链路

1. `app.disable('x-powered-by')`
2. `installSelfOriginStripMiddleware(app, getPort, hostname)`：loopback 绑定下剥离同源 `Origin`。
3. `hostAllowlist(hostname, getPort)`：loopback 绑定下防御 DNS rebinding。
4. `installRemoteSelfOriginMiddleware(app, hostname, token)`：非 loopback 认证绑定下按 `TLSSocket` 协议剥离同源 `Origin`。
5. `allowOriginCors(parseAllowOriginPatterns(allowOrigins), { includeAcpHeaders: true })`
6. WebShell 公开静态资源与文档导航路由（`mountWebShellAssets(assets, webShellDir, webShellFrameAncestors, false, true)`），仅对 `GET`/`HEAD` 放行至 `assets`——`mountWebShellAssets` 内部响应 `/`、`/index.html`、`/assets/*`、`WEB_SHELL_PWA_ASSETS` 以及带文档导航头的 `WEB_SHELL_PAGE_PATHS` 与 `/session/:id`，而 JSON API fetch、写请求及未知路径一律透传落入 `bearerAuth`。
7. 预认证 `/mcp-app-sandbox`（通过 `mountLazyRoutes` + `mountMcpAppSandbox` 按需懒挂载，与 `createServeApp` 同构，并在 `close()` 时通过 `await mcpAppSandboxHandle.stop()` 完整回收）。
8. 全局 `bearerAuth(token)`：对所有 API 路由强制 Bearer 认证；空 token 在启动期直接 fail-closed 拒绝。

#### 路由所有权分类

`managed-local-gateway.ts` 挂载的全部路由均为 **`process-global`**（该进程中不存在旧 Node `WorkspaceRegistry` 或按工作区拆分的旧运行时；Managed 工作区隔离全部由回环 Java 控制面与隔离的 Runtime Broker worker 承担）：

| 路由 / 升级通道                                                                                                          | 所有权范围       | 认证与门控                                                            | 用途                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`/`HEAD` WebShell 静态资源与文档路由（`/`、`/index.html`、`/assets/*`、PWA、`WEB_SHELL_PAGE_PATHS`、`/session/:id`） | `process-global` | Host + CORS（预认证静态/文档导航；JSON/POST/未知路径回落至 Bearer）   | 输出带 `<meta name="qwen-managed-app" content="true">` 的 WebShell SPA。                                                                                                                                                                                                                                          |
| `GET /mcp-app-sandbox`                                                                                                   | `process-global` | Host + CORS + `allowOriginMatches` / 同源 `hostOrigin` 校验（预认证） | 与 `createServeApp` 同构的 MCP App iframe 隔离沙箱代理；在 `close()` 时经 `await mcpAppSandboxHandle.stop()` 回收。                                                                                                                                                                                               |
| `GET /health`                                                                                                            | `process-global` | Bearer 认证                                                           | 探活接口，兼容 `qwen daemon status` 的 `probeHealth`，返回 `{ status: 'ok' }`。                                                                                                                                                                                                                                   |
| `GET /capabilities`                                                                                                      | `process-global` | Bearer 认证                                                           | 返回 `{ mode: 'managed', managedOnly: true }`。                                                                                                                                                                                                                                                                   |
| `GET /daemon/status`                                                                                                     | `process-global` | Bearer 认证                                                           | 轻量只读 `v: 1` 状态响应（`{ v: 1, status: 'ok', daemon: { qwenCodeVersion, uptimeMs }, issues: [] }`），兼容 `summarizeDaemonStatus` 与 `waitForDaemonReady`。                                                                                                                                                   |
| `/image-proxy`                                                                                                           | `process-global` | Bearer 认证                                                           | 通过 `mountLazyRoutes` 懒加载 `registerImageProxyRoutes`。                                                                                                                                                                                                                                                        |
| `/managed/boot`、`/managed/local-assets`、`/acp`、`/api/agent/web-shell/v1/**`、artifact 内容                            | `process-global` | Bearer 认证 + 上游签名头                                              | 通过 `mountManagedLocalWeb(app, { ...managedLocalWeb, managedOnly: true })` 挂载，将 Managed ACP 直接映射到 `/acp`。本地资产桥接在 `worker-home` 模式下继续支持 `~/.qwen/` 用户级 skills/MCP/hooks 发现与同步；如无受信任工作区解析器却请求 `skillTarget=workspace`，fail-closed 返回 `403 untrusted_workspace`。 |
| `GET /managed/local/ops/status`、`GET /managed/local/ops/logs`                                                           | `process-global` | Bearer 认证 + 所有权门控（`localOps && dataDirectory`）               | 通过 `mountManagedLocalDiagnostics(app, managedWebOptions)` 挂载，提供 Java/Harness/H2/worker 只读状态与脱敏日志。                                                                                                                                                                                                |
| 兜底 `*`                                                                                                                 | `process-global` | Bearer 认证                                                           | 固定返回 JSON `404 { error: 'not_found' }`，绝不回落到 SPA HTML 或暴露旧 Daemon 路由。                                                                                                                                                                                                                            |
| `WS /acp` 与 `WS /api/agent/web-shell/v1/sessions/:id/terminal`                                                          | `process-global` | loopback Host 白名单 + CSWSH Origin 校验 + Java 一次性 ticket 子协议  | 经 `forwardManagedAcpUpgrade` / `forwardManagedTerminalUpgrade` 转发至回环 Java，全部升级 socket 均纳入追踪并在 `close()` 时销毁。                                                                                                                                                                                |

#### TLS、端口重试与 Quickstart QR

- 传入 `tlsCert` 与 `tlsKey` 时，在派生 Java/Harness 子进程前通过 `loadServingTlsFiles` 预读取并校验，网关以 `https.createServer` 启动。
- 端口占用策略与 `runQwenServe` 对齐：方括号 IPv6 字面量（如 `[::1]`）在调用 `server.listen` 前先经 `normalizeServeListenHostname` 规范化；`port === 0` 由内核直接分配；非零端口遇 `EADDRINUSE` 最多向高端口顺序重试 20 次（不超过 65535），其他绑定错误立即失败。
- `--token-qr` / `--no-token-qr` 接入 `tokenQrNoEffectReason` 与 `printRemoteQuickstart`，保证非 loopback 绑定下的二维码策略与 `qwen serve` 一致。

#### `qwen daemon` 发现记录兼容契约

- `packages/serve/src/daemon-discovery.ts` 的 `DaemonDiscoveryManagedLocal` 新增可选 `managedOnly?: boolean`，在 `isValidManagedLocal` 中严格校验为 boolean（并维持原有严格键白名单，严禁写入任何密钥字段）。`DaemonDiscoveryRecord` 另支持可选 `managedOnlyWorkspaces?: string[]`（校验为绝对目录路径），与内部存储根分离；缺少该字段的旧记录不会回放任何显式 Managed 目录。
- 网关监听就绪后写入 `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json`，包含 `v: DAEMON_DISCOVERY_VERSION`、`pid`、`port`、`hostname`、`url`、`workspaces: [workspacesRoot]`、`startupWorkspaces: [workspacesRoot]`、`managedOnlyWorkspaces: <规范化显式目录>`、`primaryWorkspace: workspacesRoot`、`startedAt`、`auth: 'bearer'`、`web: true`、`requireAuth: true`、`logPath: path.join(dataDirectory, 'logs', 'server.log')`、`pidNamespace: currentPidNamespace()`、`managedLocal: { enabled: true, dataDirectory, managedOnly: true }`。
- `close()` 与 `process.once('exit', ...)` 均调用 `removeDaemonDiscovery(actualPort, { expectedPid: process.pid })` 清理发现记录。

### 3. 诊断挂载门控与 `/managed/boot` 能力标记

- `packages/serve/src/managed-local-diagnostics.ts` 的 `mountManagedLocalDiagnostics` 移除 `if (options.managedOnly) return;`，改为完全基于真实所有权门控：`if (!options.localOps || !options.dataDirectory) return;`。
  - 外部独立网关 `--managed-web-config`（`managed-web-serve.ts`）既不传 `localOps` 也不传 `dataDirectory`，因此依然**绝不挂载** `/managed/local/ops/*`（返回 404）。
  - 本地 `--managed --managed-only` 同时提供 `localOps` 与 `dataDirectory`，正常挂载本地诊断与脱敏日志路由。
- `packages/serve/src/managed-local-web.ts` 的 `/managed/boot` 仅在 `options.localOps && options.dataDirectory` 同时存在时返回 `localOpsAvailable: true`；外部独立网关省略该字段，保持响应结构完全不变。

### 4. 安全不变量

1. **强制 Bearer 认证**：纯 Managed 本地网关无免认证 API 模式，空 token 启动期即拒绝。
2. **回环私有后端**：Java 控制面、Runtime Broker 与拉取模式 Hosted Harness 始终仅绑定 `127.0.0.1`，内部凭据永不出网关。
3. **请求头净化与签名**：所有代理到 Java 的 HTTP 与 WebSocket 升级请求一律剥离调用方 `Authorization`、`Cookie` 与 `X-Qwen-*` 请求头，使用 `signingKey` 或 Java 一次性 ticket 子协议鉴权。
4. **CSWSH 与 DNS Rebinding 防护**：HTTP 经过 `hostAllowlist` + 协议感知同源剥离 + `allowOriginCors`；WebSocket 升级校验 loopback `Host` 白名单与严格 `Origin` 匹配（显式 `--allow-origin`、协议匹配的同源、或同端口 loopback 别名；拒绝通配符 `*` 与 `Origin: null`）。
5. **外部网关零暴露**：`--managed-web-config` 不含 `localOps` 与 `dataDirectory`，不挂载 `/managed/local/ops/*`，不返回 `localOpsAvailable`，WebShell 不渲染本地服务按钮。

### 5. WebShell 纯 Managed 本地运维入口

- `ManagedStandaloneApp.tsx`：
  - 严格校验 `/managed/boot` 的可选字段 `localOpsAvailable`（存在时必须为 boolean）。
  - 当 `boot.managedOnly && boot.localOpsAvailable` 为 `true` 时，在 `<ManagedGatewaySurface />` 外层提供 `ManagedLocalOpsContext`，传入渲染 `<ManagedLocalOpsCard request={localOpsRequest} standalone />` 的回调；`localOpsRequest` 使用带当前 Bearer Token 的同源 `fetch(..., { cache: 'no-store', redirect: 'error' })`。
  - 当 `localOpsAvailable` 缺省或为 `false`（`--managed-web-config`）时传入 `undefined`，外部网关 UI 零变化。
- `ManagedLocalOpsCard.tsx`：
  - 将依赖 `useWorkspace()` 的 Daemon 包装层与纯 `request` 驱动展示视图分离：当显式传入 `request` 时不调用 `useWorkspace()`，在无 `DaemonWorkspaceProvider` 的纯 Managed 页面下稳定工作；`DaemonStatusDialog` 中的 `<ManagedLocalOpsCard refreshKey={...} />` 保持原样不变。
  - 启用 `standalone` 模式（纯 Managed 弹窗）时与融合模式 `DaemonStatusDialog` 保持能力齐平：5 秒自动定时刷新（带暂停/恢复开关与 `document.hidden` 抑制）、复用 `deriveManagedLocalOpsIssues` 的顶部异常与警告汇总区，以及复用 `formatManagedLocalOpsExportLines` + `redactDiagnosticText` 的一键「复制诊断信息」按钮。
- CLI 齐平（`qwen daemon status --detail` / `--detail --json`）：
  - 对运行中的 `managedLocal.enabled === true` 实例，在相同的监听器身份核验与 Bearer Token 门控及 128 KiB 响应体上限下并发探测 `GET /managed/local/ops/status`，在文本模式输出精简脱敏的 Managed 运行态摘要行（控制面负载、JVM 堆、数据库连接池压力、栈总 RSS、持久 worker、租约接管阶段），并在 `--json` 中输出 `managedOps` 字段（旧版服务返回 404 时静默省略）。
- `ManagedStandaloneSidebar.tsx`：
  - 通过 `ManagedLocalOpsContext` 消费槽位，不直接 import `ManagedLocalOpsCard` 或任何 daemon 模块，完整守住 `chat-core/boundary.test.ts` 对 `managed-host.tsx` 零 daemon 依赖的边界门禁。
  - 仅在槽位存在时于侧栏顶部图标操作行（及折叠态底部）渲染一个低占屏图标按钮（`ActivityIcon`），点击打开共享 `Dialog` 原语（`packages/web-shell/client/components/ui/dialog.tsx`，走 `useWebShellPortalRoot()` 且基于 `React.forwardRef` 兼容 React 18/19）。
  - 移动端窄屏下点击按钮时先收起抽屉再打开弹窗，避免 `inert` 遮罩叠加。
- 多语言同步：
  - 在 `managed-local-ops-messages.ts` 中同步补齐 5 套语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）的 `managedLocalOps.openDialogButton` 与 `managedLocalOps.dialogDescription`；由于 `vite.lib.config.ts` 在 `--mode transcript` 构建时将该模块替换为为空对象的 `managed-local-ops-messages.transcript-stub.ts`，对 `web-templates` 文档导出包体积贡献为 0 字节。

## 验证计划

1. **CLI 单测与真实 Socket 传输测试**：
   - `managed-local-gateway.test.ts`：真实 HTTP + 自签 HTTPS 服务、Bearer 认证、`/health`、`/capabilities`、`/daemon/status`（通过 `summarizeDaemonStatus` 与 `isDaemonReady`）、`/managed/boot`（`managedOnly: true`、`localOpsAvailable: true`）、`/acp` HTTP 与 WS 转发、terminal WS 转发、loopback Host/Origin CSWSH 拒绝、`/managed/local/ops/status` 与 `/managed/local/ops/logs`、旧 Daemon 路径 404 隔离、端口占用重试、发现记录写入与 `close()` 清理。
   - `managed-local-frontdoor-options.test.ts`：`--managed-only` 允许集合与旧 Local Daemon 参数在原始参数和编程式配置两侧的 fail-closed 拒绝。
   - `managed-local-diagnostics.test.ts`：外部 `managedOnly` 无 `localOps`/`dataDirectory` 仍返回 404；本地 `managedOnly` 带 `localOps` & `dataDirectory` 正常返回状态与脱敏日志。
   - `managed-local-serve.test.ts`：`managedOnly: true` 调用 `startManagedLocalGateway`、输出 `Mode: managed-only (no legacy local daemon)`、校验并转发显式 `--workspace` 目录且不导入 cwd、保留启动中断准入检查，绝不调用 `runQwenServe`。
   - `serve.test.ts`：单独 `--managed-only` 不带 `--managed` 在派发前 fail-closed 报错。
   - `daemon-discovery.test.ts`：`managedLocal.managedOnly` 字段往返与非法值拒绝。
   - `managed-local-web.test.ts`：`/managed/boot` 中 `localOpsAvailable` 的按需返回与省略。
2. **WebShell 单测与边界测试**：
   - `ManagedStandaloneApp.test.tsx` 与 `ManagedStandaloneSidebar.test.tsx`：`localOpsAvailable: true` 展示图标按钮并打开 `ManagedLocalOpsCard` 弹窗；缺省/`false` 隐藏入口；非法非布尔值 fail-closed。
   - `ManagedLocalOpsCard.test.tsx`、`managed-local-ops-messages.test.ts`、`i18n.test.ts`、`chat-core/boundary.test.ts`、`sidebar-core/boundary.test.ts`。
3. **仓库门禁**：
   - `npm run build && npm run typecheck`
   - `node scripts/check-serve-boundary.mjs`
   - `npm run bundle` + `node scripts/check-serve-fast-path-bundle.js`
   - `packages/web-templates` 文档导出包体积校验
   - `npm run lint` 与改动文件 Prettier 格式校验。
