# Watch and Fix 优化 — Slices 5–7：修复后多轮无方向审计与对抗审计流水线、及时信号补齐、热点冲突闸门与机群审计操控面

[English](2026-12-15-watch-and-fix-s5-s7-post-fix-audit-and-dispatch.md) | [简体中文](2026-12-15-watch-and-fix-s5-s7-post-fix-audit-and-dispatch.zh-CN.md)

- **状态：** 提案（Slices 5、6、7 总设计文档）
- **日期：** 2026-12-15
- **基线：** `origin/main`（`3018e8babd9b`，位于 Watch and Fix Slices 1–4 `#20594`、`#20602`、`#20601`、`#20592` 合入之后）

---

## 1. 问题背景

Watch and Fix Slices 1–4 已在 Daemon 侧落地了集中式 PR Watch 调度驱动（`AutofixCentralDriver`）、全局并发闸门（`AutofixConcurrencyGate`）、PR 合入后安全收尾引擎（`runAutofixPostMergeCloseout`），并在 Web Shell 侧提供了机群级操控栏（`AutofixPrFleetBar`）。在真实高并发本机 Daemon 运行（40–60 路并发会话、20–60 个跨 worktree OPEN PR）中，仍存在四类制约端到端交付速度的核心产品缺口：

1. **缺少修复后的自动化「多轮无方向审计 + 对抗审计」闭环：** 修复轮次推送新 `headSha` 解决 CI 报错、评审评论或合并冲突后，`AutofixCentralDriver` 即停止推进，只能被动等待外部 CI 或人工评审再次打回。浅层修复残留的隐患往往诱发 10–26 轮高成本 CI/评审往复，而非在本地第一时间被审出拦截。
2. **缺少分阶段模型与推理强度路由：** `AutofixCentralDriver` 当前所有轮次均直接投递给原开发会话，强制复用原会话的模型与 effort。在较长的编码会话里复用昂贵模型或拥挤/额度耗尽渠道跑多轮审计，不仅成本高、污染编码上下文、存在“自己审自己”的确认偏差，还会在渠道 HTTP 403/429 时整片停摆。产品需要支持将修复后多轮无方向审计与对抗审计派发至**干净隔离的只读审计会话**，由用户自主指定首选模型与显式推理强度（默认 `reasoningEffort: "max"`）并配置有序备用模型降级链。
3. **及时信号存在覆盖盲区且缺少热点文件防撞调度：**
   - `pr-watch-observation.ts` 将 `unresolvedReviewThreads === 0` 持久化为 `undefined`，导致 `hasActionableReviewDelta` 无法区分“从未查过”与“0→1 首次出现评审线程”，静默漏掉首条评审意见。
   - `AutofixCentralDriver` 忽略了普通外部 PR 评论（真人评论及 `/verify-pr` 等受信任 Bot 原地编辑报告），导致大量闲置 PR 无人及时接棒。
   - CI 失败判定未区分非代码 CI 工作流噪声（如 `route`、`assign-pr-owner / assign`、`pr-self-report-label / label`、被取消的 `precheck-pr / precheck`）与真实测试/构建红灯，且人工 `Approval gate` 容易阻塞等待。
   - `AutofixConcurrencyGate` 仅限制全局并发总数（`maxConcurrentRounds`），未感知文件级重叠：10+ 个同时修改 `App.tsx`、`i18n*.ts`、`Session.ts` 的活跃 PR 并发 rebase 与触发 CI，导致互相踩踏返工。
4. **机群界面缺少修复后审计的可观测性与操控入口：** `GET /autofix-pr/fleet` 与 Web Shell `AutofixPrFleetBar` 仅展示修复中的 `running` 与 `queued`，无法展示审计阶段（无方向审计第 N 轮、对抗审计中、已审计通过、审计发现回流修复、所用模型与 effort、审计会话直达链接），也缺少手动一键重审触发与可视化配置能力。

---

## 2. 目标与非目标

### 目标

