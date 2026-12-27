# `/autofix-pr` 性能优化切片 3：压缩 LLM 轮次与减少无谓确认等待

[English](2026-12-13-autofix-pr-slice3-turns-ux.md) | [简体中文](2026-12-13-autofix-pr-slice3-turns-ux.zh-CN.md)

状态：已实现。日期：2026-12-13。

本文档覆盖 `/autofix-pr` 性能优化的 **切片 3**：消除单轮内无模型决策分支的固定顺序 LLM 往返，并消除 watch 启动/恢复阶段重复的工具确认弹窗，同时严格守住
[`2026-10-21-autofix-pr-command.zh-CN.md`](2026-10-21-autofix-pr-command.zh-CN.md)、
[`2026-10-31-autofix-pr-in-place-scheduled-ask.zh-CN.md`](2026-10-31-autofix-pr-in-place-scheduled-ask.zh-CN.md)
与
[`2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md`](2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md)
的全部安全、信任与兼容性不变量。

## 1. 背景与问题

当前一个常规 `/autofix-pr` 回合在 fix agent 运行前后需要消耗 9–15+ 次纯编排 LLM 往返，而这些步骤之间并不存在需要模型裁决的分支：

1. **回合开始阶段扇出（6–10+ 轮）：**
   `status <pr>` → `sync <pr>` →（worktree 有残留时 `sync <pr> --discard`）→ `snapshot <pr>` → 分页 `read_file(snapshot.json)` → `N` 次串行 `ci-log <pr> <runId>` → `read_file(state.json)`（只为读 `remote` 和 `baseRefName` 写进 brief）。
2. **回合结束阶段扇出（3–5 轮）：**
   `sync <pr>` → `push <pr> --snapshot-round <roundId>` → `write_file(plan)` → `reply <pr> <plan>` →（若 `resolveSkipped` 出现瞬态 `head_mismatch`、`recheck_failed` 或 `request_failed`，整轮再重跑一次 `reply`）。
3. **启动/恢复阶段的冗余轮次与重复确认：**
   - 在 `DEFAULT` 审批模式下启动 `/autofix-pr <url> --in-place --watch`（包括从 Web Shell 侧边栏会话菜单点击 `Watch and fix PR #<n> in this session`），会连续触发 **4 道确认弹窗**：
     1. `autofix_pr(prepare)` 工具执行确认；
     2. `ask_user_question`（`Start` / `Cancel`）；
     3. `autofix_pr(schedule)` 工具执行确认（"Records the scheduled task of the watch of PR #n, replacing any it has"），尽管用户刚刚已在 `prepare --in-place --watch` 与 `Start` 中连续确认过启动定时 watch；
     4. `cron_create` 定时门控命令确认。
   - Start step 5 还会在 `--in-place` 启动时调用无意义的 `autofix_pr(attended)`（in-place watch 永远不可能持有 `unattended` 授权），且全新创建的 worktree watch（`resumed: false && !tookOver`）在 `recordPrepared` 中已自动撤销任何旧授权。
   - Start step 8 在 step 6 刚清完旧任务并签发新 `task` id 后又冗余跑了一次 `cron_list`。

## 2. 目标与非目标

### 目标

1. **新增独立模块 `packages/cli/src/commands/autofix-pr/round.ts` 提供复合命令 `round-begin` 与 `round-finish`**，并接入 `packages/core/src/tools/autofix-pr.ts`：
   - `round-begin <pr>` 合并归属/状态检查、`sync`（仅限非 `--in-place` 模式下安全自动清理前轮残留）、`snapshot`（内置 1 次 `action: "resync"` 自动同步重拍）、自动为所有可拉取的 `ci_failed` 拉取 `ci-log`，并返回紧凑结构化摘要（含前 200 字符摘要、`ciLogs` 路径/状态/不可用 job 列表、`watch` 中的 `remote`/`baseRefName` 等元数据，以及工具层注入的 `preparedHere`/`unattended`）。
   - `round-finish <pr> <plan>` 合并 `sync` → `push`（非 `--skip-push` 时）→ `reply`，并内置 1 次短退避自动重试以应对瞬态 `reply` 提交失败或瞬态 `resolveSkipped`（`head_mismatch`、`recheck_failed`、`request_failed`）。
2. **完整向后兼容**：保留所有独立子命令（`status`、`sync`、`snapshot`、`ci-log`、`push`、`reply`）行为不变，兼容既有脚本、测试与异常恢复路径。
3. **严守全部安全不变量**：
   - `round-begin` 与 `round-finish` 均纳入 `WATCH_COMMANDS` 和 `HOOK_COMMANDS`，与 `sync`/`push` 保持同等严格的 `gitTrusted` 与 `hooksMayRunPrCode` 检查。
   - `--in-place` 绝不丢弃本地改动、绝不在干净的 `unpushed` 提交上中断，且在定时/恢复轮次修改代码前仍须经 `ask_user_question`（`Fix it` / `Not now` / `Stop watching`）确认。
   - 失效定时轮（已清理、已停止、被其他会话接管、或后台修复 `fix.fresh === true`）仍以只读短路方式静默收口、绝不弹确认框；daemon 重启恢复的任务（`preparedHere: false`）仍遵循审批模式询问。
4. **消除 Start/Resume 阶段的重复 `schedule` 确认弹窗**：通过一次性衍生匹配 `watch:initial` 在首次 `schedule` 免除重复询问，且一经消费或进入任意轮次 helper（接触不可信 PR 内容前）即永久吊销。
5. **精简 `SKILL.md` 编排**：优先使用 `round-begin` 与 `round-finish`，去掉无意义的启动轮次（`--in-place` 与新创建 watch 跳过 `attended`、刚 `prepare` 后的首轮跳过前置 `status`）。

