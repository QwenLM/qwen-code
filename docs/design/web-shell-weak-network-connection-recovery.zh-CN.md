# Web Shell 弱网连接恢复设计（切片 S2）

[English](web-shell-weak-network-connection-recovery.md) | [简体中文](web-shell-weak-network-connection-recovery.zh-CN.md)

- **状态**：已在分支 `feat/web-shell-weak-net-s2-sse-watchdog-availability`（基线 `a4cd82606bdb`）实现；单元测试、类型检查、构建、lint 与真实 Chromium A/B 验证均已完成。
- **日期**：2026-12-20
- **范围**：`@qwen-code/sdk` SSE 客户端传输层与 `@qwen-code/web-shell` 可用性控制、会话事件流、终端重连及连接状态横幅层。

## 1. 问题陈述

在弱网、高 RTT 或网络切换场景（移动 4G/5G、Wi-Fi 切换、进出电梯、企业代理或移动端切后台冻结）下，Web Shell 连接存在五类叠加故障：

1. **SSE 半开连接永久假死**：服务端单会话 SSE（`packages/cli/src/serve/routes/sse-events.ts`）与多路复用 SSE（`packages/cli/src/serve/routes/sse-events-multiplex.ts`）均每 15s 发送一次 `: heartbeat\n\n`。但客户端帧解析循环（`packages/sdk-typescript/src/daemon/sse.ts` 的 `walkSseFrames`）在 `await reader.read()` 上没有读空闲超时，且直接丢弃注释帧不通知上层。一旦 NAT 映射表过期或终端切换网卡且未收到 TCP FIN/RST，SSE 连接会永久挂在「生成中」状态不再恢复。
2. **独立 HTTP 探活掩盖 SSE 假死**：周期性 HTTP 健康检查或状态请求走新的 TCP 连接仍返回 `200 OK`，掩盖了长连接 SSE 套接字已经半开假死的事实。
3. **单次请求抖动引发全站熔断雪崩**：改造前，任何 `source === 'fetch'` 的请求抛出单次 `TypeError` 都会使 `DaemonAvailability.reportFailure()` 立刻同步切换全局状态为 `'unavailable'`。这会同步用 `DaemonUnavailableError` 阻断所有并发请求，并触发 `TerminalPanel.tsx` 调用 `wsRef.current?.close()`，因一次无关的背景请求抖动而把健康的交互终端连接直接踢断。
4. **探针硬编码 5,000ms 超时在高 RTT 下持续超时**：`DaemonAvailability.runProbe()` 固定使用 `5_000ms` 超时且每次均串行执行两跳（`GET /health` + `GET /capabilities`），在弱网高延迟下容易连续倒在 5 秒超时里、拖慢恢复。
5. **缺少浏览器 `online`/`offline` 感知**：设备断网后，`DaemonAvailability` 仍按 5s/15s/30s 退避持续盲目空发 `/health` 探针，且仅展示通用不可达提示；恢复联网后，`DaemonAvailability`、SSE 重连退避等待及 `TerminalPanel` 均无感知，用户最长需干等 30s 才恢复连接。

## 2. 现状

本切片之前（基线 `a4cd82606bdb`）：

- `packages/sdk-typescript/src/daemon/sse.ts` 的 `parseSseStream` 与 `parseNamedSseStream` 仅接受 `(body, signal)` 参数；`walkSseFrames` 无限等待 `reader.read()`，直到流结束、底层抛错或显式触发 `AbortSignal`。
- `RestSseTransport.ts` 与 `sse-multiplexer.ts` 仅限制建连阶段超时（`connectTimeoutMs`），对已建立的 SSE 响应体静默挂死无防护。
- `DaemonAvailability`（`packages/web-shell/client/daemon/availability.ts`）暴露 `DaemonAvailabilityState = 'available' | 'unavailable' | 'auth-required'`，被全仓 40+ 个消费方经 `useDaemonAvailability()` 订阅；缺少 `online`/`offline` 监听、缺少不可用原因区分、探针超时固定为 `5_000ms`、每次探针无条件两跳、且单次 `source === 'fetch'` 的 `TypeError` 即同步置全局 `'unavailable'`。
- `waitForSessionEventStreamReconnect`（`packages/web-shell/client/daemon/session/session-event-stream.ts`）仅在 `effectSignal` 中止或发新 prompt 重启时唤醒，不响应 `online`、`visibilitychange` 或 `pageshow`。
- `TerminalPanel.tsx` 即使在 `availability.check()` 确认服务不可用后仍先空等 `reconnectDelay`（500ms..10,000ms）再挂起，且在 `online` 恢复时不中断退避计时器。

