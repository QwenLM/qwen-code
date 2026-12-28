# Daemon 后台定时清理与 `maxSessions` 空闲会话 LRU 驱逐

[English](2026-12-10-daemon-housekeeping-and-idle-eviction.md) | [简体中文](2026-12-10-daemon-housekeeping-and-idle-eviction.zh-CN.md)

**状态：** 已实现（切片 3；与 PR #19834 / 切片 1 完全正交）
**日期：** 2026-12-10

## 1. 问题陈述

长驻运行的 `qwen serve` Daemon 目前存在两处相互独立的资源累积缺口：

1. **纯 Daemon 宿主机从未执行每日存储清理。** `packages/cli/src/services/housekeeping/scheduler.ts` 中的 `startBackgroundHousekeeping` 负责清理过期的 `file-history` 备份、debug 日志、subagent 转录、OpenAI 日志及过期空项目目录，但该入口目前仅在交互式 CLI 启动路径（`packages/cli/src/startup/startup-prefetch.ts`）中调用。只运行 `qwen serve`、不启动交互式 TUI 会话的宿主机，这些附属产物会持续累积。
2. **`maxSessions` 触顶时即便存在零订阅空闲会话也会直接硬拒绝。** `packages/acp-bridge/src/session-control-plane.ts` 按工作区在 `byId.size + inFlightSpawns.size + inFlightRestores.size + abandonedNewSessionSettlements.size >= maxSessions`（默认 `128`）时直接抛出 `SessionLimitExceededError`（映射为 HTTP `503 session_limit_exceeded`）。即使内存里躺着已经完全空闲、零 SSE/事件流订阅且无进行中 prompt 或后台任务的旧会话，也只能干等 30 分钟空闲回收器（`DEFAULT_SESSION_IDLE_TIMEOUT_MS`），导致新建或加载历史会话被不必要地拒绝。

## 2. 范围边界与正交性

本切片交付两项相互正交、职责清晰的改进，与切片 1（PR #19834，负责 worktree 保留、增量快照与快照生命周期回收）保持**零文件重叠**，仅对 `packages/core` 做增量改动（项目目录清理的中止支持及其测试，以及共享的 OpenAI 保留期默认值），且不修改卡在 TS 行数棘轮上限（`4962` 行）的 `packages/cli/src/serve/server.ts`：

- **范围内（能力 A）：** 新增可启停的 Daemon housekeeping 控制器并接入 `qwen serve` 运行时生命周期（`run-qwen-serve.ts` + `serveAppLifecycle`），直接复用既有清理器、`runThrottledOnce` 跨进程锁/标记文件以及 `general.cleanupPeriodDays` / `model.openAILogRetentionDays` / `model.openAILoggingDir` 配置。
- **范围内（能力 B）：** 在 `packages/acp-bridge` 抛出 `SessionLimitExceededError` 之前，按 LRU（最久未活跃优先）查找并安全关闭至多 1 条合格的空闲会话（零订阅会话，或仅由通道 worker SSE 泵挂载的空闲 `sourceType: 'channel'` 会话），覆盖会话新建、恢复及分支/侧任务创建三条准入路径。
- **范围外：** worktree 保留策略、快照修剪、归档触发 worktree 回收（切片 1 / 切片 2）、自动删除用户 `.jsonl` 主会话记录、托管 npm 更新版本 GC 以及磁盘水位 HTTP 管理端点。

## 3. 能力 A：Daemon 后台定时清理

### 3.1 架构设计

新增位于 serve 侧的独立模块 `packages/cli/src/serve/daemon-housekeeping.ts`，导出 `startDaemonHousekeeping` 与 `attachServeDaemonHousekeeping`，并遵循 `#19476` serve 包边界将共享清理器、节流锁与 marker/目标解析收拢到 `packages/serve/src/support/utils/housekeeping/{cleanup,throttledOnce,shared}.ts`（原 `packages/cli/src/utils/housekeeping/{cleanup,throttledOnce}.ts` 保留重导出兼容旧导入方）。

- **单控制器、单定时器：** 无论 Daemon 注册了多少个工作区（`W`），整个 Daemon 进程仅维护 1 个控制器与 1 个 `.unref()` 定时器，不出现 `W` 倍重复定时器。
- **调度节奏：**
  - 首轮延迟：若 file-history、debug 日志、空项目、OpenAI 日志四类节流标记中任一缺失或已超过 `CATCHUP_THRESHOLD_MS`（7 天），则按 `STARTUP_DELAY_CATCHUP_MS`（`60_000` ms）执行 catch-up；否则按 `STARTUP_DELAY_MS`（`10 * 60_000` ms）延迟执行。subagent 标记刻意不参与，与交互式 scheduler 的 `getFirstPassDelay` 一致：只有 subagent 转录积压的主机等待常规的 10 分钟。
  - 周期调度：每轮结束后按 `RECURRING_INTERVAL_MS`（24 小时）重新排程。
  - 所有定时器均调用 `.unref()`，绝不阻止进程正常退出。