- **Slice 5（Daemon 修复后审计流水线与分阶段模型/Effort 路由）：**
  - 在用户/系统作用域的 `serve.autofixPr` 下新增 `audit` 配置块（工作区覆盖出于仓库信任安全被严格屏蔽，含 `enabled`、`modelServiceId`、`fallbackModelServiceIds`、`reasoningEffort`、`openEndedCleanRounds`、`maxAuditRounds`、`adversarial`、`maxConcurrentAudits`、`auditTimeoutMs`）。
  - 在自动修复推送产生新 `headSha` 且无活跃代码 CI 红灯或冲突后，自动驱动独立只读审计流水线：先执行无方向盲审，直到连续达到 `openEndedCleanRounds` 轮干净（默认 `2`，总轮次上限 `maxAuditRounds` 默认 `5`），随后执行对抗红队审计。
  - 每次审计均通过 `startupConfig: { modelServiceId, reasoningEffort }` 拉起独立只读会话（默认显式设置 `reasoningEffort: "max"` 及用户配置的首选模型），在 HTTP 403 额度耗尽、429 限流或模型未注册时沿 `fallbackModelServiceIds` 显式降级切换。
  - 严格解析结构化结论块（`VERDICT: CLEAN` vs `VERDICT: FINDINGS`）：遇到 `FINDINGS` 自动将核实过的 `file:line` 发现回流原 PR 会话排入修复轮次并重置连续干净轮数；遇到 `CLEAN` 将 `auditedHeadSha` 持久化至 `PrWatchState.audit`，避免同一 head 重复审计；达到 `maxAuditRounds` 仍未收敛时标为 `needs_human` 并停止循环。
- **Slice 6（及时信号覆盖、CI 噪声过滤与热点文件防撞闸门）：**
  - 在不破坏线协议省略语义的前提下，结合 `commentsObservedAt` 新鲜度区分“观测为 0”与“未知/未观测”，使 `0 -> 1` 首次评审线程稳定触发 `review_change`。
  - 复用 Slice 2 的 `bot-report-comments.ts` 分类器，识别可操作的受信任 Bot 原地编辑报告（如 `/verify-pr` Findings）与实质性真人普通 PR 评论，同时过滤自发评论、运行中占位符与生命周期噪声。
  - 引入纯函数 CI 信号过滤器（`pr-watch-signal-filter.ts`），将 `actionableFailingChecks` 与非代码 CI 噪声（`route`、`assign-pr-owner / assign`、`pr-self-report-label / label`、被取消的非代码 CI 预检）及人工门禁（`Approval gate`）清晰分离。
  - 为 `AutofixConcurrencyGate` 扩展可选 `collisionGroupKey` 约束与只读 worktree 热点探测模块（`autofix-hotspot-conflict.ts`），使碰撞在同一热点文件簇的 PR 串行化（每碰撞簇最多 `1` 个活跃修复槽位），而不相交的 PR 仍按 `maxConcurrentRounds` 并行推进。
- **Slice 7（机群审计 API、SDK 类型与 Web Shell 机群审计操控面）：**
  - 向后兼容扩展 `GET /autofix-pr/fleet`（增加可选 `auditing`、`auditStates`、`collisionGroups`），并新增鉴权路由 `POST /autofix-pr/fleet/audit` 支持针对指定绑定 PR/工作区手动触发修复后审计（严格执行工作区信任与运行时隔离）。
  - 在 `@qwen-code/sdk` 发布可选类型定义，保持对旧版 Daemon 零破坏。
  - 升级 Web Shell `AutofixPrFleetBar`、`AutofixPrWatchesDialog` 与 `watch-fleet-model.ts`，展示审计阶段徽章（`Auditing (Open-ended N/M)`、`Adversarial Audit`、`Audited ✓`、`Audit Findings`）、模型/effort 标签、审计会话直达链接、`Auditing` 快捷筛选与一键 **Re-audit** 触控按钮（渲染盒高度 >= 44px，覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 全 5 语种），对旧版 Daemon 优雅静默降级。

### 非目标

- 严禁自动合并 PR、自动关闭 PR、强推分支（`git push --force`）或删除脏 worktree。
- 严禁允许不可信仓库内的 `.qwen/settings.json` 覆盖 `serve.autofixPr.*`（包括审计模型、effort、并发上限与受信任机器人标记）。
- 不新建吞入全部会话全文的单一巨型常驻 LLM 指挥会话（确定性调度与状态跃迁由 Daemon 驱动器负责，LLM 推理严格限制在有界的单 PR 修复回合与隔离的只读审计会话中）。
- 不触碰 `SessionOverviewPanel.tsx`、`WebShellSidebar.tsx`、`triage/**`，`App.tsx` 净增量严格 <= 10 行（优先 0 行）。

---

## 3. 架构与冻结跨切片契约