## 3. 目标与非目标

### 目标

- 在单会话与多路复用 SSE 传输层引入客户端读空闲看门狗：任意非空字节到达（含 `: heartbeat\n\n` 注释帧）均重置计时器，超时后主动取消 reader 并触发带 `Last-Event-ID` 的平滑增量续传，不直接触发全局熔断。
- 将 SSE 层的线上活跃回调（`onActivity`）沿 `DaemonTransport`、`DaemonClient`、`DaemonSessionClient` 透传到会话层，用于前台恢复时区分健康长连接与后台冻结套接字。
- 为 `DaemonAvailability` 增加浏览器 `offline`/`online` 监听与向后兼容的只读 `getReason()`（`'offline' | 'unreachable' | 'auth-required'`），实现离线停发探针、联网秒恢复。
- 消除在线状态下单个瞬态 fetch 失败引发的全站熔断雪崩与活跃终端误杀，先通过一次去重健康探针确认后再决定是否进入 `'unavailable'`。
- 将探针超时按失败轮次阶梯放宽至 `[6_000, 10_000, 15_000]` ms；已知有效 capabilities 且处于健康态时，稳态健康确认优先走单跳 `GET /health`，同时保留首次建连、宕机/认证恢复与 HTTP 401 诊断时的两跳刷新契约。
- 联网（`online`）或切回前台（`visibilitychange` / `pageshow`）时立即中断 SSE 与终端的重连退避；活跃 SSE 静默超 20s 或经历 `offline -> online` 时通过 `Last-Event-ID` 平滑重建流。
- 在 `DaemonConnectionBanner.tsx` 中针对 `'offline'` 原因展示清晰的多语言离线文案（覆盖 Web Shell 全部 5 种语言），完整保留既有 OAuth 过期重登录按钮及全部 `data-testid`。

### 非目标

- 修改服务端 15s 心跳间隔或 SSE 线协议帧格式。
- 触碰 `packages/web-shell/vite.config.ts`、`packages/web-shell/client/index.html` 或 `packages/cli/src/serve/web-shell-static.ts`（属于并行弱网切片 S1 的文件边界）。
- 修改 `DaemonAvailabilityState` 联合类型（`'available' | 'unavailable' | 'auth-required'`）。
- 引入离线消息持久化发件箱、乐观队列或 Service Worker 后台同步。

## 4. 方案设计

### 4.1 SDK 层 SSE 读空闲看门狗与活跃回调

- **`packages/sdk-typescript/src/daemon/sse.ts`**：
  - 导出 `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS = 45_000`、`SseStreamOptions`（`{ readIdleTimeoutMs?: number; onActivity?: () => void }`）、`normalizeSseReadIdleTimeoutMs` 与 `DaemonSseIdleTimeoutError`（含 `timeoutMs: number`、`retryable = true as const`，直接继承 `Error`）。
  - 扩展 `parseSseStream`、`parseNamedSseStream` 与 `walkSseFrames` 接受可选参数 `SseStreamOptions`。
  - 维护 `remainingIdleMs`：每次收到非空 `Uint8Array`（`value.byteLength > 0`，包括 `: heartbeat\n\n` 注释帧）时重置 `remainingIdleMs = readIdleTimeoutMs` 并调用 `onActivity?.()`；0 字节空块（`byteLength === 0`）不重置剩余时间也不触发 `onActivity`。
  - 若 `remainingIdleMs` 耗尽仍无非空字节到达，通过去重封装的 `cancelReader()` 严格单次取消 reader 并抛出 `DaemonSseIdleTimeoutError(readIdleTimeoutMs)`。在 `finally` 中以非阻塞方式调用 `void cancelReader()`（不等待其 settle），避免未消费的 `Response.clone()` tee 分支阻塞超时错误或主动中止传至外层 `RestSseTransport` 的 `requestCtrl.abort()`；同时对在途 `reader.read()` 挂空 `.catch()` 并在 `finally` 彻底清理 timer（Node 环境调用 `unref()`）与 abort 监听。