- **优雅停止（`stop(): Promise<void>`）：**
  - 幂等可重入；将 `stopped = true`、清除已武装的定时器、触发内部 `AbortController.abort()`，并给首轮延迟探测与正在运行的 pass 最多 250ms（与同类调度器一致）的停止宽限来落定。若协作式文件 I/O 超过该宽限仍在执行，则记录警告并继续关停，不声称底层 I/O 已被取消；竞速失败的定时器会被清理或 `.unref()`，不会产生未处理拒绝。
  - `cleanupOldFileHistoryBackups`、`cleanupOldDebugLogs`、`cleanupEmptyProjectDirs`、`cleanupOldSubagentTranscripts` 与 `cleanupOldOpenAILogs` 在批次间检查 `AbortSignal`；被中止的任务向 `runThrottledOnce` 返回 `false`，避免在未完成清扫时提前写入 24 小时节流标记，包括停止宽限先耗尽的情况。
  - 每个 `CleanupResult` 都带 `completed`。根目录因非 `ENOENT` 原因（`EACCES`、`EMFILE`、`ENOTDIR`）不可读时返回 `completed: false`，而不是「空成功」；daemon pass 与交互式 scheduler 中的 file-history、debug 日志、subagent 三类任务据此返回 `false`，使持续性权限错误在下一轮重试，而不是让该类清扫被饿死一整天。根目录不存在（`ENOENT`）视为已完成的空操作。非交互 OpenAI 日志 worker 对 `incomplete` 结果按失败重试间隔重新排程；该 job 在进程生命周期内始终注册，若没有这个定时器，一次 incomplete 就会让 OpenAI 日志清理永久退休。
- **生命周期挂载：**
  - `packages/cli/src/serve/run-qwen-serve.ts` 在 `loadServeRuntimeModules()` 中通过动态 `import()` 加载 `daemon-housekeeping.ts`（守住 `fast-path.test.ts` 验证的 serve fast-path 静态导入边界）。
  - 在 `opts.profile !== 'hosted-harness'` 时调用 `attachServeDaemonHousekeeping` 启动控制器、向 `serveAppLifecycle.addAppDrain(() => controller.stop())` 注册优雅停止钩子，并把 `stopDaemonHousekeeping` 挂到 `app.locals`，确保创建 app 后启动失败走 `disposeRuntimeAppResources` 时也能立即停机零泄漏。

### 3.2 多工作区去重、配置作用域与安全边界

每轮执行时惰性快照 `workspaceRegistry.listManaged()` 当前注册的工作区（自动感知动态增删工作区，无需新增定时器），并汇总所有工作区 bridge 的活跃 `sessionId` 到 `excludeSessionIds`：

| 清理目标       | 去重维度                                              | 保留期配置作用域                                                                                                                                                                                   | 标记/锁文件共享                                                                                                          |
| -------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `file-history` | 全局每轮一次（`Storage.getGlobalQwenDir()`）          | 用户/系统 `general.cleanupPeriodDays`（默认 `30`；非正数经 `getCutoffDate` 钳位为 1 小时）                                                                                                         | `.file-history-cleanup`（与交互式 CLI 共用）                                                                             |
| `debug` 日志   | 去重后的规范 `sessionRuntimeBaseDir`                  | 用户/系统 `general.cleanupPeriodDays`（默认 `30`；非正数钳位为 1 小时）                                                                                                                            | `getDebugLogsMarkerPath(qwenDir, debugDir)`（与交互式 CLI 共用）                                                         |
| 空项目目录     | 去重后的规范 `sessionRuntimeBaseDir`                  | 用户/系统 `general.cleanupPeriodDays`，并受 `DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS` 约束                                                                                                            | `getEmptyProjectsMarkerPath(qwenDir, projectsDir)`（与交互式 CLI 共用）                                                  |
| Subagent 转录  | 去重后的 `(runtimeBaseDir, projectDir)`               | 按工作区解析 `general.cleanupPeriodDays`（`workspaceTrusted: ws.trusted`、`skipLoadEnvironment: true`）                                                                                            | `getSubagentMarkerPath(qwenDir, projectDir)`（与交互式 CLI 共用）                                                        |
| OpenAI 日志    | 去重后的规范 `logDir`（冲突时取最大 `retentionDays`） | 复用 `scheduler.ts` 同源 `resolveOpenAILogCleanupTarget` 规则（`model.openAILogRetentionDays` 默认 `7`，`workspaceTrusted: ws.trusted`，自定义 `model.openAILoggingDir` 保留防工作区越权缩短守卫） | `getOpenAILogsMarkerPath(qwenDir, logDir)`（与交互式 CLI 及 ACP 子进程 `startNonInteractiveOpenAILogHousekeeping` 共用） |

核心安全不变量：