### 3.1 端到端 PR 生命周期状态机

```text
  [PR 事件：ci_failure | merge_conflict | review_change（0->1 / 真人评论 / 受信任 Bot 原地编辑）]
                     |
                     v
       +---------------------------+
       |  AutofixConcurrencyGate   |  <-- 全局 maxConcurrentRounds 上限
       |  + CollisionGroup 守卫     |  <-- 同热点文件碰撞簇最多 1 个活跃修复槽位
       +---------------------------+
                     |
                     v
       [归属 PR 会话：有界修复轮次 -> 推送新 headSha]
                     |
                     |（推送后，无实红代码 CI 且无冲突）
                     v
       +----------------------------------------------------------+
       |  修复后审计流水线（独立只读审计会话）                        |
       |  startupConfig: { modelServiceId, reasoningEffort: max } |
       |  403/429/未注册模型时按备用渠道链降级                        |
       +----------------------------------------------------------+
             |                                      |
             | 第 1..K 轮：无方向盲审                 |
             |（需连续 openEndedCleanRounds == 2 轮干净）
             v                                      |
       [对抗红队审计轮]                               |
             |                                      |
      +------+------+                               |
      |             |                               |
   CLEAN         FINDINGS（核实过的 file:line）      |
      |             |                               |
      v             +--> 若 totalRounds < maxAuditRounds：
 [持久化             |      将发现回流归属会话排入修复轮次
  auditedHeadSha]   |      （重置 cleanRounds=0，推新 head 后复审）
      |             +--> 否则（触达 maxAuditRounds）：
      v                    标记 status='needs_human'，停止循环
 [在 Web Shell 进入人工合并决策视图]
```

### 3.2 用户/系统配置契约（`serve.autofixPr.audit`）

所有配置项定义在 `packages/settings/src/config/serve-autofix-pr-schema.ts` 的 `serve.autofixPr.audit` 块中（仅从用户/系统配置作用域读取，经 `WORKSPACE_RESTRICTED_SETTINGS` 与 `fast-path-settings.ts` 屏蔽仓库级工作区覆盖，防止不可信 PR 篡改审计策略）。

| 配置键                                          | 类型     | 默认值   | 合法约束                                                                 | 说明                                                                                                  |
| ----------------------------------------------- | -------- | -------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `serve.autofixPr.audit.enabled`                 | boolean  | `false`  | `true \| false`                                                          | 保守默认关闭。开启且 `centralDriver: true` 时，修复推送新 head 自动进入多轮无方向 + 对抗审计流水线。  |
| `serve.autofixPr.audit.modelServiceId`          | string   | `""`     | `<= 256` 字符，无控制字符                                                | 独立审计会话首选模型服务 ID（如 `<model>(<provider>)` 或裸 `<model>`）。为空时沿用工作区默认模型。    |
| `serve.autofixPr.audit.fallbackModelServiceIds` | string[] | `[]`     | 最多 `8` 项，每项 `<= 256` 字符                                          | 遇到 HTTP 403 额度耗尽、HTTP 429 限流或模型未注册时按序尝试的备用模型/渠道列表。                      |
| `serve.autofixPr.audit.reasoningEffort`         | enum     | `'max'`  | `'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max' \| 'default' \| 'none'` | 传给每个独立审计会话的显式 `startupConfig.reasoningEffort`（当模型支持档位更窄时自动平滑钳位/降级）。 |
| `serve.autofixPr.audit.openEndedCleanRounds`    | integer  | `2`      | `1..5`                                                                   | 进入对抗审计前必须连续通过的无方向审计干净轮数。                                                      |
| `serve.autofixPr.audit.maxAuditRounds`          | integer  | `5`      | `1..10`                                                                  | 单轮 PR 修复周期的审计总轮次硬上限，超限未收敛即升级为 `needs_human`。                                |
| `serve.autofixPr.audit.adversarial`             | boolean  | `true`   | `true \| false`                                                          | 连续无方向审计干净后是否执行对抗红队审计。                                                            |
| `serve.autofixPr.audit.maxConcurrentAudits`     | integer  | `2`      | `1..8`                                                                   | 只读审计会话的独立并发上限，避免审计挤占重型构建/测试修复槽位。                                       |
| `serve.autofixPr.audit.auditTimeoutMs`          | integer  | `900000` | `60000..3600000`                                                         | 单轮审计超时上限（默认 15 分钟）。                                                                    |

