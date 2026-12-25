# 会话打开性能优化（切片 S3）：SDK ETag 缓存与前端请求去瀑布化

> **语言**: [English](./session-open-sdk-etag-and-frontend-dewaterfall.md) | 中文

## 背景与问题陈述

对本机线上 Daemon（`v0.30.6`，1,170 次成功 `POST /session/:id/load`）的实测剖析定位了 4 个导致会话打开慢（`POST /load` 起至首条 `GET /transcript` 返回：P50 1.40s、P95 4.71s、Max 16.5s）及 HTTP/1.1 连接池拥塞的 SDK/前端根因：

1. **Transcript 与 Turn-Index 请求零 304 复用**：服务端路由已完整支持 ETag 校验与 `304 Not Modified`，但 `packages/sdk-typescript/src/daemon/DaemonClient.ts` 中的 `getSessionTranscriptPage`、`getSessionTurnIndexPage` 及其工作区限定版本未传入 `conditionalGet: true`，导致实测 4,567 次请求 `304 = 0`。同时 `DaemonEtagCache` 仅有 64 条的条目数上限而无字节上限，直接缓存大 transcript 页面存在堆内存膨胀风险。
2. **93.2% 的会话打开重复发 2–4 次 `GET /turn-index`**：`createDaemonTurnNavigationStore` 在客户端绑定（`configure`）时发起首次 `refreshHead()`，紧接着 SSE 流推送 `replay_complete` / `session.replay_complete` 时又无条件再调一次 `refreshHead()`，导致 903/969 次打开在 3 秒内连发多次 `GET /turn-index`。
3. **91% 的会话打开首屏重拉 `GET /session/:id/artifacts`**：`POST /session/:id/load` 已在响应中内嵌当前会话的权威 `restoredArtifacts` 快照，但 `useSessionArtifacts` 在连接建立后即使未经历 `catchingUp` 重连恢复、也未收到 artifact SSE 事件，仍立即发起一次重复 `actions.loadArtifacts()`。
4. **HTTP/1.1 6 连接池队头阻塞**：`POST /load` 返回后前端同步扇出 10–22 个独立请求（`providers`、`supported-commands`、`git`、`goal`、`sources`、`tasks`、`attachments`、`pending-prompts`、`mid-turn-messages` 等），打满同源 6 连接上限，将首屏核心 `GET /transcript` 挤入队列等待（实测排队 P50=273ms、P95=682ms、Max=4,092ms）。

## 目标

- 为根客户端及工作区限定客户端的 `getSessionTranscriptPage` 和 `getSessionTurnIndexPage` 启用条件 GET（`ETag` / `If-None-Match` → `304`），并在 `DaemonEtagCache` 中落地按字节预算的 LRU 驱逐与单条上限保护。
- 消除正常首次打开会话时 `replay_complete` 导致的二次重复 `GET /turn-index`，同时完整保留重连恢复、实时新 turn、压缩、书签变更及首次拉取失败时的刷新语义。
- 在无 `catchingUp` 重连且无 artifact 变更事件时，首屏直接复用 `/load` 内嵌的权威 `restoredArtifacts` 快照；在收到 artifact SSE 事件、重连恢复、无有效快照或用户手动 `refresh()` 时照常请求服务端。
- 新增轻量可取消的会话打开调度器（`session-open-scheduler.ts`），确保核心首屏请求（`GET /transcript`、SSE `GET /events`、`GET /context`）及用户交互/活跃态恢复优先通过，非核心只读元数据与副面板查询让路并在切会话/卸载时立即取消。

## 非目标

- 不修改服务端/Daemon 路由、ACP 桥接、核心转录索引或 HTTP/2 传输层（`packages/cli/**`、`packages/acp-bridge/**`、`packages/core/**`、`packages/serve/**` 保持零改动）。
- 不改动 `MessageList.tsx` 的 underfill 自动追页逻辑（经审计已有 `olderHistoryLoadInFlight` 与 `lastUnderfillAutoLoad` 防护，且受大量既有滚动测试严格约束）。
- 不延迟任何用户主动交互、权限响应、活跃轮次恢复以及打开窗口结束后的稳态请求。

## 设计决策

### 1. 字节受限的 `DaemonEtagCache` 与 Transcript/Turn-Index 条件 GET

