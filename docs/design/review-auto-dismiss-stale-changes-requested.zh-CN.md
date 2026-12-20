# 自动 Dismiss 已被取代的 `/review` `CHANGES_REQUESTED` 评审

[English](review-auto-dismiss-stale-changes-requested.md) | [简体中文](review-auto-dismiss-stale-changes-requested.zh-CN.md)

## 问题与目标

当 CI 或 CLI 的 `/review` 在 PR 上确认存在 Critical 发现时，`qwen review submit` 会提交一条 GitHub `REQUEST_CHANGES` 评审（GitHub 记录为 `CHANGES_REQUESTED`）。在评审机器人账号具备写权限的仓库（如 `QwenLM/qwen-code` 上的 `qwen-code-review-bot`）中，GitHub 会将该评审计入 `latestOpinionatedReviews` 和 `reviewDecision`，从而阻断合入。

当作者修复阻塞项并推送新提交后，后续 `/review` 轮次常常已确认 Critical 发现清零（`c === 0`），却仍无法发出 `APPROVE`，原因通常是非阻断的降级或封顶：

- Presubmit CI 降级（`CI still running` 或 `CI failing`）；
- 纯深度类未审维度披露（例如 runner 缺少硬件隔离沙箱导致 `build-and-test` 未执行）；
- 仅剩非阻断的 Suggestion（`s >= 1`）。

在这些情况下，`compose-review` 会输出 `COMMENT`。由于 GitHub 的 `dismiss_stale_reviews_on_push` 只会作废陈旧的 `APPROVED`（从不作废 `CHANGES_REQUESTED`），且 `latestOpinionatedReviews` 会忽略 `COMMENTED`，机器人早先留下的 `CHANGES_REQUESTED` 就会一直悬在 PR 上，即使 `submit` 已经把所有已修复的 Critical 线程自动 resolve，仍需要人工去点击 Dismiss。

**目标：** 在 `qwen review submit` 成功提交一条干净、完整覆盖的 GitHub `COMMENT` 复审后，自动 dismiss 当前账号自己此前发出的、已被取代的 `/review` `CHANGES_REQUESTED` 评审；同时严格不碰人类评审、同账号其他工作流（如 `/triage`）的评审，以及覆盖未证实或仍有未解决 Critical 线程的 PR。

## 设计决策

### 1. 严格限定来源范围（仅 `/review` 自身评审）

只有同时满足「作者为当前认证账号（`currentUser()`，忽略大小写匹配）」且「具备可验证的 `/review` 来源标记」的历史 `CHANGES_REQUESTED` 评审才会进入清理候选：

1. 正文尾部带有合法的 `<!-- qwen-review-ledger {...} -->` 标记（`parseLedger` 解析通过，且最后一个 ledger 标记紧贴去除尾部空白后的正文末尾——同时覆盖 attribution 开启与关闭模式，且拒绝正文中间或代码围栏里的引用）；或
2. 正文尾部带有规范的 `/review` 归属页脚，经 `stripReviewFooter(body) !== body` 命中（覆盖 ledger 上线前的历史 `/review` 评审，并复用 `review-footer.ts` 的 CommonMark 代码块屏蔽逻辑，拒绝普通正文提及与围栏/缩进代码引用）。

其他账号的评审（人类评审）以及同账号无 `/review` 标记的其他工作流评审（如 `/triage`）永远不会被 dismiss。

### 2. 严格 fail-closed 准入门禁

自动 dismiss 仅在 `qwen review submit` 完成 Create Review 提交和线程 resolve 循环之后执行，且必须同时满足以下全部条件：

| 条件                       | 要求                                                                     | 原因                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 目标平台                   | GitHub（`!aoneWrite`）                                                   | Aone Code 没有原生 `REQUEST_CHANGES` 评审状态                                                                                                                                                                                                                                                                                                                                                                         |
| 发布模式                   | 完整发布（`!commentOnly`、`!dryRun`）                                    | `--comment-only`（fork 隔离通道）不修改评审或线程状态；`--dry-run` 不执行任何写入                                                                                                                                                                                                                                                                                                                                     |
| 本轮发布事件               | `event === 'COMMENT'`                                                    | `REQUEST_CHANGES` 本轮仍在阻断；`APPROVE` 在 GitHub 上已自动覆盖同账号先前的 `CHANGES_REQUESTED`                                                                                                                                                                                                                                                                                                                      |
| 封顶前基础判定             | `baseEvent !== 'REQUEST_CHANGES'`                                        | 防止当 Critical 因未验证（`criticals-unverified`、`findings-unverified-at-compose`）或 presubmit `downgradeRequestChanges` 被软化为 `COMMENT` 时误清阻断                                                                                                                                                                                                                                                              |
| 覆盖与复核证明             | `!anchorFailsClosed(cappedBy, scopeUnproven, dimensionGapsAreDepthOnly)` | 直接复用 `compose-review` 的唯一权威覆盖谓词：凡存在 `cannot-tell-existing-critical`、`chunk-nobody-read`、`uncoverable-chunk`、`context-unavailable`、`unlicensed-deferral`、`scopeUnproven` 或任意非深度类维度缺口（如漏审某 diff 维度）一律拒绝；允许纯深度缺口（如 `build-and-test`、预算/轮次深度披露）、CI pending/failing 降级及非阻断 Suggestion                                                              |
| 本账号未解决 Critical 线程 | 当前账号不存在未解决的 Critical 线程                                     | 仅当确实存在至少 1 条待清理的 `/review` `CHANGES_REQUESTED` 时才延迟检查；复用提交前已拉取的 `fetchReviewThreads` 并扣除本轮 `resolveReviewThread` 实际成功的线程（此前未拉取时实时拉取一次）。同时识别 attribution 开启（`**[Critical]**`）与关闭（`<!-- qwen-review critical -->`）两种根评论标记。若有 Critical 线程未解决或本轮 resolve 失败，则 fail-closed 跳过 dismiss。未解决的 Suggestion 线程不阻断 dismiss |