- **绝不删除用户 `.jsonl` 主会话记录：** 仅清理附属目录（`file-history`、`debug`、`subagents`、OpenAI 日志）以及经 `cleanupEmptyProjectDirs` 校验无会话记录的过期空项目目录。
- **不与 `startNonInteractiveOpenAILogHousekeeping` 冲突或重复清扫：** Daemon OpenAI 日志清理使用与 ACP 子进程完全一致的 `runThrottledOnce` 标记及 `.lock` 文件（`getOpenAILogsMarkerPath`），24 小时内同一目录只会清扫一次且跨进程互斥。每次加锁向锁文件写入随机 owner token，仅在 `finally` 复核内容仍匹配自身 token 时才 unlink，因此只要接管在释放时刻可见，超时被接管的旧持有者就不会删除继任者的锁。残余：token 复核与 unlink 是两次独立的 await，落在两者之间的接管仍可能删掉继任者的锁。其后果限于同一目录被重复执行一次幂等清扫——所有删除路径都受保留期门控（会话目录清扫另受排除集合门控）且容忍 `ENOENT`——而非数据丢失或越界删除。要彻底关闭该窗口需要改用建议锁（`flock`），而非基于路径的 token 复核。
- **非受信任工作区隔离：** 所有 `loadSettings` 均携带 `skipLoadEnvironment: true`；全局与 runtime-base 级清理固定以 `workspaceTrusted: false` 且完全跳过工作区配置文件来读取保留期；自定义 `openAILoggingDir` 保留既有防越权缩短保留期守卫。每次读取还固定携带 `preserveInvalidWorkspaceSettings: true`，因此无论受信任还是不受信任的工作区，其损坏配置都不会被截断或静默重置。读取失败时 fail-closed，跳过对应的全局或该工作区清理，而不是回退到更短的默认保留期。
- **规范路径、全 runtime 覆盖与 CLI 覆盖目录：** 已存在的 runtime base 与 OpenAI 日志根目录先经 realpath 规范化，再做分组、去重与 marker 键推导。非受信任工作区的默认日志目录和位于工作区内（含经由工作区符号链接别名传入）的自定义日志目录，规范化后必须仍在该工作区实体内，并在 `opendir` 与每次 `unlink` 前再次复核。内部 runtime 与 draining runtime 同样纳入活跃会话排除；Daemon 的 `--openai-logging-dir` 启动参数会传入每条 OpenAI 清理目标。
- **活跃会话与已注册工作区保护：** 全部在线 `sessionId` 均排除在 `file-history` / `debug` / `subagents` 清扫之外（同时与 `scheduler.ts` 一致，将过期的 `PSEUDO_DEBUG_SESSION_STEMS` 纳入 debug 日志清理校验集合）；所有已注册工作区的 `projectDir` 与 `workspaceCwd` 均传入 `cleanupEmptyProjectDirs` 排除列表。排除集合在每次破坏性清扫前从当前注册表重新采集，而不是整轮 pass 只取一次快照；其来源为 `bridge.getLiveAndPendingSessionIds()`——与 `hasSessionOrPendingRegistration` 判定同一批成员，覆盖尚未注册进 `byId` 的冷恢复与显式 id 新建；id 按注册原样返回，而查找 helper 额外折叠大小写，因此按磁盘名排除必须使用这些原始 id。pass 起点快照会删掉中途注册会话的辅助目录，而中途新增的工作区则完全不可见。空项目清扫同样在派发前重读注册表以取得 `excludeProjectDirs` / `excludeProjectRoots`，使 pass 开始后才注册的工作区不会被当作空目录回收。在线 id 读取器抛错时异常向上传播到 `runIsolatedSweep`，该清扫被跳过且标记保持缺失，而不是带着不完整的排除集合继续删除。残余：在单次清扫的目录遍历过程中才注册的会话仍不在该次集合内；窗口是单次清扫的 I/O，而非整轮 pass。另一个性质不同的窗口是容量准入 await 本身：`restoreSession` 与 `spawnOrAttach` 都要等 `acquireSlotWithEviction` 落定后才登记 id（`inFlightRestores` / `inFlightSessionIdReservations`），而该 await 仅在同步预留在触顶时失败才进入，因此它跨越一次驱逐与通道排空。从准入完成到登记之间没有顶层 await，所以该窗口就等于这次准入 await。处于其中的 id 对枚举器不可见；要闭合它需要让 id 在准入前就可见、同时不让请求因自己的预约而 bypass，这属于准入顺序的改动，而非排除集合的改动。
- **共享 `projectDir` 冲突保留更长保留期：** `Storage.getProjectDir()` 把所有非字母数字字符都替换为 `-`，因此不同工作区（`…/my-app` 与 `…/my_app`）可能共享同一个 `projectDir` 与 subagents 根目录。多个工作区映射到同一目标时，daemon 保留最早的 cutoff（即最长保留期），使某个工作区的短 `cleanupPeriodDays` 无法缩短兄弟工作区的保留期；若其中任一工作区（或信任热切期间同一工作区的双 runtime 条目）配置不可读，则不论枚举顺序如何均对该共享 `projectDir` 与已知 OpenAI 日志目录 fail-closed 跳过。同一条顺序无关的 fail-closed 规则同样适用于共享 OpenAI 日志目录：当任一工作区的目标解析拒绝清扫（受信任工作区在自定义 `openAILoggingDir` 上配置了工作区级 `openAILogRetentionDays`，或非受信任工作区的日志符号链接逃逸出工作区）时，该共享目录均被跳过。有界残余：无关的非受信任工作区用默认目录符号链接指向无关受信任工作区日志时，会导致该受信任工作区本轮清理被跳过；符号链接移除或该非受信任工作区注销后下一轮即恢复。非法的非字符串 `openAILoggingDir` 配置值在该工作区 fail-closed 且不中止其余工作区循环。
- **日志上下文隔离：** 每轮在 `sessionIdContext.exit(...)` 中运行，避免清理日志串入任何用户会话上下文。

