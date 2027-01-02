# ACP 子进程会话分片设计

[English](acp-child-session-sharding.md) | [简体中文](acp-child-session-sharding.zh-CN.md)

状态：已实现（切片 S9；已随 #19983 合入）  
日期：2026-12-12

## 问题背景

在 `0.29.9` 线上 `qwen serve`（7.6 小时观测窗口）中，主力工作区的全部 **41 个活跃会话** 均复用在**同 1 个单线程 Node.js ACP 子进程**内：

- 该单子进程常驻 **3.03 GiB RSS**（`peakOldGenerationBytes = 2.67 GiB`、`peakLiveSetBytes = 2.45 GiB`），持续占用 **51.3% CPU**，触发 **691 次 Major GC**，累计 STW 停顿达 **110.5 s**。
- `POST /session/:id/load` 的 P95 延迟从 `0.29.8` 的 `7.9 s` 飙升至 **`39.1 s`**，发生 **10** 次 60 s `504` 超时；`POST /session/:id/resume` 发生 **3** 次 60 s `504` 超时；`GET /session/:id/context` 发生 **10** 次 10 s `500` 超时。
- 当单个慢会话或卡死会话在该子进程上触发超时并进入 quarantine 时，连带触发 **63** 次 `BridgeChannelQuarantinedError`（`503`），直接拒绝整个工作区后续所有会话创建与加载请求。

## 目标

1. 为单个工作区下的 ACP 子进程引入有界承载上限（`maxSessionsPerChild`，在 `qwen serve` 中默认 `8`）。
2. 新会话创建与冷恢复（`loadSession` / `resumeSession`）优先路由到健康且活跃负载最低的槽位；当所有现有槽位已满、超过内存高水位、正在排空或已进入 quarantine 时，自动溢流拉起同工作区的新槽位子进程。
3. 实现单槽位故障隔离：某个槽位因巨大会话阻塞或进入 quarantine 时，立即停止接新流量，但同工作区的新请求可经由其他健康槽位或新槽位、在至多一次有界重试后成功，不再连坐拒绝；其延迟由 init/liveness 超时界定，而非由卡死槽位的恢复时间决定。
4. 严格维持同 `sessionId` 的亲和路由、将工作区级 reload/MCP/权限更新扇出到全部活跃槽位、空槽位在空闲后自动回收，并在 `/daemon/status` 中如实反映多槽位状态。
5. 严格遵守全局容量约束（`maxSessions`、`maxTotalSessions`、`acpConnectionCap` 以及 `childHeapPolicy` / `ProcessRegistry` 并发子进程上限）。

## 范围与正交边界

- **仅作用于单工厂模式**：分片在未启用 `executionEngines`（即默认 `qwen serve` 路径）时生效。双引擎模式（`experimentalPairedEngines`）保持既有每引擎单通道 quarantine 围栏契约（`#12737 Q3`）。
- **与 `#19944` 和 `#19967` 严格正交**：本改动不重写 quarantine 内部的结算与排空状态机（`syncChannelQuarantine`、`armRestoreSettlementGrace`、`armNewSessionSettlementGrace`），仅在路由与多通道生命周期层面把已 quarantine 槽位排除出新流量候选，并路由至健康槽位或新建槽位。
- **直接嵌入方向后兼容**：`BridgeOptions.maxSessionsPerChild` 默认为 `undefined`（关闭分片、保持单通道），确保直接调用 `@qwen-code/acp-bridge` 的嵌入方与既有单通道契约测试零破坏。`qwen serve` 默认开启 `DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD = 8`，并支持通过 `--max-sessions-per-child 0` 一键回滚。

## 架构与设计

### 1. 配置与分层默认值

- `BridgeOptions.maxSessionsPerChild?: number`（`packages/acp-bridge/src/bridgeOptions.ts`）：
  - 正整数 `>= 1`：开启分片并以此为单子进程会话上限。
  - `undefined`、`0` 或 `Infinity`：关闭分片（退化为单通道）。
  - 负数、`NaN` 或非整数有限值：构造期 fail-closed 抛出 `TypeError`。
- `BridgeOptions.shardMemoryHighWaterBytes?: number`：
  - 可选的单子进程 RSS 高水位（字节）。当某槽位已承载至少 1 个会话且采样 RSS 达到或超过该水位时，新会话自动溢流到新槽位。
  - 在 `qwen serve` 开启分片时，若 `childHeapPolicy.perChildCeilingMb` 已建模则默认取其 `85%`，否则取保守默认值 `1536 MiB`。
