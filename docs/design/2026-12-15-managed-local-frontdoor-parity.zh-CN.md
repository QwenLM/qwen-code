# Managed Local 融合前门 Daemon 参数对齐设计

[English](2026-12-15-managed-local-frontdoor-parity.md) | [简体中文](2026-12-15-managed-local-frontdoor-parity.zh-CN.md)

状态：已实现（PR #20609，squash 提交 `2dc76b6b826d`；合入后跟进补齐重复/嵌套 `--workspace` 启动前快速失败）
日期：2026-12-15（状态更新于 2026-12-16）

## 背景与历史现状

`qwen serve --managed` 会启动普通 Qwen Daemon 作为融合前门，并与私有 loopback 的 Java 控制面、内嵌 Runtime Broker 及拉取模式 Hosted Harness 协同工作（见 `docs/design/2026-10-20-managed-local-serve.zh-CN.md`）。

在 PR #20609 合入之前，`packages/cli/src/commands/serve.ts` 的参数白名单、`packages/cli/src/serve/managed-local-serve.ts` 的启动封装、`packages/cli/src/serve/server.ts` 的前门校验以及 `packages/cli/src/serve/acp-http/index.ts` 的 WebSocket upgrade 门禁把 `--managed` 限制为仅支持 `127.0.0.1` 明文 HTTP 且仅接受 `--port`、`--managed-data-dir`、`--open` / `--open-with-auth`。日常使用 `qwen serve`（带 `--hostname 0.0.0.0`、`--tls-cert` / `--tls-key`、自定义 `--token` / `QWEN_SERVER_TOKEN`、`--allow-origin`、多个 `--workspace` 以及各类 Daemon 调优参数）的开发者，此前无法直接加上 `--managed` 无缝切换，被迫在外层再搭一层反向代理。

此外，`packages/managed-agent-server/server/src/main/resources/application-managed-local.yml` 此前硬编码了 `qwen.managed-agent.harness.approval-mode: 'default'`，导致启动器透传的 `QWEN_MANAGED_AGENT_APPROVAL_MODE` 无法生效。

## 目标与非目标

### 目标

1. 让开发者现有的 `qwen serve` 前门启动命令（远程监听、HTTPS TLS、自定义前门 token、CORS 白名单、多工作区 Local Daemon 注册以及前门 Daemon 调优参数）直接加上 `--managed` 即可无缝运行。
2. 新增 `--managed-approval-mode`，在 Hosted Workspace Shell 实际允许的值域（`default` | `auto-edit`）内配置 Managed Local 控制面的部署级默认审批模式。
3. 严守私有后端的全部安全不变量：Java 控制面、Hosted Harness、Runtime Broker 始终仅绑定 `127.0.0.1` loopback；融合前门无论是否 loopback 始终强制 `requireAuth: true`；Java 签名密钥 `signingKey` 与内部凭证绝不出前门。
4. 确保在启用 HTTPS（`--tls-cert` / `--tls-key`）和非 loopback `--hostname` 时，`/managed/boot`、`/managed/acp`（HTTP、SSE 与 WebSocket）、`/api/agent/web-shell/v1/**`（REST、SSE 与 terminal WebSocket）及 Origin / CORS 校验均端到端正常工作。

### 非目标

- 不改动 `tenantId` 生成逻辑（归 P1-1）、运行时下载与解析（`managed-local-runtime.ts`，归 P1-3）、模型发现（`managed-local-models.ts`，归 P2-1）、H2 Flyway 迁移脚本（`V1__managed_schema.sql`，归 P2-2）或 WebShell 前端代码（`packages/web-shell/**`，归 P1-4 / P2-3）。
- 不把 `--workspace` 自动导入 Managed Java 控制面；Managed 侧仍保持应用自有工作区 + WebShell 显式注册目录的清晰边界。
- 不放宽 Java 控制面中 Hosted Workspace Shell 禁止将 `yolo` 作为部署级默认审批模式的安全不变量。

## 设计方案

### 1. 独立前门参数模块

新增轻量独立模块 `packages/cli/src/serve/managed-local-frontdoor-options.ts`，集中承载 Managed Local 的 CLI 参数校验、值归一化、token 优先级解析、审批模式校验以及前门 `ServeOptions` 组装。