### 3.3 持久化审计状态契约（`pr-watch-store.ts` 中的 `PrWatchState.audit`）

```ts
export type PrWatchAuditPhase =
  | 'idle'
  | 'open_ended'
  | 'adversarial'
  | 'clean'
  | 'findings_queued'
  | 'needs_human';

export interface PrWatchAuditState {
  phase: PrWatchAuditPhase;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  totalRounds: number;
  lastVerdict?: 'clean' | 'findings' | 'inconclusive';
  lastModelServiceId?: string;
  lastReasoningEffort?: string;
  lastSummary?: string;
  updatedAt?: string;
}
```

- 读写时严格校验字段类型与长度上限（`lastSummary` 净化并截断至 `<= 512` 字符、`lastModelServiceId` `<= 256` 字符、SHA `<= 128` 字符、禁止控制字符）。
- Daemon 重启后，无活跃 runner 的非终态 `open_ended` / `adversarial` 记录在下一轮 drain tick 自动安全恢复；与当前 `headSha` 一致的 `clean` 记录严格幂等，绝不重复触发。
- 任意新 `headSha` 都会重置该 head 的 `openEndedCleanRounds`（归 `0`），同时保留历史 `auditedHeadSha` 供比对。

### 3.4 结构化审计结论协议

每个独立审计会话均运行在严格只读模式（`ApprovalMode.PLAN`，提示词同时禁止修改文件、提交、推送或发表 GitHub 评论）。其最终输出必须包含且仅包含一个机器可解析的结论块：

```text
AUDIT_RESULT_BEGIN
VERDICT: CLEAN | FINDINGS
PR: <owner/repo>#<number>
HEAD: <full-head-sha>
SEVERITY: NONE | LOW | MEDIUM | HIGH | CRITICAL
SUMMARY: <single-line summary, <= 400 chars>
FINDINGS:
- [<file>:<line>] <concise actionable finding>
AUDIT_RESULT_END
```

- 若起止标记缺失/重复、字段畸形、`PR` 不匹配、`HEAD` 与当前审计的完整 `targetHeadSha` 不一致，或 `CLEAN` 与 `SEVERITY`/非空 `FINDINGS` 自相矛盾，解析器一律返回 `inconclusive`（绝不误判 `CLEAN`）。
- 解析为 `VERDICT: FINDINGS` 时，提取有界净化发现摘要（`<= 2048` 字符），通过 `AutofixConcurrencyGate` 向归属 PR 会话排入修复轮次（`reason: 'audit_findings'`），递增 `totalRounds` 并将 `openEndedCleanRounds` 归 `0`。
- `open_ended` 输出 `CLEAN` 时递增 `openEndedCleanRounds`；达到 `config.openEndedCleanRounds` 后推进至 `adversarial`（开启时），或直接转入 `clean` 并落盘 `auditedHeadSha = targetHeadSha`。

### 3.5 信号过滤与及时观测契约（Slice 6）

1. **未解决评审线程“实测为 0”与“未知”的精确区分：**
   - 保持 `PrWatchState.unresolvedReviewThreads` 向后兼容：当线程查询成功返回 `0` 时，刷新 `commentsObservedAt` 并保留精确观测信息。`computeReviewCursor` 将新鲜观测下的 0 线程标记为 `knownZero`（区别于 `unknown`），从而让 `0 -> 1` 稳定触发 `review_change`，同时首次发现的 `unknown -> N` 仍静默播种避免风暴。
2. **外部普通评论与受信任 Bot 原地编辑报告：**
   - 在共享纯函数模块 `packages/cli/src/serve/server/pr-watch-signal-filter.ts` 中复用 `packages/cli/src/commands/autofix-pr/bot-report-comments.ts` 的 `isActionableTrustedBotReportComment` 与 `computeCommentRevision`。
   - 将每条观测到的评论归类为 `'actionable_human' | 'actionable_bot_report' | 'ignore'`：
     - PR 作者/会话自身发出的评论一律 `'ignore'`（防止自激）。
     - 不可信外部用户粘贴 Bot HTML 标记绝不提权，继续走既有信任校验。
     - 受信任 Bot 评论原地编辑（`commentRevision` 变化）并从运行中占位符转为实质 Findings/FAIL 时归为 `'actionable_bot_report'`，每修订精确触发一次 `review_change`。
