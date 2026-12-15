# Web Shell Split View 切片 3：外层 SSE 去重与多会话 SSE 多路复用

[English](2026-12-10-web-shell-split-view-sse-multiplex.md) | [简体中文](2026-12-10-web-shell-split-view-sse-multiplex.zh-CN.md)

- **状态：** 已实现
- **日期：** 2026-12-10
- **范围：** `qwen serve` REST SSE 层（`packages/cli/src/serve`）、Daemon TypeScript SDK（`packages/sdk-typescript/src/daemon`）、Web Shell（`packages/web-shell/client`）

## 1. 问题陈述与现状核实

在 `qwen serve` 中，HTTP 监听服务使用 Node `http.createServer` / `https.createServer`（HTTP/1.1，无传输层流多路复用）。浏览器对同一源（origin）强制施加 **6 条并发 HTTP/1.1 连接**硬上限。

基于 `origin/main`（`7bfe2d8918c`）逐行核查源码，确认 Web Shell 的真实运行时链路如下：

1. **Web Shell 默认运行在 `RestSseTransport` 上：** `DaemonWorkspaceProvider` 创建共享 `DaemonClient` 时并未传入显式 ACP transport，因此 `DaemonClient` 默认使用 `RestSseTransport`（`GET /session/:id/events`）。`AcpHttpTransport`（`GET /acp`）与 `negotiateTransport()` 属于 SDK 可选传输层，并未被独立 Web Shell 实例化。
2. **N 个分屏窗格占用 N 条独立 SSE 连接：** `SplitView`（`MAX_SPLIT_PANES = 6`）为每个窗格挂载一个 `DaemonSessionProvider`，它们共享同一个 `workspace.client`。每个实例调用 `activeSession.events(...)` → `RestSseTransport.subscribeEvents(...)`，各自发起一条独立的长连接 `GET /session/:id/events`。
3. **分屏下外层主会话仍保持挂载与订阅：** `WorkspaceSessionProvider` 在 `mainView === 'split'` 时继续挂载外层 `DaemonSessionProvider`。当外层主会话本身也在分屏窗格中打开（从主会话进入分屏的默认路径）时，同一会话会同时占用 **2 条并发 SSE 流** 并重复执行两份前端转录状态更新。
4. **连接池打满与 Daemon 槽位放大：** 打开 4–6 个窗格（叠加外层会话，或从 Overview 点击「在新标签页打开分屏」叠加主标签页）就会立即打满浏览器的 6 连接 HTTP/1.1 上限。新窗格建连会在浏览器网络队列中挂起，普通 REST 请求（`POST /session/:id/prompt`、审批投票、会话列表加载、5 秒 `live-state` 轮询）全部排队阻塞；在 daemon 侧，每个窗格也额外占用共享 `maxSseConnections` 池（默认 204）的一个槽位。

### 既有 PR #15815 的上下文复盘

既有 PR #15815（`fix(web-shell): cap concurrent session SSE streams and resubscribe via Last-Event-ID`）尝试仅在客户端做绕行：把 `RestSseTransport` 限制为最多 4 条活跃 SSE，驱逐后台流并辅以 2.5 秒追赶轮询。评审与 triage 已指出，客户端驱逐 + 轮询会带来反复 `replay_complete` 抖动、后台窗格更新滞后与跨窗格焦点复杂度；而真正的单连接多路复用可以从根源上解除 HTTP/1.1 瓶颈，且无需牺牲任何窗格的实时流式推送。

## 2. 目标与非目标

### 目标

1. **在不丢失审批提醒的前提下消除 Split View 下的外层重复 SSE 占用：**
   - 当 `mainView === 'split'` 且外层主会话（`connection.sessionId`）已挂载在 `splitSessionIds` 中时，安全挂起外层 `DaemonSessionProvider` 的事件流，同时保留其已附着的 `session`、`lastEventId`、`eventEpoch` 与转录 store。
   - 退出 Split View 或关闭该外层会话所在窗格时，沿着既有 `Last-Event-ID` / `X-Qwen-Event-Epoch` 增量路径（PATH A；遇到 epoch 重置或 ring 淘汰时自动回退 PATH B）无缝追平。
   - **严守 `splitApprovalNotice` 安全不变量：** 当外层会话**不在** `splitSessionIds` 中时绝不挂起，确保后台外层会话触发审批时仍能及时弹出「前往审批」提醒条。