## 4. 能力 B：`maxSessions` 空闲会话 LRU 驱逐

### 4.1 候选资格契约

新增独立辅助模块 `packages/acp-bridge/src/idle-session-eviction.ts` 封装候选筛选、串行化容量驱逐控制器、空闲 TTL 回收器与新会话准入预留，确保 `packages/acp-bridge/src/session-control-plane.ts` 不超过 `18383` 行棘轮上限。

在抛出 `SessionLimitExceededError` 之前，bridge 在 `byId` 活跃会话中查找可驱逐候选。会话**必须同时满足以下全部条件**才具备资格：

1. 不在排除集合中（`excludeSessionId`，例如 `branchSession` / `createSideTaskSession` 的源/父会话），且未在本轮准入中尝试过。
2. 通过 `entryIsAutoCloseCandidate(entry, { allowChannelSubscribers: true })`，校验：
   - 仍在 `byId` 中且未处于关闭或关闭确认中（`!closing && !activeWorkCloseInFlight`）；
   - `!entryHasLocalWork(entry)`（无 `mcpAppCalls`、`pendingPromptCount === 0`、`pendingAgentNotificationCount === 0`、`sideRequestCount === 0`、`!backgroundTurn`）；
   - 不在 pending restore 中；
   - 子进程协商的 active-work hold 类别完整；
   - **零活跃 SSE/事件流订阅（`entry.events.subscriberCount === 0`），但 `entry.sourceType === 'channel'` 会话除外**——通道 worker 会为每条缓存路由长持一条 SSE 事件泵，与 `sessionReaper` 保持一致以防后台通道突发会话在 `maxSessions` 处饿死前台会话；
   - 不在 active-work 重试退避期或 `sessionPromptSettledCloseGraceMs` 宽限窗内；
   - 子进程未上报有效活跃 hold（`!childReportsHeldWork(entry)`）。
3. 显式本地状态守卫：
   - `!entry.promptActive`、`!entry.goalTurnActive` 且 `entry.hasRunningBackgroundTasks !== true`；
   - 没有已 dispatch 的分支源容量保护持有，也没有挂起的延迟恢复 ask-user 问题。其中「挂起问题」这一项只作用于容量/LRU 驱逐：空闲 TTL 回收器传入 `ignoreParkedDeferredRestore`，因为该 map 只有显式 fire/discard 才会清除，且未 detach 时不会进入 detached-retention，若回收器也计入它，客户端崩溃后的会话将永生并永久占住一个 `maxSessions` 槽位。其余阻断项对回收器仍然生效。
   - `entry.pendingPermissionIds.size === 0` 且 `entry.pendingInteractions.size === 0`；
   - `entry.midTurnMessageQueue.length === 0`；
   - `!entry.attachments.hasInFlightWork()` 且 `!retiringSessions.has(entry.sessionId)`。
4. **最小空闲宽限窗（`effectiveMinIdleMs`）：**
   - `lastActiveAt = max(createdMs, entry.sessionLastSeenAt ?? createdMs, entry.lastSubscriberLeftAt ?? 0, entry.lastTurnEndedAtMs ?? 0, entry.lastClientAttachedAt ?? 0)`，其中 `createdMs = Date.parse(entry.createdAt)`（若 `createdAt` 无法解析则 fail-closed 绝不驱逐）。
   - `now - lastActiveAt >= effectiveMinIdleMs`，其中 `DEFAULT_IDLE_EVICTION_MIN_IDLE_MS = 60_000` ms（Web Shell 30 秒心跳间隔的 2 倍）；当 `0 < sessionIdleTimeoutMs < 60_000` 时取 `sessionIdleTimeoutMs`。
   - **取舍依据：** 刚创建/加载的会话在 `POST /session` 与 `GET /session/:id/events` 之间天然有短暂 `subscriberCount === 0` 窗口，移动端重连也会出现瞬断。60 秒最小空闲门槛既能保护刚创建与刚断线的会话、守住 `#4175` 突发创建回压防线，又能在 30 分钟空闲回收器之前 29 分钟及时释放闲置槽位。
   - 空闲 TTL 回收器复用同一个 `getIdleEvictionLastActiveAt`，两条路径共用一份「最近活跃」定义与一份 NaN 策略：`createdAt` 无法解析且无心跳时跳过该会话，绝不立即回收。

### 4.2 LRU 选择与子进程后台任务原子校验

