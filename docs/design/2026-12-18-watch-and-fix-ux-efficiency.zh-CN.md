# Watch and Fix 执行效率、果断感与对话清晰度优化（S1–S6）

[English](2026-12-18-watch-and-fix-ux-efficiency.md) | [简体中文](2026-12-18-watch-and-fix-ux-efficiency.zh-CN.md)

- **状态**：已实现（本地集成分支 `feat/autofix-pr-ux-efficiency-s1-s6`）
- **日期**：2026-12-18

## 问题陈述

对本机常驻 daemon（`v0.30.6`）上 10 个真实活跃 `/autofix-pr`（Watch and Fix）会话的逐轮回放暴露出四类结构性痛点，导致整个过程显得拖沓、啰嗦、不够果断且难以一眼看清：

1. **非 `Bot` 协作者账号发出的“运行中”占位评论穿透 gate 唤醒整轮大模型**：`packages/cli/src/commands/autofix-pr/snapshot.ts` 的 `classify()` 仅在 `node.author.__typename === 'Bot'` 时调用 `isActionableTrustedBotReportComment()`。由普通 GitHub User 账号承载且具备 `COLLABORATOR` 权限的自动化账号（如 `qwen-code-review-bot`）会绕过占位过滤（`<!-- qwen-triage:verify-state=running -->`），反复触发无代码改动的空转轮次。
2. **跨轮反复撞上两道自设路障**：
   - 定时 `Run /autofix-pr tick ...` 在恢复会话中唤醒时，首步调用经常触发 `Deferred tool "autofix_pr" is not registered in this session`，迫使模型重新加载 `skill(autofix-pr)` 并多次 `tool_search`。
   - 跨轮覆盖 `.qwen/tmp/autofix-pr-<n>-brief.md` 或 `plan.json` 会触发 `priorReadEnforcement`，每轮固定出现 `write_file（失败）-> read_file -> write_file（成功）` 的冗余三连。
3. **串行仪式过重且重复翻查日志与手抄简报**：
   - `ci-log.ts` 仅保存 30–93 KB 的原始尾部日志，导致主代理在派发修复代理前先手敲 10–42 条 shell（`grep`/`sed`/`jq`）翻查日志。
   - 主代理每轮还需手动拼接 8–15 KB 的 `brief.md`、额外落盘 `plan.json` 并在结尾单独补跑 `status`。
4. **对人表达两极分化且活跃修复轮次对话流杂乱**：
   - `SKILL.md` 缺少面向人的表达契约，要么机械播报内部协议词汇（`prepare`、`roundId`、`resolvedWorkspaceMode`、`plan.json`、`步骤 8`），要么连续刷出 30–50 行原始工具调用而无阶段说明。
   - PR #21015 已支持折叠无变化检查轮次（`WatchFixCheckCollapseRow`），但只要轮次发生实际动作，对话流依然展开大量底层编排工具调用。

## 目标与范围边界

### 目标

- 无论自动化账号属于 GitHub `Bot` 还是 `COLLABORATOR` 等普通用户账号，均准确拦截带已知标记的占位/噪声评论，杜绝误唤醒。
- 在不削弱任何安全边界的前提下，消除跨轮工具未激活与临时文件先读报错。
- 将确定性工作（CI 失败摘要提炼、修复简报生成、内联回复计划落盘、看守存活状态回传）下沉到 CLI/工具层。
- 在 `SKILL.md` 中建立简洁、果断、面向人的表达契约与主代理分诊边界。
- 在 Web Shell 对话流中将活跃与已完成的 Watch and Fix 轮次渲染为紧凑可展开的 4 阶段进度条，同时始终保留审批请求、失败错误与用户可见回复。

### 非目标

- 不使用硬编码固定话术模板替代自然语言输出，避免显得机械僵硬。
- 不取消修复代理的 worktree 隔离，也不放松推送、线程解决、多轮审计或本地真实环境验证等安全红线。
- 不向 Web Shell 的 `managed-host` 产物或静态 transcript 导出引入任何 daemon 运行时依赖。

## 方案设计（S1–S6）

### S1 · 跨非 `Bot` 受信任账号拦截带标记的 Bot 占位与噪声评论