2. **基于单条 HTTP/1.1 流的多会话 SSE 多路复用：**
   - 在 `qwen serve` 与 `RestSseTransport` 中实现经 capability 协商（`session_events_multiplex`）的多路复用 REST SSE 通道，使共享同一 `DaemonClient` 的全部并发会话（外层会话 + 最多 6 个分屏窗格 + 跨工作区窗格 + 虚拟子代理会话）仅占用 **1 条 HTTP/1.1 长连接**。
   - 支持动态订阅/退订而不中断同流上的其他窗格、保留每个会话独立的 `lastEventId` / `epoch` / `maxQueued` / `client_evicted` 隔离、严格遵守多工作区信任与运行时隔离边界（绝不回退到 primary runtime）、准确计入 `sse-occupancy`（每条物理复用流仅占 1 个槽位），并对旧版 daemon 无损自动降级回单会话 `GET /session/:id/events`。

### 非目标（留给切片 1 / 切片 2）

- Split View 视觉改版、Grid 网格布局、拖拽调宽分隔条、窗格 Picker 搜索。
- 将 Web Shell 从 REST `DaemonEvent` v1 整体迁移到 `AcpWsTransport` / `AcpHttpTransport`。

## 3. 技术方案

### 3.1 第一层：Split View 下的外层会话 SSE 挂起去重

#### 挂起判定条件

`SplitView` 在每个窗格的 `<ErrorBoundary>` 与 `<DaemonSessionProvider>` 内部挂载轻量 `PaneLiveReporter`，仅当该窗格真实处于已连接态（`connection.status === 'connected' && connection.sessionId === sessionId`）时上报 `true`，在卸载、崩溃或断连时自动清除为 `false`。`SplitView` 据此驱动外层挂起：

```ts
useSuspendDaemonSessionEventStream(
  currentSessionId !== undefined &&
    paneIds.includes(currentSessionId) &&
    livePaneIds.has(currentSessionId) &&
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp,
);
```

最后三个子句是承重的：若挂起一个仍处于 `connecting`、正在加载转录或正在追平的外层流，会把它永久困在该过渡态。侧栏的会话过渡门禁正是由这几个标志派生，因此被困住的外层会话会锁死 `refreshPaused` 并拖停无关加载器（由分屏 scoped-settings smoke 用例见证：卡在侧栏 `Loading...` 占位）。

该精确判定覆盖全部场景边界：

| 场景                                                                   | 外层 SSE 是否挂起 | 行为与 `splitApprovalNotice` 安全性                                                                                                                                  |
| ---------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通聊天 / 概览 / 任务视图（`mainView !== 'split'`）                   | `false`           | `SplitView` 未挂载；外层 SSE 保持正常活跃。                                                                                                                          |
| 处于分屏视图，外层主会话窗格已挂载且已连接（`livePaneIds` 包含该会话） | `true`            | 外层 SSE 挂起（消除重复订阅与双份转录更新）。对应分屏窗格负责实时渲染与审批弹窗，外层已有 store 状态不清空。                                                         |
| 处于分屏视图，外层窗格仍在建连、已断开或崩溃进入 `<ErrorBoundary>`     | `false`           | `PaneLiveReporter` 未上报存活（或在 `<ErrorBoundary>` 内被卸载），外层 SSE 保持活跃或立即凭 `Last-Event-ID` 恢复，即使窗格渲染崩溃也绝不丢失 `splitApprovalNotice`。 |
| 处于分屏视图，外层会话自身仍在建连 / 加载转录 / 追平                   | `false`           | 挂起会等待外层会话完全 settled，因此绝不会把它停在握手中途并锁死侧栏的会话过渡门禁。                                                                                 |
| 处于分屏视图，用户关闭了外层主会话对应的窗格                           | `true` → `false`  | 外层 SSE 立即凭 `Last-Event-ID` + `eventEpoch` 增量恢复，继续接收后续事件与审批提醒。                                                                                |
| 处于分屏视图，外层主会话**不在** `splitSessionIds` 中                  | `false`           | 外层 SSE 保持订阅，后台审批照常触发 `splitApprovalNotice`。在启用第二层多路复用后，外层会话与分屏窗格复用同一条物理 SSE 连接，零额外 HTTP/1.1 连接成本。             |
| 用户退出分屏（`mainView` 离开 `'split'`）                              | `true` → `false`  | `SplitView` 卸载清理立即解除挂起；外层 SSE 以 `Last-Event-ID`（`connectReason: 'resume'`）增量追平分屏期间事件，避免触发完整 `/load`。                               |