- **默认预算**：`DEFAULT_ETAG_CACHE_MAX_ENTRIES = 64`、`DEFAULT_ETAG_CACHE_MAX_BYTES = 16 MiB`、`DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES = 4 MiB`。`DaemonEtagCache` 构造函数兼容既有纯数字 `maxEntries` 入参，并支持 `{ maxEntries?, maxBytes?, maxEntryBytes? }` 选项对象。
- **零分配迭代字节估算**：`estimateEntryBytes(key, etag, value, limit)` 在克隆前以迭代栈估算对象内存开销（避免深层嵌套爆栈，通过 `Set` 防循环引用，超出 `limit` 立即短路退出）。
- **超限条目处理**：写入前先清理同 `key` 旧缓存，避免响应体积膨胀超过 `Math.min(maxEntryBytes, maxBytes)` 后残留过期 ETag；超限响应跳过 `structuredClone` 与写入，且绝不驱逐其它无关缓存条目。
- **LRU 驱逐与隔离一致性**：`currentBytes` 仅经由统一的删除/写入/清空路径维护；命中 `304` 时刷新 LRU 顺序并在服务端返回新 `ETag` 时同步修正字节计数，同时始终返回 `structuredClone` 副本且跳过 `res.json()` 解析。
- **缓存键边界**：`DaemonClient` 与 `DaemonWorkspaceClient` 上的 `getSessionTranscriptPage` 和 `getSessionTurnIndexPage` 统一开启 `conditionalGet: true`。缓存键天然包含传输模式、baseUrl、工作区选择器（`/workspaces/:workspace/...`）、sessionId 与完整查询参数，鉴权令牌按 `DaemonClient` 实例隔离。

### 2. `turn-navigation-store` 首次 `replay_complete` 去重

- 按当前客户端绑定维护一次性状态 `initialHeadCoversReplay`，仅在 `configure()` 发起首次 `refreshHead()` 时置为 `true`（新鲜空会话之后的 `resumeSkippedRefresh` 不置位）。
- 收到 `replay_complete` / `session.replay_complete` 时：若 `initialHeadCoversReplay && !headRetryPending`，消费该标记（置 `false`）并跳过重复 `refreshHead()`；此后同一绑定再次收到 `replay_complete`（如 SSE 断线重连或 `streamSuspended` 恢复）则照常刷新。
- **失效条件**（以下任一发生即清零 `initialHeadCoversReplay = false`，确保 `replay_complete` 触发刷新）：
  - 首次 `refreshHead()` 失败（无论可重试或不可重试错误，均在 `handleIndexError` 中清零）。
  - 收到任意非被动 SSE 事件（`connected`、`heartbeat`、`ping`、`session_snapshot` 之外的所有事件），覆盖实时 turn、压缩、书签、回退与删除。
  - 本地提交/移除 prompt（`recordPromptAdmitted`、`recordPromptRemoved`）或 `toggleBookmark()`。
  - 会话切换/重置、链重置、断开连接或 `skipInitialRefresh`。
- **先于 `configure()` 到达的竞态防护**：`handleSessionEvent(type, eventOwner?)` 支持传入可选 `eventOwner`（由 `DaemonSessionProvider` 传入 `activeSession`）。因 `turnNavigationStore.configure()` 延迟 2 帧执行，若 `replay_complete`（或非被动事件）抢先到达，则记入 `WeakSet<object>`（`preConfigureReplayOwners`），`configure()` 绑定时据此将 `initialHeadCoversReplay` 置为 `false`，避免误吞后续重连的 `replay_complete`；来自其它会话 owner 的事件不会干扰当前绑定会话。

### 3. `useSessionArtifacts` 复用 `/load` 内嵌快照

- 按 `(sessionKey, owner)` 维护 `artifactSyncStateRef`，其中 `needsLiveFetch` 初始值为 `catchingUp`。
- 当已连接且未处于 catch-up（`isConnected && !catchingUp && supportsArtifacts && !artifactsProvider`）、当前会话持有来自本次 `/load` 的权威快照（`restoredArtifactsSessionId === sessionId && restoredArtifacts !== undefined`，含空数组 `[]`）且 `!needsLiveFetch` 时：
  - 以 `restoredSnapshot` 与 `hydratedOwner = owner` 写入会话缓存（若当前 `owner` 已完成实时水合则不回写覆盖）并跳过首屏自动 `actions.loadArtifacts()`。
- 一旦 `catchingUp` 变为 `true`（包括首屏进入 catch-up 或后续重连）或 `artifactsVersion` 递增（即使发生在 `!isConnected` 或 `catchingUp` 期间），立即将 `needsLiveFetch` 置为 `true`，确保就绪后照常向服务端拉取最新列表；用户显式调用 `refresh()` 始终请求服务端。

### 4. 会话打开请求分层调度（`session-open-scheduler.ts`）

`createSessionOpenScheduler` 在不改变稳态行为及既有同步单测假设的前提下，将会话打开期请求分为 3 层：