- **`DaemonTransport.ts`、`DaemonClient.ts`、`RestSseTransport.ts`、`sse-multiplexer.ts`、`index.ts`**：
  - 在 `DaemonTransportSubscribeOptions` 与 `SubscribeOptions` 新增 `sseReadIdleTimeoutMs?: number`、`onActivity?: () => void` 与 `minStreamActivityAt?: number`，并在 `DaemonClient.subscribeEvents()` 中透传（`DaemonSessionClient.events()` 自动继承并展开 `SubscribeOptions`）。
  - 在 `RestSseTransport` 与 `createRestSseMultiplexer` 中默认启用 `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS`（45,000ms），支持构造参数或单流选项覆盖（`0` 禁用）。`RestSseTransport` 按归一化后的 `sseReadIdleTimeoutMs` 为不同超时策略维护各自独立的多路复用连接并将临时不可用状态严格限定在单个超时桶内；当已启用多路复用且订阅显式指定非空 `workspaceCwd` 时，无论建连失败当次还是在同桶回退等待窗口内均拒绝降级到无 `workspace` 选择器的旧单会话 `GET /session/:id/events`，而是抛出可重试的 `SseMultiplexUnavailableError` 以严格保住工作区隔离。
  - 在 `sse-multiplexer.ts` 中跟踪共享 `MuxStream` 的 `lastActivityAt`，收到任意非空字节时向全部活跃订阅者广播 `sub.onActivity?.()`（`try/catch` 隔离回调异常）；仅在调用方显式传入 `minStreamActivityAt` 且 `lastActivityAt < minStreamActivityAt`（如前台/联网恢复）时才中止旧 `GET /events/multiplex`、以 `DaemonSseIdleTimeoutError` 唤醒兄弟订阅并让恢复订阅共用一条新物理 `GET`，普通重订阅携带诊断性的 `sseConnectReason: 'resume'` 绝不打断兄弟会话。读空闲超时后 `pump()` 中止并清理共享流而不将 multiplex 标记为永久不可用。
  - 在 `packages/sdk-typescript/src/daemon/index.ts` 与 `packages/sdk-typescript/src/index.ts` 同步导出 `DaemonSseIdleTimeoutError`、`SseMultiplexUnavailableError`、`DEFAULT_SSE_READ_IDLE_TIMEOUT_MS` 与 `type SseStreamOptions`。

### 4.2 全局 `online`/`offline` 感知与 `DaemonUnavailableReason`

- **`packages/web-shell/client/daemon/availability.ts` 与 `availability-context.tsx`**：
  - 保持 `DaemonAvailabilityState = ServiceAvailabilityState` 不变；新增 `export type DaemonUnavailableReason = 'offline' | 'unreachable' | 'auth-required'`、只读 `getReason(): DaemonUnavailableReason | undefined` 以及 `useDaemonAvailabilityReason()`（使用可选链 `controller?.getReason?.()` 保持对旧单测 mock 的 100% 兼容）。
  - 做好浏览器全局对象（`window.addEventListener`）的 SSR/非浏览器守卫；仅通过真实 `window` `'offline'`/`'online'` 事件维护 `private browserOffline = false`，不以实时 `navigator.onLine === false` 作为门控（在仅有 loopback 的隔离网络命名空间如 CI `bwrap --unshare-net` 或无默认公网路由的内网下 `navigator.onLine` 会报假阴性，尽管 `127.0.0.1` 完全可达）。支持 `{ autoAttachNetworkListeners: false }` 与幂等 `attachNetworkListeners()`，使 React 提供者（`DaemonWorkspaceProvider`）在同一个已提交的 `useEffect` 内完成监听注册与解绑，被 StrictMode 丢弃的渲染实例不会残留监听器或向旧地址发送凭据。
  - 收到 `window` `'offline'` 时：清理重试定时器、中止飞行探针（通过 `runProbeLeg` 同时覆盖响应头与完整 JSON 响应体读取）、切换为 `'unavailable'`（`'offline'`）并通知订阅者（即便之前已是 `'unavailable'` / `'unreachable'` 也会刷新横幅文案）；离线期间非手动 `check(false)` 直接返回，不发网络请求。
  - 收到 `window` `'online'` 时：清理重试定时器、重置 `attempt = 0`；若当前 `state !== 'available'` 则立刻执行 `check(true)`（若旧网卡上的慢探针仍在飞——包括卡在部分响应体读取——中止旧探针并置 `reprobeImmediate = true` 让 `finally` 立即发起新探针；若原探针已先成功恢复则清零 `reprobeImmediate` 避免多余探针）。
  - 在 `dispose()` 与 `attachNetworkListeners()` 返回的清理函数中均解绑两个 `window` 监听器。