### 非目标

- 不涉及 GitHub API 批处理、GraphQL 分页或 daemon watch 轮询优化（属切片 1/2 范围）。
- 不削弱 `prepare`、`ask_user_question` 或 `cron_create` 的安全门控，也不跳过 `--in-place` 的 Start/Cancel 确认。
- 不在 Web Shell 侧边栏/悬停菜单中额外叠加二级确认弹窗（取舍分析见第 5 节）。

## 3. 详细设计

### 3.1 `qwen autofix-pr round-begin <pr> [--task <id>] [--discard] [--lines <n>]`

在 `packages/cli/src/commands/autofix-pr/round.ts` 实现：

**两个复合命令共用一个绝对调用截止时间。** 工具在 `AUTOFIX_PR_TIMEOUT_MS`（10 分钟）处终止 helper，且只保留已流出的输出，而复合命令直到最后一行才打印。各阶段预算原本按「独占一次调用」标定（`sync` 子模块抓取 3 分钟、`snapshot` 回复检查 8 分钟、`ci-log` 8 分钟、`push` 9 分钟），串联即超上限。现在两个复合命令都在第一行算出 `Date.now() + AUTOFIX_PR_TIMEOUT_MS - 30_000` 并向下穿参——该上限从拥有终止权的工具侧导入，绝不抄成字面量，这样把拥有者调低不会让复合命令仍按它已拿不到的调用时长编预算：`runSync(..., deadlineMs)` 钳制子模块抓取，`takeSnapshot({..., deadlineMs})` 经 `ReplyCheck.deadlineMs` 钳制回复检查，`fetchCiLog` 取 `min(deadline, now + CI_LOG_BUDGET_MS)` 且其 run 列表分支同受该预算约束，`runPush(..., deadlineMs)` 钳制 git push 超时，`runReply({..., deadlineMs})` 钳制自身读取。来不及开始的阶段被跳过而不是被杀：`round-begin` 返回 `action: "budget"` 并带上已完成的 sync，来不及抓取的 run 记为 `unavailable` 并给出该原因，`round-finish` 返回 `phase: "budget"` 并携带 `pushed`/`sha`，使已落地的 push 绝不被重复。重试是第二次完整 `reply` 通道，因此只在剩余不少于 `RETRY_PASS_MIN_MS`（30 秒）时才被准入：这是「一趟至少需要多少时间重读 PR 与候选线程」的估计，而不是对它的上界——`reply` 自身的提交与 resolve 调用目前仍未被传入的截止时间钳制。退避同样被该截止时间钳制，且退避之后重新判定准入；只有真的跑了第二趟才报 `postRetried`。合并后的回复保留第一趟的 `skipped` 与 `ignoredChecks`：这两个计数是「按每趟开始时的状态去数 plan 条目」，相加会把本轮刚提交的回复报成它从未见过的跳过；而 `handledCommentIds` 与 `handledChecks` 只数相对持久化状态为新的 id，故照旧相加。

**先读截止时间与 sync 自身的子模块超时标记，再给失败分类。** 用预算去钳制某个阶段，会让「时间用完」长得和该阶段自身的失败一模一样：`sync` 的子模块抓取同时受其自身 180 秒 `SUBMODULE_FETCH_BUDGET_MS`（及单次 60 秒上限）与调用方截止时间约束，被任一上限打断的 fetch 返回的正是真实损坏也会返回的 `{synced: false, reason: "… is not clean …"}`。因此 `sync` 为该结果打上 `timedOut: true`，两个复合命令在**分类 sync 之前**先判 `sync.timedOut === true || Date.now() >= deadline`——`round-begin` 的首次 sync（同时跳过自动 `--discard` 升级）与自动 resync 重试两处，`round-finish` 的 push 路径与 `--discard` 路径两处（后者直接返回 `phase: "budget"` 而绝不落空去跑 `reply`）。否则一次慢的子模块抓取就会答成 `blocked`（经 Section "Stop" 结束整个 watch）、`sync_blocked`（丢弃本轮已验证的修复）或 `stop`，而 `budget` 会保住已完成的工作并在新的一次调用里重试。在截止时间**之内**且未带 `timedOut` 的 `synced: false` 仍照旧答这三者。

**被截止时间杀掉的 push 先查是否已落地，未落地才答 `budget`、绝非 `push_failed`。** `pushRef` 上报 `ci-log` 早已识别的 `killed`/`ETIMEDOUT` 条件——超时的子进程两条流都是空的，仅凭流内容无法把「被杀」与「git 拒绝」区分开。返回 `budget` 之前，`pushLocked` 先以短超时 `LANDED_CHECK_TIMEOUT_MS`（5 秒，远在复合 30 秒安全垫之内）执行既有的 `landed` 检查（`remoteHead === head`）：若远端在被杀前已收下该 commit，则照常记录 `lastKnownHeadSha`、`pushedShas`、`pushCount` 与用于授权线程 resolve 的 `lastPush`，返回 `pushed: true`，由 `round-finish` 答 `phase: "budget", pushed: true, sha`，下一轮只跑 `reply`。若未落地（或这 5 秒检查自身超时），被杀路径跳过 `remoteHeadMoved`（绝不再花 120 秒 `GIT_TIMEOUT_MS`），答 `{pushed: false, action: "budget"}` → `phase: "budget", pushed: false`；不带复合截止时间时（独立 `push`，用它自己的九分钟）超时仍算 push 失败。作为极端兜底——远端确实在被杀前收下 commit、**且** 5 秒 `ls-remote` 也同时断网超时——`sync` 在同步开始前工作树 `HEAD` 本就等于新拉到的 PR head 时打上 `alreadyOnRemote: true`（工作树没提交而被别人推进时绝不置位），`round-finish` 随后遇到 `push` 答 "nothing to push" 时凭 `sync.alreadyOnRemote` 将其采纳为 `adopted: true, sha` 并直接继续 `reply`，而不是答 `phase: "push"` / `needs_human`。剩余不足 `PUSH_MIN_MS`（1 秒）时根本不启动 push——那是 `pushRef` 会给它的最小超时，低于它这次尝试无论如何都会越过上限。