- 合格候选按 `lastActiveAt` 升序排列（最久未活跃优先），相同时按 `createdAt`、`sessionId` 确定性决胜。
- 选中最旧候选后调用 `closeIfChildUnheld(candidate, { trigger: 'max_sessions_eviction', closeReason: 'max_sessions_eviction', allowCondemnedOwnerClose: true })`：
  - 完全复用 idle reaper 的子进程关闭门控契约（`qwen/control/session/close` 携带 `onlyIfUnheld: true`），若子进程存在运行中的后台 shell、subagent、cron 或 goal 任务，子进程原子拒绝关闭，绝不误杀运行中任务。
  - `subscribeEvents` 保持 `main` 的只读订阅契约，不在条件关闭探测期或子进程可拒绝的拆除往返期（`notifyAgentSessionClose`）以 `session_closing`（404）提前拒绝订阅。`session_closing` 会渲染为 404，而 `EventSource` 与 web-shell provider 把 404 当作终态，因此在任一可被子进程拒绝的往返期间拒绝订阅都会让一个被子进程保留下来的会话被永久放弃。一旦子进程确认拆除，`closeSessionImpl` 同步将条目移出 `byId`、发布 `session_closed` 并关闭事件总线——因此中途订阅者收到诚实的终态事件并干净结束，后续订阅自然返回 `session_not_found`。探测被拒绝后还必须让延迟关闭仍然可达，否则 detached 空闲会话会被搁浅到 30 分钟空闲 TTL 回收器，而不是按配置的宽限窗关闭。有两种序列会造成搁浅：重连取消了定时器、而对应断连因关闭已获授权无法重挂它（`onLastSubscriberRemoved` 提前返回）；以及宽限截止恰好落在探测窗*之内*（到期回调因在飞标志空转、却仍消费掉 stamp）。因此 `closeIfChildUnheld` 的拒绝路径在 stamp 熬过探测且当前无活跃订阅者时重挂剩余宽限窗（避免在订阅仍在线时抹除 `detachedRetention`，留待后续断连自然重挂），在 stamp 于本次被拒探测中被消费时补做一次空闲判定重估——每次探测至多一次（此后 stamp 已为 null）。若探测已被批准（`probeRefused === false`）则两者均不触发，守住 `closeSessionImpl` 收到确定性拆除拒绝后不立刻重试的契约；探测被批准时由拆除流程自己清除该定时器。
  - 仅关闭内存活跃会话，**保留磁盘 `.jsonl` 转录**，后续可随时通过 `loadSession` / `resumeSession` 恢复。
  - 若首条候选因存在子进程后台任务拒绝关闭或关闭失败，将其加入 `attemptedIds` 并顺延尝试下一条最旧合格候选。
  - 一旦有 1 条会话关闭且占用槽位降到 `maxSessions` 以下即立即停止（每次准入至多关闭 1 条）；若无合格候选可释放槽位，仍按原契约抛出 `SessionLimitExceededError(maxSessions)`（HTTP 503）。
- **detached-retention 回收先于 LRU，准入挂在首次关闭上：** 末位客户端 detach 后被 `sessionPromptSettledCloseGraceMs` 保留的会话对 LRU 选择器不可见（宽限持有使其不合格），但在触顶时可被回收。`acquireSlotWithEviction` 把调用方的惰性新会话准入（`beforeEvict`）作为 `beforeFirstClose` 传入 `reclaimDetachedForCapacity`，由 `reclaimDetachedRetainedSessions` 在第一次破坏性 `closeEntry` 之前立即调用。因此过载、排空或总量超限拒绝时所有 detached-retained 会话保持存活；而本轮无可关闭会话时根本不会申请准入，从而守住 execution-engines 的准入计数契约。回收按 settle 时间最旧优先，跳过被排除的源会话与任何带本地空闲驱逐阻断项的会话，并在 `usedSlots < maxSessions` 时立即停止。

### 4.3 并发控制与准入计数一致性

三条 `maxSessions` 准入路径（`restoreSession`、`spawnOrAttach`、`branchSession`/`createSideTaskSession`）共用 `createCapacityEvictionController`：