- **`packages/web-shell/client/daemon/workspace/DaemonWorkspaceProvider.tsx`**：
  - 前台 `visibilitychange` 触发恢复检查时，若 `availability.getReason?.() === 'offline'` 则跳过 `availability.check(true)`，避免离线切 App 切回前台时白发请求。

### 4.3 弱网防误杀、阶梯探针超时与单跳 `/health`

- **在线瞬态失败先探测再熔断**：在 `reportFailure()` 中，若 `this.browserOffline` 为真（由真实浏览器 `'offline'` 事件置位）则直接进入 `'unavailable'`（`'offline'`）；否则对 `TypeError`、`TimeoutError`、`DaemonSseIdleTimeoutError`、`': network request failed'` 以及 HTTP `401/502/503/504` 均仅发起一次去重健康探针（`runCheck(false, failure?.status === 401)`），探针确认期间保持全局 `'available'`，仅在探针失败后转入 `'unavailable'`（`'unreachable'`）。显式 `DaemonTransportClosedError` 仍保持同步熔断语义。
- **阶梯探针超时**：将硬编码 `5_000ms` 替换为 `DEFAULT_PROBE_TIMEOUTS_MS = [6_000, 10_000, 15_000] as const`（支持可选构造参数 `options?: DaemonAvailabilityOptions` 覆盖），按失败轮次 `this.attempt` 递增，恢复成功或收到 `online` 后回落首档。
- **单跳 `GET /health` 确认**：当 `state === 'available'`、此前已持有有效 `recoveredCapabilities`、且本次既非 `immediate` 也非 `requireCapabilities`（HTTP 401）时，`runProbe()` 仅执行单跳 `GET /health`、跳过 `GET /capabilities`（状态与原因均未变化时不无谓触发订阅者通知）。首次探针、从 `'unavailable'`/`'auth-required'` 恢复、显式 `check(true)` 以及 HTTP 401 诊断（含单跳飞行期间并发收到 401 时经 `pendingFullProbe` 就地升级）均执行完整两跳（并保留 `If-None-Match` ETag 304 复用），确保 `DaemonWorkspaceProvider` 始终拿到最新 `recoveredCapabilities`。

### 4.4 前台与切网秒恢复（SSE 与终端）

- **`packages/web-shell/client/daemon/session/session-event-stream.ts` 与 `DaemonSessionProvider.tsx`**：
  - `waitForSessionEventStreamReconnect()` 同时监听 `window` `'online'`、`document` `'visibilitychange'`（仅 `visibilityState === 'visible'`）与 `window` `'pageshow'`（仅 `visibilityState !== 'hidden'`），触发即刻中止退避等待并在 `finally` 中完整解绑。
  - 新增 `DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS = 20_000` 与 `registerSessionForegroundRecovery()`（挂载于 `useSessionPageHideTeardown()`）：回前台或恢复联网时立刻中断在途退避；若活跃未挂起的 SSE 流满足 `now() - lastActivityAt > 20_000` 或刚经历 `offline -> online`，置 `restartRequested = true`、`restartConnectReason = 'resume'` 并中止当前流控制器，交由 `DaemonSessionProvider` 用 `Last-Event-ID` 平滑重建流，不清空 transcript 也不闪烁报错。
  - `DaemonSessionProvider.tsx` 将 `onEventStreamReady`、`onActivity` 以及 `for await` 收到的事件均接入更新 `boundStream.eventStream.lastActivityAt = Date.now()`，并在重启分支转发 `restartConnectReason ?? 'prompt_restart'` 与 `restartMinStreamActivityAt`（净增仅 +20/-2 行）。