1. **本地状态与归属校验**：`requireState` → `assertWatching` → `assertNoFixInFlight`；若 `state.inPlace === true` 且传入 `--discard`，立即拒绝。
2. **带安全边界的 `sync` 与残留清理**：
   - 执行 `runSync(pr, Boolean(discard), task)`。
   - **仅在 worktree 模式**（`!inPlace && !discard`）：若 `runSync` 抛出 `AutofixPrRefusal('worktree_dirty')`，或返回 `action: 'merge'`、`synced: false` 或 `(unpushed ?? 0) > 0`，自动执行 `runSync(pr, true, task)` 并标记 `autoDiscarded: true`，同时保留第一次 `runSync` 报告的 `abandonedFix`（因为首次调用已清除磁盘上的 marker）。
   - **在 `--in-place` 模式**：绝不自动 discard。干净的 `unpushed > 0` 正常透传并继续；脏或分叉 checkout 立即返回 `action: 'blocked'`、`synced: false` 与 `reason`，由 skill 向用户提问。
   - 若清理后仍 `!sync.synced`，立即返回 `action: 'blocked'`，不再调用 `snapshot`。
3. **`snapshot` 与单次 `resync` 自动重试**：
   - 调用从 `snapshot.ts` 抽出的 `takeSnapshot({ pr, task })`（原子写盘完整 `snapshot.json` 并签发 `roundId`，原 `runSnapshot` stdout 格式完全不变）。
   - 若返回 `action === 'resync'`，自动再执行 1 次 `sync`（同样遵守 worktree/in-place 边界）+ `takeSnapshot`（`resyncAttempts: 2`）。若第 2 次仍为 `resync`，返回 `action: 'resync'`，由 skill 按既有规则停止并报告 `"someone else is pushing to this PR"`。
   - 重读最新 `state.json` 填充 `watch` 元数据（`worktreePath`、`remote`、`baseRefName`、`headRefName`、`pushTarget`、`inPlace`、`preparedAt`、`pushes`、`maxPushes`），省去主会话单独 `read_file(state.json)` 的轮次。
4. **`action === 'fix'` 时自动拉取 `ci-log`**：
   - 收集所有 `ci_failed` 中 `runId !== null && !startupFailure && !exhausted` 的去重 `runId`（当同一 run 下所有失败检查都携带 `jobId` 时同时收集该 run 自己的 `directJobIds`；去重后超过 `MAX_DIRECT_JOB_IDS`（100）个则不传直取 ids，改由 run 列表读取——列表没有这个上限，若在此拒绝会让宽矩阵整轮失去全部日志）。
   - 调用从 `ci-log.ts` 抽出的异步 `fetchCiLog(pr, runId, lines, task, directJobIds, deadlineMs)`（复用切片 2 的 `--job-ids` 直取与并发 4 下载、多 run 共享 8 分钟总预算，并显式返回 `unavailableJobs`；原 `runCiLog` stdout 保持 `{ path, jobs }` 不变）。
   - 写入 `ciLogs[String(runId)]`：
     - 成功：`{ status: 'ok', path, jobs, unavailableJobs? }`；
     - `no_failed_job` 拒绝：`{ status: 'rerun', reason }`（不中断本轮其余事件）；
     - 非 `AutofixPrRefusal` 的传输/写盘失败：`{ status: 'unavailable', reason }`——快照与其 `roundId`、事件此时已落盘，故只降级该 run 的日志、不中止整轮（与单个 job 日志不可读时的 `unavailableJobs` 同一处置）；
     - 其余结构性拒绝（`task_replaced`、`watched_elsewhere`、`pr_closed`、`failed` 等）仍 fail-closed 向上抛出。
5. **紧凑事件摘要**：
   - 最多内联 100 条事件摘要（`MAX_SUMMARY_EVENTS`），规范化空白并按 Unicode 码点截断正文前 200 字符（不截碎 UTF-16 代理对），完整正文继续保留在 `snapshotPath` 供 fix agent 读取。
   - 摘要包含 `type` 与 `ref` 字段（`key`、`threadId`、`replyTo`、`id`、`commentIds`、`path`、`line`、`outdated`、`author`、`trust`、`state`、`deferredOnly`、`startupFailure`、`exhausted`、`url`、`excerpt`，`ci_failed` 另带 `jobId`），使主会话足以据此写 `brief.md` 并渲染 `--in-place` 提议，而无需再分页 `read_file(snapshot.json)`。
   - `watch` 带上建立时的 `reply` 与 `resolve`：复合路径不再单独调用 `status`，`--no-post` / `--no-resolve` 就据这份摘要传参；而 `reply` 自身的服务端守卫只对带 task 的轮次生效。

### 3.2 `qwen autofix-pr round-finish <pr> <plan> [--task <id>] [--snapshot-round <roundId>] [--skip-push] [--discard] [--no-post] [--no-resolve]`

在 `packages/cli/src/commands/autofix-pr/round.ts` 实现：