- **未满额零 `await` 同步快路径：** 当 `queueDepth === 0 && usedSlots < maxSessions` 时，`tryReserveSlotSync()` 同步预留槽位，零 `await` 开销，完整保留正常流量的同 tick 合并语义。
- **触顶串行化驱逐 + 槽位预留：** `usedSlots` 计入 `capacityEviction.reservedSlots`。一旦存在排队或进行中的驱逐（`queueDepth > 0`），新到达请求进入串行队列，避免在关闭中途 `byId.delete` 刚执行完时插队突破上限。
- **并发合并免重复驱逐：** `restoreSession` 与 `spawnOrAttach` 将驱逐互斥锁保持到同步注册 `inFlightRestores` / `inFlightSpawns` 之后的 `finally` 才释放；排队等待者唤醒后先复查 `shouldBypass()`（命中已有 `byId`、`inFlightRestores`、`inFlightSpawns` 或 `inFlightSessionIdReservations`），因此同 `sessionId` 并发恢复或 `single` 作用域并发新建会自动合并，不会多驱逐第二条空闲会话。残余：在互斥锁被取走之前就已准入的调用方，可能在另一调用方的子进程关闭探测期间完成注册，于是驱逐后的 `shouldBypass()` 复查会在一条空闲会话已被关闭之后才返回 `bypassed`。被关者必然已空闲超过 `minIdleMs`、不在宽限窗内且子进程确认无活跃工作，其转录保留，上限也从未被突破；该窗口就是探测自身的时长，无法在不预测未来的前提下进一步收窄。
- **先准入后驱逐与分支/侧任务预留交接：** `restoreSession`、`spawnOrAttach` 以及会恢复会话的 `branchSession` 均先申请 `freshSessionAdmission` 预留再触发破坏性容量驱逐（在 bypass 或异常时对称释放），避免过载、排空或总量超限拒绝时先销毁一条活跃空闲会话。会恢复会话的 `branchSession` / `createSideTaskSession` 排除源 `sessionId`，在异步 `extMethod` 前释放互斥锁同时保持槽位预留（`pendingReservations`），随后把预留句柄直接交接给 `restoreSession`（或在异常时释放），避免并发请求抢占已腾出的槽位；`persistOnly` 分支仅在派发前做非破坏性容量探测，不跨 fork RPC 持有被计数槽位。该探测只统计在线槽位（`activeSessionSlots()`），绝不计入其他调用方的 `reservedSlots`：关闭会话无法减少并发预留，计入预留会让回收的停止条件永远无法满足，从而先销毁全部 detached-retained 会话再拒绝。已 dispatch 的分支在其 Promise 落定前（含失败清理路径）持有容量驱逐专用的 `branchSourceCapacityHoldCount`，既防止源会话被容量 LRU 误逐，又不扩大既有条件关闭对排队分支的阻塞语义。残余：fork RPC 刻意无截止（`raceLongLived` 对传输关闭拒绝竞速），因此子进程接受 fork 后永不答复且保持传输打开时，其源会话对 TTL 回收器与容量 LRU 都不可回收。已协商通道存活能力的子进程会在探测无应答后使传输失败，从而释放该持有。对没有该能力的 legacy 子进程则**没有任何定时器上界**：分支自身持有的 runtime-operation 预留使 `hasNoChannelWork` 恒为假（`channel-harness.ts` 要求 `runtimeOperationReservations === 0`），因此 fork 未落定期间所配置的通道空闲超时根本不会触发，持有会一直持续到传输因其他原因关闭或进程结束。我们拒绝了与 `ignoreParkedDeferredRestore` 同形的过期逃逸：它会让仍在进行中的 fork 源重新暴露于驱逐。

## 5. 约束、风险与缓解措施

| 风险                                                   | 缓解措施                                                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 刚创建会话在连上 SSE 前被误逐，或突发创建绕过 503 回压 | 60 秒最小空闲宽限（`DEFAULT_IDLE_EVICTION_MIN_IDLE_MS`）+ 监听 `EventBus` 末订阅离开时间戳 `lastSubscriberLeftAt`                        |
| 误杀带有静默后台任务的 ACP 子进程                      | 复用 `closeIfChildUnheld`（`confirmChildUnheld`），子进程报 hold 或无法确认时 fail-closed 保留                                           |
| 并发新建/加载在异步驱逐期间突破 `maxSessions`          | 串行化驱逐互斥锁 + `reservedSlots` 计入 `usedSlots` + 全错误路径 `finally` 释放                                                          |
| 静态导入污染 `qwen serve` fast-path                    | 在 `loadServeRuntimeModules()` 中动态导入 `daemon-housekeeping.ts`                                                                       |
| 触碰 `server.ts` / `session-control-plane.ts` 行数棘轮 | 零修改 `server.ts`；新逻辑独立落于 `daemon-housekeeping.ts` 与 `idle-session-eviction.ts`；`session-control-plane.ts` 保持 `<= 18383` 行 |
| 与切片 1 PR #19834 产生合并冲突                        | 与 PR #19834 零文件重叠（可通过 `gh pr view 19834 --json files` 核验）                                                                   |

## 6. 验证计划与验收标准

### 验证计划