- `ServeOptions.maxSessionsPerChild?: number` 与 CLI 参数 `--max-sessions-per-child <n>`：
  - `qwen serve` 默认 `8`（当 `experimentalPairedEngines` 启用时自动关闭）。
  - 在 `BridgeDaemonStatusLimits.maxSessionsPerChild` 与 `/daemon/status` 的 `limits.maxSessionsPerChild`（含 runtime 与 bootstrap 两条响应构造路径）同步暴露。

### 2. 多槽位生命周期（`channel-lifecycle.ts`、`channel-harness.ts`、`channel-startup.ts`）

- `aliveChannels` 仍作为所有未退出物理 ACP 子进程的权威集合，确保 `killAllSync`、`shutdown`、`stopWorkspaceRuntime` 与资源采样覆盖全部槽位。
- `channels` 记录每个引擎当前的**主工作区控制通道**。当溢流槽位调用 `publish(info)` 时，若当前已存在存活主通道，则保持原主通道不变；当主通道退出或被回收时，`remove(info)` 自动将最早存活的健康槽位提升为主控制通道，使工作区级控制操作零中断。
- **逐槽位空闲定时器与探活监控**：
  - `channel-harness.ts` 为**每一个**存活槽位维护独立的 `startIdleTimer` / `cancelIdleTimer`（不再局限于 `currentFor(engine)`），保证溢流槽位在会话全部关闭后（`channelIdleTimeoutMs === 0` 时立即，否则在超时后）自动回收。
  - `channel-startup.ts` 使 `channelLiveness` 对 `channelLifecycle.has(info)` 内的每一个存活槽位持续生效，而非仅限 `currentFor(engine)`。
  - `channel-startup.ts` 中的通道泄漏告警仅针对异常堆积的 `dying` 通道触发，不再对正常多槽位误报 `WARNING`。

### 3. 槽位选择与并发启动合流（`channel-sharding.ts`）

单工厂分片模式下，新会话创建（`doSpawn`）与冷恢复（`restoreSessionWithReplay`）遵循以下选槽流程：

1. 计算每个已就绪槽位的实时负载：
   `slotLoad(ci) = |ci.sessionIds ∪ ci.pendingRestoreIds| + ci.sessionSpawnsInFlight + (ci.harness.shardReservations ?? 0)`。
   对 `sessionIds` 与 `pendingRestoreIds` 取并集，避免原地 rewind 中的会话被重复计数，同时独立的并发冷恢复仍各自计入。
   被选中的 live 槽位在调用方登记会话计数之前一直处于预留状态，因此并发选槽不会越过上限超接纳——与启动中槽位协调器使用的是同一套记账。
2. 过滤合格槽位：
   - `handshakeComplete && !isDying && !retireWhenSessionsDrain && !emptyReapPending`
   - 健康：`channelUnavailableReason(ci) === undefined`、`unsettledAbandonedRestores.size === 0`、`unsettledAbandonedNewSessions.size === 0`
   - 未达会话上限：`slotLoad(ci) < maxSessionsPerChild`
   - 未超内存高水位：`slotLoad(ci) === 0` 或 `childRssBytes < shardMemoryHighWaterBytes`（当配置且已采样时）
3. 在合格槽位中选取 `slotLoad` 最小者（负载相同时优先主通道，再按创建先后保持稳定顺序）。
4. 若无合格的已就绪槽位：
   - 先在 `ShardStartupCoordinator` 中查找预约数 `reserved < maxSessionsPerChild` 的启动中槽位，若存在则合流等待并占用预约名额，待调用方增加 `sessionSpawnsInFlight` 或 `pendingRestoreIds` 后释放预约。由此防止 `N <= maxSessionsPerChild` 个并发冷启动请求惊群拉起 `N` 个子进程。`ensureChannel`（供 `preheat` 与 ensured workspace control 使用）同样会加入由新会话获取登记的启动中槽位，因此 `spawn → preheat` 不会重复拉起第二个子进程。
   - 否则发起新槽位启动并在 `ShardStartupCoordinator` 中登记（初始 `reserved = 1`）。

### 4. 故障隔离与 Quarantine 语义