1. **参数校验**：工具层复用 `isPlanPath` 与 `misplacedPlan()`（与 `reply` 同等严格）；`--discard` 仅允许搭配 `--skip-push`，且对 `--in-place` 永远拒绝。
2. **`sync` + `push`（当 `!skipPush` 时）**：
   - 运行 `runSync(pr, false, task)`。若抛出 `worktree_dirty`，`refusal.ts` 对 `round-finish` 映射为 `next: 'needs_human'`（与 `push` 一致）。若 `!sync.synced`、`sync.action` 存在或 `sync.dropped` 存在，立刻返回 `phase: 'sync'`，绝不 push 也不 reply。
   - 该结果的 `action` 只有三种：sync 自己的 `merge`、`sync.dropped` 存在时合成的 `resync`、以及 `synced: false` 且无 action 时的 `sync_blocked`。`SKILL.md` 把 `dropped` 这一支路由到独立的 `dropped` 规则（在新 head 上从第 1 步重开本轮，每轮至多一次），绝不路由到 `push`：历史被重写意味着本轮提交已被 reset 掉，而 push 的 “nothing to push” 会被读成「已在 PR 上」，从而对已不存在的提交回复 `Fixed in`。
   - 运行 `runPush(pr, task, snapshotRound)`。若 `!push.pushed`（`action: 'resync'`、`action: 'stop'` 或 `nothing to push`），立刻返回 `phase: 'push'` 且不执行 `reply`，防止评论对未推送提交误写 `"Fixed in"`。
3. **可选清理（当 `skipPush && discard` 时）**：
   - 运行 `runSync(pr, true, task)`（`--in-place` 直接拒绝）。若 `!synced`，立刻返回 `phase: 'discard'`、`action: 'stop'`。
4. **`reply` 与内置瞬态自动重试**：
   - 运行 `runReply({ pr, planPath, post: !noPost, resolve: !noResolve, task })`。
   - 若发生可重试的提交/锁异常（非 `AutofixPrRefusal` 的 `failed` 或 `busy`），且剩余时间不少于 `RETRY_PASS_MIN_MS`（30 秒，一趟完整通道的下界估计），短退避（默认 1500 ms，测试可用 `AUTOFIX_PR_RETRY_DELAY_MS` 覆盖）后自动重试 1 次；退避后再判一次准入，来不及则不重试，且绝不把未发生的重试报成 `postRetried`。
   - **回复失败一律按 `reply` 自己的下一步报告，且绝不丢失已成功的 `push` 成果**：`reply` 最终失败（如 `plan_invalid` 或二次网络失败）时返回 exit 0 JSON，携带 `phase: 'reply_failed'`、`replied: false` 与 `replyError: refusalOf('reply', err)`（因此 `next` 是 `retry` / `fix_plan` 等 `reply` 的语义，而不是复合命令 push 阶段的 `needs_human`）；已 `pushed: true` 时另带 `sha`、`pushes`、`maxPushes`、`reachedMaxPushes`，让模型直接修正 plan 或重试 `reply`，不会误判未推或重复 push。`--skip-push` 下同样返回该结构化结果（`pushed: false`），不再重抛。
   - 若 `reply` 成功但 `resolveSkipped` 含可重试原因——`head_mismatch`、`recheck_failed`，或被 `reply` 判定为 `transient: true` 的 `request_failed`——且剩余时间不少于 `RETRY_PASS_MIN_MS` 时，短退避（默认 2000 ms，测试可配置）后使用同一 plan 自动重试 1 次 `runReply`（退避后再判一次准入），对 `resolvedThreads` 做去重并集、计数按 §3.1 的口径合并（`skipped`/`ignoredChecks` 取第一趟的视图，`handledCommentIds`/`handledChecks` 相加），并在重试意外抛错时保留首次 `reply` 的成功结果不丢失（记 `resolveRetryError`）。永久性失败（如令牌失效的 `request_failed`、`graphql_error`）不重试，避免在 600 秒复合调用里对必然失败的错误重跑整段 `reply`。
   - 合并结果保留第二次的 `resolveSkipped`，因此其中的 `already_resolved` 是重试遇到第一次已解析成功的线程。`SKILL.md` 把该原因从「这些线程未被解析」中排除，与第 9 步既有口径一致。
   - CLI 选项按 `reply` / `schedule` 的既有写法声明为正向 `post` / `resolve`（默认 `true`），读取 `argv['post'] === false`：yargs 的 boolean-negation 会把 `--no-post` 解析成 `post: false`，声明字面 `no-post` 会让 `.strict()` 直接拒绝工具发出的拼写。

### 3.3 Core 工具层（`autofix-pr.ts` 与 `autofix-pr-grants.ts`）