该模块不静态引入重型运行时依赖（如 `express` 或 ACP 运行时），使 `packages/cli/src/commands/serve.ts` 可直接复导出 `validateManagedLocalFlags` 而不影响 CLI 冷启动开销或 `check:serve-fast-path-bundle`，同时避免撑大 `serve.ts` 与 `managed-local-serve.ts`。

共享的纯参数校验位于 `packages/cli/src/serve/serve-option-validation.ts`（限流解析、MCP 预算约束、max-pending、调优边界、hostname 语法、连接上限，以及经由 `validateDistinctNonNestedWorkspaces` 实现的规范工作区重复/嵌套校验），TLS 文件读取与证书校验位于 `packages/cli/src/serve/serving-tls-options.ts`。`commands/serve.ts`、`run-qwen-serve.ts` 与 Managed 前门复用这些 helper，避免维护平行校验副本；`ManagedLocalCliArgv` 亦改为从 `packages/cli/src/serve/types.ts` 的共享 `ServeArgs` 类型派生。`validateManagedLocalFrontDoorConfig` 在加锁前校验全部透传调优边界与 hostname 语法，`runManagedLocalServe` 则在解析运行时、锁定状态目录和启动私有子进程前预读并校验 `--tls-cert`/`--tls-key`，并对全部 `--workspace` 参数执行绝对路径、存在性、规范化以及重复/父子嵌套冲突校验。

### 2. 参数分类与路由边界