#### `DaemonSessionProvider` 内实现机制

- 在 `packages/web-shell/client/daemon/session/session-event-stream.ts` 新增轻量 `SessionEventStreamSuspension` 控制器与包内 React Context（`DaemonSessionEventStreamSuspensionProvider` / `useSuspendDaemonSessionEventStream`）。
- Context 是唯一的挂起驱动源，不再另设 prop 输入，因此每次挂起都有真实生产调用方（`SplitView`）。
- 挂起状态**不进入**主连接 `useEffect` 的依赖数组，因此切换挂起不会销毁已附着的 `DaemonSessionClient`、不会触发 `detach`、也不会清空转录 store。
- 挂起时：
  - 仅以 `suspended = true` 标记中止内层 `eventStreamController`。
  - 在外层 `while (!disposed && !abort.signal.aborted)` 循环中（进入 `for await` 前，以及正常退出与 `catch` 分支），先 `flushTranscriptSync()` 保证已接收事件落盘，跳过 `status: 'disconnected'` / `availability.reportFailure` / `assistant.done`，随后静默等待 `suspension.waitWhileSuspended(abort.signal)`。
- 恢复时：
  - 等待器唤醒，设置 `nextSseConnectReason = 'resume'`、`reconnectAttempt = 0`、`skipMetadataRefresh = true`，循环立即携带保留的 `lastEventId` 与 `eventEpoch` 重新进入 `activeSession.events(...)`。

### 3.2 第二层：多会话 SSE 多路复用（`session_events_multiplex`）

#### 能力协商与向后兼容

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）、`CAPABILITY_PARITY`（标记 `LEGACY_ONLY`）、`DAEMON_CHAT_CAPABILITY_MAP` 与 `EXPECTED_STAGE1_FEATURES` 中注册 `session_events_multiplex: { since: 'v1' }`。
- `DaemonClient` 直接从已有 `capabilitiesCache`（由 `capabilities()` 或 `seedCapabilities()` 填充）通过可选接口 `DaemonTransport.setMultiplexEnabled?.(boolean)`（由 `RestSseTransport` 实现，并经 `AutoReconnectTransport` 与 Web Shell 的 `availability.wrapTransport` 透传）同步开关，零额外网络往返。
- 不包含 `session_events_multiplex` 的旧版 daemon（或未查询 `/capabilities` 的既有 SDK 单测）完全走原单会话 `GET /session/:id/events` 路径，零行为变化。
- 当 `GET /events/multiplex` 返回 HTTP `404`，或建流、提交订阅时因网络或 CORS 限制抛出 `TypeError`，`RestSseTransport` 回退到 `GET /session/:id/events`。若 POST 在收到响应前失败，服务端仍可能已接受订阅，SDK 会尝试发送 `DELETE` 清理订阅。调用方取消请求或订阅返回 HTTP 错误时不触发回退。
- 多路请求（包括清理订阅）发生网络错误时，Web Shell 交给 SDK 处理，不暂停 daemon 请求，也不启动恢复探测。单会话请求发生网络错误时仍按原有流程处理断线。单会话 SSE 握手成功后，在通知 ready 回调前允许后续订阅重新探测多路复用，不中断已有单会话流。能力刷新启用多路复用时也允许重新探测。
- Daemon CORS（`packages/cli/src/serve/auth.ts`）已在 `Access-Control-Allow-Headers` 中放行 `Cache-Control` 与 `X-Qwen-Mux-Stream-Token`，并在 `Access-Control-Expose-Headers` 中暴露 `X-Qwen-Mux-Stream-Token`。