1. **能力 A 单元测试（`packages/cli/src/serve/daemon-housekeeping.test.ts`，以及为守住 diff 范围测试文件体积上限而拆出的 `packages/cli/src/serve/daemon-housekeeping.degradation.test.ts`，承载规范路径降级与 debug stem 见证）：**
   - 首轮延迟（60 秒 catch-up vs 10 分钟常规）、24 小时周期调度及定时器 `.unref()`。
   - 优雅停止 `stop()`：首轮触发前取消、pass 执行中通过 `AbortSignal` 立即中断且不提前写标记、以及幂等重复调用。
   - 多工作区按 `runtimeBaseDir` 去重（共享与独立目录）、排除在线会话、保留用户 `.jsonl` 主转录、非受信任工作区配置隔离、`cleanupPeriodDays` 保留期截断（默认 30 天及 `0` 钳位 1 小时）、与 `startNonInteractiveOpenAILogHousekeeping` 共享标记/锁免重复清扫，以及 `attachServeDaemonHousekeeping` 生命周期接入。
   - 清扫根不可读（在 `file-history` 位置放一个普通文件，使 `readdir` 抛 `ENOTDIR`）时当日标记保持缺失以便重试，同时兄弟 debug 日志清扫仍完成并写入自己的标记；初次 `logDir` `realpath` 非 `ENOENT` 失败返回 `completed: false`；当接管发生在释放时刻的 token 复核之前时，超时被接管的旧锁持有者退出不删除继任者的锁，初次或接管加锁阶段 `fh.close()` 遇 `ENOSPC` 时清理孤立锁文件并向上抛出异常；stem 覆盖测试跨 `packages/cli/src`、`packages/core/src`、`packages/serve/src` 与 `packages/acp-bridge/src` 扫描全部直接字面量 `sessionIdContext.run` / `new Config` stem（`workspace-mcp-discovery`、`mcp-reconnect`、`daemon-transcript-replay`），以判别夹具排除仅存在于注释中的绑定，并在运行时清扫中一并验证 `transcript-replay`。
   - 降级与畸形输入见证：规范路径无法解析的工作区降级使用其 resolved 路径，使共享目标的 skip key 仍被注册，其后兄弟工作区的 OpenAI 清扫照常执行（夹具首位放一个可读锚点，因为全局保留期读取以 `workspaces[0]` 为键）；另一臂让降级工作区与可读兄弟碰撞在同一日志目录上，断言共享的过期日志存活，使失配的 skip key 无法蒙混——并配两条正对照（锚点自身默认目录中的一份过期日志，以及降级工作区下另一份位于「未登记为 skip key」目录、由第四个可读工作区直接指名且其解析会上溯穿过降级 cwd 的过期日志），使提前中止的 pass 与拿不到 target 的兄弟解析器都无法满足该臂；第三臂让那个唯一被守卫的 canonicalizePath 调用在更深的日志目录路径上同样失败，断言其后的兄弟仍被清扫；第四臂经符号链接到达降级工作区、而可读兄弟直接给出真实路径，因此只有规范化后的 skip key 才能匹配，去掉规范化即被捕获（同样配一份必须被删的锚点日志）；第五臂**不装 spy**，让规范化成功，并给不可读工作区一个与目标深度不同的符号链接 cwd 加一个带 `..` 的相对日志目录——这是所有 spy 臂都未行使的情形，因为它们都把降级值强制成与未规范化值相同；该臂配三条对照——必须被删的锚点日志、由真实路径工作区指名的「非 skip key」目录中必须被删的日志，以及降级工作区**默认目录**中必须存活的日志（存在自定义 override 时，该目录只由双候选集合的 `undefined` 成员保护）；每个 spy 臂还断言 spy 确实拦截到了生产调用，使模块拦截语义变化不会让它们静默空转；`getCutoffDate` 对 schema 合法的正小数守住 1 小时下限（`0.0001` 否则意味着 8.64 秒）、对高于下限的小数保持不变、对 `NaN` 或非数值回落到 schema 默认值，使畸形配置无法缩短破坏性清扫的保留期；扫描时还是真实目录、随后被换成符号链接的会话目录按链接本身删除，无关目标树及其载荷完好。
   - stem 钉改为遍历 TypeScript AST 而非匹配文本，因此注释无法自我满足，且正则字符类中的引号/反引号、`\//` 惯用法、嵌套模板插值、以及位于嵌套对象字面量之后的 `sessionId` 都能正确处理。廉价预过滤只保留可能含绑定的少数文件；其匹配串不含调用括号，并由一个「唯一绑定带显式类型实参」的独立夹具文件钉住这一点。独立夹具逐一断言各形态：行注释、单行块注释、真实 JSDoc 块、正文不带 `*` 前缀的跨行块注释、紧随正则字符类或嵌套模板之后的注释（必须不被发现）；以及文本扫描器会丢失的真实绑定——与 `'https://…'` 字符串或嵌套对象字面量同行，以及紧随正则字符类、转义斜杠正则或嵌套模板的下一行（必须被发现），另加普通反引号绑定与引号属性名配反引号初值。字符串字面量内部的绑定样文本必须不被发现。已知边界：经 spread 携带的 stem 不被发现，因为收集器只读直接属性赋值。夹具记录该行为（实现 spread 解析后应当翻转该断言），而使该缺口无害的**语料前提**另行断言，并配正对照证明**记录机制**有效（语料断言本身是否存在无法自测）。前提检查能解析的 spread 源为：同文件内任意位置声明、初值为对象字面量的标识符，或内联/条件对象字面量（解包括号，两分支各有标签与见证）；命中条件是直接的字符串或无插值模板 `sessionId`，且既不是合法 session id、也不在已登记的 pseudo stem 白名单内（两者都已按名清扫，均不构成泄漏）。它**不**解析跨文件 import、函数形参、调用返回、spread 套 spread、简写属性、计算属性名、`as`/`satisfies` 包装、嵌套条件、声明后重赋值，以及首参非对象字面量的 `Config`；这些仍未覆盖。声明按名在全文件范围匹配而非按作用域消解，这是**过度覆盖**（遮蔽或无关的同名声明可能误报，但不会漏报）。当前**被扫描**语料中它们都不携带固定 stem——注意扫描按文件名排除 `*.test.ts` / `*.spec.ts` / `*.test-helper.ts` 与 `__tests__` 目录（`test-utils/` 目录**不**排除），而那个唯一的形参 spread 源确实从测试调用方收到固定 stem，只是那些 Config 从不产生 daemon debug 日志。