3. **CI 噪声过滤：**
   - 纯函数 `classifyCiChecks(checkNames, statusContexts)` 将 `actionableFailing` 与非代码 CI 噪声（`route`、`assign-pr-owner / assign`、`pr-self-report-label / label`、`pr-force-push-reminder`、`approval-gate / Evaluate approvals` 及被取消的非代码 CI 预检）分离，并排除人工门禁 `Approval gate` 对 CI 落定的阻塞。
   - `pr-watch-observation.ts` 仅在 `actionableFailing.length > 0`（或 rollup 报失败但未提供检查名明细时保守触发）才发射 `ci_failure`。
4. **热点文件碰撞分组（`autofix-hotspot-conflict.ts` + `autofix-concurrency-gate.ts`）：**
   - `AutofixGateRequest` 新增可选字段 `collisionGroupKey?: string`。
   - `AutofixConcurrencyGate` 同时保证两条不变量：
     1. `running.size <= maxConcurrentRounds`（全局上限）；
     2. 任意非空 `collisionGroupKey` 至多只有 `1` 个运行中的修复租约。
   - 若 FIFO 队首仅因同 `collisionGroupKey` 忙碌被挡，闸门会向后扫描并优先派发首个无碰撞簇的排队 PR，避免队头阻塞。
   - `autofix-hotspot-conflict.ts` 通过 `execFile`（`NO_EXEC_CONFIG`、2.5 秒超时，异常时 fail-open 返回 `undefined` 绝不卡死修复）检查活 worktree 的 `git diff --name-only <base>...HEAD`，把同一 clone 中修改相同热点文件（被 >= 2 个活 PR 修改）的 PR 归并为确定性连通分量 `collisionGroupKey`。

### 3.6 机群 API 与 Web Shell 契约（Slice 7）

所有对 `GET /autofix-pr/fleet` 的新增字段均为 `v: 1` 下的**可选字段**，保证 100% 向后兼容：

```ts
export interface AutofixFleetAuditEntry {
  prKey: string;
  prNumber?: number;
  prUrl?: string;
  sessionId: string;
  workspaceCwd: string;
  phase: PrWatchAuditPhase;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  requiredCleanRounds: number;
  totalRounds: number;
  maxAuditRounds: number;
  adversarialPassed: boolean;
  auditSessionId?: string;
  modelServiceId?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  lastVerdict?: 'clean' | 'findings' | 'inconclusive';
  lastFindingsSummary?: string;
  updatedAt: string;
}

export interface AutofixFleetCollisionGroupSummary {
  groupKey: string;
  prKeys: string[];
  sharedFiles: string[];
  activePrKey: string | null;
}

// AutofixFleetSnapshot (v: 1) 新增可选扩展字段：
//   auditing?: AutofixFleetAuditEntry[];
//   auditStates?: AutofixFleetAuditEntry[];
//   collisionGroups?: AutofixFleetCollisionGroupSummary[];
```

- **新增路由：** `POST /autofix-pr/fleet/audit`
  - **路由归属作用域：** `selected-runtime`（严格按 `workspaceCwd` / `workspaceId` + `sessionId` / `prKey` 解析目标运行时；对 `workspace_not_found` / `workspace_untrusted` / `workspace_draining` / `audit_disabled` 全部 fail-closed 拒绝，**绝不回退主运行时**）。
  - **限流档位：** `mutation`。
  - **请求体：** `{ workspaceCwd?: string; workspaceId?: string; sessionId: string; prKey: string; prUrl?: string; headSha?: string; force?: boolean }`。
  - **响应：** `202` `{ ok: true, status: 'started' | 'queued' | 'already_running' | 'already_clean', auditSessionId?: string, prKey }`（旧版 Daemon 返回 `404`/`501` 时 Web Shell 静默降级）。
- **Web Shell 决策视图升级（`watch-fleet-model.ts` + `AutofixPrFleetBar.tsx` + `AutofixPrWatchesDialog.tsx`）：**
  - 新增 `auditing` 筛选桶与语义徽章：`Auditing (Open-ended N/M)`、`Adversarial Audit`、`Audited ✓`、`Audit Findings`，并展示紧凑的模型/effort 标签（如 `<model> · max`）与审计会话直达链接。
  - 当后端支持 `POST /autofix-pr/fleet/audit` 时提供移动端友好（渲染盒高度 >= 44px）的 **Re-audit** 按钮；不支持（`404`/`405`/`501`）时静默隐藏。
  - 保持 `ready_to_merge` 判定保守：若当前 `headSha` 的审计状态为 `findings_dispatched` 或 `needs_human`，归入 `fixing` / `needs_human` 而非 `ready_to_merge`。