- 当 1 号槽位发生 `load/resume/newSession` 超时（存在未结算 abandoned 请求）或进入 quarantine（`isQuarantined` / `overdueAbandonedRestores` / `newSessionCleanupFailed` / `overdueAbandonedNewSessions`）时，1 号槽位立即从新流量候选中剔除。
- 单工厂分片模式下，`assertFreshSessionsAvailable` **不再**因单个槽位被 quarantine 而一刀切拒绝整个工作区的新会话请求，新请求自动落入健康槽位或新拉起的槽位。
- `inFlightRestores` 与 `byId` 仍为全 bridge 共享，因此对**同一个**卡死 `sessionId` 的重试仍会被 `RestoreInProgressError(awaiting_abandoned_cleanup)` 拦截，绝不会在 2 号槽位重复加载。
- 1 号槽位上已存在的会话继续沿既有路径运行并在可见会话排空后由 `channelShouldReapWhenIdle` 自动回收。
- **尚未被检测到的卡死**：在任何探测触发前被冻结的子进程没有 `channelUnavailableReason`，仍可能赢得「负载最低」选择。用两个机制界定该窗口，而不是承诺零延迟：
  - 分片 bridge 以更短间隔运行 liveness 监控（`SHARD_CHANNEL_LIVENESS_INTERVAL_MS` 6s / `SHARD_CHANNEL_LIVENESS_PROBE_TIMEOUT_MS` 10s），快于单通道默认（15s / 10s）——否则一个卡死子进程会拖住健康兄弟本可服务的工作。两个值都必须严格大于 `NDJSON_QUEUE_SATURATION_GRACE_MS`（5s）：探针响应走同一条流，相等时一次背压饱和就烧掉一次探针，两个间隔内两次即把健康子进程误判为 liveness 超时并拆除。busy-extension 记账仍宽免只是忙碌且在推进 CPU 的子进程，但该宽限有界（6 次）且其 CPU 证据仅在 Linux（`/proc`）可得；其他平台上健康但两次探测内无 CPU 进展的子进程会更早被判失败（上界约 interval + 2 × probe ≈ 26s，单通道约 35s）。
  - 若新会话被路由到这样的子进程且其 `newSession` 以通道关闭或超时失败，`planWedgedShardRetry` 会在健康兄弟或新子进程上**重试一次**创建。因此创建会成功而非返回 500/504；其延迟由失败那次的 init 超时加上重试界定，而非零。在出厂默认 init 超时（10s）下，init 计时器远早于 liveness 检测（约 26s）触发，该次尝试成为 **abandoned**：匿名创建仍会重试，因为该槽位已因其未结算的 abandoned newSession 被排除在选择之外，且重试占用自己的 admission 位。携带 **requested sessionId** 的创建不在桥内重试——其 id 预约只在 settlement 时释放，调用方拿到可重试的 in-progress 错误并在 settlement 后重试。重试门刻意宽于排除保证：在 `newSession` 之前抛出的失败（如 runtime MCP 重放阶段）不会标记该槽位，因此那一次重试可能再次选中同一槽位并再次失败——有界，绝不成环。
- 工作区级命令仍扇出到每个存活槽位，因此卡死的兄弟槽位会按**单次调用扇出超时**（约 10s）延迟它们，而非按 liveness 检测窗延迟；操作仍会在健康槽位上完成。要进一步压缩该上界，需要为分片设置低于普通调用预算的单次扇出超时。安全相关扇出仍为失败闭合。从槽位选择触发的 RSS 高水位刷新是 fire-and-forget：它只为后续选择预热缓存，因此在无观察者且创建间隔超出缓存新鲜窗时，会话数上限仍是有效约束。

### 5. 内存预算与全局容量约束

- 每次新建槽位都经由共享 `createSpawnChannelFactory`、`ProcessRegistry` 与 `childHeapPolicy` 执行并发子进程准入检查。
- 当全局 `childHeapPolicy` 拒绝再拉起新子进程（抛出 `AcpChildCapacityExceededError`，且 `reclaimIdleChild` 已尝试回收空闲子进程仍无余量）时：
  - 若当前工作区存在至少 1 个**健康、非 dying、非 retiring** 的已就绪槽位（即便已超过软上限 `maxSessionsPerChild` 或 RSS 高水位），则优雅降级复用负载最低的健康槽位，保证 `committedProcessCount <= maxConcurrentChildren` 硬红线不被突破的同时不无故拒绝本可服务的会话。
  - 若当前工作区**没有任何**健康槽位（例如所有现有槽位均已 quarantine），则直接向上抛错，绝不把新流量放入病槽位。
- `getIdleChannelCandidate` 与 `reclaimIdleChannel` 支持在同工作区仍有兄弟槽位承载活跃会话时，单独回收已完全空闲的溢流槽位；`idle-acp-reclamation.ts` 同样可优先回收此类空槽位以释放全局并发名额。