| 分类                      | 参数 / 环境变量                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 路由归属与行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网络与 TLS                | `--port`、`--hostname`、`--tls-cert`、`--tls-key`、`--allow-origin`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | **仅作用于**融合前门 `runQwenServe` 监听器。`--hostname` 默认 `127.0.0.1`，允许非 loopback（如 `0.0.0.0`、局域网 IP、`::`）。空 `--hostname` 或未成对的 `--tls-cert`/`--tls-key` 在启动 Java/Harness 之前快速失败；非法 `--allow-origin` 经 `parseAllowOriginPatterns` 快速失败。                                                                                                                                                                                                                                                     |
| 鉴权                      | `--token`、`QWEN_SERVER_TOKEN`、`--require-auth`、`--token-qr`、`--no-token-qr`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 前门公开 bearer token 优先级：显式 `--token` > 非空 `QWEN_SERVER_TOKEN` > `state.json` 持久化的 `publicToken`。显式传入空或纯空白 `--token` 立即报错。覆盖前门 token 绝不改写 `state.json` 中的 `publicToken`，绝不透传给 Java 或 Harness，并保留与普通 `qwen serve` 一致的 `--token` 命令行泄露警告。无论 loopback 还是非 loopback，前门始终强制 `requireAuth: true`，`--no-require-auth` 明确拒绝。                                                                                                                                 |
| 多工作区                  | `--workspace`（可重复传多个）、`--conversations-dir`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **仅透传给**融合前门的 Local Daemon 侧（`runQwenServe`）。首个 `--workspace` 作为主工作区，未传时默认 `process.cwd()`。相对路径、不存在目录、重复目录（含符号链接别名）以及父子嵌套 `--workspace` 均在运行时解析和状态加锁前快速失败。Managed 侧继续保持独立的 `legacy` / `workspaces` 目录，**绝不**自动导入 `--workspace`。                                                                                                                                                                                                         |
| 前门 Daemon 调优参数      | `--event-ring-size`、`--event-ring-max-bytes`、`--compacted-replay-max-bytes`、`--max-journal-events`、`--max-journal-bytes`、`--max-sessions`、`--max-total-sessions`、`--max-sessions-per-child`、`--max-pending-prompts-per-session`、`--max-connections`、`--max-sse-connections`、`--load-admission`、`--no-load-admission`、`--memory-budget-mb`、`--memory-pressure-mode`、`--child-heap-mode`、`--initialize-timeout-ms`、`--session-restore-timeout-ms`、`--session-reap-interval-ms`、`--session-idle-timeout-ms`、`--session-prompt-settled-close-grace-ms`、`--writer-idle-timeout-ms`、`--channel-idle-timeout-ms`、`--prompt-deadline-ms`、`--permission-response-timeout-ms`、`--openai-logging-dir`、`--mcp-client-budget`、`--mcp-budget-mode`、`--rate-limit`、`--no-rate-limit`、`--rate-limit-prompt`、`--rate-limit-mutation`、`--rate-limit-read`、`--rate-limit-window-ms` | 沿用与普通 `qwen serve` 相同的入口校验规则，**仅透传给**前门 Local Daemon，不影响 Java、Harness 或 Runtime Broker 参数。                                                                                                                                                                                                                                                                                                                                                                                                              |
| WebShell 交互             | `--open`、`--no-open`、`--open-with-auth`、`--no-open-with-auth`、`--web`、`--http-bridge`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 保持既有行为；`--open` / `--open-with-auth` 及输出的 `WebShell:` URL 均使用生效的前门 token 与实际 `http:`/`https:` 地址。                                                                                                                                                                                                                                                                                                                                                                                                            |
| Managed Local 专有参数    | `--managed`、`--managed-data-dir`、`--managed-approval-mode`、`--channel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `--managed-approval-mode` 接受 `default`（默认）或 `auto-edit`，未同时传入 `--managed` 时直接报错。`--managed-data-dir` 自动 trim 并拒绝空/纯空白值；重复传入单值前门参数（`--hostname`、`--token`、`--tls-cert`、`--tls-key`、`--managed-approval-mode`、`--managed-data-dir`）时以 `pass --<flag> once.` 快速失败。`--channel`（由 PR #21668 新增，参见 `docs/design/2026-12-18-shared-managed-channel-architecture.zh-CN.md`）在 Managed 路径上托管已配置通道（`qwen channel managed <name>`），且绝不透传给旧 Local Daemon 前门。 |
| 冲突 / 不支持模式（拒绝） | `--profile`、`--hosted-harness-capability-digest`、`--managed-web-config`、`--oauth-config`、`--no-web`、`--no-require-auth`、`--no-http-bridge`、`--experimental-paired-engines`、`--experimental-managed-*`、`--managed-runtime-broker-url`、`--managed-runtime-broker-token`、`--local-control`、`--local-control-address`、`--join`、`--agent-host-*`、`--enable-session-shell`、`--external-tool-guard-*`、`--allow-private-auth-base-url`、`--experimental-lsp`、`--restore-ask-user-question`、`--memory-project-scope`                                                                                                                                                                                                                                                                                                                                                                    | 在运行时解析与状态目录加锁前快速失败，并给出清晰冲突说明。                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 3. `--managed-approval-mode` 值域核实与 Java 绑定

核查 `packages/managed-agent-server` 源码与配置后确认：

- `application-managed-local.yml` 启用了 `qwen.managed-agent.harness.workspace-files-enabled: true` 与 `workspace-shell-enabled: true`。
- `ManagedAgentProperties.validateWorkspaceFiles()` 与 `ManagedAgentPreflight` 强制要求：只要开启 `workspace-shell-enabled`，部署级默认 `qwen.managed-agent.harness.approval-mode` 仅允许 `default` 或 `auto-edit`；传入 `yolo` 会触发 Java 启动失败（`IllegalStateException: Hosted Workspace Shell requires Workspace files and default or auto-edit approval mode`）。
- 单会话级别的完全访问（`yolo`）仍可通过 WebShell 借助 Harness 的 `approval-selection/1` 能力按会话选择，无需破坏部署级 Shell 安全不变量。

据此设计如下：

1. CLI 入口校验仅允许 `default` 与 `auto-edit`（默认 `default`）；传入 `yolo` 时给出明确报错，说明 Hosted Workspace Shell 要求部署级默认值为 `default` 或 `auto-edit`，并提示可在 WebShell 中按会话选择 Full Access（`yolo`）；其余非法/空值直接拒绝。
2. `packages/managed-agent-server/server/src/main/resources/application-managed-local.yml` 将 `approval-mode: 'default'` 改为 `approval-mode: '${QWEN_MANAGED_AGENT_APPROVAL_MODE:default}'`。
3. `managedLocalJavaEnvironment()` 同时设置 `QWEN_MANAGED_AGENT_APPROVAL_MODE` 和 Spring Boot 松弛绑定环境变量 `QWEN_MANAGED_AGENT_HARNESS_APPROVAL_MODE`，保证既适配新构建的 JAR，也能在已有缓存旧版 JAR（其 `application-managed-local.yml` 仍硬编码 `'default'`）上正常生效。

### 4. 安全不变量与 HTTPS / WebSocket 代理兼容性

1. **私有后端 loopback 不变量**：
   - Java 控制面始终仅监听 `127.0.0.1:${state.javaPort}`：`managedLocalJavaEnvironment()` 会先将宿主环境变量名规范化（`.` 转 `_` 并转大写），再清理 `SERVER_*`、`SPRING_*`、`MANAGEMENT_*`、`JAVA_TOOL_OPTIONS`、`JDK_JAVA_OPTIONS`、`_JAVA_OPTIONS`、`QWEN_MANAGED_AGENT_*`（保留 `QWEN_MANAGED_AGENT_TELEMETRY_*`）、`QWEN_HOSTED_*` 与 `QWEN_SERVER_TOKEN`，显式固定 `SERVER_ADDRESS=127.0.0.1` 与 `QWEN_MANAGED_AGENT_SERVER_ADDRESS=127.0.0.1`，并在 `SPRING_APPLICATION_JSON` 中同样钉住 `server.address`、`server.port` 与 `qwen.managed-agent.harness.approval-mode`，避免松弛绑定或启动器注入的 Spring 系统属性覆盖 loopback 或已校验的审批模式绑定；Java 侧 `ManagedLocalConfiguration` 继续拒绝任何非 loopback `server.address`。
   - Runtime Broker 继续内嵌在 loopback Java 控制面（`http://127.0.0.1:${state.javaPort}`）。
   - Hosted Harness 继续以拉取模式运行（`QWEN_MANAGED_HARNESS_WORK_URL=http://127.0.0.1:${state.javaPort}`），持独立 `state.harnessToken`，无公网监听端口。
   - `parseManagedLocalJavaUrl()` 继续拒绝任何非 loopback 或非 `http:` 的 `javaUrl`。
