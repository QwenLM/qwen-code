# Web Shell Watch and Fix 优化 —— 切片 2：受信任 Bot 原地编辑报告、`needsHuman` 去重与 Watch 策略配置

[English](2026-12-15-watch-and-fix-s2-reports-dedup-profile.md) | [简体中文](2026-12-15-watch-and-fix-s2-reports-dedup-profile.zh-CN.md)

**状态：** 已实现（分支 `feat/watch-and-fix-s2-reports-dedup-profile`）
**日期：** 2026-12-15

## 1. 问题背景

基于本机 4170 Daemon 长周期 `/autofix-pr` 实测，发现三类持续影响 Watch 有效性的核心痛点：

1. **原地编辑的机器人验证/评审报告无法唤醒 Watch：** `snapshot.ts` 将所有 `Bot` 的 `issue_comment` 直接返回 `'ignore'`，且 `isNew()` 仅按 GraphQL 节点 `id` 判重，不检查 `updatedAt` 或正文变化。`/verify-pr` 等自动化流程会先发运行中占位评论、随后原地编辑更新为 Findings/FAIL 报告，导致 Watch 永久漏接。
2. **`needsHuman` 重复堆积且解决后不自动清出：** `reply.ts` 仅按 `(sha, text)` 精确相等判重。线上真实状态文件（如 PR `#19862`、`#19848`）中，同一未解决线程（如 `PRRT_kwDOPB-92c7CqOVI`）跨多轮被重复写入 6 次，且在线程已 resolve、失败 check 转绿或已推送新 head 修复后仍残留不退。
3. **推送预算写死且缺少长会话策略与压缩信号：** 长 PR 会话常运行 20–40 轮，但 `MAX_PUSHES = 20` 静态写死不可配；同时缺少默认指令预设、首轮主动审计开关（`auditOnStart`）、已知外部 CI 噪声提示（如 `Check lint gate freshness`、`Host load gate`）以及上下文压缩阈值信号（导致用户频繁手工触发 `/compress`）。

## 2. 目标与严格边界

### 目标

- 识别受信任的结构化机器人 `issue_comment` 报告并支持原地编辑修订检测，同时继续过滤 coverage/CLA/巡检/生命周期类噪声与运行中占位评论，且严防不可信外部用户伪造标记提权。
- 以稳定归一化键对 `needsHuman` 去重（同键原地更新 `sha`/`at`/`text` 而不追加），并在关联线程 resolved、关联 check 转绿或已推送新 head 修复时自动清出过期项。
- 从操作员用户级 `settings.json`（`autofixPr` 块）与环境变量安全读取可选配置，将可配置 `maxPushes` 接入 `push`/`round`/`status`/`schedule`，并在 `round-begin` 中输出 `proactiveAuditDue`、`ciNoiseHints` 与 `autoCompressRecommended`。
- 将新增逻辑收敛在独立 `kebab-case.ts` 模块中，对既有大文件只做最小接线，满足仓库 TS 与测试文件体积棘轮约束。

### 非目标（归属 Slice 1/3/4）

- 不修改 `packages/cli/src/commands/autofix-pr/prepare.ts`。
- 不修改 `packages/core/src/tools/autofix-pr.ts` 与 `packages/core/src/skills/bundled/autofix-pr/SKILL.md`。
- 不修改 `packages/cli/src/serve/**` 与 `packages/web-shell/**`。
- 不在 `AutofixPrState` 中新增 `autonomous` 或 `workspaceMode` 字段。

## 3. 方案设计

### 3.1 受信任 Bot 报告与原地编辑检测（`bot-report-comments.ts`）

