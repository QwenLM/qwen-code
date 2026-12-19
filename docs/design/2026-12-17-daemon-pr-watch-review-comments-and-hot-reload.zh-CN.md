# Daemon PR Watch：评审/评论转换事件、Autofix 互斥与配置热生效

[English](2026-12-17-daemon-pr-watch-review-comments-and-hot-reload.md) | [简体中文](2026-12-17-daemon-pr-watch-review-comments-and-hot-reload.zh-CN.md)

## 状态

已在本地分支 `feat/daemon-pr-watch-review-comments-s3` 实现（建立在 #16656 / #17214 落地的 `serve.sessionPrWatch` 底座之上）。

## 问题与范围

`serve.sessionPrWatch` 已具备绑定 PR 观测、幂等去重、休眠会话唤醒与操作者模板渲染能力，但存在三处实际缺口：

1. **缺少评审与评论转换事件**：`PR_TRANSITION_TYPES` 仅覆盖 CI、合并冲突、head/状态变更与移出合并队列，未覆盖 `review_changes_requested`、`unresolved_review_threads` 与 `new_comment`。
2. **与活跃 `/autofix-pr` 看守双投**：当同一 PR 同时启用了 `serve.sessionPrWatch` 与活跃 `/autofix-pr` 看守时，修复导向事件会向 `fix` / `untyped` 会话重复投递。
3. **修改配置必须重启 daemon**：`run-qwen-serve.ts` 仅在启动期读一次 `serve.sessionPrWatch`，调整订阅事件或提示词模板必须重启 daemon，中断全部在跑会话。

不在本切片范围：Web Shell 中编辑 `serve.sessionPrWatch` 的界面（由切片 S2 / S4 承担），以及拉取 GitHub 原始评论正文（daemon PR watch 保持纯元数据，防提示词注入并控制 GraphQL 负载）。

## 设计决策

### 1. 评审与评论边沿转换（`pr-watch-review-transitions.ts`）

在 `PR_TRANSITION_TYPES` 与 settings schema 中新增 3 类边沿事件：

- `review_changes_requested`：仅在已建基线后 `reviewDecision` 切入 `changes_requested` 时触发（按 `headSha` 去重）。
- `unresolved_review_threads`：仅在已有合法 `commentsObservedAt` 基线且本轮评论/线程观测成功、两轮样本都未被窗口截断（线程窗口饱和时计数只是下界，跳过精确比较）、并且 `unresolvedReviewThreads` 相对前值严格净增时触发（去重键含 `headSha`、新计数与可选 `latestComment.id`）。
- `new_comment`：仅在已有合法 `commentsObservedAt` 基线后出现更新的人类评论、时间戳未回退（防止删除最新评论露出旧评论）、通过 `isNoisePrWatchComment`（过滤显式 `[bot]` 与已知非操作性 CI/生命周期/视觉/评审机器人账号，含 `qwen-code-review-bot` 与 `qwen-code-dev-bot`），且不属于自身评论（对照该 host 在 `gh` `hosts.yml` 中配置的 `user` 登录名以及通过活跃性证明的本地 `/autofix-pr` 状态中的 `viewer` / `postedCommentIds`；仅用 `GH_TOKEN` 且无 `hosts.yml` 或本地 autofix 状态时无法零 API 获取 viewer 身份）时触发。评论查询返回的有界近期页会从新到旧扫描，同一次轮询窗口内后到的机器人/自身评论不会让基线永久越过人类评论。当候选池超过 50 条分页并裁掉更早候选时，会标记 `recentCommentsTruncated` 并保留上一轮 `latestComment` 基线（尚无基线时则采用本轮观测到的最新评论作为冷启动基线）直到非截断样本出现，使被挤出窗口的人类评论在窗口恢复后仍能匹配（代价是饱和期间延迟基线推进）。只有通过与 autofix 互斥相同的活跃看守证明（未结束、带 `watch.task`、gate 游标未停止、且运行时存储中存在匹配的已启用 cron 任务）的状态文件才贡献 `viewer` / `postedCommentIds`，因此 PR 分支 worktree 中提交的文件无法操控自身评论过滤。

`PrWatchPendingEntry` 向后兼容新增可选元数据（`sender`、`commentId`、`commentCreatedAt`），经 `sanitizeBoundedText` 清洗。原始评论正文绝不拉取、绝不落盘、绝不注入可信指令块；`buildDrainPrompt` 将 `entry.sender` 传入 `%sender%` 并将清洗后的元数据写入不可信事件数据段。全量 PR 视图与 fingerprint comment-only 快路径复用同一检测器。在中心驱动模式下，待投递的 `review_changes_requested`、`unresolved_review_threads` 与 `new_comment` 均映射为 `review_change`（同 tick 跳过重复的游标提交），确保冷启动与 `0 -> N` 线程增长不会静默丢失。

### 2. 与活跃 `/autofix-pr` 看守互斥（`pr-watch-autofix-mutex.ts`）

