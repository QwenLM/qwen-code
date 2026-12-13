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
   - 收集所有 `ci_failed` 中 `runId !== null && !startupFailure && !exhausted` 的去重 `runId`（当同一 run 下所有失败检查都携带 `jobId` 时同时收集 `directJobIds`）。
   - 调用从 `ci-log.ts` 抽出的异步 `fetchCiLog(pr, runId, lines, task, directJobIds, deadlineMs)`（复用切片 2 的 `--job-ids` 直取与并发 4 下载、多 run 共享 8 分钟总预算，并显式返回 `unavailableJobs`；原 `runCiLog` stdout 保持 `{ path, jobs }` 不变）。
   - 写入 `ciLogs[String(runId)]`：
     - 成功：`{ status: 'ok', path, jobs, unavailableJobs? }`；
     - `no_failed_job` 拒绝：`{ status: 'rerun', reason }`（不中断本轮其余事件）；
     - 结构性拒绝（`task_replaced`、`watched_elsewhere`、`pr_closed`、`failed` 等）仍 fail-closed 向上抛出。
5. **紧凑事件摘要**：
   - 最多内联 100 条事件摘要（`MAX_SUMMARY_EVENTS`），规范化空白并按 Unicode 码点截断正文前 200 字符（不截碎 UTF-16 代理对），完整正文继续保留在 `snapshotPath` 供 fix agent 读取。
   - 摘要包含写 `brief.md` 和 `--in-place` 询问框所需的全部字段，主会话在绝大多数场景下无需再分页 `read_file(snapshot.json)`。

### 3.2 `qwen autofix-pr round-finish <pr> <plan> [--task <id>] [--snapshot-round <roundId>] [--skip-push] [--discard] [--no-post] [--no-resolve]`

在 `packages/cli/src/commands/autofix-pr/round.ts` 实现：

1. **参数校验**：工具层复用 `isPlanPath` 与 `misplacedPlan()`（与 `reply` 同等严格）；`--discard` 仅允许搭配 `--skip-push`，且对 `--in-place` 永远拒绝。
2. **`sync` + `push`（当 `!skipPush` 时）**：
   - 运行 `runSync(pr, false, task)`。若抛出 `worktree_dirty`，`refusal.ts` 对 `round-finish` 映射为 `next: 'needs_human'`（与 `push` 一致）。若 `!sync.synced`、`sync.action` 存在或 `sync.dropped` 存在，立刻返回 `phase: 'sync'`，绝不 push 也不 reply。
   - 运行 `runPush(pr, task, snapshotRound)`。若 `!push.pushed`（`action: 'resync'`、`action: 'stop'` 或 `nothing to push`），立刻返回 `phase: 'push'` 且不执行 `reply`，防止评论对未推送提交误写 `"Fixed in"`。
3. **可选清理（当 `skipPush && discard` 时）**：
   - 运行 `runSync(pr, true, task)`（`--in-place` 直接拒绝）。若 `!synced`，立刻返回 `phase: 'discard'`、`action: 'stop'`。
4. **`reply` 与内置瞬态自动重试**：
   - 运行 `runReply({ pr, planPath, post: !noPost, resolve: !noResolve, task })`。
   - 若发生可重试的提交/锁异常（非 `AutofixPrRefusal` 的 `failed` 或 `busy`），短退避（默认 1500 ms，测试可用 `AUTOFIX_PR_RETRY_DELAY_MS` 覆盖）后自动重试 1 次。
   - **绝不丢失已成功的 `push` 成果**：若前面已经 `pushed: true` 但 `reply` 最终失败（如 `plan_invalid` 或二次网络失败），返回 exit 0 JSON，携带 `phase: 'reply_failed'`、`pushed: true`、`sha`、`pushes`、`maxPushes`、`reachedMaxPushes`、`replied: false` 与 `replyError: refusalOf('reply', err)`，让模型直接修正 plan 或重试 `reply` 而不会误判未推或重复 push；若 `skipPush: true`，则正常抛出由 `withRefusals` 输出标准 coded refusal。
   - 若 `reply` 成功但 `resolveSkipped` 含瞬态原因（`head_mismatch`、`recheck_failed`、`request_failed`），短退避（默认 2000 ms，测试可配置）后使用同一 plan 自动重试 1 次 `runReply`，对 `resolvedThreads` 做去重并集、累加计数，并在重试意外抛错时保留首次 `reply` 的成功结果不丢失。

### 3.3 Core 工具层（`autofix-pr.ts` 与 `autofix-pr-grants.ts`）