- **`packages/web-shell/client/components/terminal/TerminalPanel.tsx`**：
  - WebSocket 异常关闭并经 `availability.check()` 发现 `availability.getSnapshot() !== 'available'` 时，立即调用 `connect()` 进入 `availability.waitUntilAvailable()` 等待（同时重置 `reconnectDelay`），消除先空等 `reconnectDelay` 的滞后。
  - 监听 `window` `'online'`（卸载时解绑）：若正处于 `reconnectTimer` 退避等待，立即取消定时器、重置 `reconnectDelay = RECONNECT_INITIAL_MS` 并调用 `connect()`。

### 4.5 离线横幅与多语言文案

- **`packages/web-shell/client/components/DaemonConnectionBanner.tsx`**：
  - 消费 `useDaemonAvailabilityReason()` 并输出 `data-reason={reason}`，完整保留 `data-testid="daemon-connection-banner"` 及 OAuth 会话过期重登录按钮。
  - 当 `state === 'unavailable' && reason === 'offline'` 时展示 `t('daemon.connection.offline')`，保留「重试连接」按钮（`controller?.check(true)`）应对 `navigator.onLine` 假阴性。
- **五语本地化**：在 `i18n.tsx`（`en`）、`i18n-zh-cn.ts`（`zh-CN`）、`i18n-zh-tw.ts`（`zh-TW`）、`i18n-ru-part1.ts`（`ru`）及 `i18n/ar-interactive.ts`（`ar`）的 `'daemon.connection.paused'` 紧邻处补齐 `'daemon.connection.offline'`。

## 5. 设计决策与理由

| 决策点                               | 最终选择                                                                                  | 理由                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 默认 SSE 读空闲阈值                  | `45_000ms`（3 × 15s 服务端 `: heartbeat\n\n`）                                            | 容忍弱网下连续 2 次心跳抖动/合包而不误杀正常长连接，同时在半开假死时于有界时间内自动打破挂死，而非永久卡死。                                                                                                                                                                                                                                                         |
| `DaemonSseIdleTimeoutError` 继承关系 | 直接继承 `Error`（**不**继承 `DaemonTransportClosedError`）                               | 若继承 `DaemonTransportClosedError`，`AutoReconnectTransport.subscribeEvents()` 会将其拦截并用初始陈旧 `opts.lastEventId` 盲目重试或替换整个 transport，且 `DaemonAvailability.reportFailure()` 会立刻同步熔断全局。独立继承 `Error` 并标注 `retryable = true` 可令其干净冒泡至 `DaemonSessionProvider` 重连循环，携带最新 `Last-Event-ID` + `eventEpoch` 增量续传。 |
| 不可用原因暴露方式                   | 保持 `DaemonAvailabilityState` 不变，新增 `getReason()` / `useDaemonAvailabilityReason()` | 100% 向后兼容全仓 40+ 处 `useDaemonAvailability() === 'available'` 消费方及既有测试 mock，同时让 `DaemonConnectionBanner` 与 `DaemonWorkspaceProvider` 精确区分 `'offline'`、`'unreachable'` 与 `'auth-required'`。                                                                                                                                                  |
| 单次瞬态失败策略                     | 在线时先走一次去重健康探针确认，确认失败才转 `'unavailable'`                              | 防止单次背景请求或单条流抖动引发全站雪崩并踢断活跃终端 WS。服务端真宕机时 `/health` 探针迅速失败并关闭闸门；浏览器已离线时直接同步切换 `'offline'` 零发包。                                                                                                                                                                                                          |
| 阶梯超时与单跳 `/health`             | `[6_000, 10_000, 15_000]` ms + 已知 capabilities 稳态走单跳 `/health`                     | 高 RTT 拥塞下固定 5s 易反复超时形成活锁，按轮次放宽避免死循环；稳态确认跳过 `/capabilities` 将 RTT 成本减半，同时首次、恢复、手动 `check(true)` 与 HTTP 401（含单跳期间并发升级 `pendingFullProbe`）仍走两跳，保住 `recoveredCapabilities` 与认证检测契约。                                                                                                          |
| 前台陈旧流判定阈值                   | `20_000ms`（> 15s 心跳）+ `offline -> online` 标记                                        | 正常收到 15s 心跳的健康流切回前台完全不受打扰；后台被系统冻结错过心跳周期或刚切网的半开流立即可平滑重建，不必干等满 45s 看门狗。                                                                                                                                                                                                                                     |