- 在权威源 `packages/serve/src/support/commands/autofix-pr/bot-report-comments.ts` 中新增 `hasKnownBotCommentMarker()` 与 `classifyMarkedIssueComment()`（由 `packages/cli/src/commands/autofix-pr/bot-report-comments.ts` 保持纯 re-export）。
- 在 `packages/cli/src/commands/autofix-pr/snapshot.ts` 的 `classify()` 中，对受信任非 `Bot` 账号（`owner`、`member`、`collaborator`、`pr_author`）的 `issue_comment` 先调用 `classifyMarkedIssueComment()`：
  - 若代码块外不含任何已知自动化标记（返回 `null`），完整保留普通人类评论的原有信任级别；
  - 若判为 `'placeholder'` 或 `'ignore'`，返回 `'ignore'`，避免运行中占位或无需处理的终态评论唤醒 gate 或提前记入 `handledCommentIds`；
  - 若判为 `'actionable'`，保留原有信任级别，确保从 `running` 原地编辑为实质 `findings` 时能通过 revision 追踪准确唤醒一次。

### S2 · 自动激活 `autofix_pr` 工具与临时交换文件覆盖免先读

- 在 `packages/core/src/config/config.ts` 新增 `shouldAutoEnableAutofixPrTool(prompt)` 与幂等方法 `Config.enableAutofixPrToolForPrompt(prompt)`，完整复用 `enableAutofixPrTool()` 的全部安全闸门（`managed`、sandbox、bare 模式、临时工作区、非顶级会话/子代理限制）。
- 将 `enableAutofixPrToolForPrompt()` 接入两处统一入口：
  - `LlmClient.sendMessageStream`（`packages/core/src/core/client.ts`）：覆盖 `UserQuery`、`Cron`、`Notification`、`Retry`（排除 `ToolResult` 与并发 side-query）。
  - ACP legacy `Session.#sendMessageStreamWithAutoCompression`（`packages/cli/src/acp-integration/session/Session.ts`）：覆盖 `newTurn` 且非 `functionResponse` 的消息。
- 在 `packages/core/src/tools/priorReadEnforcement.ts` 中，仅对 `verb === 'overwriting'`（且无 `expectedStaleSnapshot`）、经 `lstat`/`realpath` 校验非 symlink 且真实路径严格匹配 `(?:^|[\\/])\.qwen[\\/]tmp[\\/]autofix-pr-\d+-(?:brief\.md|plan\.json|instructions\.txt)$` 的常规文件豁免先读要求；`state.json`、`gate.json`、symlink、`editing` 动词及所有源码文件继续严格执行先读守卫。

### S3 · 确定性 CI 失败摘要、自动生成 Brief、内联 `plan_data` 与 `watchActive`

- **CI 失败结构化摘要**（`packages/cli/src/commands/autofix-pr/ci-log.ts`、`round.ts`）：从失败 job 日志中提炼 `failureDigest: { failedJobs: Array<{ name, summary, isAggregate? }> }`，附加到 `CiLogOutcome` 与 `RoundCiLogEntry`（`status: 'ok'`）。
- **自动生成本轮 `brief.md`**（`packages/cli/src/commands/autofix-pr/brief.ts`、`round.ts`、`packages/core/src/tools/autofix-pr.ts`）：当 `round-begin` 产出 `action: 'fix'` 且存在需修复代理处理的事件时（除非传入 `--no-brief` / `no_brief: true`），通过非 symlink / `noFollow` 校验原子写入 `.qwen/tmp/autofix-pr-<n>-brief.md` 并返回 `briefPath`。外部 PR 正文绝不作为指令内联，事件仍通过 `snapshotPath` 引用。
- **内联 `plan_data` 与 `watchActive`**（`packages/core/src/tools/autofix-pr.ts`、`packages/cli/src/commands/autofix-pr/round.ts`）：
  - 允许 `autofix_pr` 的 `reply` / `round-finish` 接受 `plan_data?: Record<string, unknown>`（与 `plan?: string` 互斥且受 2 MiB 上限约束），由工具在通过路径与非 symlink 校验后以 `noFollow: true` 原子写入 `.qwen/tmp/autofix-pr-<n>-plan.json` 再转交 CLI。
  - `RoundFinishOutcome` 在 `phase === 'done'` 时返回 `watchActive?: boolean`，使 Start/Resume 无需再额外调用 `status`。

### S4 + S5 · 面向人的果断表达契约与主代理分诊边界