1. **GraphQL 查询与门控探针覆盖：**
   - 为 `CommentNode` 增加可选字段 `updatedAt?: string`。
   - 在 `PR_QUERY`、`PR_REPLY_QUERY`（配合旧版 GHES 回退 `PR_REPLY_QUERY_LEGACY`）的 `comments(last: 100).nodes` 与 `GATE_PROBE_QUERY` 的 `comments(last: 100).nodes`（含 `pageInfo { hasPreviousPage }`）中读取 `updatedAt`。
   - 将返回的所有评论按 `id:updatedAt` 排序摘要纳入 `buildProbeFingerprint()`，确保任意在页评论（不限最新评论，也不依赖 `pullRequest.updatedAt`）被原地编辑都能使 Stage 1 探针立即失效；评论分页截断时返回 `undefined`（fail closed），同时对缺省 `updatedAt` 的既有夹具保持指纹等价。
   - 将 `commentRevisions` 摘要纳入 `gateStateSig()`，确保本地记录新修订后立即重置空闲退避。
2. **分类规则与信任边界：**
   - 非机器人作者继续沿用既有 `classify()` 关联度判定：不可信外部 `User` 粘贴 `<!-- qwen-verify-pr -->` 仍为 `'untrusted'`，绝不提权。
   - 对 `Bot` 的 `issue_comment`，调用 `isActionableTrustedBotReportComment(body, trustedMarkers)`：
     - 默认受信任标记：`<!-- qwen-verify-pr`、`<!-- qwen-triage:verify`、`<!-- qwen-review`，外加经校验的用户配置 `autofixPr.trustedBotReportMarkers`（去空白、长度 `>= 4`、上限 32 条）。
     - 噪声/生命周期忽略标记优先级最高（在剔除代码块与行内反引号后匹配）：`<!-- td-patrol-ci-fail`、`<!-- qwen-triage lifecycle`、`<!-- qwen-review-ack`、`<!-- qwen-review-fixed-ruling`、`<!-- qwen-review-suggestion-summary`、`<!-- qwen-review-salvaged`、`<!-- qwen-review-deferred`、`<!-- qwen-review docs-only-medium`、`<!-- autofix-eval|rearm|base-updated|milestone`、`<!-- pr-force-push-reminder`。行首优先级刻意保守：受信任报告若在代码围栏外的行首引用忽略标记，会被按忽略处理，以极端情况下漏唤醒一次换取绝不产生误唤醒。
     - 过滤运行中占位符：头部连续 HTML 注释中含 `<!-- qwen-triage:verify-state=running -->` / `:running` 标记、可见正文为空、或仅含运行中占位文案且无实质 Findings/verdict；正文里引用到的 `verify-state=running` 不会误判已完成报告。
     - 头部含无需行动的终态结论（`passed:merge_ready`、`incomplete:skipped`、`incomplete:cancelled`）返回 `'ignore'`，避免绿灯或取消态误唤醒。
     - 普通机器人（codecov、CLA、dependabot、常规 workflow 摘要）不含受信任标记，保持 `'ignore'`。
3. **评论修订水位（`commentRevisions?: Record<string, string>`）：**
   - `computeCommentRevision(node)` 生成 `${node.updatedAt ?? ''}:${sha256(normalizeNewlines(node.body)).slice(0, 16)}`。
   - `isSameCommentRevision(recorded, current)` 在正文哈希一致且时间戳相等（或单侧因旧 GHES 缺省时间戳）时判等；当双侧均有时间戳且时间戳前进（例如重跑验证后产出相同失败正文）时判为新修订。
   - `AutofixPrState` 与 `AutofixPrGateCursor` 均增加可选字段 `commentRevisions?: Record<string, string>`，并通过 `pruneCommentRevisions()` 保留全部在页 ID 并有界截断离页历史。`AutofixPrHistory` 会在 cleanup/`prepare` 迁移与重新 prepare 时携带修订水位；已见过且处理过的报告在无水位时保持静默而不会重复处理。
   - 在 `buildGateSnapshot()` 与 `buildSnapshot()` 中，受识别的可操作报告评论只要修订水位变化，即使其 `id` 已在 `reportedCommentIds` / `handledCommentIds` 中仍会触发新事件；写入新水位后未再编辑则恢复静默，绝不死循环。
   - `buildSnapshot()` 默认使用内置标记常量（`buildGateSnapshot()` 同理），保证直接调用不受宿主用户配置影响；真实运行入口（`takeSnapshot`、门控 `runSnapshot`、`replyLocked`）各读取一次 watch profile 并显式传入配置标记。
   - 在 `reply.ts` 中，允许对 `offer.comments` 里的新修订评论重新记录处理，同时对 `handledCommentIds` 去重并同步推进 `state.commentRevisions`；水位以本轮快照记录的修订为准（`takeSnapshot` 会把每评论修订写入快照文件）。若机器人在 `reply` 拉取 PR 前又原地编辑了一次，仍记录本轮读到的旧修订，从而让下一次轮询在新编辑上唤醒。