---

## 4. 严格分切片文件所有权矩阵（并行派发零冲突边界）

为保证 Slices 5、6、7 可基于本设计文档基线并行开发且互不踩踏：

| 切片                                              | 专属新建文件                                                                                                                                                                         | 允许最小修改的既有文件                                                                                                                                                                                                                                                                                                                                                                                                                                      | 明确禁止触碰的文件                                                                                                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 5（修复后审计流水线与模型/Effort 路由）** | `packages/cli/src/serve/server/autofix-post-fix-audit.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/autofix-audit-model-router.ts`（含 `.test.ts`）                         | `packages/settings/src/config/serve-autofix-pr-schema.ts`<br>`packages/settings/schemas/settings.schema.json`（自动重生成）<br>`packages/cli/src/serve/server/pr-watch-config.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/pr-watch-store.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/autofix-central-driver.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/pr-watch-deps.ts`                                                  | `pr-watch-observation.ts`<br>`autofix-concurrency-gate.ts`<br>`routes/autofix-pr-fleet.ts`<br>`packages/sdk-typescript/**`<br>`packages/web-shell/**`                                                                                        |
| **Slice 6（及时信号过滤与热点文件防撞闸门）**     | `packages/cli/src/serve/server/pr-watch-signal-filter.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/autofix-hotspot-conflict.ts`（含 `.test.ts`）                           | `packages/cli/src/serve/server/pr-watch-observation.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/autofix-concurrency-gate.ts`（含 `.test.ts`）                                                                                                                                                                                                                                                                                                    | `autofix-central-driver.ts`<br>`pr-watch-store.ts`<br>`serve-autofix-pr-schema.ts`<br>`pr-watch-config.ts`<br>`routes/autofix-pr-fleet.ts`<br>`packages/web-shell/**`                                                                        |
| **Slice 7（机群审计 API、SDK 与 Web Shell UX）**  | `packages/web-shell/client/components/autofixPr/watch-fleet-audit.ts`（含 `.test.ts`）<br>`packages/web-shell/client/components/autofixPr/AutofixPrAuditBadge.tsx`（含 `.test.tsx`） | `packages/cli/src/serve/routes/autofix-pr-fleet.ts`（含 `.test.ts`）<br>`packages/cli/src/serve/server/telemetry.ts`<br>`packages/sdk-typescript/src/daemon/types.ts`<br>`packages/web-shell/client/components/autofixPr/{watch-fleet-model,autofix-pr-start-client,use-autofix-pr-fleet,AutofixPrFleetBar,watch-fleet-messages}*`<br>`packages/web-shell/client/components/dialogs/AutofixPrWatchesDialog.tsx`<br>`docs/developers/qwen-serve-protocol.md` | `autofix-central-driver.ts`<br>`autofix-concurrency-gate.ts`<br>`pr-watch-store.ts`<br>`pr-watch-observation.ts`<br>`packages/settings/**`<br>`SessionOverviewPanel.tsx`<br>`WebShellSidebar.tsx`<br>`App.tsx`（优先 0 行，硬上限 <= 10 行） |

**合入顺序：** `Slice 5 -> Slice 6 -> Slice 7`。三个切片均通过可选回调接口解耦，可完全独立构建、单测并通过静态门禁；按序合入后仅需极薄接线即可串联全链路。

---

## 5. 安全、信任边界与工程约束