1. **权限门控对等**：`'round-begin'` 与 `'round-finish'` 加入 `AUTOFIX_PR_COMMANDS`、`WATCH_COMMANDS`、`HOOK_COMMANDS` 与 `SKILL.md` 的 `allowedTools`（`watch:confirmed`）。
2. **`round-begin` 进程内只读预检短路**：
   - 在 `getDefaultPermission` 中，当调用 `round-begin`（且未被 shell deny/ask 规则拦截、非 `PLAN`/`YOLO` 模式）时，先通过 `autofix-pr-watch-check.ts` 中的进程内 `probeRoundBeginSkip`（0 次 CLI 子进程冷启动）检查本地状态与后台修复 marker。
   - 若 watch 不存在（`not_prepared`）、已结束（`watch_stopped`）、归属其他会话（`watched_elsewhere`）、与传入 `--task` 不匹配（`task_replaced`）或存在新鲜后台修复 marker（`fix_in_flight`），记录只读 `roundBeginSkip` 并返回 `'allow'`；`execute()` 直接返回该只读 JSON，**绝不启动任何子进程**。
   - 每个 skip 载荷都只有 `{action, reason, pr}`，别无其他。状态文件自身的字符串是工作区派生的自由文本——`ended.reason` 是 `cleanup` 写下的任意原因（分支被另一个 checkout 占用、有未提交改动），并不是封闭枚举——逐字转发等于给「能写该 clone 的 `.qwen/tmp` 的进程」一条免提示进入模型上下文的通道。skill 只按 `reason` 选择答复，故这些字段没有契约价值；fix marker 读取器同样只返回它的布尔判定。
   - `execute()` 在返回该载荷**之前**消费一次性 `watch:initial` 授权，位置与所依据的 `INITIAL_SCHEDULE_REVOKE_COMMANDS` 集合都与它所替代的 helper 完全一致：一轮已经在无提示的情况下把工作区文本送进上下文，就绝不能把授权继续留给之后的 `schedule`。
   - 新鲜度谓词与 CLI `freshAttempt` 逐项等价，含 mtime 上界（`mtimeMs <= now + FIX_CLOCK_SKEW_MS`）：缺上界时超前 mtime 会让 `now - mtime` 为负，探针每个 tick 都答 `fix_in_flight`，而没有 helper 有机会清理该 marker。
   - 两个读取方共用一个 `scanWatchStates` 分类器：`sawUnusablePath`（存在但不是普通文件——符号链接、目录、被重定向的祖先、不可读）与 `sawInvalidState`（内容读不出、解析不了、或属于别的 PR）。预检把两者都当作歧义，落回完整 fail-closed 检查，绝不被读成 `not_prepared` 而让模型删掉任务；`inspectConfirmedWatch` 保留自己的策略——这样的路径不是它能确认的 watch，其余信任检查照常裁决。「本根目录下不存在」（`lstat` ENOENT）对两者都是正常缺失。同一条规则适用于**整份**状态，而不只是这些判定所读的字段：`parseWatchState` 逐条镜像 CLI 侧 `stateDefect` 的全部规则，它因任一字段拒绝的状态在这里同样无效。这覆盖 `watch.every` 不在 `WATCH_INTERVALS` 内、`instructions` 缺省/超过 `MAX_INSTRUCTIONS_CHARS`/含控制字符、`remote`/`pushTarget`/`headRefName`/`baseRefName`/`lastKnownHeadSha`/`pushedShas` 缺失或畸形、各 id 列表与计数、`lastPush`、`needsHuman`、`failingChecks`，以及存在但不为 `true` 的 `inPlace`/`inPlaceWatch`——`false` 在那边是缺陷，而不是 worktree 模式。之所以是复制而非共享，是因为 core 不能 import CLI 包；而两个读取方都需要它：否则预检会选出 `task_replaced` / `watch_stopped` / `watched_elsewhere` 这些跳过理由，让轮次基于一份 CLI 本就会拒绝的文件删掉仍在运行的 watch 的任务，`inspectConfirmedWatch` 也会把同一份状态报成已确认的 watch，让 helper 在其上免询问运行。共用夹具现在写出的是 CLI 读取器接受的状态，因此这些臂拒绝的是「本来有效的 watch 被改坏」，而不是「一份从来就读不了的夹具」。task 正则会对实参强制转换，因此 12 位纯数字是 CLI 读取器接受、而 `assertWatching` 仍会拿本轮的字符串 task 与之比较并拒绝的状态；提取处的字符串守卫正是让预检照答 `task_replaced` 的关键，否则它会把该数字读成 watch 自己的 task，让本轮跑进一个必然拒绝的 helper。
   - 该预检在除 YOLO 与 plan 之外的所有审批模式下运行。`SKILL.md` 写明这一点，并把「定时轮次静默结束」的规则延伸到 YOLO / plan 会话实际拿到的拒绝形态（`fix_in_flight`、`next: report`），避免忙碌 watch 每个 tick 都报一条。
   - 若 watch 活跃且归属本会话，继续走切片 2 的进程内 `stillPrepared`（`inspectConfirmedWatch` + 缓存 `hooksMayRunPrCode`）：daemon 重启恢复（`preparedHere: false`）、git 目录不可信或存在 PR git hooks 均不短路，照常按审批模式弹窗确认。
   - 正常 `round-begin` 执行完毕后，`annotateRoundBegin` 将 `preparedHere` 与 `unattended` 注入返回 JSON，彻底省去首轮与定时轮开头的单独 `status` 往返。
   - **复合命令按它实际会跑的每条 shell 路由逐一匹配。** `asShell` 把工具调用当作它本来会执行的那条 shell 命令，因此拒绝或询问该命令的规则在这里同样生效。复合命令是在进程内跑各 helper 的，所以只匹配顶层的 `qwen autofix-pr round-finish <pr> <plan>` 会放行 `Bash(qwen autofix-pr push *)` 这类规则、并在无询问的情况下完成 push——恰与该规则的语义相反。因此 `shellCommands()` 会求值复合命令自身加上它跑的每个 helper：
     - `round-begin`：**同时**匹配普通 `sync` 与 `sync --discard`（因为非原地模式下 `syncForRoundBegin` 会把残留升级成 `sync --discard`，而显式 `round-begin --discard` 在自动 resync 重试时仍会跑普通 `sync`；`asShell` 不读盘也不信任可能过期的内存 `inPlace` 标记，因此两条始终一并匹配），外加 `snapshot` 与 `ci-log`。
     - `round-finish`：未设 `skip_push` 时匹配普通 `sync` + `push`；同时设 `skip_push` 与 `discard` 时匹配 `sync --discard`；只回复路径（`skip_push: true` 且无 `discard`）**不匹配 `sync` 也不匹配 `push`**（`runRoundFinish` 在该路径两者都不跑）；外加 `reply`。
       每条路由都用同一个 `autofixPrArgs` 带上本轮自己的参数构造。`ci-log` 的 run id 要等读完 snapshot 才知道，因此它那条路由只带 PR、task 与行数——点名该 helper 的规则能命中，而点名单个 run id 的规则在此无法预知。任一拒绝即拒绝本次调用并点名命中的命令；任一 ask 规则即让本次调用询问。