### 3. 并发保护与多条历史评审清理

- **并发评审保护**：若候选 `CHANGES_REQUESTED` 满足 `review.id >= postedReviewId`（与本轮 Create Review 同时或更晚提交），或本轮与候选评审均携带 ledger 且 `candidateLedger.round >= currentRound`（本轮 `pr-context` 未能观测并复核的同轮或更新轮次），一律跳过，绝不误伤并发产生的新阻断。
- **逐条清理全部匹配旧评审**：多轮迭代的 PR 可能在同一机器人账号下累积多条旧提交上的 `CHANGES_REQUESTED`。对所有匹配的 `/review` `CHANGES_REQUESTED` 评审（按 `id` 去重）逐条调用 `PUT /repos/{owner}/{repo}/pulls/{pr}/reviews/{review_id}/dismissals`，并附上可审计的说明（含取代轮次与提交短 SHA，例如 `Superseded by round <N> /review at <shortSha>: 0 blocking Critical findings remain.`）。
- **Best-effort 隔离**：与 `carriedReplies` / `fixedResolves` 一致，列表读取与 dismiss 调用在 Create Review 成功落地后以 best-effort 方式执行；失败时仅向 stderr 输出 `WARNING:` 并累加 `staleReviewDismissalFailures`，绝不导致已发布的评审失败。

### 4. 输出契约

`qwen review submit` 在 `posted: true` 的 stdout JSON 中新增两个可选数值字段，数值为 0 时省略（与 `threadsResolved` / `threadActionFailures` 风格一致）：

- `staleReviewsDismissed`：本轮成功 dismiss 的陈旧 `/review` `CHANGES_REQUESTED` 评审数量。
- `staleReviewDismissalFailures`：本轮读取评审/线程或执行 dismiss 时发生的失败次数。

## 改动范围与下游消费者

- **新增模块**：`packages/cli/src/commands/review/lib/stale-review-dismissal.ts`（准入谓词、来源匹配、候选筛选、未解决 Critical 线程守卫、dismiss 说明格式化与 `gh` 读写封装）。
- **接线修改**：`packages/cli/src/commands/review/submit.ts`（透传 `composeReview` 的 `baseEvent`、`scopeUnproven`、`dimensionGapsAreDepthOnly`，记录本轮实际 resolve 成功的线程 ID，在提交后执行自动 dismiss 并输出可选计数）。
- **文档更新**：`packages/core/src/skills/bundled/review/references/posting.md`（补充自动 dismiss 行为与新增输出字段说明）。
- **下游兼容性**：
  - `.github/scripts/approval-gate.mjs` 已将 `qwen-code-review-bot` 排除在人类审批计数之外，并独立检查未解决 Critical 线程与 ledger 中的 body-Critical；在 `C = 0` 复审后 dismiss 机器人旧 `CHANGES_REQUESTED` 不会削弱人类审批门禁。
  - `packages/cli/src/commands/review/cleanup.ts` 按 `submitted_at` 审计评审窗口；dismiss 历史评审不会修改 `submitted_at`，不会产生误报。
  - `.github/scripts/triage-publish.mjs` 检查 `own.some(r => r.state === 'CHANGES_REQUESTED')`；清尽全部过期的 `/review` 评审可避免残留干扰，同时完整保留 `/triage` 自己发出的 `CHANGES_REQUESTED`。

## 验收标准

1. 一轮干净且覆盖完整的 GitHub `COMMENT` 提交（含 CI 降级、仅剩 Suggestion、以及 `build-and-test` 等纯深度缺口场景），在本账号无未解决 Critical 线程时，自动 dismiss 该 PR 上本账号所有更早的 `/review` `CHANGES_REQUESTED` 评审。
2. 同账号的非 `/review` 评审（如 `/triage`）及其他账号的评审（人类评审）绝不被 dismiss。
3. 遇到 `REQUEST_CHANGES`、`APPROVE`、`--comment-only`、`--dry-run`、Aone 目标、被软化的 `baseEvent === 'REQUEST_CHANGES'`、任意 `anchorFailsClosed === true`（`cannot-tell-existing-critical`、漏读 chunk、`context-unavailable`、非深度维度缺口、`scopeUnproven`）、并发更新评审（`id >= postedReviewId` 或 `round >= currentRound`），或仍存在未解决的本账号 Critical 线程（含本轮 `resolveReviewThread` 失败）时，均执行 0 次 dismiss。
4. 读取评审、核对线程或调用 dismiss 接口发生传输/API 异常时，不影响已提交的评审，返回 `posted: true` 并准确记录 `staleReviewDismissalFailures`。