`PrWatchDrainDeps` 接收 `isAutofixWatchActive`，由 `pr-watch-deps.ts` 接入纯本地文件检查器（零 git 子进程、零网络调用、仅查 trusted workspace、读错 fail-open）。检查器同时覆盖每个 trusted workspace 根目录及其 linked session worktree（来自 `bridge.listWorkspaceSessions` 与运行时生效的 `worktree.root`，默认 `<workspace>/.qwen/worktrees/*`，因此自定义与嵌套根目录下的休眠会话也能发现），且要求存在匹配的已启用 cron 定时任务（任务被删除或禁用时 fail-open）。当目标开放 PR 存在活跃 `/autofix-pr` 看守时：

- 对修复/反馈类事件（`ci_failure`、`merge_conflict`、`head_change`、`merge_queue_removed`、`review_changes_requested`、`unresolved_review_threads`、`new_comment`），抑制 `fix` 与 `untyped` 角色组投递并写入 `delivered` 防止死循环重试；在无模板的通用模式下，被抑制的 `fix`/`untyped` 候选会继续顺延，让排在其后的 `review`/`verify` 绑定照常接收。
- 在非 strict 的 `serve.autofixPr.centralDriver` 模式下，当活跃本地 `/autofix-pr` 看守拥有该开放 PR 且选中的接收方为修复角色（`fix` 或 untyped）时，同样抑制中心驱动的修复/反馈投递与游标触发，同时保留 `merged`/`closed` 生命周期处理与 strict 看守后置审计。活跃看守检查器与自身评论解析器共享按 workspace generation 键控、按 tick 清理的短期查询缓存，并把 workspace 作用域的 cron 读取提升到逐根目录循环之外。
- 独立的 `review` / `verify` 角色绑定会话不受影响，照常接收；在中心驱动模式下它们作为选中接收方时同样保留。
- 终态生命周期事件（`state_change`）与信息性检查事件（`checks_passed`、`checks_awaiting_approval`、`no_checks`）永不被抑制。

### 3. 基于 stat 缓存的配置热生效（`pr-watch-config-reload.ts`）

启动期保持既有 fail-fast 契约（非法配置抛 `InvalidSessionPrWatchConfigError` 拒绝启动）。运行期由 `createSessionPrWatchConfigReloader` 监视 operator 作用域文件（`system-defaults`、用户 `~/.qwen/settings.json`、`system`，绝不读 workspace 配置），使用 `ino:mtimeMs:ctimeMs:size` 签名缓存：

- 文件未变更时跳过磁盘读取。
- 变更时复用与启动期相同的 `mergeSessionPrWatchSetting`（按 `system-defaults < user < system` 保留前置键并合并跨作用域 `actions` 映射）与 home `.env` 回退解析（`getHomeEnvFallbackVarsFastPath`）；`resolvePrWatchDeps` 按签名变化重建 watch/drain deps、将 `wakeDormant` 同步到保留的 `AutofixCentralDriver` 实例，并在 `pr-watch-ui/` ↔ `pr-watch/` 切换时释放旧目录所有权。
- 遇到 JSON 损坏、非对象/非数组类型错误、环境变量解析失败或 `InvalidSessionPrWatchConfigError` 时，记 warning 日志并**保留上一次有效配置**，待文件恢复合法后下一 tick 自动生效。`serve.sessionPrWatch` 及其子项 `requiresRestart` 设为 `false`。

## 验收标准

- 首次观测与缺少 `commentsObservedAt` 基线时静默；后续 `review_changes_requested`、未截断样本上严格净增的 `unresolved_review_threads` 与人类 `new_comment` 在全量视图与 comment-only 快路径均稳定触发一次且去重（含中心驱动冷启动与 `0 -> N` 投递）。
- 机器人/生命周期账号（含 `qwen-code-review-bot` 与 `qwen-code-dev-bot`）、自身评论/自发评论 ID 与时间戳回退被过滤；同窗口后到的机器人/自身评论不会吞掉更早的人类评论；候选池超过 50 条的饱和近期评论页会标记 `recentCommentsTruncated` 并保留上一轮 `latestComment` 基线（尚无基线时采用本轮观测到的最新评论），使被挤出窗口的人类评论在窗口恢复后仍可被检出，同时首次饱和观测保持静默；未通过活跃 cron 证明的状态文件（例如 PR 分支 worktree 中提交的文件）不贡献 `viewer` / `postedCommentIds`；评论正文绝不落盘或注入。
- 活跃 `/autofix-pr` 看守（位于工作区根目录、linked worktree 或配置的 `worktree.root` 下，且具活跃已启用 cron 任务）抑制 `fix`/`untyped` 与非 strict 中心驱动修复角色投递，保留 `review`/`verify` 角色（含通用模式顺延与中心驱动 review/verify 接收方）与 `state_change`；已停止看守、缺失/禁用 cron 任务或读错时 fail-open。
- 运行期修改 `~/.qwen/settings.json` 在下一 tick 生效无需重启（与启动期多作用域合并、home `.env` 解析一致，并同步更新保留中心驱动的 `wakeDormant`）；非法编辑告警并保留旧有效配置；删除文件回退为空默认。