3. **一次性 `watch:initial` 消除 Start/Resume 重复 `schedule` 确认**：
   - `autofix-pr-grants.ts` 维护独立的内存集合 `initialSchedules`（按 `(sessionId, pr)` 索引，不改动 `ConfirmedWatch` 数据结构）。
   - `recordPrepared` 仅在 `authorCanPush === true` 且满足以下条件时授予 `initialSchedule`：非 `inPlace`，或 `inPlace` 且本次 `prepare` 显式携带 `watch: true` 或 `prepare.ts` 报告 `inPlaceWatch: true`（resume 场景）。one-shot `--in-place` 与 `authorCanPush: false` 永不授予。
   - 在执行 `schedule` 或**任意轮次 helper**（`round-begin`、`round-finish`、`snapshot`、`ci-log`、`sync`、`push`、`reply`、`rerun`、`fix-end`）之前立即调用 `consumeInitialSchedule(sessionId, pr)` 永久吊销，`round-begin` 的只读 skip 同样在内；`cleanup`、会话重置与 watch 替换也会清除。消费发生在启动子进程之前，fail-closed：helper 失败了也照样烧掉授权。
   - **刻意留下的边界**：`status` 不在该集合内。它从同一份状态文件打印 `ended` 与 `needsHuman`，且在 resume 流程里会在授权尚未消费时运行；把它加进去会让「resume 后紧接 `schedule`」这条一次性授权本要消除摩擦的合法流程重新弹窗。skip 路径已不再转发任何这类文本，但 `status` 自己的输出属于 CLI、按原样转发。要收口该面，只能取上述撤销集合的取舍，或给 CLI 的 `status` 输出加界，本切片两者都不做。
   - `autofixPrWatchMatch` 仅在 `command === 'schedule' && watchConfirmed && hasInitialSchedule` 时返回 `'initial'`；`SKILL.md` 允许 `autofix_pr(command:schedule,watch:initial)`，同时保持：
     - `schedule` 自身仍为 `getDefaultPermission() === 'ask'` 且 `hideAlwaysAllow: true`；
     - 第二次 `schedule` 或任意轮次中/之后调用 `schedule`（上下文已含不可信 PR 内容）退回 `watch: 'confirmed'`，**必然弹窗拦截**；
     - deny 规则（`AutofixPr(command:schedule)`）与 shell ask/deny 规则继续完全生效。

## 4. 轮次与确认次数收益对比

| 阶段 / 场景                                                                                                          | 改前                                                                                        | 改后                                                                                                      | 收益                                    |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 回合开始（`status` + `sync` + [`--discard`] + `snapshot` + `read_file(snapshot)` + `N×ci-log` + `read_file(state)`） | `6 + N` 到 `8 + N` 轮                                                                       | **1 轮**（`round-begin`）                                                                                 | 减少 `5 + N` 到 `7 + N` 轮              |
| 回合结束（`sync` + `push` + `write_file(plan)` + `reply` + [瞬态重试 `reply`]）                                      | `4` 到 `5` 轮                                                                               | **2 轮**（`write_file(plan)` + `round-finish`）                                                           | 减少 `2` 到 `3` 轮                      |
| 完整修复轮（含 2 个失败 CI run + 1 次瞬态 `head_mismatch`，不含 `agent` 本身）                                       | 约 12–14 轮编排                                                                             | **4 轮编排**（`round-begin`、`write_file(brief)`、`write_file(plan)`、`round-finish`）+ 1 次 `agent`      | 减少约 8–10 轮（编排轮次下降约 65–72%） |
| Web Shell 点击「Watch and fix」（`--in-place --watch`，DEFAULT 模式）启动确认                                        | 4 道弹窗（`prepare`、`ask_user_question`、`schedule`、`cron_create`）+ 无效 `attended` 轮次 | **3 道弹窗**（`prepare`、`ask_user_question`、`cron_create`），0 次 `schedule` 弹窗，0 次 `attended` 轮次 | 减少 1 道重复确认与 2 个启动空转轮次    |

## 5. Web Shell 入口取舍与实证分析

我们完整核查了 `WebShellSidebar.tsx`、`SessionDetailsTooltip.tsx`、`AutofixPrActionButton.tsx`、`StartAutofixPrDialog.tsx`、`App.tsx` 及入口设计文档（`2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md`）：

1. **为什么不在 Web Shell 侧边栏/悬停菜单点击前额外增加前置确认弹窗？**
   - `2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md` 明确规定：会话级紧凑入口（侧边栏菜单与 `SessionDetailsTooltip`）保持一键派发至当前会话，悬停 tooltip 中也不能安全嵌套 portal 弹窗；两处入口共享 `resolveSessionAutofixPrAction`。
   - 前端无法替代后端的 `prepare` 信任锚点确认或 `cron_create` 门控确认；在前端再加一道弹窗反而会把确认数从 3 道**增加**到 4 道（前端弹窗 + `prepare` + `ask_user_question` + `cron_create`），适得其反。
   - `WebShellSidebar.tsx`（12,124 行）与 `App.tsx`（31,354 行）均受 `scripts/ts-file-size-ratchet.json` 体积棘轮锁定，且 `WebShellSidebar.bind-pr.test.tsx`、`SessionDetailsTooltip.test.tsx`、`AutofixPrActionButton.test.tsx` 均明确断言一键触发 `startInSession`。