### 6. 会话路由与工作区级广播扇出

- **严格会话亲和**：每个 `SessionEntry` 固定绑定其所属的 `entry.channel` 与 `entry.connection`，所有会话级操作（`sendPrompt`、`cancelSession`、`getSessionContext`、`setSessionModel`、`setSessionApprovalMode`、`closeSession`、`detachClient`、SSE 订阅等）一律通过 `entry.connection` / `channelInfoForEntry(entry)` 路由到所属槽位。
- **工作区级广播扇出**：
  - `setUserLanguage` 与 `refreshExtensionsForAllSessions` 已遍历全部活跃槽位 / 连接。
  - `workspaceCommand` 将 `workspaceReload`、`workspaceModelProvidersReload`、`workspaceSkillsRefresh`、`workspaceSessionWorkflow`、`workspaceMcpRestart`、`workspaceDirectories` 与 `projectHooksApprove` 扇出到除主控制通道外的所有活跃兄弟槽位。对 `qwen/permissions/setRules` 与 `workspaceDirectories`，先由主通道落盘生效，再向兄弟槽位发送不取消进行中任务的 `workspaceChange`（`kind: 'permissions'` / `'directories'`、`tightening: false`）从磁盘同步或重放单条目录变更，避免多子进程并发写文件；`projectHooksApprove` 仅修改内存审批状态，直接广播。广播结果（含 skills refresh）会跨槽位汇总 `configsRefreshed/Failed`、`sessionsRefreshed/Failed`、`sessionsSkipped`、`warnings` 与 `errors`，避免主槽位成功掩盖兄弟槽位的局部失败。
  - 安全相关与设置重载扇出（`permissions`、`directories`、`projectHooksApprove`、非 `generatedUiOnly` 的设置 `workspaceReload`、MCP `manage` 与运行时 MCP `remove`）采用**失败闭合**：任一兄弟槽位拒绝或超时，bridge 会终止该未确认槽位（`retireUnacknowledged`），使其会话无法继续使用过期权限/设置/工具，并返回 `WorkspaceChangePartiallyAppliedError`。普通 reload 扇出仍为 best-effort。
  - `reloadWorkspaceMcp` 将 `workspaceMcpReload` 扇出到所有活跃兄弟槽位。
  - `manageMcpServer`（`approve` / `enable` / `disable` / `authenticate` / `clear-auth`）在主槽位完成后向兄弟槽位扇出仅运行时的 `workspaceChange`（`kind: 'mcpManage'`），使兄弟槽位收敛 live 工具状态而不重复落盘或发起第二次 OAuth。主槽位的状态刷新与 `mcp_server_changed` 广播在该扇出**之前**发布，因此扇出部分失败时客户端仍能看到主槽位已应用的变更。由于 OAuth 是异步完成的，请求时的 reconcile 到达兄弟槽位时服务器仍是 `pending`；当后续状态刷新观察到它离开 `pending`，桥会再扇出一次同样的 reconcile（尽力而为、仅告警），使兄弟槽位基于共享凭据收敛，而不是一直没有该服务器的工具直到下次新建会话。内部 runtime-change 处理器要求可信 daemon parent，并复用 agent 的 live MCP config 枚举器（bootstrap + discovery + 活跃会话），因此即使某槽位没有活跃会话也能收敛。兄弟槽位的目录变更同样应用到该槽位自己的 agent 级 config 与会话级 config，并给出与主槽位相同的「某会话仍保留该目录」告警。
  - skills refresh 中 reject 的兄弟槽位计入 `sessionsFailed` / `configsFailed`，使调用方的部分失败判定不会为从未刷新的槽位推进已应用状态。合并结果按主槽位观测到的值类型处理，因此 `sessionsRefreshed` 在 reload 下按 id 数组合并、在 skills 下按数值计数合并。
  - 全新槽位在无可重放内容（期望 runtime MCP 配置为空，或全部被禁用）时于入队前短路，因此无关的慢 MCP 变更不会队头阻塞它的首个会话。
  - `addRuntimeMcpServer` / `removeRuntimeMcpServer` 在分片开启时同步传播到活跃兄弟槽位，并按工作区维护带版本号的期望配置：后续新溢流槽位在接收 `session/new` / `session/load` 前先补齐该配置；若重放被跳过、报错或返回非法 add 响应，则拒绝该次新请求（且不将该 revision 标记为已同步），下一次新请求会在健康槽位重试；即使当前主槽位返回 `not_present`，删除也会清理期望配置，且拒绝删除的兄弟槽位会被终止，防止已移除的服务在后续槽位中复活。所有 runtime MCP 期望状态变更（`add` / `remove` / `manage`）与槽位重放按工作区串行化，因此慢 add 不会在并发 remove 已返回 `not_present` 之后落地而复活已删除的服务。经 `manageMcpServer('disable')` 禁用的服务器记录在独立 disabled 集合中、永不重放（向已排除的服务器 add 会被 child 拒绝并毒化新槽位准入）；`enable` 清除该标记并恢复重放。
  - `branchSession` 通过内部 `onRestoreChannel` 回调记录实际执行恢复的槽位，使跨槽位恢复失败时在该槽位清理部分 live 状态，而非清理原主槽位。