2. **前门路由归属与鉴权**：
   - `server.ts` 移除 `deps.managedLocalWeb` 对 `opts.hostname !== '127.0.0.1'` 的限制，但继续强制 `opts.requireAuth === true`、非空 `opts.token` 以及 `opts.profile !== 'hosted-harness'`。
   - 融合前门不会启动远程 OAuth 运行时（CLI 拒绝 `--oauth-config`，`QWEN_SERVE_OAUTH_CONFIG` 与 `serve.oauth` 设置也不会在前门生效），Managed 本地鉴权始终保持 bearer-token-only。
   - 所有 Managed HTTP 路由（`/managed/boot`、`/managed/acp`、`/api/agent/web-shell/v1/**`、artifact 内容）继续走 `hostAllowlist` -> `installRemoteSelfOriginMiddleware`（按 `TLSSocket` 自动识别 `https:`/`http:`） -> `allowOriginCors(..., { includeAcpHeaders: true })` -> `bearerAuth` -> `primary` 监听器检查 -> `mountManagedLocalWeb`。
   - `mountManagedLocalWeb` 剥离浏览器侧 `Authorization`、`Cookie` 与 `X-Qwen-*` 请求头，使用服务端持有的 `state.signingKey`、`tenantId`、`actorId` 重签后转发至 loopback Java；`signingKey` 及内部 token 绝不返回给浏览器。
3. **WebSocket Upgrade（`/managed/acp` 与 `/api/agent/web-shell/v1/sessions/:id/terminal`）**：
   - 两条 upgrade 均使用经已鉴权 REST 接口签发的一次性 `qwen-bearer.<ticket>` 子协议向 Java 鉴权；`forwardManagedWebSocketUpgrade` 剥离 `Authorization`、`Cookie` 与 `X-Qwen-*` 请求头，并在任意 `Duplex`（含 `wss://` 下的 `tls.TLSSocket`）与 loopback Java 之间双向透传。
   - `packages/cli/src/serve/acp-http/index.ts` 继续强制 Managed upgrade 仅允许来自 `primary` 监听器（拒绝 `local-control` / `remote-access`），并强制执行完整 CSWSH Origin 校验（`isLoopbackOrigin`、显式 `--allow-origin` 或与 `TLSSocket` 协议精确匹配的 `isPrimaryOrigin`）。
   - 在 loopback 或未鉴权绑定（`!authenticatedRemoteBind`）下，继续保留严格的 `fromLoopback` socket 检查与 loopback `Host` 白名单。
   - 在已鉴权的非 loopback primary 绑定（`authenticatedRemoteBind === true`）下，放行受 Origin 墙与 Java 一次性 ticket 保护的远程 WebSocket upgrade，与 REST 和 `/acp` WS 保持一致。

## 涉及文件