### 3.2 `needsHuman` 稳定键去重与自动清出（`needs-human-dedup.ts`）

1. **稳定归一化键（`needsHumanKey(text)`）：**
   - 按优先级提取稳定锚点：
     - Review thread ID `PRRT_...` -> `thread:<id>`
     - Comment / review ID（`PRRC_...`、`IC_...`、`PRR_...`、`#discussion_r<n>`）-> `comment:<id>` / `review:<id>` / `discussion:<n>`
     - 显式 check attempt key（`<check>@<40-hex>@<attempt>`）-> `check-attempt:<normalizedCheck>@<attempt>`（保留同 head 上不同 attempt 的区分以兼容既有重跑集成契约）
     - 兜底归一化文本（规整空白、40 位 SHA 与大小写）。
2. **原地覆盖合并（`mergeNeedsHuman`）：**
   - 合并前先对既有的 `state.needsHuman` 自愈去重（立刻消解如 PR `#19862` 留下的历史重复条目）。
   - 若 `(sha, text)` 完全未变则保持原条目（保留原 `at` 时间戳且不追加重复 activity，保持既有幂等契约）。
   - 同键但 `sha` 或 `text` 变化时删除旧条目并把刷新后的条目追加到最新位置（而不是重复追加），总量受 `MAX_NEEDS_HUMAN` 约束，裁剪时淘汰最久未变动的旧条目。
3. **自动清出过期项（`pruneNeedsHuman`）：**
   - 在 `takeSnapshot()`（`snapshot.ts`）与 `replyLocked()`（`reply.ts`，含 `resolveReviewThread` 刚成功后）基于实时 `pr` 与 `state` 自动清出：
     - 关联 review thread 已 resolved（`thread.isResolved === true` 或本轮 `reply` 刚解决，覆盖 `PRRT_`、`PRRC_`、`#discussion_r<n>`）；当 `reviewThreads` 第 1 页被截断（`hasNextPage`）时，绑定到未见线程/评论的条目会被保留而非误判为已删除。
     - 关联 check 在 `pr.headRefOid` 已转绿且无失败/运行中 attempt（仅在已为 watch 已知 head 拉取实时 checks 且非滞后/截断/旧 head 时执行，并与 snapshot 的通过/失败/运行中三态对齐，使 `CANCELLED` 等中性完成结论不会被永久钉住）；`reply` 未拉取 checks 时保留 check 关联条目。无记录状态时，已处理过的报告保持静默而不会重复提出。
     - 合并冲突类条目在 `pr.mergeable === 'MERGEABLE'` 时清出。
     - 归属旧 head（`item.sha !== headSha` 且 `pushedShas.includes(headSha)`）且未绑定仍在打开的 thread 或仍在失败/运行中 check 的条目，随新 head 推送修复自动清出。

### 3.3 Watch 策略配置、推送预算、CI 噪声提示与自动压缩信号（`watch-profile.ts`）