1. **用户/系统配置作用域：** `serve.autofixPr.audit.*` 在仓库级工作区层严格屏蔽，不可信仓库绝不能注入审计提示词、篡改模型/渠道或抬高 `maxConcurrentAudits`。
2. **`packages/cli/src/serve/**`严禁裸读`process.env`：** 所有新建 serve 模块均通过依赖注入接收 `env`，满足 `process-env-guard.test.ts`。
3. **Fail-closed 工作区隔离：** 独立审计会话创建与 `POST /autofix-pr/fleet/audit` 严格按工作区 ID/cwd 解析目标运行时并断言 `runtime.trusted` 与 `runtime.generationGuard.assertOpen()`；unknown、untrusted、draining、removed 状态一律拒绝，绝不回退 `registry.primary`。
4. **只读审计隔离：** 审计会话只读审阅 diff 与源码，绝不执行 `git commit`、`git push`、`gh pr merge` 或修改归属 PR 的 worktree；所有代码修复统一通过归属 PR 会话的正常修复流程完成。
5. **有界循环与配额纪律：** `maxAuditRounds`（默认 5）封顶“发现-修复-复审”循环；`auditedHeadSha` 阻止对未变 head 重复审计；403/429 降级遍历完有界 `fallbackModelServiceIds`（`<= 8`）即止步，不无限重试。
6. **棘轮与包体积纪律：** 将新增逻辑收敛在独立 `kebab-case.ts` / `PascalCase.tsx` 模块中，保证 `autofix-central-driver.ts`、`pr-watch-observation.ts`、`AutofixPrWatchesDialog.tsx`、`App.tsx` 严守 TS 文件体积棘轮与 Web Shell 体积预算。

---

## 6. 验证计划与验收标准

### 分切片验收标准

- **Slice 5：**
  1. Schema 与配置解析完整覆盖 `serve.autofixPr.audit.*` 默认值、边界钳位/告警与工作区屏蔽。
  2. 模型路由器能精确解析 `modelServiceId`（带渠道后缀 `<model>(<provider>)` 或裸 `<model>`）并注入 `reasoningEffort: 'max'`，在 403/429/模型未注册时沿 `fallbackModelServiceIds` 自动降级，耗尽时显式上报错误/降级遥测。
  3. 审计状态机严格满足：`open_ended` 连续 `openEndedCleanRounds`（默认 2）轮 `CLEAN` 后才进入 `adversarial`；任一阶段 `FINDINGS` 自动将发现回流归属会话排入修复并重置干净轮数；超 `maxAuditRounds` 升级为 `needs_human`；`CLEAN` 落盘 `auditedHeadSha` 且对同一 head 幂等静默；缺失/畸形结论归类为 `inconclusive` 绝不误判 `CLEAN`。
  4. Daemon 重启后非终态审计可安全恢复，不丢失既有 `auditedHeadSha` 且不重复触发已完成审计。
- **Slice 6：**
  1. `unresolvedReviewThreads` 在新鲜 `commentsObservedAt` 下从 `0 -> 1` 稳定触发 `review_change`，首次观测 `unknown -> 2` 静默播种不风暴触发。
  2. 受信任 Bot 原地编辑报告（如 `/verify-pr` 占位符转为 Findings）按修订水位精确唤醒一次，未再编辑恢复静默；不可信用户伪造标记绝不提权；作者自身评论绝不自激。
  3. 非代码 CI 噪声（`route`、`assign-pr-owner / assign`、`pr-self-report-label / label`、被取消的 `precheck-pr / precheck`）不误触发 `ci_failure`；真实单测/Lint/E2E 红灯不受 `Approval gate` / `verify` 排队阻塞立即触发。
  4. `AutofixConcurrencyGate` 对共享 `collisionGroupKey` 的两个 PR 严格串行化（`1` 个活跃），同时允许无碰撞 PR 并发跑满 `maxConcurrentRounds` 且不发生队头阻塞。
- **Slice 7：**
  1. `GET /autofix-pr/fleet` 保持 `v: 1` 兼容并透出可选 `auditing`、`auditStates`、`collisionGroups`；`POST /autofix-pr/fleet/audit` 严格执行工作区信任与代际 fail-closed 语义并登记归一化遥测标签。
  2. Web Shell 准确展示审计阶段徽章、模型/effort 标签、审计会话直达链接、`Auditing` 筛选桶与 >= 44px 移动端 **Re-audit** 控件；全 5 语种（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）通过精确键对齐与非英语渲染单测。
  3. 旧版 Daemon 省略审计字段或 `POST /autofix-pr/fleet/audit` 返回 404 时静默优雅降级，控制台零报错。

### 每切片必跑验证命令

- `npm run build && npm run typecheck`
- 对应包的定向 Vitest 单元/组件测试（`packages/settings`、`packages/cli`、`packages/sdk-typescript`、`packages/web-shell`）
- ESLint（`--max-warnings=0`）、Prettier 格式检查与 `node scripts/ts-file-size-ratchet.mjs`
- 完成前对完整 diff 执行至少连续两轮干净的无方向自审 + 对抗检查。