| 层级                         | 请求范围                                                                                                                                                                                                                  | 调度策略                                                                                                                                                                                                                                                                                      |
| :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 0（核心 / 交互）**    | `POST /load`、首屏/分页 `GET /transcript`、SSE `GET /events`、`GET /context`、所有写操作与权限响应、活跃轮次恢复（`hasActivePrompt` 为真时的 `getPendingPrompts` / `getMidTurnMessages`）、用户显式非 silent `getTasks()` | 永不延迟，立即直发。                                                                                                                                                                                                                                                                          |
| **Tier 1（初始元数据）**     | `workspaceProviders`、`supportedCommands`、`workspaceGit`、`goal`（`scheduleInitialMetadata`）                                                                                                                            | 仅在 `initialPage === 'pending'`（首屏依赖 `GET /transcript`）时让路，直至 `endCoreTranscript()` 或 `coreGateTimeoutMs`（默认 `150ms`）超时释放；无首屏待拉 transcript 时零额外微任务同步执行。                                                                                               |
| **Tier 2（只读副面板查询）** | `listSources`、`getTasks({ silent: true })`、`listAttachments`、空闲态 `getPendingPrompts` 与 `getMidTurnMessages`（`wrapSessionActionsForOpenScheduling`）                                                               | 打开突发窗口（`openWindowMs = 400ms`）内先让路 1 帧绘制（无 rAF 时退化为 `setTimeout(0)`），若期间有核心 transcript 在途（含 `MessageList` underfill 追页触发的 `beginCoreTranscript`）则继续让路，释放后按 `maxConcurrentAuxiliary = 2` 限流排空；窗口结束后进入 `'steady'` 稳态零延迟直发。 |

- **即时取消**：切换会话（`beginOpen(nextOwner)`）、清理（`cancelOwner`）或组件卸载（`cancelAll`）立即取消排队中的 Tier-1 回调（安全跳过）与 Tier-2 Promise（`getMidTurnMessages` 按既有契约返回 `undefined`，其余以 `AbortError` 拒绝），绝不向已离开的会话发起网络请求；单次请求的 `AbortSignal` 亦可在排队期独立取消。
- **薄接线**：`DaemonSessionProvider.tsx` 仅做最小薄接线（净增 `+17` 行），全部调度逻辑收敛于独立的 `session-open-scheduler.ts`。

## 约束与文件边界

- 生产代码改动严格限定在 `packages/sdk-typescript/src/daemon/`（`etag-cache.ts`、`DaemonClient.ts`）和 `packages/web-shell/client/`（`turn-navigation-store.ts`、`useSessionArtifacts.ts`、`session-open-scheduler.ts` 与 `DaemonSessionProvider.tsx` 最小接线）。
- 超大生产文件（>5,000 行）严守棘轮上限：`DaemonClient.ts` 净增 `+1` 行、`DaemonSessionProvider.tsx` 净增 `+17` 行，`scripts/ts-file-size-ratchet.mjs` 0 red / 0 yellow 通过。
- 新增单测均落在独立专题文件（每个 <1,000 行），不向 >1,000 行旧测试文件堆叠代码。

## 验收标准

1. `DaemonEtagCache` 强制执行默认 `16 MiB` 总预算与 `4 MiB` 单条上限的 LRU 驱逐，超限条目跳过缓存且不驱逐无关条目、同步清理同键旧缓存，全路径保持 `totalBytes` 精确无漂移。
2. 根客户端与工作区客户端的 `getSessionTranscriptPage` 和 `getSessionTurnIndexPage` 发送 `If-None-Match`，命中 `304` 时跳过 `res.json()` 并返回隔离克隆副本，且缓存键跨查询参数、工作区选择器与鉴权客户端严格隔离。
3. `turn-navigation-store` 在正常首次打开时无论 `replay_complete` 在首请求在途或完成后到达都仅发 1 次 `GET /turn-index`；在重连、`replay_complete` 先于 `configure()` 到达、实时新 turn、压缩、书签变更及首次拉取失败时均正常刷新。
4. `useSessionArtifacts` 在持有匹配当前 `sessionId` 的权威 `restoredArtifacts`（非空或 `[]`）且无 `catchingUp` 时首屏发出 `0` 次 `GET /artifacts`；在 artifact SSE 变更、重连 catch-up、快照缺失/不匹配或手动 `refresh()` 时照常拉取。
5. `session-open-scheduler` 与 `DaemonSessionProvider` 在首屏 `initialPage === 'pending'` 场景下确保 `GET /transcript` 与 `GET /context` 先于辅助元数据与副面板请求发出，打开期限制 Tier-2 并发度，不延迟用户主动操作与活跃态恢复，并在切会话/卸载时取消未发出的排队请求。
6. `sdk-typescript` 与 `web-shell` 的 `build`、`typecheck`、lint、格式检查、`ts-file-size-ratchet.mjs`、既有回归套件与全部新增专题单测全部通过。
