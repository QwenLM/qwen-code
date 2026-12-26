# 未附着子会话后台 Shell 生命周期约束

[English Version](./2026-12-07-unattached-sub-session-shell-lifetime.md)

## 问题背景

当模型派生的未附着子会话（`parentSessionId !== undefined` 且 `attachCount === 0`）启动了长期运行的后台 Shell（`is_background: true`，例如 dev server、watcher 或不会自行退出的构建进程）时，子进程的活跃工作心跳会持续上报 `{ category: 'shell', id: 'background-shells' }`。此前 `maybeCloseIdleSession` 与 `startSessionReaper` 对待该 hold 与顶层交互会话完全一致，导致未附着子会话及其后台 Shell 在无人接管时永久驻留，泄漏子进程和会话配额。

## 为何不在轮次结束时立即清理

后台 Shell 的核心语义就是跨轮次存活：

1. **Dev Server 与监听进程**：父会话可能委派子会话启动开发服务器并验证响应，期望在父会话仍然打开期间该服务持续可用。
2. **后台构建/测试完成续跑**：子会话可能以 `is_background: true` 启动长耗时构建后结束当前轮次，待命令退出后通过 `kind: 'shell'` 完成通知触发后续轮次。

在轮次结束时立即终止后台 Shell 会破坏上述两类正常流程。未附着子会话真正缺少的是**生命周期上界**，而不是轮次结束即强制销毁。

## 设计方案

父会话存活期间，子会话的后台 Shell 可以跨轮次运行，超过空闲超时也会继续运行。只有在没有客户端附着，且最多只剩启动器最初注册的一次引用时，子会话才算无人值守。即使 `attachCount` 为零，发起会话恢复的客户端也能阻止回收。用户通过 `workspace_send` 发送的会话不参与级联回收。

1. **绑定父会话生命周期**：
   - 当父会话关闭（`closeSessionImpl`、`killSession` 或通道退出）时，即使子会话仍在启动，`recordClosedParentSession` 也会记下父会话 ID。FIFO 集合最多保留 1024 个 ID，父会话重新注册时清除对应记录。桥接层对当前无人值守的子会话发起条件关闭（`onlyIfUnheld: true`、`allowShellOnlyHolds: true`、`reason: 'parent_session_closed'`）。稍后才注册的子会话在空闲回收时也会使用这条记录。
   - 若子会话正处于轮次执行中、仍有活跃 SSE 订阅者、或持有非 Shell 工作（后台 Agent、Workflow、定时任务，以及已入队或正在投递的 Shell 完成通知），则延迟到相关工作结束后的 `maybeCloseIdleSession` / `applyActiveWorkSnapshot` 再关闭。
   - 已有交互客户端附着（`attachCount > 0`）的子会话在附着期间不受影响；若父会话已关闭后最后一个客户端也断开附着，`maybeCloseIdleSession` 会按同样规则回收仅剩后台 Shell 的子会话。

2. **确认父会话关闭后的空闲回收**：
   - 子会话达到 `sessionIdleTimeoutMs`（默认 30 分钟）后，只有当前守护进程记录了父会话已关闭，`startSessionReaper` 才会允许回收没有客户端附着、只剩后台 Shell 的子会话。父会话仍打开或当前守护进程没有它的关闭记录时，运行中的 Shell 会保留子会话。

3. **子进程侧 Hold 判定与安全回收**：
   - `SERVE_CONTROL_EXT_METHODS.sessionClose` 在 `onlyIfUnheld: true` 且非严格 retirement 请求时支持 `allowShellOnlyHolds: true`。
   - `Session.collectActiveWorkHolds({ includeScheduledTasks: true, ignoreRunningBackgroundShells: true })` 仅忽略 `backgroundShellRegistry.hasRunningEntries()`，但**仍严格保留**已入队的 `kind: 'shell'` 完成通知（`notificationQueue`）、正在投递的 Shell 通知（`currentShellNotificationActive`）以及所有非 Shell hold。
   - 条件关闭通过后，`closeStoredSession` 先刷盘外部记录并关闭聊天记录器，再由 `Config.shutdown()` 调用 `backgroundShellRegistry.abortAll()` 终止后台 Shell，避免在刷盘前过早中断或丢失记录。