2. **结论**：用户点击「Watch and fix」后的割裂感与等待主要来自后端确认与编排层——即 `prepare --in-place --watch` + `Start` 之后立刻又弹出的冗余 `schedule` 确认、无意义的 `attended` 调用，以及首轮开始前冗长的 6–10+ 轮串行 helper 扇出。在 CLI/工具/skill 层解决这些根因，既消除重复确认、大幅缩短首轮响应时间，又保持 Web Shell 零膨胀与零回归风险。

## 6. 风险与缓解

- **风险：PR 评论中的 prompt injection 试图利用 `watch:initial` 免确认修改 `schedule`。**
  - _缓解_：`initialSchedule` 在执行首次 `schedule` 或**任意轮次 helper**（`round-begin`、`snapshot`、`sync`、`ci-log`、`push`、`reply`、`rerun`、`fix-end`）之前立即永久吊销，绝不可能在不可信 PR 内容进入上下文后存活。
- **风险：`round-finish` 推送成功后 `reply` 失败导致模型丢失已推送 SHA 或重复推送；或把未推送的回复失败说成需要人工的推送失败。**
  - _缓解_：只要 `reply` 失败，`round-finish` 一律以 exit 0 返回 `phase: 'reply_failed'` 与 `replyError: refusalOf('reply', err)`，因此下一步是 `reply` 自己的语义（`retry`、`fix_plan`、`end_task` 等）。已推送成功时另带 `pushed: true` 与 `sha`，调用方只需修正 plan 或重试 `reply`，不会重复推送；`--skip-push` 下报 `pushed: false`，不再抛出复合命令 push 阶段的 `needs_human`。
- **风险：时钟偏快导致 watch 静默停摆。**
  - _缓解_：探针的 fix marker 新鲜度判断带上与 CLI `freshAttempt` 相同的 mtime 上界，超前于本机时钟的 marker 不算进行中的修复，本轮照常继续（由 `sync` 清理废弃 marker）。
- **风险：被篡改或写了一半的状态文件被读成「没有 watch」，导致正在运行的 watch 的定时任务被删除。**
  - _缓解_：只有 `lstat` ENOENT 才算不存在；符号链接、目录、被重定向的祖先、不可读、不可解析或属于别的 PR 的状态文件一律落回完整 fail-closed 检查并弹窗。
- **风险：`--in-place` 模式下误触发自动 `--discard` 丢弃用户本地改动。**
  - _缓解_：`round.ts` 与 `sync.ts` 双重拒绝 `inPlace: true` 的 `--discard`，`round-begin` 在 `inPlace: true` 时绝不自动 discard 且完整保留干净的 `unpushed` 提交。

## 7. 验证计划

