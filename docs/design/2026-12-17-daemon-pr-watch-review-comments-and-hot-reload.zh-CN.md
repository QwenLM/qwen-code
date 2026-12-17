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
- `unresolved_review_threads`：仅在已有合法 `commentsObservedAt` 基线且本轮评论/线程观测成功、并且 `unresolvedReviewThreads` 相对前值严格净增时触发（去重键含 `headSha`、新计数与可选 `latestComment.id`）。
- `new_comment`：仅在已有合法 `commentsObservedAt` 基线后出现新 `latestComment.id`、时间戳未回退（防止删除最新评论露出旧评论）且通过 `isNoisePrWatchComment`（过滤显式 `[bot]` 与已知非操作性 CI/生命周期/视觉机器人账号）时触发。

`PrWatchPendingEntry` 向后兼容新增可选元数据（`sender`、`commentId`、`commentCreatedAt`），经 `sanitizeBoundedText` 清洗。原始评论正文绝不拉取、绝不落盘、绝不注入可信指令块；`buildDrainPrompt` 将 `entry.sender` 传入 `%sender%` 并将清洗后的元数据写入不可信事件数据段。全量 PR 视图与 fingerprint comment-only 快路径复用同一检测器。

### 2. 与活跃 `/autofix-pr` 看守互斥（`pr-watch-autofix-mutex.ts`）

`PrWatchDrainDeps` 接收 `isAutofixWatchActive`，由 `pr-watch-deps.ts` 接入纯本地文件检查器（零 git 子进程、零网络调用、仅查 trusted workspace、读错 fail-open）。当目标 PR 存在活跃 `/autofix-pr` 看守时：

- 对修复/反馈类事件（`ci_failure`、`merge_conflict`、`head_change`、`merge_queue_removed`、`review_changes_requested`、`unresolved_review_threads`、`new_comment`），抑制 `fix` 与 `untyped` 角色组投递并写入 `delivered` 防止死循环重试。
- 独立的 `review` / `verify` 角色绑定会话不受影响，照常接收。
- 终态生命周期事件（`state_change`）与信息性检查事件（`checks_passed`、`checks_awaiting_approval`、`no_checks`）永不被抑制。

### 3. 基于 stat 缓存的配置热生效（`pr-watch-config-reload.ts`）

启动期保持既有 fail-fast 契约（非法配置抛 `InvalidSessionPrWatchConfigError` 拒绝启动）。运行期由 `createSessionPrWatchConfigReloader` 监视 operator 作用域文件（`system-defaults`、用户 `~/.qwen/settings.json`、`system`，绝不读 workspace 配置），使用 `ino:mtimeMs:ctimeMs:size` 签名缓存：

- 文件未变更时跳过磁盘读取。
- 变更时按 `system-defaults < user < system` 优先级按属性合并（并合并跨作用域的 `actions` 映射）；`resolvePrWatchDeps` 按签名变化重建 watch/drain deps，并在 `pr-watch-ui/` ↔ `pr-watch/` 切换时释放旧目录所有权。
- 遇到 JSON 损坏、非对象/非数组类型错误、环境变量解析失败或 `InvalidSessionPrWatchConfigError` 时，记 warning 日志并**保留上一次有效配置**，待文件恢复合法后下一 tick 自动生效。`serve.sessionPrWatch` 及其子项 `requiresRestart` 设为 `false`。

## 验收标准

- 首次观测与缺少 `commentsObservedAt` 基线时静默；后续 `review_changes_requested`、严格净增的 `unresolved_review_threads` 与人类 `new_comment` 在全量视图与 comment-only 快路径均稳定触发一次且去重。
- 机器人/生命周期账号与时间戳回退被过滤；评论正文绝不落盘或注入。
- 活跃 `/autofix-pr` 看守抑制 `fix`/`untyped` 修复投递，保留 `review`/`verify` 角色与 `state_change`；已停止看守或读错时 fail-open。
- 运行期修改 `~/.qwen/settings.json` 在下一 tick 生效无需重启；非法编辑告警并保留旧有效配置；删除文件回退为空默认；多作用域按属性与 `actions` 合并而不丢失前置键。