## 6. 约束与风险

- **ACP 与自定义 transport 兼容**：非 SSE 传输（如 `AcpWsTransport`、`AcpHttpTransport` 或测试替身）可能不调用 `opts.onActivity`。在 `DaemonSessionProvider.tsx` 中同时于 `onEventStreamReady`、`onActivity` 及每次 `for await` 收到事件时调用 `touchActivity()`，确保非 SSE 活跃流绝不会被前台恢复误判为陈旧流。
- **`recoveredCapabilities` 既有契约**：`DaemonWorkspaceProvider` 依赖 `availability.recoveredCapabilities` 完成宕机恢复及首次刷新失败修复，因此单跳 `/health` 严格限定在 `this.state === 'available' && this.recoveredCapabilities !== undefined && !requireCapabilities` 时启用。
- **探针与并发状态竞态**：
  - 单跳 `/health` 飞行期间若并发收到 401，置 `pendingFullProbe = true` 在同一探针完成 `/health` 后继续执行 `/capabilities`，防止免认证的 `/health` 200 吞掉认证失效。
  - 恢复回调 `publish('available')` 执行期间若监听者同步触发新失败，通过 `probeSettling` 置 `recheckRequested = true`，在 `finally` 中立即补发复检。
  - `online` 事件恰在探针已成功恢复时到达会清零 `reprobeImmediate = false`，避免多发一次冗余 `check(true)`。
- **仅回环网络命名空间与 `navigator.onLine` 假阴性**：在仅含 `lo` 的隔离网络命名空间（如 CI `bwrap --unshare-net`）、部分 WebView 或无默认路由内网中，`navigator.onLine` 会恒报 `false` 而 `127.0.0.1` 完全可达。因此可用性状态机与前台恢复均忽略实时 `navigator.onLine`，仅信赖真实 `offline`/`online` 事件；横幅仍保留「重试连接」按钮（`check(true)`）允许用户在 `offline` 事件后主动发起一次真实探活。
- **大文件与测试行数门禁**：`DaemonSessionProvider.tsx` 与 `DaemonClient.ts` 均超过 5,000 行超大文件门槛（硬限制净增 ≤ 30 行）。新增会话恢复逻辑全部抽入 `session-event-stream.ts`，将 `DaemonSessionProvider.tsx` 控制在 +20/-2 行、`DaemonClient.ts` 控制在 +6 行；新增单测拆分至独立兄弟文件（均 < 850 行）。

## 7. 验证计划与验收标准

### 验收标准

1. SSE 静默半开超过 `readIdleTimeoutMs`（默认 45,000ms）后单次取消 reader、零计时器泄漏，并触发带 `Last-Event-ID` 的平滑增量续传，不重载会话也不触发全局 `'unavailable'`。
2. 每 15s 到达的 `: heartbeat\n\n` 注释帧持续重置看门狗超过 45s 零误杀，并向单会话与多路复用订阅者准确触发 `onActivity`。
3. 浏览器进入 `offline` 时立即显示 `DaemonConnectionBanner`（`data-reason="offline"` 及多语言离线文案）并停止空发 `/health` 探针；恢复 `online` 后立即重置退避并秒恢复可用性、SSE 与终端连接。
4. 在线单次瞬态 fetch 失败仅发起去重健康探针，`/health` 正常时不触发全局 `'unavailable'`、不踢断活跃 `TerminalPanel` WebSocket；HTTP 401 仍准确进入 `'auth-required'`。
5. 探针超时按 `[6_000, 10_000, 15_000]` ms 阶梯放宽并在恢复后重置；已知 capabilities 下的稳态健康确认仅走单跳 `GET /health`。
6. 受影响包全部通过构建、类型检查、单元测试、Prettier、Oxlint、ESLint 及文件体积棘轮检查，且未触碰切片 S1 禁改文件。

### 实现与验证状态