1. CLI 单元测试（`packages/cli/src/commands/autofix-pr/round.test.ts`、`ci-log.test.ts`、`refusal.test.ts`）：覆盖 `round-begin`、`round-finish` 全部路径、自动 discard 与 `--in-place` 保护、`resync` 重试上限、`ci-log` 的 `no_failed_job`、一个 run 降级为 `unavailable` 而另一个成功、结构性拒绝仍向上抛出、在真实生产者 `fetchCiLog` 处断言 404/空日志/超时 job 的 `unavailableJobs`、`reply` 提交重试、按 `transient` 门控的 resolve 重试（永久 `request_failed` 与 `graphql_error` 只调用一次）、`reply_failed` 保留 push 成果及其 `--skip-push` 下的 `pushed: false` 形态，以及 coded refusal 映射；直取 job-id 上限双向覆盖（100 个照常转发，101 个回落到 run 列表）。复合命令截止时间的三个消费点各自在真实生产者处钉桩，而不是透过复合命令的 mock：`snapshot.reply-check-deadline.test.ts`（截止时间已过的回复检查一次都不问，另有宽裕截止时间的对照臂会问）、`ci-log.test.ts`（run 列表的 `timeoutMs` 就是继承来的截止时间，另有自身预算的对照臂）、`reply.deadline.test.ts`（截止时间确实到达交给 `fetchPrData` 的回复检查，未传时该字段缺省）。`round.test.ts` 钉住两处重试准入——仍有剩余但不足一趟、以及退避把所需的那一趟花掉——并钉住未跑第二趟时 `postRetried` 缺省、合并计数取第一趟的 `skipped` 与 `ignoredChecks`。它还在四条路径上双向钉住判定顺序：截止时间之后才答 `synced: false` 的 sync——或在截止时间之内因 `sync` 自身 180 秒子模块预算耗尽而带 `timedOut: true` 的 sync——在 `round-begin`（且不触发自动 `--discard` 升级）、其 resync 重试、`round-finish` 的 push 路径与 `--discard` 路径（且不落空去跑 `reply`）上都答 `budget`；而未带 `timedOut` 且在截止时间之内的 `synced: false`，仍分别是 `blocked`、`sync_blocked` 与 `stop`。另钉住 `alreadyOnRemote` 兜底（仅当 `sync.alreadyOnRemote` 为真时 `round-finish` 采纳并继续 `reply`，`sync` 快进到别人提交时仍答 `phase: "push"`）。`sync.test.ts` 钉住子模块抓取被截止时间截断时置 `timedOut: true`（不可达 commit 不置位），以及 `alreadyOnRemote` 双向（工作树 HEAD 本已在远端 vs 快进到别人的提交）。`push.test.ts` 用真实 bare remote hook 钉住两种被截止时间杀掉的形态：四秒 `pre-push` hook 在落地前被杀答 `action: "budget"` 且远端未动（低于 `PUSH_MIN_MS` 根本不启动；宽裕对照臂落地），四秒 `post-receive` hook 在远端已更新 ref **之后**被杀仍由有界 `ls-remote` 检查检出并记录为 `pushed: true` 及 `lastPush`。
2. CLI 集成测试（`packages/cli/src/commands/autofix-pr/chain.integration.test.ts`）：在真实临时 git 仓库与 bare remote 上跑通 `prepare` → `round-begin` → commit → `round-finish`，覆盖 worktree 模式（前轮残留自动 discard、CI 日志抓取、push、reply 与线程 resolve）以及 `--in-place` 模式（拒绝 `--discard`、保留本地 `unpushed` 提交、push、reply 与线程 resolve）；另有一例以工具发出的字面 `--no-post --no-resolve` 驱动真实命令模块，断言未发布任何评论且未 resolve 任何线程；再有一例只传 `--no-resolve`（此时 `reply` 会走到 resolve 阶段），断言评论已发布而线程仍未 resolve。
3. Core 工具与 Skill 测试（`packages/core/src/tools/autofix-pr.test.ts`、`packages/core/src/tools/autofix-pr.round-helpers.test.ts`、`packages/core/src/tools/autofix-pr-watch-check.test.ts`、`packages/core/src/skills/bundled/autofix-pr/SKILL.test.ts`、`packages/core/src/config/autofix-pr-tool-activation.test.ts`）：验证 `round-begin`/`round-finish` 的 `WATCH_COMMANDS`/`HOOK_COMMANDS`/`misplacedPlan`、`roundBeginSkip` 只读短路与 `preparedHere: false` 仍询问、超前时钟的 fix marker 不被当作进行中修复（skew 容差内仍算进行中）、截断/非 JSON/属于别的 PR/符号链接/目录状态文件落回 `ask` 而不存在仍静默跳过、`watch:initial` 一次性消费按独立固定清单遍历全部十个撤销命令（并断言集合相等，删任一成员必红），以及 `SKILL.md` frontmatter、`round-finish` 全部 phase 与 `sync_blocked`、把历史重写挡在 push 的 “nothing to push” 之外的 `sync.dropped` 路由、`already_resolved` 例外、预检的审批模式分档与静默拒绝形态、`autoDiscarded` 报告、hooks clone 四个 helper 与全部安全契约；共用的 watch-state 扫描器在同一组植入形状上对两个读取方分别钉桩（预检落回完整检查、inspection 拒绝、缺失仍是缺失），`reply.resolve-transient.test.ts` 在真实生产者处断言两次都 502 的 resolve 失败带 `transient: true`。skip 路径两半都钉：载荷恰为 `{action, reason, pr}`、植入的 `ended.reason` 绝不出现在其中，且它消费 `watch:initial`（把 watch 恢复活跃后经匹配读回），子进程失败的 helper 同样消费——因为消费在启动之前。task 比较的两个方向都钉（`watch.task` 为 `aaaaaaaaaaaa` 时 `probe('aaaaaaaaaaaa')` 仍为 null，`'bbbbbbbbbbbb'` 答 `task_replaced`），并含完全没有 `watch` 的状态——CLI 的 `assertWatching` 对它同样拒绝——以及 12 位纯数字 task：CLI 的正则因强制转换而接受它，但 `assertWatching` 拿本轮的字符串 task 与之比较时仍拒绝。状态有效性镜像由五十六种 CLI 侧 `stateDefect` 会拒绝的形状组成的语料钉住——包括专门挑出、只能由对应合取项（`commandSafe(remote)`、`commandSafe(baseRefName)`、`stateBranchName(headRefName)`、`STATE_OWNER_RE`、`STATE_REPO_RE`、`watch.resolve`、整数界、`pendingPosts`、`failingChecks`）自身拒绝而不会被更早守卫遮蔽的输入——逐例断言预检落回完整检查**且** `inspectConfirmedWatch` 报该状态无效。复合命令的 shell 规则折叠放在 `autofix-pr.shell-rules.test.ts`，透过真实 `PermissionManager` 钉住：拒绝 `Bash(qwen autofix-pr push *)` 会拒绝 `round-finish` 并点名内层命令、同时让 `round-finish --skip-push` 停在普通的 `ask`；对 `Bash(qwen autofix-pr sync 12 --discard)` 的 deny 或 ask 即使未设 `discard: true` 也会命中 `round-begin`，而对普通 `sync 12` 的 deny 也会命中 `round-begin --discard`；对 `Bash(qwen autofix-pr sync *)` 的 deny 让只回复的 `round-finish --skip-push` 停在 `ask`，而拒绝 `round-finish --skip-push --discard` 与 push 路径；拒绝 `snapshot` 会拒绝 `round-begin`，对 `push` 的 ask 规则会让 `round-finish` 询问，而点名复合命令自身的规则照旧生效。`SKILL.test.ts` 逐字钉住流程清单条目 `autofix_pr(command:schedule,watch:initial)`。复合命令的工具层套件放在 `autofix-pr.round-helpers.test.ts`、transient 标记放在 `reply.resolve-transient.test.ts`、shell 规则折叠放在 `autofix-pr.shell-rules.test.ts`，三个 sibling 复用既有夹具，使 `autofix-pr.test.ts` 留在测试体积上限之内（2,481 行），而 `reply.test.ts` 完全不再新增——它本身已有 2,565 行、超过 2,500 行硬上限，该闸对超过 +30 净增一律阻断。
4. Web Shell 回归测试（`WebShellSidebar.bind-pr.test.tsx`、`SessionDetailsTooltip.test.tsx`、`AutofixPrActionButton.test.tsx`）。
5. 全仓 `npm run build`、`npm run typecheck`、受影响文件 ESLint / Prettier 与文件体积棘轮检查。