1. **权限门控对等**：`'round-begin'` 与 `'round-finish'` 加入 `AUTOFIX_PR_COMMANDS`、`WATCH_COMMANDS`、`HOOK_COMMANDS` 与 `SKILL.md` 的 `allowedTools`（`watch:confirmed`）。
2. **`round-begin` 进程内只读预检短路**：
   - 在 `getDefaultPermission` 中，当调用 `round-begin`（且未被 shell deny/ask 规则拦截、非 `PLAN`/`YOLO` 模式）时，先通过 `autofix-pr-watch-check.ts` 中的进程内 `probeRoundBeginSkip`（0 次 CLI 子进程冷启动）检查本地状态与后台修复 marker。
   - 若 watch 不存在（`not_prepared`）、已结束（`watch_stopped`）、归属其他会话（`watched_elsewhere`）、与传入 `--task` 不匹配（`task_replaced`）或存在新鲜后台修复 marker（`fix_in_flight`），记录只读 `roundBeginSkip` 并返回 `'allow'`；`execute()` 直接返回该只读 JSON，**绝不启动任何子进程**。
   - 若 watch 活跃且归属本会话，继续走切片 2 的进程内 `stillPrepared`（`inspectConfirmedWatch` + 缓存 `hooksMayRunPrCode`）：daemon 重启恢复（`preparedHere: false`）、git 目录不可信或存在 PR git hooks 均不短路，照常按审批模式弹窗确认。
   - 正常 `round-begin` 执行完毕后，`annotateRoundBegin` 将 `preparedHere` 与 `unattended` 注入返回 JSON，彻底省去首轮与定时轮开头的单独 `status` 往返。
3. **一次性 `watch:initial` 消除 Start/Resume 重复 `schedule` 确认**：
   - `autofix-pr-grants.ts` 维护独立的内存集合 `initialSchedules`（按 `(sessionId, pr)` 索引，不改动 `ConfirmedWatch` 数据结构）。
   - `recordPrepared` 仅在 `authorCanPush === true` 且满足以下条件时授予 `initialSchedule`：非 `inPlace`，或 `inPlace` 且本次 `prepare` 显式携带 `watch: true` 或 `prepare.ts` 报告 `inPlaceWatch: true`（resume 场景）。one-shot `--in-place` 与 `authorCanPush: false` 永不授予。
   - 在执行 `schedule` 或**任意轮次 helper**（`round-begin`、`round-finish`、`snapshot`、`ci-log`、`sync`、`push`、`reply`、`rerun`、`fix-end`）之前立即调用 `consumeInitialSchedule(sessionId, pr)` 永久吊销；`cleanup`、会话重置与 watch 替换也会清除。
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
- **风险：`round-finish` 推送成功后 `reply` 失败导致模型丢失已推送 SHA 或重复推送。**
  - _缓解_：在已发生 `push` 成功的前提下若 `reply` 失败，`round-finish` 以 exit 0 返回结构化 JSON（`phase: 'reply_failed'`、`pushed: true`、`sha`、`replyError`），确保不可逆推送成果不丢失，调用方只需修正 plan 或重试 `reply`。
- **风险：`--in-place` 模式下误触发自动 `--discard` 丢弃用户本地改动。**
  - _缓解_：`round.ts` 与 `sync.ts` 双重拒绝 `inPlace: true` 的 `--discard`，`round-begin` 在 `inPlace: true` 时绝不自动 discard 且完整保留干净的 `unpushed` 提交。

## 7. 验证计划

1. CLI 单元测试（`packages/cli/src/commands/autofix-pr/round.test.ts`、`refusal.test.ts`）：覆盖 `round-begin`、`round-finish` 全部路径、自动 discard 与 `--in-place` 保护、`resync` 重试上限、`ci-log` 的 `no_failed_job` 与 `unavailableJobs`、`reply` 瞬态提交/resolve 重试、`reply_failed` 保留 push 成果及 coded refusal 映射。
2. CLI 集成测试（`packages/cli/src/commands/autofix-pr/chain.integration.test.ts`）：在真实临时 git 仓库与 bare remote 上跑通 `prepare` → `round-begin` → commit → `round-finish`，覆盖 worktree 模式（前轮残留自动 discard、CI 日志抓取、push、reply 与线程 resolve）以及 `--in-place` 模式（拒绝 `--discard`、保留本地 `unpushed` 提交、push、reply 与线程 resolve）。
3. Core 工具与 Skill 测试（`packages/core/src/tools/autofix-pr.test.ts`、`packages/core/src/skills/bundled/autofix-pr/SKILL.test.ts`、`packages/core/src/config/autofix-pr-tool-activation.test.ts`）：验证 `round-begin`/`round-finish` 的 `WATCH_COMMANDS`/`HOOK_COMMANDS`/`misplacedPlan`、`roundBeginSkip` 只读短路与 `preparedHere: false` 仍询问、`watch:initial` 一次性消费与轮次吊销，以及 `SKILL.md` frontmatter 与全部安全契约。
4. Web Shell 回归测试（`WebShellSidebar.bind-pr.test.tsx`、`SessionDetailsTooltip.test.tsx`、`AutofixPrActionButton.test.tsx`）。
5. 全仓 `npm run build`、`npm run typecheck`、受影响文件 ESLint / Prettier 与文件体积棘轮检查。