- **已实现**：分支 `feat/web-shell-weak-net-s2-sse-watchdog-availability` 提交 `985927859e50` 完成全部 SDK 与 Web Shell 生产改动及对应单元测试，本轮补充双语设计文档与 E2E 验证证据。
- **已验证（自动化单测 / 构建 / 静态检查）**：
  - `packages/sdk-typescript`：完整构建、`npm run typecheck` 及 7 个 SSE/transport/公共表面单测套件（**193/193 通过**，含 `test/unit/sse-watchdog.test.ts`）。
  - `packages/web-shell`：完整 `npm run build`、`npm run typecheck`（全部 3 份 tsconfig 与 `tsconfig.lib.json`）、18 个聚焦 + `DaemonSessionProvider` 套件（**926/926 通过**，含 `availability.weak-network.test.ts`、`session-event-stream.foreground-recovery.test.ts`、`session-event-stream.weak-net.test.tsx`、`DaemonConnectionBanner.test.tsx`、`TerminalPanel.test.tsx` 与 `i18n.test.ts`），以及 31 个工作区/会话广度套件（**887/887 通过**）。
  - 静态检查：Prettier、Oxlint、ESLint 与 `scripts/ts-file-size-ratchet.mjs` 均为 0 错误 / 0 警告。
- **已验证（真实 Chromium A/B 对照，基线 `a4cd82606bdb` vs 当前 `985927859e50`，双臂均跑同源生产打包产物 + 真实本地 HTTP/SSE/RFC 6455 WS wire server，全部场景均未缩短计时）**：
  - **S1（SSE 半开假死，真实默认 45,000ms 看门狗）**：`before`（`a4cd82606bdb`）静默 `50,067ms` 仍卡死在 SSE 连接 #1（`recovered: false`）；`after`（`985927859e50`）在 `46,072ms` 自动携带 `Last-Event-ID: 2` 增量续传（`sseConnectionCount: 2`、`loadCount: 1`、`bannerVisible: false`）并渲染完整阶段 2/2。
  - **S2（15s `: heartbeat\n\n` 续命，真实默认 45,000ms 看门狗）**：`after` 在无业务事件的 `52,017ms` 内凭 3 次真实 15s 心跳始终保持原 SSE 连接 #1（`falseTimeouts: 0`），并在同一连接渲染完结回复。
  - **S3（CDP `Network.emulateNetworkConditions` 离线 → 在线）**：`before` 断网时无感知直至请求失败、离线窗口内空发 `2` 次 `/health` 探针、恢复联网后干等 `13,875ms` 才清除横幅；`after` 断网即刻显示 `data-reason="offline"` 离线横幅且离线期间 `/health` 探针 `0` 次，恢复联网后 `88ms` 秒恢复。
  - **S4（单次 `/glob` TCP 重置 + 1,500ms `/health` 弱网 RTT + 活跃 `/terminal` WS）**：`before` 立刻弹出全站熔断横幅并踢断活跃终端 WS #1（`wsCloseCount: 1`、`wsConnectCount: 2`，终端输出 `[Connection lost — reconnecting...]`）；`after` 经 `/health` 确认全程零横幅闪现、活跃终端 WS #1 零断开（`wsCloseCount: 0`、`wsConnectCount: 1`）。

## 8. 遗留问题与后续事项

- **真机移动端后台冻结**：本机 Linux 环境未在真实 iOS Safari / Android Chrome PWA 真机上实测系统挂起进程与运营商 NAT 老化时长；前台恢复（`visibilitychange` / `pageshow` 超 20s 陈旧重建）已通过 jsdom 单元测试及 `DaemonSessionProvider` 集成测试验证。
- **多路复用 SSE 真实浏览器 E2E**：多路复用 SSE 的读空闲超时、心跳 `onActivity` 广播与超时后重建共享物理流已在 `packages/sdk-typescript/test/unit/sse-watchdog.test.ts` 中覆盖；本轮真实 Chromium A/B wire server 实测路径为单会话 SSE（`/session/:id/events`）。
- **与切片 S1 集成**：本切片严格未触碰 `vite.config.ts`、`client/index.html` 与 `web-shell-static.ts`；多切片合流时需先构建 `@qwen-code/sdk` 再构建 `@qwen-code/web-shell`，确保新增 SDK 导出与 `SubscribeOptions` 字段已落入构建产物。