- 更新 `packages/core/src/skills/bundled/autofix-pr/SKILL.md` 与 `SKILL.test.ts`：
  - 新增精炼的 **Communication & Pace** 契约：禁止在对人可见正文吐露内部协议字段与子命令名（`tool_search`、`prepare`、`schedule`、`round-begin`、`round-finish`、`roundId`、`resolvedWorkspaceMode`、`authorCanPush`、`plan.json`、`plan_data`、`brief.md`、`步骤 N`、`SKILL.md`）。
  - 约定果断的 2–3 节点节律：拿到快照后一句话定性（无新事件则静默）→ 执行期静默推进（仅遇阻塞或改向时同步）→ 紧凑收口结论。
  - 收紧主代理职责为分诊、派发与收口：直接消费 `briefPath`、`failureDigest`、`ciNoiseHints`、`plan_data` 与 `watchActive`，不在主会话反复用 `grep`/`sed`/`jq` 翻原始日志或源码，同时保留对旧版 CLI 的回退兼容。

### S6 · Web Shell 对话流 Watch and Fix 轮次阶段进度折叠条

- 在 `packages/web-shell/client/components/` 下新增独立兄弟模块，将 `MessageList.tsx` 净增严格控制在 +17 行：
  - `watch-fix-round-progress.ts`：纯数据投影模块，识别 `/autofix-pr`、`tick`、`after-fix` 轮次（与 `WatchFixCheckCollapseRow` 严格互斥），推导 4 阶段状态机（`sync` -> `fix` -> `publish` -> `watch`），同时消费 `status`/`cron_create` 与 S3 新增的 `round-finish` `watchActive`、`adopted` 和 `plan_data.needsHuman`，提取紧凑结果标签（chips）。
  - `WatchFixRoundCard.tsx` + `WatchFixRoundCard.module.css` + `watch-fix-round-messages.ts`：支持五语（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）的可展开进度条组件，采用 Web Shell 语义 token 与缩放字号 token（0 处 raw-px `font-size` 违规）。
  - `WatchFixCheckCollapseRow.tsx` + `WatchFixCheckCollapseRow.transcript-stub.ts`：统一编排无变化检查折叠与轮次阶段折叠，保证静态 transcript 导出与 `managed-host` 产物零 daemon 依赖。
- **可见性安全红线**：用户可见的 assistant 回复、任意待审批（`pendingApproval`）工具、失败工具以及运行中的修复子代理永不被折叠隐藏。

## 约束与风险

- **Bot 占位评论原地编辑追踪**：占位评论必须返回 `'ignore'` 而非记为已处理，确保从 `running` 原地编辑为 `findings` 时能正常唤醒一次。
- **Symlink 与路径穿越防护**：S2 先读豁免与 S3 `brief.md` / `plan_data` 写入必须校验真实路径并拒绝 symlink（`lstat`/`realpath`/`noFollow`）。
- **产物隔离**：Web Shell `dist-managed-host` 与 `dist/transcript.js` 不得引入任何 daemon 运行时代码或 `WatchFixRoundCard`。

## 验证计划与验收标准

- **S1**：`bot-report-comments.test.ts` 与 `snapshot.test.ts` 覆盖 collaborator 账号 `verify-state=running` 占位静默、普通人工评论不受影响，以及 `running` 原地编辑为 `findings` 准确唤醒一次。
- **S2**：`autofix-pr-tool-activation.test.ts`、`session-autofix-pr-activation.test.ts`、`prior-read-enforcement.test.ts` 覆盖默认初始化不注册 `/autofix-pr`、prompt/cron 自动激活、临时交换文件覆盖免先读，以及 `state.json`/symlink/源码文件仍 fail-closed。
- **S3**：`ci-log.test.ts`、`brief.test.ts`、`round.orchestration.test.ts`、`autofix-pr.round-helpers.test.ts` 覆盖 `failureDigest`、`briefPath`、`--no-brief`、`plan_data` 互斥与 symlink 拒绝、`watchActive`。
- **S4+S5**：`SKILL.test.ts` 覆盖全部既有安全红线断言及新的人话契约、主代理分诊边界与 S3 字段消费/回退规则。
- **S6**：`watch-fix-round-progress.test.ts`、`WatchFixRoundCard.test.tsx`、`MessageList.watch-fix-check-collapse.dom.test.tsx`、`build-artifact.test.ts`、`sidebar-core/boundary.test.ts`、`raw-px-font-size-ratchet.test.ts`（0 新增违规）、`web-shell` 构建与 `managed-host` 构建全部通过。
- **集成验证**：受影响工作区完整构建（`core`、`serve`、`cli`、`web-shell`、`managed-host`）、全仓 `npm run typecheck`、跨包定向 vitest 套件与 lint/format 均 0 错误通过。