#### Daemon 路由契约与所有权分类

所有新增路由实现于独立模块 `packages/cli/src/serve/routes/sse-events-multiplex.ts`（随 `registerSseEventsRoutes` 一并挂载），位于 daemon 统一认证中间件之后，登记到 `telemetry.ts`，并在 `in-flight-tracker.ts` 的 `PERSISTENT_SSE_PATH_RE` 中豁免长连接卡住误报。

| 路由                                                               | 所有权分类                                                                                                                               | 职责                                                                                                                                                                             |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /events/multiplex`                                            | **process-global**                                                                                                                       | 建立 1 条长驻多路复用 SSE 数据流。不触碰任何 workspace runtime 或文件系统。经 `checkSseAdmission` 与 `countSseStream('restEvents', req, res)` 准入记账（占 **1 个** SSE 槽位）。 |
| `POST /events/multiplex/:streamId/subscriptions`                   | **process-global** 查找复用流 + **单订阅级 `selected-runtime`**（传入 `workspace` 时）或 **`live-session-owner`**（未传 `workspace` 时） | 动态将单个会话的 `EventBus`（或虚拟子代理事件总线）挂载到已开启的复用流。                                                                                                        |
| `DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId` | **process-global**                                                                                                                       | 幂等退订指定逻辑订阅，并立即 abort 其服务端 `EventBus` 订阅者。                                                                                                                  |

#### 流令牌校验与隔离

- `GET /events/multiplex` 生成 UUID `streamId` 与 256-bit 随机 `streamToken`（`randomBytes(32).toString('hex')`），通过响应头（`X-Qwen-SSE-Stream-Id`、`X-Qwen-Mux-Stream-Token`）与立即 flush 的 `mux_ready` 首帧返回给发起者。
- `POST` 与 `DELETE` 必须携带请求头 `X-Qwen-Mux-Stream-Token`，服务端采用常量时间比对（`timingSafeEqual`）。`streamId` 不存在或已关闭返回 `404 mux_stream_not_found`，令牌不匹配返回 `403 invalid_mux_stream_token`。
- 单条复用流设最大逻辑订阅上限（活跃 + 在途合计）`MAX_SUBSCRIPTIONS_PER_MUX_STREAM = 64`（超限返回 `429 mux_subscription_limit_exceeded`）。同流内重复 `subscriptionId`（含在途订阅）返回 `409 duplicate_subscription_id`。若 `DELETE` 在异步 `POST` 挂载完成前到达，服务端在 pending 表标记取消并立即中止其 signal，`POST` 随后以 `404 mux_subscription_cancelled` 结束，绝不残留孤儿订阅者。

#### 多工作区运行时解析与失败语义

`POST /events/multiplex/:streamId/subscriptions` 对每条逻辑订阅执行严格隔离解析，**绝不回退到 primary runtime**：

1. **携带 `workspace` 选择器（`selected-runtime`）：**
   - 先识别是否匹配托管内部对话 runtime（`entry.internal === true`）：未激活返回 `503 conversation_runtime_unavailable`；激活则严格绑定至该内部 runtime，并在 `conversationRuntimeActivity` 门控下开启订阅（该门控未接线时同样返回 `503 conversation_runtime_unavailable`）。
   - 否则经 `resolveWorkspaceEntryBySelector(workspaceRegistry, workspace)` 解析：
     - 非字符串 / 空串 / 超长（> 4096 字符）→ `400 invalid_workspace_selector`
     - 未注册 / 未知选择器 → `400 workspace_mismatch`
     - `entry.state !== 'active'`（`transitioning`、`draining`、`blocked`、`removed`）或缺失 runtime → `503 workspace_runtime_unavailable`
     - `!runtime.primary && !runtime.trusted` → `403 untrusted_workspace`
   - **仅**在已解析出的 `runtime` 内查找并订阅 `sessionId`（含该 runtime 下的虚拟子代理）。若不存在则返回 `404 session_not_found`。
2. **未携带 `workspace` 选择器（`live-session-owner`）：**
   - 与 `GET /session/:id/events` 保持 100% 一致：虚拟子代理经 `resolveSubagentSessionRuntime` 解析；普通会话经 `requireSessionRuntime` 解析（`not_found` → `404`、`ambiguous` → `500`、`untrusted` → `403`、`unavailable` → `503`）。

#### 线协议与无竞态投递时序

- **握手首帧**（`GET /events/multiplex` 建连后立即 flush）：
  ```json
  {
    "v": 1,
    "type": "mux_ready",
    "data": { "streamId": "<uuid>", "streamToken": "<hex>" }
  }
  ```
- **会话事件封装帧**（每条事件复用与 `GET /session/:id/events` 完全一致的脱敏与时间戳补齐逻辑：未信任工作区隐藏 workflows、SDK 面省略 skill 正文、补齐 `_meta.serverTimestamp`）：
  ```json
  {
    "v": 1,
    "type": "mux_event",
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "event": { "v": 1, "id": 42, "type": "...", "data": {} }
  }
  ```
- **单订阅终止控制帧**（将单个会话的完成、终态结束、慢消费驱逐或迭代器错误完全隔离在该订阅内，绝不拖垮同流上的其他健康窗格）：
  ```json
  {
    "v": 1,
    "type": "mux_subscription_closed",
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "reason": "source_complete|event_bus_evicted|session_terminal|iterator_error"
  }
  ```
  当发生 `event_bus_evicted` 时，服务端先向该 `subscriptionId` 下发 `client_evicted` `mux_event`，再下发 `mux_subscription_closed`，并仅移除该订阅。当收到 `session_closed` 或 `session_died` 时，服务端转发该事件后以 `reason: "session_terminal"` 干净结束该订阅（区别于 `iterator_error`，客户端将其视为正常会话终结而非传输错误）。
- **订阅同步响应**（`POST /events/multiplex/:streamId/subscriptions` → `200 OK`）。`eventEpoch` 是**条件字段**：真实会话且 epoch 可用时存在，虚拟子代理订阅及 epoch 查询失败时缺省：
  ```json
  {
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "streamId": "<uuid>",
    "eventEpoch": "<epoch，可用时才有>"
  }
  ```
- **客户端零竞态注册顺序：**
  1. 客户端先生成 `subscriptionId = randomUUID()`，在发起 `POST` **之前**先在 `RestSseMultiplexer` 本地 Map 注册该订阅的异步队列。
  2. 服务端挂载 `EventBus` 订阅者并开始向 SSE 推送 `mux_event`，同时返回包含 `eventEpoch` 的 `200 OK`。
  3. 在 `POST` 返回前先到达的 `mux_event` 会被暂存在本地队列；`POST` 成功后客户端先同步回调 `onSseStreamAccepted(streamId)`、**该字段存在时**的 `onEpoch(eventEpoch)`、`onEventStreamReady()`，再按严格线序 yield 暂存与后续事件。这三个回调运行在负责 teardown 的 `try` 内，因此调用方回调抛错时仍会释放订阅并让共享流正常空闲关闭。
  4. 若 `POST` 返回业务失败（`404`、`403`、`429`、`503`），客户端清理本地队列并原样抛出 `DaemonHttpError`。若因极窄断连竞态命中 `404 mux_stream_not_found`，客户端自动重建一条新复用流并重试一次。

#### 背压、心跳、准入记账与资源回收

- **串行写入、背压回收与遥测对齐：** 每条物理复用流维护单一串行写队列与共享 `drain` / 60 秒 `writer_idle_timeout` 回收器（对齐 `sse-events.ts`：排队写出 `client_evicted` 帧后调用优雅 `res.end()` 并配 5 秒兜底强关，让恢复中的读端可收到驱逐帧）；整条物理流只需 1 个 15 秒 `: heartbeat\n\n` 定时器。全生命周期遥测（`qwen-code.daemon.sse.opened` / `.closed`）与慢消费诊断（`qwen-code.daemon.sse.slow_client_warning` / `.client_evicted`）与 `GET /session/:id/events` 保持一致。工作区归属按订阅计：两条订阅路由声明 `attribution: 'handler_resolved'`，使 `setDaemonTelemetryWorkspace` 记录解析出的属主 runtime；共享的 `GET /events/multiplex` span 仍为 process-global（它可服务多个工作区，因此保留按请求派生的归属）。
- **双端单会话队列隔离（服务端与客户端）：** 每个已订阅会话在服务端保持独立的 `EventBus` 队列与 `maxQueued` 上限，同时在客户端 `RestSseMultiplexer` 内也保持独立的单订阅缓冲上限（`opts.maxQueued ?? 256`）；单个停滞或高频窗格会被独立驱逐（抛 `Session event queue overflow` 并发送 `DELETE`），防止客户端内存无界增长且不影响同流上其余健康窗格。
- **准入与占用记账：** `GET /events/multiplex` 调用 `checkSseAdmission` 与 `countSseStream('restEvents', req, res)`。6 个并发分屏窗格仅记为 **1 个** `restEvents` 槽位。当 socket 发生 `close` / `error` / `writer_idle_timeout` 时，服务端一次性 abort 该流上的所有子订阅并归还这 1 个槽位。
- **客户端单飞合并与空闲关闭：** `RestSseMultiplexer` 通过单飞 Promise 合并并发的流建连请求（6 个窗格同时首次打开或同时断线重连均只发起 **1 次** `GET /events/multiplex`）。当活跃订阅数与在途订阅请求均归零时，若 `document.visibilityState === 'hidden'` 立即关闭底层连接，否则在 1.5 秒短宽限后关闭释放 TCP 与 daemon 槽位；`RestSseTransport.dispose()` 立即关闭并清空全部定时器。

## 4. 风险与缓解措施

| 风险                                                                                                   | 缓解措施                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单个慢窗格导致同流队头阻塞                                                                             | 同一浏览器页面的所有窗格运行在同一 JS 事件循环中消费同一 `ReadableStream`，服务端各会话 `EventBus` 队列相互独立；若底层 TCP 真正阻塞满 60 秒，`writer_idle_timeout` 回收死流并由各窗格凭 `Last-Event-ID` 增量恢复。 |
| 误挂起未在分屏中的外层会话导致丢失 `splitApprovalNotice`                                               | 外层 SSE **仅**在 `splitSessionIds.includes(connection.sessionId)` 为真时挂起，且挂起不清空外层已有 store 状态。                                                                                                    |
| 跨工作区数据串扰或静默回退到 primary runtime                                                           | `POST` 在传入 `workspace` 时严格执行 `selected-runtime` 校验，未传时严格执行 `live-session-owner` 校验；未知/未信任/非活跃状态均按明确 HTTP 状态码 fail-closed。                                                    |
| 大文件触及 `ts-file-size-ratchet.json` 行数红线（`server.ts`、`DaemonSessionProvider.tsx`、`App.tsx`） | 服务端多路复用拆入新模块 `sse-events-multiplex.ts`，客户端多路复用拆入新模块 `sse-multiplexer.ts`，挂起状态拆入 `session-event-stream.ts`；既有大文件改动极小并以 `ts-file-size-ratchet.test.js` 校验。             |

## 5. 验证计划与验收标准

### 自动化验证

1. **Daemon 单元测试（`packages/cli/src/serve/routes/sse-events-multiplex.test.ts`）：**
   - 多会话事件路由、动态增删订阅、`sse-occupancy` 单槽记账（6 并发会话时 `restEvents === 1`，断开后归 0）。
   - 多工作区隔离：双工作区 `selected-runtime` 精确路由、unknown（`400`）、untrusted（`403`）、bootstrapping/draining/removed（`503`）、跨工作区 `sessionId`（`404`，绝不回退 primary），以及未传 `workspace` 时的 `live-session-owner` 语义。
   - 流令牌校验（`403`）、未知流（`404`）、重复订阅 ID（`409`）、单流订阅上限（`429`）、单订阅 `client_evicted` 隔离不伤及兄弟会话、`Last-Event-ID` 增量重放与 `epoch_reset`。
   - 契约测试集：`telemetry-catalog.test.ts`、`capability-parity.test.ts`、`capabilities-docs-contract.test.ts`、`rest-integration-docs-contract.test.ts`、`scripts/tests/ts-file-size-ratchet.test.js`。
2. **SDK 单元测试（`packages/sdk-typescript/test/unit/sse-multiplexer.test.ts` 与 `RestSseTransport.test.ts`）：**
   - 6 个并发 `subscribeEvents` 单飞建连（仅 1 次 `GET /events/multiplex` + 6 次 `POST`）。
   - `POST` 响应前到达的早到帧无竞态缓冲，严格保证 `onEpoch` 早于首条事件。
   - 单订阅退订（`DELETE`）、零订阅空闲关闭、页面隐藏立即关闭、底层断连扇出与单飞 `Last-Event-ID` 重连。
   - 向后兼容：缺少 `session_events_multiplex` 的旧 daemon 走 `GET /session/:id/events`；`/events/multiplex` 返回 404 时自动降级。
3. **Web Shell 单元测试（`DaemonSessionProvider`、`WorkspaceSessionProvider`、`SplitView`、`App`）：**
   - 分别拦截多路 GET，以及订阅 POST 和清理 DELETE。确认收到单会话事件且未发起健康检查。同时拦截两种事件流时，确认 Web Shell 报告断线并探测 daemon。
   - 当 `mainView === 'split'` 且外层会话在 `splitSessionIds` 中时，外层 SSE 挂起；退出分屏或关闭该窗格时凭 `Last-Event-ID` 增量恢复且不触发完整 `/load`。
   - 当外层会话不在 `splitSessionIds` 中时，外层 SSE 不挂起，后台审批仍正确展示 `splitApprovalNotice`。
4. **真实隔离 `qwen serve` HTTP/1.1 端到端验证：**
   - 启动隔离的真实 `qwen serve` HTTP/1.1 进程。
   - 通过同一个 `DaemonClient` 实测 6 个并发会话订阅在改造前/改造后的底层 HTTP/1.1 长连接数与 `GET /daemon/status` 中的 `streamOccupancy`。
   - 在严格模拟浏览器 6 连接上限的 `http.Agent({ maxSockets: 6 })` 下，验证同时订阅 6 个会话时并发 REST 请求（`GET /daemon/status`、`GET /workspaces/:ws/sessions`、会话操作）零队列阻塞。
   - 验证动态增删窗格、底层断连后 `Last-Event-ID` 增量补齐以及旧 capability 降级路径。

### 真实 HTTP/1.1 实测数据

2026-12-10 在隔离的真实 `qwen serve` HTTP/1.1 实例上，创建 6 个独立实时会话并通过模拟浏览器同源上限的 `http.Agent({ keepAlive: true, maxSockets: 6 })` 连接池进行双臂对拍实测：

| 指标                                              | 旧版每会话独立 SSE（改造前）         | 多会话多路复用 SSE（改造后）                                          |
| ------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------- |
| 6 个活跃窗格占用的物理 SSE 连接数                 | `6`（`GET /session/:id/events` × 6） | **`1`**（`GET /events/multiplex` × 1 + 6 次 `POST` 订阅）             |
| Daemon `streamOccupancy.bySurface.restEvents`     | `6`                                  | **`1`**（−83.3%）                                                     |
| `maxSockets: 6` 下的并发 REST 请求表现            | **完全阻塞**（500 ms 超时）          | **0 阻塞**（12/12 返回 `200 OK`；p50 `53.65 ms`，p95/max `99.52 ms`） |
| 动态删减与新增窗格（`DELETE` + `POST`）           | 开关独立 TCP 流                      | 复用同一物理 `streamId`（`restEvents === 1`）                         |
| 跨工作区隔离（以 `workspaceB` 订阅 primary 会话） | N/A                                  | `404 session_not_found`（绝不回退 primary）                           |
| 未注册工作区选择器                                | N/A                                  | `400 workspace_mismatch`（绝不回退 primary）                          |
| 2 窗格断连后凭 `Last-Event-ID` + `epoch` 并发重连 | 2 条物理流                           | 单飞合并为 **1** 条物理流（`restEvents === 1`）                       |
| 全部关闭后 `streamOccupancy.total`                | `0`                                  | **`0`**（零槽位泄漏）                                                 |