### 7. 可观测性（`/daemon/status`）

- `runtime.memory.activeAcpChildren` 汇总所有受管工作区的 `bridge.liveChannelCount`，准确反映单工作区多槽位子进程数。
- `runtime.memory.children`（`rssBytes`、`sampled`、`heap`）通过 `getChildResourceSnapshot()` 汇总全部活跃槽位。
- `limits.maxSessionsPerChild` 上报当前生效的单子进程会话分片上限（`number | null`）。
- `BridgeDaemonStatusSnapshot` 同步暴露 `liveChannelCount` 与 `limits.maxSessionsPerChild`。`full.acpMounts` 保留既有的每工作区 HTTP ACP 挂载字段，并为每个 mount **新增** `activeAcpChildren` 计数（附加字段：base 构建无、本 PR 有）；`runtime.memory.activeAcpChildren` 与 `runtime.channel` 同样如实反映多槽位。

## 风险与缓解

- **额外子进程基础内存开销**：多子进程会带来固定 V8/运行时底噪（每子进程约 120–180 MiB）。通过 `DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD = 8`（41 会话收敛到 6 个子进程而非 41 个）、空溢流槽位自动回收以及 `childHeapPolicy.maxConcurrentChildren` 硬上限控制总内存。
- **冷启动并发惊群**：通过 `ShardStartupCoordinator` 预约合流，避免并发请求拉起过多子进程。
- **工作区配置同步漂移**：通过显式广播扇出与新槽位冷启动读盘保证一致。
- **回滚策略**：启动 `qwen serve` 时传入 `--max-sessions-per-child 0`（或嵌入层省略 `maxSessionsPerChild`）即可零迁移立即回退至单通道模式。

## 验证计划

1. **单元测试（`packages/acp-bridge`、`packages/cli`）**：
   - `channel-sharding.test.ts`：参数校验、最低负载选槽、quarantine/retiring/RSS 高水位溢流、容量触顶优雅降级、并发启动预约合流。
   - `bridge-sharding.test.ts`：超单子进程上限自动分片至第 2 槽位、同 session 亲和路由、1 号槽位 quarantine/阻塞时 2 号槽位秒级服务新请求、同 `sessionId` abandoned restore 防重入、workspace reload / MCP / permissions / directories / hooks 扇出到全部活跃槽位并汇总结果、安全变更未确认时失败闭合终止、runtime MCP 在新请求前重放且跳过/报错/非法响应时失败闭合、runtime MCP 删除不复活与兄弟终止、跨槽位 branch 恢复在实际 owner 清理、`spawn → preheat` 合流、全会话关闭后空槽位自动回收、`childHeapPolicy` 预算约束与优雅降级、`/daemon/status` 多槽位上报。
   - `workspace-runtime-change.test.ts`：可信 parent 门禁、零活跃会话时的 bootstrap live-MCP 枚举、保留 initial root 与其他作用域目录的单条目录变更、以及 approve/enable/disable/clear-auth/authenticate 的 MCP 仅运行时收敛。
   - `cli/serve` 测试：`--max-sessions-per-child` 解析与校验、默认值 `8` 透传、`0` 回滚、bootstrap 与 runtime `/daemon/status` 字段一致，以及空闲溢流槽位回收。
2. **真实 `--acp` 子进程集成与 A/B 对比验证**：
   - 隔离进程驱动真实 `packages/cli/dist/index.js --acp` 子进程，对比改造前单子进程（`maxSessionsPerChild: 0`）与改造后分片（`maxSessionsPerChild: 2` / `8`）在并发创建/加载以及 1 号槽位模拟阻塞/quarantine 场景下的延迟与隔离表现。
3. **门禁验证**：`npm run build && npm run typecheck`、相关 vitest 套件、eslint/prettier 以及 `scripts/tests/ts-file-size-ratchet.test.js`。
