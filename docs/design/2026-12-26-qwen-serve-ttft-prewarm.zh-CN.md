# Qwen Serve 亚秒级冷启动 TTFT 架构设计

[English](2026-12-26-qwen-serve-ttft-prewarm.md) | [简体中文](2026-12-26-qwen-serve-ttft-prewarm.zh-CN.md)

**状态**：提案中（PR-1 至 PR-5 实施中；总控 Issue [#22491](https://github.com/QwenLM/qwen-code/issues/22491)）  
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

- 新增只读内存目录 `SharedCompiledExtensionCatalog`（`packages/core/src/extension/compiled-extension-catalog.ts`），解析 schema v1 `compiled-index.current.json`（安全跟随相对软链、强制 `realpath` 根目录边界校验、兼容 `staticToolSchemas: null`，并按需从 `casPath` 水合完整 MCP/Hook 定义）。
- 新增主监听 Bearer 鉴权的 `POST /qwen/control/compiled-index/reload`（路由归属：**process-global**）：先校验再原子交换内存指针，保存最新索引路径供停泊 Standby 绑定帧下发，并通过 `SERVE_CONTROL_EXT_METHODS` 通知已活 ACP 子进程热切（不重启 ACP，失败时回滚已通知子进程），成功返回 `200 { accepted: true, rev }`。
- 当扩展 pin 匹配时，从 L1 目录直接水合 `ExtensionManager`、`SkillManager`、Hook 与静态 MCP 元数据并写入 `workspaceSessionCache`；在 `--standby-only` 下置 `features.compiledExtensionIndexV1 = true`。

### PR-3：精简 `POST /session` 与非 Worktree `workingDir`/`initialCwd`

- `POST /session` 原生接受严格受限于 `allowedRoots: [workspaceCwd]` 的 `workingDir` / `initialCwd`（spawn 前通过 `statSync` + `realpathSync.native` + `isWithinRoot` 校验，与 `workspaceCwd` 不同时强制 `sessionScope = 'thread'`，兼容旧 ACP 子进程的 spawn 后 `changeSessionCwd` 回退与孤儿会话回滚，映射 ACP 子进程拒绝错误码，并在 `tools.executionSandbox` 与 SSH 工作区下显式拒绝），消灭独立的 `POST /session/:id/cd` 跳。
- 通过无子进程的 `readHeadCommitFast`（`packages/core/src/utils/git-head-fast.ts`）与 `baseCommit: null` 哨兵透传，消灭普通 `POST /session` 路径上的 3 次 `git` 子进程探测（包括 `session-control-plane.ts` 中同步 `execFileSync('git')`），仅对 reftable 等特殊仓库回退至 `git`。
- 在快速启动/Standby 模式下将全部 6 处 `chokidar` 文件监听（`SettingsWatcher`、`registerLspHotReload`、`startAcpHooksSettingsWatcher`、会话级 `SkillManager` 监听、`HookSystem` `FileChangedWatcher` 与 daemon 侧 `WorkspaceSkillsStatusProvider` 监听）以及 auto-skill curator 与陈旧 agent worktree 清理延迟至首轮结束后通过 `setImmediate(...).unref()` 建立（提前关闭时干净取消）；对全新 0 轮会话跳过 `prefetchBridgeTranscriptTailUuid` / 同步 `readTranscriptTailUuid` 与同步 `initializeSessionRecencyAt` 归档锁，同时完整保留 `requestedSessionIdAdmission` UUID 冲突检查；在无待生效工作区 env 且 `envGeneration` / env 文件戳未变时允许复用含 `${ENV}` 的配置缓存；去重初始 `refreshAuth` 与会话注册阶段的 `setTools()` 调用；并通过文件戳缓存消除每轮同步 `disableWorkflowKeywordTrigger` 盘读。

### PR-4：单跳 `POST /workspaces/:workspace/bootstrap-and-prompt`（`202`）与 `GET /session/:id/turns/:promptAttemptId`

- 新增 `POST /workspaces/:workspace/bootstrap-and-prompt`（路由归属：**selected-runtime**）：
  - 严格校验 `:workspace`（`workspaceCwd`）与请求体（`sessionId`、`promptAttemptId`、位于 `workspaceCwd` 内的 `workingDir`、64 位十六进制 `expectedConfigDigest`、`bootstrapWaitMs` `0..300`、`model`、`mode`、`deferMcpDiscovery`、`prompt: { text, attachments }`）。
  - 在查询工作区注册表之前，先发起仅限回环的 `GET http://127.0.0.1:${QWEN_BOOTSTRAP_COORDINATOR_PORT:-8090}/internal/bootstrap/await`（通过 `QWEN_BOOTSTRAP_COORDINATOR_PORT` 环境变量指定，默认 `8090`；带 Bearer Token `QWEN_BOOTSTRAP_COORDINATOR_TOKEN` ?? `QWEN_SERVER_TOKEN`、`redirect: 'error'`、有界超时与 `<= 64 KiB` 响应上限，并将 `QWEN_BOOTSTRAP_COORDINATOR_TOKEN` 加入 `SCRUBBED_CHILD_ENV_KEYS` 防止子进程读取，始终传入 `:workspace` 即 `workspaceCwd` 而非 `workingDir`）。
  - `READY` 走 `bootstrapHit: true`；`SKIPPED`/`TIMEOUT`/异常时校验工作区配置回执文件（`QWEN_BOOTSTRAP_RECEIPT_REL_PATH`，默认 `.qwen/configuration-receipt.json`，逐段 `O_NOFOLLOW` 防软链逃逸、常规文件、`<= 512 KiB`、`configurationDigest` 字段）且工作区已激活受信任则走 `bootstrapHit: false`，否则返回 `409 { code: "BOOTSTRAP_DIGEST_MISMATCH", actualConfigDigest }`（有效 64 位摘要或 64 位零值哨兵）。
  - 原子执行冲突检查（`409 ATTEMPT_IN_FLIGHT`、`409 SESSION_ALREADY_EXISTS`），生成严格区别于 `promptAttemptId` 的 `promptId`，在首轮入队前通过 `suppressStartupEvents: true` 抑制启动早发事件使入队前 cursor 严格为 `"0"` 且匹配 `eventEpoch`（兼容 `QWEN_SERVE_SSE_COALESCE_MS=0` 连续回放），返回 `clientId` 与整型 epoch ms `t3_container_in_ms`、`t4_llm_request_sent_ms`（通过链式 `observeRequestDispatch` / `wrapFetchForRequestDispatch` 经 `CHILD_NOTIFICATIONS.llmRequestDispatched` 上报且不写入 SSE 事件总线，与早结束/错误/短超时竞速，绝不等待 LLM 首 Token）。
- 扩展 `GET /session/:id/turns/:promptId`（路由归属：**live-session-owner** + 有界融合回执表），在 `withOwnerReadSession` 之前先查融合 attempt 回执（执行中绝不返回 `404`；保留工作区信任/排空校验及既有 `promptId` 实时状态查询行为）。
- 在 `--standby-only` 下置 `features.bootstrapAndPromptV1 = true`。

### PR-5：延迟 MCP 发现、异步 Hook/JSONL 与 2 vCPU 首轮 CPU 避让门

- 将 `WorkspaceRuntimeCoordinator` 中固定 `MCP_POLL_INTERVAL_MS = 250` 替换为事件驱动就绪机制（支持可选 `subscribeWorkspaceMcpStatus` 监听，以及排空/停止/销毁/配置调和/变更时的即时唤醒与防丢唤醒 epoch 计数），叠加 `[10, 20, 40, 80, 150, 250] ms` 快速指数退避并在 `finally` 中保证定时器与监听器彻底清理。
- 从 `POST /qwen/control/standby/bind` 与 `POST /workspaces/:workspace/bootstrap-and-prompt` 端到端透传 `deferMcpDiscovery`（默认 `false`）与 `modelSpec`（`{ provider?, model?, mode? }`）至 ACP `session/new`（`_meta['qwen.session.deferMcpUntilDispatch']`，与现有 worktree 延迟键 `qwen.session.deferMcpDiscovery` 严格隔离）及 `ConfigParameters.deferMcpDiscovery`：
  - 启用时立即从 PR-2 编译态 L1 目录（`SharedCompiledExtensionCatalog.getStaticToolSchemas`）注册静态 `DiscoveredMCPTool` 代理工具，零 MCP 子进程启动；延迟期间对应服务对外状态为 `CONNECTED` / `'standby'` 且 `waitForMcpReady()` 立即返回。
  - 首次 `tools/call` 或 `readResource` 时按服务维度去重并发连接 Promise，仅惰性拉起目标服务（复用 `McpPoolBindings.bind` 或直连 `discoverMcpToolsForServer`）；`t4` 释放后后台 MCP 发现无缝升级为活连接，并在完成时对连接失败服务执行 `reconcile` 清理。标准模式（`deferMcpDiscovery: false`）行为 100% 不变。
- 在 `LlmClient.startChat()` 中，仅当启用 `deferMcpDiscovery`、触发源为 `Startup`、非托管且无会话级 `SessionStart` Hook 且全部命中的已启用 Hook 均为 `async: true` 命令 Hook 时，将其延迟至首轮 CPU 避让门之后异步执行；只要存在任意可注入上下文的同步 Hook，即保持原有同步 `await` 语义。
- 为 `StartupGitStatusCoordinator.ensureApplied()` 新增可选 `options?: { maxWaitMs?: number }`（首轮启用 `deferMcpDiscovery` 时传入 `0 ms`，若已就绪则立即经 `applyIfSettled` 应用，否则零定时器直接返回并保留 `pending` 状态，使第 2 轮起在探测就绪后自动补录 git 状态）。
- 在快速启动新会话上将 `ChatRecordingService` 初始 `chats/` 建目录、`wx` JSONL 建文件与首轮标题投影移入异步 `operationTail`（`t4` 前零同步盘写与锁文件调用），并在首条 assistant chunk 持久化/下发、工具调用执行（`nonInteractiveToolExecutor` / `acp-tool-batch`）、轮次收尾（`Session` / `LlmClient` `finally`）及 transcript 路径/链路读取前强制执行 `flush()` 屏障。
- 将 `LlmChat` 中发包前 `structuredClone(dispatchedConfig)` 替换为浅拷贝 `{ ...dispatchedConfig }`，同时保留 `getDispatchedGenerationConfig()` 读取侧的深拷贝隔离。
- 引入 `FirstTurnYieldGate`（`idle -> armed -> released`，带 `.unref()` 的 `2,000 ms` 安全上限及 `.unref()` 的 `15 ms` 发包后排空延迟，确保首轮 HTTP/TLS 请求先完整刷出至套接字再启动后台任务），在 `t4`（`observeRequestDispatch`）及 `finally`/关闭路径无条件释放；在 `[t3, t4]` 期间暂挂延迟 MCP 发现、异步 `SessionStart` Hook、`refreshModelCatalog`、`scheduleStaleAgentWorktreeSweep`、`sendAvailableCommandsUpdate`、`startNonInteractiveOpenAILogHousekeeping`，并跳过子进程周期探针 tick（`ActiveWorkReporter`、`startChildHeapProbe`、`IdleSessionHibernationManager`）；同时扩展子进程 standby 预建连目标解析，仅从运维/用户受控 `settings.json`（`System > User > SystemDefaults`，忽略未受信任工作区 `.qwen/settings.json`）按 `modelSpec` 解析 Provider `baseUrl` 并复用 PR-1 共享 `undici` dispatcher 连接池，确保 HTTPS 首轮复用预热 TLS Socket。
- 消除 2 vCPU Docker 性能剖析定位到的首轮 CPU 与 RPC 热点：在 `SchemaValidator.compileStrict` 中按 `(draft2020, allowMatchingProperties)` 缓存共享严格 Ajv 编译器（最多 4 实例，编译后通过 `removeSchema` 清理，对含字符串 `$id`/`id` 的 schema 自动回退独立实例）；在 standby 停泊期预加载内置懒加载工具模块、`loadCliConfig`、`settings-cache`、`detectSystemLanguage` 及 `memoryImportProcessor`（内存中预热 `processImports` / `marked` 词法器 JIT）与 `xml-tool-call-fallback`，并通过无副作用内存 `Config` 桩预热内置工具工厂与 `openAIToolSchemaCache`；在 `llm.tsx` 的 `standby/bind` 路径改用 `loadSettingsCached` 预热设置缓存以消除首次 `session/new` 缓存未命中；在 `bootstrap-coordinator-client` 中直接使用 `node:http`（`127.0.0.1` 回环直连、不跟随重定向、有界超时与 64 KiB 响应上限）避免首轮在 daemon 进程内触发 `undici` 懒加载；修复 `Config` 扩展缓存以工作区根 `storage.getProjectRoot()`（而非子目录 `targetDir`）为键；在 `standbyOnlyLightweightBootstrap` 下通过 `lightweightBootstrap: true` 同时跳过一次性 bootstrap `refreshHierarchicalMemory` 与 `toolRegistry.warmAll()`；并在 `suppressStartup` 模式下当 `session/new` 已命中目标模型或审批模式时跳过冗余 `applyModelServiceId` / `applyApprovalMode` RPC。

## 风险与后续兼容说明

- **`--standby-only` 下 Object 形态 `features` 的消费侧兼容说明**：`@qwen-code/sdk`、Web Shell 与 daemon 通道 worker 已自动兼容并将布尔映射形态的 `features` 归一化为 `string[]`；同一 Pod 上若仍有强断言 `Array.isArray(features)` 的外部旧调用方，须在启用 `--standby-only` 前将其升级为兼容布尔特性对象。
- **核心改动门禁与可评审性**：5 个 PR 均按 `feat(...)` 归类，单个 PR 在 `packages/core/src/**` 的净增生产代码控制在 `< 500` 行以内，新增测试按主题拆分至 `< 1,000` 行的独立 sibling 测试文件。

## 验证方案与验收标准

1. 每个 PR 通过 `npm run build && npm run typecheck` 以及 `packages/core`、`packages/acp-bridge`、`packages/serve`、`packages/cli` 对应 `vitest` 套件。
2. 本地协议联调套件：基于回环 Mock Bootstrap 协调服务（`127.0.0.1`）与假流式 OpenAI 兼容 LLM 网关，验证 `t4` 与网关真实收包时刻偏差 `<= 5 ms`，以及回环 HTTPS 路径上首轮 prompt 期间 `0` 次 TLS 握手。
3. Linux x86_64 Docker 2 vCPU / 4 GiB 基准测试：使用 `dist/cli.js`（含 `dist/chunks/`）打包产物、7 个真实形态扩展、覆盖空目录与有文件 git 仓库，分别报告冷容器与暖 Page Cache 的 P50/P90 及 `standbyBindMs`：
   - 预热绑定重叠模式：P50 `<= 160 ms`、P90 `<= 250 ms`。
   - 全串行无重叠模式：P50 `<= 220 ms`、P90 `<= 380 ms`。
