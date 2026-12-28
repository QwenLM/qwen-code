# Qwen Serve 亚秒级冷启动 TTFT 架构设计

[English](2026-12-26-qwen-serve-ttft-prewarm.md) | [简体中文](2026-12-26-qwen-serve-ttft-prewarm.zh-CN.md)

**状态**：提案中（PR-1、PR-2 与 PR-3 实施中；总控 Issue [#22491](https://github.com/QwenLM/qwen-code/issues/22491)）  
**日期**：2026-12-26

## 问题背景

在容器化 `qwen serve` 部署场景（2 vCPU / 4 GiB 内存，加载多个预装扩展）中，从首请求进入容器到发出首个主模型 LLM HTTP 请求（`t3_container_in_ms` -> `t4_llm_request_sent_ms`）的冷启动耗时超过 500–1,400 ms，主要受以下 5 类瓶颈叠加影响：

1. **启动与 Standby 生命周期开销**：容器启动时急切拉起绑定占位工作区的 ACP 子进程，或工作区认领后才冷启动 ACP 子进程，并在 `session/new` 前重复执行完整的 bootstrap 初始化。
2. **冷态扩展与技能盘扫**：冷启动首会话初始化阶段全量扫描磁盘上的扩展清单、技能、Hook 与 MCP 声明。
3. **单会话创建冗余开销**：每次建会话触发多次 `git` 子进程探测（包含 daemon 父进程内同步 `execFileSync('git')`）、同步建立 `chokidar` 文件监听、重复加载配置/鉴权/工具，以及额外的 `POST /session/:id/cd` 请求跳。
4. **多跳编排往返**：外部配置收敛、会话创建与首轮 Prompt 提交之间存在多次串行 HTTP 往返。
5. **首轮 CPU 争抢**：固定 250 ms 的 MCP 发现轮询、后台急切拉起 MCP 子进程在首轮期间抢占 2 vCPU、同步 `SessionStart` Hook 以及发首个 LLM 请求前的同步会话日志建文件与加锁。

## 目标

- 在 Linux x86_64 `--cpus=2 --memory=4g`、加载 7 个扩展的条件下，达成容器冷启动耗时（`t3_container_in_ms` -> `t4_llm_request_sent_ms`）目标：
  - **预热绑定重叠模式**（`t3` 到达前已完成 Standby 绑定）：**P50 <= 160 ms / P90 <= 250 ms**。
  - **全串行无重叠模式**（Standby 绑定 + 建会话 + 发出首轮请求）：**P50 <= 220 ms / P90 <= 380 ms**。
- 保持标准 `qwen serve` 启动模式、`@qwen-code/sdk`、Web Shell 及既有会话回放/Turn 状态查询契约 100% 向后兼容。
- 在总控 Issue [#22491](https://github.com/QwenLM/qwen-code/issues/22491) 下拆分为 5 个可独立评审、渐进合入的 `feat(...)` PR 交付。

## 非目标与约束

- `POST /workspaces/:workspace/bootstrap-and-prompt` 必须始终返回 HTTP `202 Accepted`，严禁直接升级为 SSE。
- `qwen serve` 严禁越权改写外部宿主/容器管理面配置或绕过外部配置回执校验。
- Standby 工作区绑定在单进程内严格单向不可逆，防止跨工作区或跨租户状态串台。
- 所有新增控制面路由必须强制校验主监听端口的 Bearer Token 认证（严禁开放回环免鉴权绕过）。
- 所有工作区级路由必须严格停留在已解析的受信任运行时内，严禁回退至主（primary）运行时。

## 方案设计（PR-1 .. PR-5）

### PR-1：单槽无租户 Standby ACP、`POST /qwen/control/standby/bind` 与子进程侧 TLS 预连

1. **CLI 启动参数与模式**：
   - 为 `qwen serve` 新增 `--standby-only`（boolean）、`--standby-pool-size`（当前仅支持 `1`）与 `--standby-replenish`（`idle | always | never`，字符串参数），同步覆盖 `packages/serve/src/types.ts`、`support/commands/serve.ts`、`fast-path.ts`、`serve-option-validation.ts`、`managed-local-frontdoor-options.ts`、`hosted-harness-profile.ts` 与 `execution-sandbox/guards.ts`。
   - `qwen serve --help` 输出必须字面包含上述三个参数名。
   - 在 `--standby-only` 模式下：
     - 关闭 `deferRuntimeUntilFirstHealth`，跳过主工作区 ACP 急切预热，立即预热 1 个无租户 Standby ACP（`initialWarmupDelayMs: 0`、`idleTtlMs: 0`），不受主工作区信任状态或 `maxConcurrentChildren === 1` 限制。
     - 保护未绑定 Standby ACP 不被 `--idle-acp-reclaim-after-ms 0`、空闲 TTL 自动驱逐及内存压力回收误杀。
     - `--standby-replenish idle` 在已有已绑定 ACP 存活时不额外补槽，在 2 vCPU / 4 GiB 容器下保持零额外内存开销。
     - 在主工作区受信任时，主工作区的 `GET /workspaces/:primary/runtime/status` 与 `POST /workspaces/:primary/runtime/ensure` 由已预热的未绑定 Standby ACP 背书返回就绪状态（`state: "idle"`、`runtimeLive: true`、稳定 `runtimeEpoch`、`skills.state: "ready"`、`mcp.state: "ready"`）而不消耗该 Standby 槽；从就绪池进入 `standby/bind` 绑定动态工作区期间及之后保持主工作区状态与 epoch 稳定；若无就绪槽且绑定失败则回落至 `starting`（`runtimeLive: false`）；仅当兜底链路实际请求主工作区 `reload` 或 `session` 时再懒绑定（未受信任的主工作区仍通过 `requireTrustedWorkspaceRuntime` 返回 `403 untrusted_workspace`）。
     - 在 `--standby-only` 下跳过主工作区在启动阶段的定时任务绑定会话急切水合与保活，防止主工作区任务在启动期抢占未绑定 Standby ACP。

2. **模块预载与子进程侧 TLS 预连**：
   - 在 Standby 驻留阶段（`packages/cli/src/acp-integration/acp-standby-handoff.ts`）通过动态 `import()` 预加载运行时分包（`preloadRuntimeFetchModule`、`openaiContentGenerator`、`loggingContentGenerator`、`theme-manager`）并预热 `canUseRipgrep()`，不向 serve 快路径静态闭包引入静态导入。
   - **在 Standby ACP 子进程内**通过 `buildRuntimeFetchOptions('openai', proxy)` 执行非阻塞 `undici` TLS 预连，代理优先级与 `Config.getProxy()` 完全一致（`--proxy` > settings `proxy` > `HTTPS_PROXY`/`https_proxy`/`HTTP_PROXY`/`http_proxy`，并将 `NO_PROXY` 交由 `EnvHttpProxyAgent` 原生处理以确保与正式 LLM 请求命中同一 `dispatcherCache` 池），若驻留超过 `keepAliveTimeout`（60 s）或目标/代理变更则在 bind 时续热；设置 `QWEN_CODE_DISABLE_PRECONNECT=1` 时完全跳过预连。
   - 精简 Standby 绑定后的 ACP 子进程 bootstrap 初始化开销（传入 `skipSkillManager: true, lenientToolWarmup: true`，并将 `SettingsWatcher` 与 ACP hooks 热重载监听推迟至首个 ACP `initialize` 响应发出后再启动），使 `standby/bind` 顺利完成 ACP `initialize` 且不再与后续 `session/new` 重复执行重盘扫，同时保留初始化后的配置/Hook 热重载能力。

3. **HTTP 控制路由 `POST /qwen/control/standby/bind`**（路由归属：**process-global**）：
   - 必须通过主监听端口的显式 Bearer Token 认证（`requestWasAuthenticated(req)` 且为主监听端口；不要求浏览器 CSRF/Origin 请求头）。
   - 请求 JSON：`{ workspaceCwd, compiledIndexPath?, extensionPins?, modelSpec?, deferMcpDiscovery? }`。
   - 通过共享的 `translateAndCheckAbsoluteWorkspacePath` / `canonicalizeWorkspace` 辅助函数转换并规范化 `workspaceCwd`，基于 `realpath` 规范化结果执行同步串行状态机（`unbound -> binding -> bound`）：
     - 相同 `workspaceCwd`：幂等返回 `200 { bound: true, workspaceCwd, acpPid, bindMs }`（`acpPid` 为正整数，`bindMs` 为非负整数）。
     - 不同 `workspaceCwd`：返回 `409 { code: "STANDBY_ALREADY_BOUND", error }`。
   - 将 `workspaceCwd` 动态注册进 `workspaceRegistry` 为 `active`、`trusted`、不可移除（`removable: false`）的非主工作区运行时（递增 `workspaceRegistry.revision`，使后续 `POST /workspaces { cwd, persist: true }` 调用幂等返回 HTTP `200`，而未携带 `persist: true` 的重复注册返回 `409 workspace_exists`）；无论是新创建的 `standby-bound` 运行时还是被采纳的既有受信任工作区，均在绑定后锁定不可移除（`DELETE /workspaces/:workspace` 返回 `409`）且不可变更信任状态——在 REST（`/workspace(s)/.../trust/{request,grant}` 返回 `409 standby_bound_trust_fixed`）与 ACP JSON-RPC（`_qwen/workspace/trust/{request,grant}` 返回 `INVALID_REQUEST` `standby_bound_trust_fixed`）双通道统一强制执行；通过直绑认领已停泊的 Standby ACP（透传环境增量与轻量 bootstrap 标记避免 fingerprint 失配，同时在 HTTP 入口校验 PR-2/PR-5 可选元数据字段），挂载至该工作区 `AcpSessionBridge`（带 `keepAliveMs` 保活），并等待完整 ACP `initialize` 完成后返回 `200`。

4. **`GET /capabilities` 能力协商**：
   - 标准 `qwen serve` 模式下 `features` 保持 `ServeFeature[]` 数组（100% 向后兼容）。
   - `--standby-only` 模式下（同时覆盖启动期 bootstrap 与运行期 `/capabilities` 路由，并计入 ETag `cacheKey`），`features` 输出为 JSON Object，将全部已启用的 serve 特性置为 `true`，并附带布尔键 `standbyBind`、`bootstrapAndPromptV1`、`compiledExtensionIndexV1`；顶层不含非空 `error`、`errorCode`、`code` 或非 `true` 的 `success`，保留 `workspaces[]` 与 `qwenCodeVersion`。
   - 一方客户端（`@qwen-code/sdk`、Web Shell 可用性探测与 Provider、daemon 通道 worker）自动将布尔映射形态的 `features` 归一化为 `string[]`（保留所有 `true` 项并排除 `false` 项），使既有能力判断在 `--standby-only` 下无缝工作。

### PR-2：L1 预编译扩展索引与 `POST /qwen/control/compiled-index/reload`

- 新增只读内存目录 `SharedCompiledExtensionCatalog`（`packages/core/src/extension/compiled-extension-catalog.ts`），解析 schema v1 `compiled-index.current.json` 的纯 CAS 指针条目 `{ name, version, sha256, casPath }`（安全跟随相对软链、强制 `realpath` 根目录边界与 `basename === sha256` 校验）。索引中的 `skills`、`mcpServers` 与 `hooks` 均为可选字段：未提供或为 `null` 时由 `hydrateExt()` 在 `qwen-code` 内部统一解析 `qwen-extension.json`、`hooks/hooks.json` 与 `<cas>/skills`（与 `ExtensionManager` 保持 1:1 一致，含安装残留过滤、单技能解析失败跳过并标记 `skillsDiscoveryHasErrors`、`O_NOFOLLOW` 防逃逸与 `attachLazySkillBody`），并直接从已加载定义派生 `hookSummaries` 与 MCP 服务键列表（单一解析器防漂移，同时向后兼容预填索引字段）。
- 新增主监听 Bearer 鉴权的 `POST /qwen/control/compiled-index/reload`（路由归属：**process-global**）：先校验再原子交换内存指针，保存最新索引路径供停泊 Standby 绑定帧下发，并通过 `SERVE_CONTROL_EXT_METHODS` 通知已活 ACP 子进程热切（不重启 ACP，失败时回滚已通知子进程），成功返回 `200 { accepted: true, rev }`。
- 当扩展 pin 匹配时，从 L1 目录直接水合 `ExtensionManager`、`SkillManager`、Hook 与静态 MCP 元数据并写入 `workspaceSessionCache`；在 `--standby-only` 下置 `features.compiledExtensionIndexV1 = true`。

### PR-3：精简 `POST /session` 与非 Worktree `workingDir`/`initialCwd`

- `POST /session` 原生接受严格受限于 `allowedRoots: [workspaceCwd]` 的 `workingDir` / `initialCwd`（spawn 前通过 `statSync` + `realpathSync.native` + `isWithinRoot` 校验，与 `workspaceCwd` 不同时强制 `sessionScope = 'thread'`，兼容旧 ACP 子进程的 spawn 后 `changeSessionCwd` 回退与孤儿会话回滚，映射 ACP 子进程拒绝错误码，并在 `tools.executionSandbox` 与 SSH 工作区下显式拒绝），消灭独立的 `POST /session/:id/cd` 跳。
- 通过无子进程的 `readHeadCommitFast`（`packages/core/src/utils/git-head-fast.ts`）与 `baseCommit: null` 哨兵透传，消灭普通 `POST /session` 路径上的 3 次 `git` 子进程探测（包括 `session-control-plane.ts` 中同步 `execFileSync('git')`），仅对 reftable 等特殊仓库回退至 `git`。
- 在快速启动/Standby 模式下将全部 6 处 `chokidar` 文件监听（`SettingsWatcher`、`registerLspHotReload`、`startAcpHooksSettingsWatcher`、会话级 `SkillManager` 监听、`HookSystem` `FileChangedWatcher` 与 daemon 侧 `WorkspaceSkillsStatusProvider` 监听）以及 auto-skill curator 与陈旧 agent worktree 清理延迟至首轮结束后通过 `setImmediate(...).unref()` 建立（提前关闭时干净取消）；对全新 0 轮会话跳过 `prefetchBridgeTranscriptTailUuid` / 同步 `readTranscriptTailUuid` 与同步 `initializeSessionRecencyAt` 归档锁，同时完整保留 `requestedSessionIdAdmission` UUID 冲突检查；在无待生效工作区 env 且 `envGeneration` / env 文件戳未变时允许复用含 `${ENV}` 的配置缓存；去重初始 `refreshAuth` 与会话注册阶段的 `setTools()` 调用；并通过文件戳缓存消除每轮同步 `disableWorkflowKeywordTrigger` 盘读。

### PR-4：单跳 `POST /workspaces/:workspace/bootstrap-and-prompt`（`202`）与 `GET /session/:id/turns/:promptAttemptId`

- 新增 `POST /workspaces/:workspace/bootstrap-and-prompt`（路由归属：**selected-runtime**）：
  - 严格校验 `:workspace`（`workspaceCwd`）与请求体（`sessionId`、`promptAttemptId`、位于 `workspaceCwd` 内的 `workingDir`、64 位十六进制 `expectedConfigDigest`、`bootstrapWaitMs` `0..300`、`model`、`mode`、`deferMcpDiscovery`、`prompt: { text, attachments }`）。
  - 在查询工作区注册表之前，先发起仅限回环的 `GET http://127.0.0.1:${BOOTSTRAP_COORDINATOR_PORT:-8090}/internal/bootstrap/await`（通过可配置的回环 bootstrap 协调服务端口环境变量指定，默认 `8090`；带 Bearer Token、`redirect: 'error'`、有界超时与响应上限，并将 Token 环境变量加入 `SCRUBBED_CHILD_ENV_KEYS` 防止子进程读取）。
  - `READY` 走 `bootstrapHit: true`；`SKIPPED`/`TIMEOUT`/异常时校验工作区配置回执文件（`O_NOFOLLOW`、常规文件、`<= 512 KiB`、`configurationDigest` 字段）且工作区已激活受信任则走 `bootstrapHit: false`，否则返回 `409 { code: "BOOTSTRAP_DIGEST_MISMATCH", actualConfigDigest }`（有效 64 位摘要或 64 位零值哨兵）。
  - 原子执行冲突检查（`409 ATTEMPT_IN_FLIGHT`、`409 SESSION_ALREADY_EXISTS`），生成严格区别于 `promptAttemptId` 的 `promptId`，在首轮入队前抑制早发事件使入队前 cursor 严格为 `"0"` 且匹配 `eventEpoch`（兼容 `QWEN_SERVE_SSE_COALESCE_MS=0` 连续回放），返回 `clientId` 与整型 epoch ms `t3_container_in_ms`、`t4_llm_request_sent_ms`（由 `wrapFetchForRequestDispatch` 通过 ACP `extNotification` 上报，与早结束/错误/短超时竞速，绝不等待 LLM 首 Token）。
- 扩展 `GET /session/:id/turns/:promptId`（路由归属：**live-session-owner** + 有界融合回执表），在 `withOwnerReadSession` 之前先查融合 attempt 回执（执行中绝不返回 `404`；保留工作区信任/排空校验及既有 `promptId` 实时状态查询行为）。
- 在 `--standby-only` 下置 `features.bootstrapAndPromptV1 = true`。

### PR-5：延迟 MCP 发现、异步 Hook/JSONL 与 2 vCPU 首轮 CPU 避让门

- 将 `WorkspaceRuntimeCoordinator` 中固定 `MCP_POLL_INTERVAL_MS = 250` 替换为事件驱动/快速退避就绪机制。
- 支持 `deferMcpDiscovery: true`：从 L1 目录注入静态 MCP 工具 schema，并在首次 `tools/call` 时按需建立连接。
- 在 `LlmClient.startChat()` 中对 `async: true` / 非上下文注入类 `SessionStart` Hook 执行异步化；将初始会话 JSONL 建文件与写入移出 `t4` 前同步路径，并在首条 assistant chunk / tool call / turn settle / tail 读取前强制执行 flush 屏障；对首轮 `startupGitStatus` 等待设限，并通过 First-Turn CPU Yield Gate 在 `[t3, t4]` 窗口内暂挂非关键后台任务。

## 风险与后续兼容说明

- **`--standby-only` 下 Object 形态 `features` 的消费侧兼容说明**：`@qwen-code/sdk`、Web Shell 与 daemon 通道 worker 已自动兼容并将布尔映射形态的 `features` 归一化为 `string[]`；同一 Pod 上若仍有强断言 `Array.isArray(features)` 的外部旧调用方，须在启用 `--standby-only` 前将其升级为兼容布尔特性对象。
- **核心改动门禁与可评审性**：5 个 PR 均按 `feat(...)` 归类，单个 PR 在 `packages/core/src/**` 的净增生产代码控制在 `< 500` 行以内，新增测试按主题拆分至 `< 1,000` 行的独立 sibling 测试文件。

## 验证方案与验收标准

1. 每个 PR 通过 `npm run build && npm run typecheck` 以及 `packages/core`、`packages/acp-bridge`、`packages/serve`、`packages/cli` 对应 `vitest` 套件。
2. 本地协议联调套件：基于回环 Mock Bootstrap 协调服务（`127.0.0.1`）与假流式 OpenAI 兼容 LLM 网关，验证 `t4` 与网关真实收包时刻偏差 `<= 5 ms`，以及回环 HTTPS 路径上首轮 prompt 期间 `0` 次 TLS 握手。
3. Linux x86_64 Docker 2 vCPU / 4 GiB 基准测试：使用 `dist/cli.js`（含 `dist/chunks/`）打包产物、7 个真实形态扩展、覆盖空目录与有文件 git 仓库，分别报告冷容器与暖 Page Cache 的 P50/P90 及 `standbyBindMs`：
   - 预热绑定重叠模式：P50 `<= 160 ms`、P90 `<= 250 ms`。
   - 全串行无重叠模式：P50 `<= 220 ms`、P90 `<= 380 ms`。