1. **操作员作用域安全读取：**
   - 仅读取用户级 `settings.json`（`join(getGlobalQwenDirLite(env), 'settings.json')`），使用无阻塞且校验常规文件的 `readRegularFile(..., { followSymlinks: true })`（支持 dotfiles/stow 软链）与 `stripJsonComments` 解析，并允许 `QWEN_AUTOFIX_PR_*` 环境变量覆盖。
   - 绝不读取 PR 仓库工作树内的 `.qwen/settings.json`，防止外部 fork PR 注入 `defaultInstructions` 或 `trustedBotReportMarkers`。
   - 字段与边界校验：
     - `defaultInstructions`（`QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS`）：剔除控制/格式字符、压成单行并静默截断至 `<= MAX_INSTRUCTIONS_CHARS`（与 `schedule.ts` 显式指令文件路径超长抛错不同）。
     - `auditOnStart`（`QWEN_AUTOFIX_PR_AUDIT_ON_START`）：布尔值，默认 `false`。
     - `maxPushes`（`QWEN_AUTOFIX_PR_MAX_PUSHES`）：整数，合法区间 `[1, 100]`（`> 100` 钳位至 `100`，非法或 `<= 0` 回退至 `MAX_PUSHES = 20`）。
     - `autoCompressContextRatio`（`QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO`）：浮点阈值，合法区间 `[0.2, 0.95]`（`(0, 0.2)` 钳位至 `0.2`，`(0.95, 1)` 钳位至 `0.95`，非法或越界回退至 `0.65`）。
     - `trustedBotReportMarkers`（`QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS`）：最多 32 条去空白字符串（单条长度 `4..200`）。
2. **状态与子命令接线：**
   - `state.ts`：`AutofixPrState` 仅新增经校验的可选字段 `commentRevisions?: Record<string, string>`、`auditOnStart?: boolean`、`maxPushes?: number`（`AutofixPrGateCursor` 同步新增可选 `commentRevisions`）。
   - `schedule.ts`：未显式传入指令文件时回退采用 `defaultInstructions`，并把文件配置的 `auditOnStart` / `maxPushes` 写入 watch 状态；`QWEN_AUTOFIX_PR_*` 环境变量覆盖按次生效，绝不固化进持久状态。
   - `push.ts`、`round.ts`、`status.ts`：统一使用 `resolveEffectiveMaxPushes(state, profile)`（优先级：`环境变量 > state.maxPushes > settings.json > 20`）。
   - `round.ts`（`round-begin`）：
     - `auditOnStart` 开启且首轮无外部红灯/评论（`pushCount === 0`、无历史 summary/已处理项、`action === 'wait'` 且非滞后）时输出 `proactiveAuditDue: true`。
     - 对失败 check 名称或已抓取 CI 日志命中已知外部噪声时输出 `ciNoiseHints`（`Check lint gate freshness` 提示优先合并 base branch；`Host load gate` / runner 断连提示非 PR 代码故障避免盲烧 push 预算）。
     - 输出 `autoCompressRecommended: { threshold, recommended, contextRatio?, hint }`，结合 `autoCompressContextRatio` 与可选 `--context-ratio` / `QWEN_AUTOFIX_PR_CONTEXT_RATIO` 给运行时与前端参考。该字段刻意在每次 `round-begin` 都输出（未显式配置时报告默认阈值 `0.65` 与静态提示），以便运行时/前端始终拿到当前生效阈值；仅当传入观测上下文占用达到阈值时 `recommended` 才变为 `true`。

## 4. 约束与验收标准

- 未配置任何项时与 `main` 行为完全兼容（`maxPushes = 20`、不输出 `proactiveAuditDue`、不增加额外状态键、既有全部 `autofix-pr` 单测与集成测试不改即过）。
- 拒绝 `updatedAt` 的旧版 GHES 在 `snapshot --gate`、`snapshot`、`reply` 三条路径上均可无感降级。
- 运行中占位符、`<!-- td-patrol-ci-fail`、`<!-- qwen-review-ack`、coverage/CLA 机器人与 `passed:merge_ready` 验证报告均保持静默；原地编辑为可操作 Findings/FAIL 报告时精确唤醒一次，未再编辑恢复静默。
- 连续 6 轮写入相同 `PRRT_` `needsHuman` 保持 1 条不堆积，关联线程解决后自动清出。
- 生产与测试文件体积棘轮全部通过，无超限告警。