- `docs/design/2026-12-15-managed-local-frontdoor-parity.md` 与 `.zh-CN.md`
- `packages/cli/src/serve/managed-local-frontdoor-options.ts`
- `packages/cli/src/serve/serve-option-validation.ts`
- `packages/cli/src/serve/serving-tls-options.ts`
- `packages/cli/src/serve/types.ts`
- `packages/cli/src/commands/serve.ts`
- `packages/cli/src/serve/run-qwen-serve.ts`
- `packages/cli/src/serve/managed-local-serve.ts`
- `packages/cli/src/serve/server.ts`
- `packages/cli/src/serve/acp-http/index.ts`
- `packages/managed-agent-server/server/src/main/resources/application-managed-local.yml`
- `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalConfigurationTest.java`
- `docs/users/managed-local-serve.md` 与 `.zh-CN.md`
- 定向单测与传输集成测试：
  - `packages/cli/src/serve/managed-local-frontdoor-options.test.ts`
  - `packages/cli/src/serve/managed-local-serve.frontdoor.test.ts`
  - `packages/cli/src/serve/managed-local-frontdoor-transport.test.ts`
  - 原位微调 `packages/cli/src/commands/serve.test.ts` 与 `packages/cli/src/serve/acp-http/transport.test.ts` 中的过时断言

## 验证与验收标准

1. TypeScript 构建、typecheck、lint、`check:serve-boundary`、`check:serve-fast-path-bundle`、`ts-file-size-ratchet.mjs` 及 `check-test-file-size.mjs` 全部通过。
2. Java 验证：在 JDK 21 下通过 `ManagedLocalConfigurationTest`，验证 `QWEN_MANAGED_AGENT_APPROVAL_MODE` 绑定（`default`、`auto-edit` 通过，`yolo` 仍被拒绝）。
3. 单元测试覆盖全部放开的前门参数、冲突模式拒绝、token 优先级、审批模式校验、启动子进程前的快速失败、Java/Harness/Broker loopback 锁定以及多工作区仅透传至 Local Daemon 而不自动导入 Managed 侧。
4. 真实 HTTPS（`--tls-cert`/`--tls-key`）+ 非 loopback（`--hostname 0.0.0.0`）+ 多工作区 + 自定义 token + `--allow-origin` 传输验证证明：
   - 未鉴权请求返回 401；自定义 token 鉴权通过，且 `signingKey` 与内部 token 绝不出现在响应中。
   - `/managed/boot`、`/managed/acp`（HTTP POST、GET SSE、WSS upgrade）、`/api/agent/web-shell/v1/**`（REST、SSE、terminal WSS upgrade）以及 Local Daemon 多工作区 `/capabilities` 均在 HTTPS/WSS 下正常工作。
   - Origin 校验放行同源 `https://` 与显式 `--allow-origin`，并以 403 拦截陌生 Origin 以及针对 HTTPS 监听器的 `http://` 协议降级 Origin。
   - 在清理父 `qwen serve` 环境变量的隔离环境中完成真实启动验证。

## 合入后交付状态与遗留跟踪

- **主体落地**：融合前门参数对齐、规范化 Java 环境清理、共享校验抽取、HTTPS/WSS 传输覆盖与双语文档已通过 PR #20609（`2dc76b6b826d83ffcd59e7357445aed8b4125a49`）合入 `main`。
- **启动前多工作区冲突快速失败**：重复（含符号链接别名）与父子嵌套 `--workspace` 检测抽取为 `packages/cli/src/serve/serve-option-validation.ts` 中的共享函数 `findWorkspaceConflict`，由早期 `workspace-inputs` 解析器与规范化后的 `runQwenServe` 守卫共同复用，并保留两条路径各自既有的报错文案。`validateDistinctNonNestedWorkspaces` 在 Managed 解析运行时、锁定状态目录与启动私有子进程之前调用该检测。
- **已记录的非阻断项**：
  - `buildManagedLocalServeOptionsFromArgv(argv, env = {})` 刻意保留 `{}` 作为默认 `env`，以保持单元测试调用方与宿主环境隔离；唯一生产调用方（`packages/cli/src/commands/serve.ts`）显式传入 `process.env`。
  - `packages/cli/src/serve/server-default-bridge-wiring.test.ts` 在多文件并行集跑下的偶发 Vitest 超时由既有 issue #20748 持续跟踪。