2. **能力 B 单元测试与 bridge 集成测试（`packages/acp-bridge/src/idle-session-eviction.helpers.test.ts` 与 `packages/acp-bridge/src/idle-session-eviction.test.ts`）：**
   - 纯 LRU 排序（`createdAt`、`sessionLastSeenAt`、`lastSubscriberLeftAt`、`lastTurnEndedAtMs`）、最小空闲宽限校验、回收器活动定义与本地资格子句表（`idle-session-eviction.helpers.test.ts`）。
   - 基于真实 `createAcpSessionBridge` 验证 `spawnOrAttach`、`loadSession`/`resumeSession` 与 `branchSession`/`createSideTaskSession`（不驱逐源会话）的触顶驱逐。
   - 保护守卫：活跃 SSE 订阅、活跃/排队 prompt、goal/后台 turn、挂起权限/交互、子进程上报后台 hold（`confirmChildUnheld` 顺延下一候选或返回 503）以及全忙仍抛 `SessionLimitExceededError`。
   - 转录保留见证（带调用记录的 `loadSessionImpl` 验证驱逐仅发 `session/close` 不清除子进程持久化状态、重新加载真实触发子进程 `session/load`、且通过 `getSessionReplaySnapshot` 可观测到标志历史载荷）及高并发创建/同 ID 恢复合并/关闭竞态/总会话上限回滚压测，断言在线 + in-flight 计数始终不突破 `maxSessions`。
   - 「先准入后破坏」与触顶停止条件见证：总量准入拒绝时 detached-retained 幸存会话保持存活且无关闭 RPC；存在无关的暂停分支预留时 `persistOnly` 分支不回收该 detached 幸存会话，而在触顶且存在 4 条 detached 幸存会话时 `persistOnly` 分支恰好回收 1 条并在活跃槽位降到 `< maxSessions` 后立即停止；无容量压力时空闲 TTL 回收器能回收挂起延迟恢复问题的会话，而容量驱逐仍拒绝动它；回收器跳过无法解析的 `createdAt`，并在心跳过期但 turn 刚结束时以 turn 为准；注册后暂停的 spawn 在触顶时不被重复计数（与 restore 尾部用例对称）；子进程拒绝关闭时使用 bridge 会采纳的 hold 类别，因此心跳新鲜窗内不会重复探测该会话。
   - housekeeping 排除集合访问器：冷恢复 id 与显式 id 新建预约在注册进 `byId` 之前都能被 `getLiveAndPendingSessionIds()` 枚举（各自暂停在自己的子进程 RPC 内，并断言 daemon 状态快照此时*不*列出该 id，使该窗口只能经由被钉住的 pending map 到达）。
   - 订阅与拒绝探测恢复见证（`packages/acp-bridge/src/idle-session-eviction.subscribe-guard.test.ts`，拆为兄弟文件以使主套件保持在 diff 范围测试文件体积门禁之下）：条件关闭探测期与子进程可拒绝拆除往返期订阅均放行、拆除确认后订阅收到 `session_closed` 并干净结束、注销后新订阅返回 `session_not_found`；拆除往返期被子进程确定性拒绝后中途打开的订阅保持存活并继续接收实时事件；子进程拒绝关闭后会话仍注册且可订阅；探测期间重连、随后探测超时的会话仍在原 prompt-settled 宽限截止时刻关闭；探测窗跨过宽限截止且被拒绝的会话仍会关闭，而不是干等空闲 TTL 回收器；探测*之前*的重连取消了定时器、探测中的断连又无法重挂时，拒绝路径会恢复剩余宽限窗；本次探测未消费 stamp 时不触发额外探测；探测被拒时订阅仍在线不会抹除 `detachedRetention` 或在断连后误授第二轮宽限；探测已放行但拆除被确定性拒绝时不会立刻触发重试关闭。
3. **回归与静态门禁：**
   - 运行既有 housekeeping（`cleanup.test.ts`、`scheduler.test.ts`、`non-interactive-scheduler.test.ts`）、serve（`fast-path.test.ts`、`process-env-guard.test.ts`、`run-qwen-serve.test.ts`）与 acp-bridge（`bridge.test.ts`、`execution-engines.test.ts`）套件。
   - 运行 `npm run build`、`npm run typecheck`、ESLint、Prettier 及 `node scripts/ts-file-size-ratchet.mjs`。

### 验收标准

- `qwen serve` 通过单进程单 `.unref()` 定时器按日运行后台 housekeeping，关机时优雅排空零泄漏，不删用户 `.jsonl` 主会话记录，且不与 ACP 子进程 OpenAI 日志清理冲突。
- `maxSessions` 触顶前先按 LRU 安全关闭至多 1 条合格的空闲会话（零订阅，或仅由通道 SSE 泵订阅的 `sourceType: 'channel'` 会话，尊重全部本地与子进程后台工作守卫），无法腾出槽位时仍按原契约抛出 `SessionLimitExceededError`（HTTP 503），且并发下永不突破 `maxSessions`。
- 与 PR #19834 零文件冲突、TS 行数棘轮零新增违规、所有目标单测与构建/类型/静态检查全绿。
