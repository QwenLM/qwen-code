# 将启动期 Git 快照探测移出 `LlmClient.startChat()` 同步关键路径

> 语言：[English](session-open-defer-startup-git-status.md) | 中文（本文档）

## 背景与问题

在打开或恢复会话（`POST /session/:id/load`、`POST /session` 或 CLI 启动）时，`LlmClient.startChat()` 此前在 `initial_chat_history` 阶段同步 `await this.gitStatusState.getAsync(this.config)`。该调用会带 `-c core.fsmonitor=` 并行拉起 `git status --short --branch` 与 `git log --oneline -n 5`。

在大型 monorepo 或已安装 `node_modules` 的 worktree 中，单次探测通常需要 **400–1,600 ms**（高负载下可达 5,000 ms 超时上限）。由于等待直接卡在 `startChat()` 关键路径上：

- 用户仅点击打开历史会话查看记录时，`POST /session/:id/load` 仍被迫阻塞等待 Git I/O；
- Git 子进程未与 `tool_registry_warm`、`agent_reminder_seed`、`session_start_hook`、`set_tools` 重叠执行；
- 若在首次发 prompt 前发生 `/cd`（`addWorkingDirectoryChangedContext`）或 `/clear`（`resetChat`），启动期阻塞等待的 Git 快照会被直接丢弃。

## 设计决策

1. **在 `startChat()` 入口立即启动探测，但不阻塞等待未完成的子进程。**
   - `ClientGitStatusState.startProbe(config)` 立即发起 `getAsync(config)`（在禁用宿主 Git 状态或命中缓存时直接返回已 settled 探测对象），记录 `{ generation, settled, value, promise }`，同时吞掉未处理拒绝且不在闭包中持有 `chat` 引用。
   - `StartupGitStatusCoordinator`（`packages/core/src/core/startup-git-status.ts`）在 `startChat()` 顶部启动探测。
   - 执行到 `initial_chat_history` 时，若探测已 settled（禁用、命中缓存或快速仓库），`takeImmediate(probe)` 直接把快照传给 `getInitialChatHistory()`；否则传 `null` 并在构造 `chat` 后登记延迟回填。
   - 在 `startChat()` 返回前调用 `applyIfSettled(chat)`：如果探测恰好在 `session_start_hook` 或 `set_tools` 期间完成，则零额外等待地就地写入 `chat`。

2. **保持启动 prelude 字节级一致，确保 KV-cache 前缀稳定。**
   - `packages/core/src/core/environmentContext.ts` 新增 `insertStartupGitStatusIntoHistory(history, gitStatus, { hasStartupPrelude })`，按与 `getInitialChatHistory()` 完全一致的槽位回填：位于 `history[0].parts` 末尾 `deferred-tools` 提醒之前（若无 `deferred-tools` 则追加至 `history[0].parts` 末尾；若 `hasStartupPrelude` 为 `false` 则前置新的启动 prelude）。
   - 在首次非旁路查询的 `sendMessageStream()` 执行前，调用 `ensureApplied(chat, signal)` 等待已在飞的探测，并通过 `LlmChat.updateStartupPrelude()` 将快照写入 `history[0]`（避免调用整表替换 `setHistory()` 误清恢复阶段建立的已加载技能追踪或重扫整段历史），保证第 1 轮与后续所有轮次看到完全相同的前缀。

3. **确保刷新、`/cd`、`/clear` 与取消路径无竞态。**
   - `resetChat()` 与 `addWorkingDirectoryChangedContext()` 调用 `startupGitStatus.invalidate()`，递增 `ClientGitStatusState` 的 generation 并清空待回填状态，杜绝旧 cwd 或旧会话的过期快照写入。
   - `refreshStartupContextReminder()` 与 `restoreStartupContextAfterCompaction()` 通过 `resolveForRefresh()` 复用正在进行中的异步探测，避免回退到阻塞主线程的同步 `execFileSync`（`getSync()`）；仅当等待期间发生 `invalidate()` 时才回退到新 generation 读取。
   - 当 `sendMessageStream()` 等待慢探测期间被 `AbortSignal` 取消时，`awaitStartupGitStatusProbe()` 返回 `{ status: 'aborted' }`，既不抛异常也不丢弃待回填探测，下一轮 prompt 仍可拿到快照。
   - 并发旁路查询（`isConcurrentSideQuery: true`）不修改主会话历史，也不消费待回填探测。

## 约束与非目标

- 不改变 Git 快照正文格式、缓存 TTL 或 `NO_EXEC_CONFIG_ARGS` 安全参数。
- 不改变 `startChat()` profiler 的 stage 列表与计数口径。
- 通过独立模块 `startup-git-status.ts` 承载状态机，使 `packages/core/src/core/client.ts` 的净增行数远低于 `+30` 行的 TS 文件体积棘轮上限。

## 验收标准

1. `insertStartupGitStatusIntoHistory()` 在 `[mcp, skills, agents, startupReminder, deferredTools]` 全部 32 种组合及有无 `extraHistory` 下，与同步 `getInitialChatHistory()` 产出深度完全一致。
2. 慢 Git 探测未完成时 `LlmClient.startChat()` 立即返回不阻塞；首次发送 prompt 前将快照写入 `history[0]` 规范槽位。
3. 在 `session_start_hook` / `set_tools` 期间完成的探测会在 `startChat()` 返回前零等待提交。
4. `invalidate()`（`/clear`、`/cd`）、`AbortSignal` 取消、探测失败拒绝，以及 `refreshStartupContextReminder()` / `restoreStartupContextAfterCompaction()` 均无过期写入、无不必要同步回退、无闭包内存泄漏。
