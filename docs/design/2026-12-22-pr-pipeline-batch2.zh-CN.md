# 大批量 PR 维护流水线设计文档（第二批：S4–S6）

[English](2026-12-22-pr-pipeline-batch2.md) | [简体中文](2026-12-22-pr-pipeline-batch2.zh-CN.md)

**状态：** 已实现（第二批 S4–S6，分拆为配套 PR 交付）
**日期：** 2026-12-22

## 问题背景

第一批（`#21428`、`#21429`、`#21430`、`#21559`、`#21813`）已将 Daemon 侧 PR 修复模型池、验证失败一等信号、Watch Fleet 串行批量合并、轮次边界自动预压缩与 PR 自动化设置卡片合入 `main`。在实际高频多 PR 运维中，Web Shell 端仍存在 3 个明显断点：

1. **Session Overview 缺少按 PR 阻塞子类型细筛与批量派发能力**：`OverviewPrSignalKind` 尚未纳入 `failingVerification`，筛选器只有粗粒度的 `prAttention`；选中十余个受阻 PR 会话时，仍需先批量切模型、再逐个点进会话粘贴重复指令。
2. **Event Inbox 被大量已合入清理事件淹没**：本机实测 `pr_merged_cleanup` 占打开事件的约 77%，且在 `KIND_RANK` 中排在 `pr_ready_to_merge` 之前，把真正待合并的 PR 压在列表底部；同时行内 PR 动作缺少带廉价执行模型选择的一键三段式剧本。
3. **Watch Fleet 批量合并未利用碰撞组排序与合后提示**：按任意顺序串行合并可能先合热点文件 PR 导致同碰撞组其他 PR 立刻冲突，弹窗内缺少碰撞组标注以及合后同组受影响兄弟 PR 的预警与一键跟进入口。

## 目标与范围边界

### 本批范围（第二批：S4–S6）

- **S4 — Session Overview PR 阻塞细分筛选与批量切模派发**：将 `failingVerification` 贯通至 `overview-model.ts`（及 `event-inbox-presentation.ts`），新增多信号匹配的 PR 阻塞细分筛选条（全部 / 冲突 / CI 失败 / 验证失败 / 待处理评审 / 可合并），并新增 `OverviewPrBatchDispatchDialog.tsx` 与 `overview-pr-batch-dispatch.ts`，支持 4 套内置模板（含三段式）+ 自定义指令与 fail-closed 瞬态切模（`persistDefault: false`）。
- **S5 — Event Inbox 已合入清理降噪折叠与 PR 行内剧本**：提升 `pr_ready_to_merge` 优先级并排在 `pr_merged_cleanup` 之前，将 `pr_merged_cleanup` 收纳至默认折叠的底部清理组（`InboxMergedCleanupGroup.tsx` + `event-inbox-merged-group.ts`，提供一键全部已读与批量归档、仅剩清理项时自动展开防空白），并在 `EventInboxPrActions.tsx` + `event-inbox-pr-playbooks.ts` 增加带瞬态模型选择的一键剧本派发。
- **S6 — Watch Fleet 碰撞组智能合并排序与合后受影响提示**：新增 `watch-fleet-merge-order.ts` 稳定优先排列无碰撞 PR 与小碰撞组；在 `watch-fleet-batch-merge.ts` 中对同碰撞组前序合入引发的冲突做精准归因；在 `WatchFleetBatchMergeDialog.tsx` 中增加「优先合并无碰撞 PR」开关、碰撞组标签及完成态「同碰撞组受影响 PR」跟进卡。

### 非本批范围

- 后端 `serve/inbox/` 编排与 `InboxAgent.tsx` 工作台改动（刻意零接触，与并行推进的 Inbox 第一阶段分支保持完全正交）。
- 合入后未经人工确认即自动对兄弟 PR 发起写操作。

## 架构设计

### 1. Session Overview PR 细分筛选与批量派发（S4）

- **验证失败信号与多阻塞匹配**：
  - `OverviewPrSignalKind` 新增 `'failingVerification'`（优先级排在 `'failingCi'` 后、`'changesRequested'` 前），消费 `attention.hasFailingVerification` 并标记 `needsAction: true`。
  - `matchesOverviewPrSubFilter` 评估 `card.prs` 上的全部活跃信号（同时有冲突和 CI 失败的 PR 会同时命中两个细筛；`mergeReady` 保守排除 `hasFailingVerification`）。
  - `OverviewPrSubFilterBar` 在 `prAttention` 下自动展示或在存在 PR 会话时按需展开；子筛选激活后在最后一个开放 PR 消失时仍保持可见以便重置，并按当前 triage 叠加收窄计数；不干扰非 PR 会话，390px 窄屏自然换行无溢出。
- **有界 fail-closed 批量派发（`overview-pr-batch-dispatch.ts`）**：
  - 内置 4 套模板（`triple_fix` / `conflict` / `ci_and_verify` / `review_comments`）并支持自定义编辑。
  - 执行前预检可执行项与跳过项（忙碌/等待/不支持/无工作区）。
  - 采用有界并发（`OVERVIEW_PR_BATCH_MAX_CONCURRENCY = 2`），在发送 prompt（`promptNonBlocking`）前执行瞬态切模（`persistDefault: false` + `modelSwitchGuard`）；切模失败或无法确认时该会话 fail-closed 不发 prompt，避免误烧贵模型。缓存判定的「已在目标模型」会先向服务端重新确认再采信。支持 `AbortSignal`、单条失败隔离，以及重取 guard 后**仅重试明确失败项**：超时与非 HTTP 错误（504/408/无状态码）在切模与发送两个阶段都保持 `pending`（「未确认」）且永不重放，与 `overview-model-switch.ts` 的 `runSwitch` 分类一致。

### 2. Event Inbox 降噪折叠与 PR 行内剧本（S5）

- **排序与降噪分组（`event-inbox-model.ts`、`event-inbox-merged-group.ts`、`InboxMergedCleanupGroup.tsx`）**：
  - 将 `pr_ready_to_merge` 提升至 `p1` 并排在 `pr_merged_cleanup`（`p2`）之前。
  - 将当前过滤后的活动列表拆为 `primaryItems` 与 `mergedCleanupItems`：两者均非空时底部默认折叠展示数量、展开/收起、一键全部已读及批量归档（复用 `InboxBatchDialog`）；仅剩清理项时自动展开避免空白；已处理标签页保持平铺。已合入清理的批量归档 hook 由 `EventInboxPanel` 持有而非列表持有，因此归档过程中列表被清空时，当前会话替换、失败重试计划与作用域刷新仍会照常完成。
- **行内剧本与瞬态切模（`event-inbox-pr-playbooks.ts`、`EventInboxPrActions.tsx`）**：
  - 保留原有单步修复按钮，新增剧本弹窗（`triple_fix` / `fix_conflicts` / `fix_ci_and_verify` / `address_review`）并按 PR 信号自动预选推荐剧本（`conflict -> fix_conflicts`、`failingCi -> fix_ci_and_verify`、`changesRequested`/`unresolvedThreads -> address_review`，其余回落 `triple_fix`）。S5 只针对其自身基线上已存在的信号种类实现；把 S4 新增的 `failingVerification` 映射到 `fix_ci_and_verify` 属于两片都合入 `main` 之后的跟进项。
  - 可选执行模型经工作区信任与会话归属校验后调用 `DaemonClient.setSessionModel(target, { persistDefault: false })`；切模失败或旧 Daemon 不支持时 fail-closed 不发 prompt。

### 3. Watch Fleet 碰撞组智能合并排序与合后提示（S6）

- **碰撞元数据与稳定排序（`watch-fleet-merge-order.ts`）**：
  - 从 `ClassifiedFleetPr.collisionGroup` 提取规范化 `collisionGroupId`、`collisionSize`、`sharedFiles`（最多 3 个文件预览）与 `siblingPrKeys`。
  - 默认开启 `collisionSafeFirst`：无碰撞独立 PR 排最前 → 碰撞组规模升序 → 共享文件数升序 → 原序稳定保序。
- **fail-closed 冲突归因与合后级联跟进（`watch-fleet-batch-merge.ts`、`WatchFleetBatchMergeDialog.tsx`）**：
  - 保持每条合并前严格调用 `getMergeInfo` 核查的不变量；当前序同碰撞组 PR 合入成功后若后续兄弟 PR 因冲突失败，记录 `affectedByMergedPrKey` 给出精准归因：daemon 错误码优先（`pr_merge_conflict` 归因；`pr_head_mismatch`、`pr_not_found`、`pr_action_forbidden` 等非冲突码不归因），通用 `github_action_failed` 与 `pr_action_unprocessable`（承载规范 REST 冲突拒绝 `Pull Request is not mergeable`）回落收紧后的多词冲突短语，并明确排除 head 变更、草稿、待满足的必过检查及其它非冲突阻塞；未知结构化错误码 fail-closed 不归因。`mergeable === 'unknown'` 或 `mergeStateStatus === 'unknown'` 仍 fail-closed 但不做同组归因；失败项重试时保留对同批更早已合入兄弟 PR 的归因。
  - 合并完成态通过 `findPostMergeAffectedSiblings` 汇总已合入碰撞组里全部仍开放的兄弟 PR（含未勾选 PR），展示「刷新列表」与一键「对受影响 PR 启动 Watch」（无任何可启动项时自动隐藏）。

## 关键设计决策与权衡

1. **S5 与 `InboxAgent.tsx` 及后端 `serve/inbox/` 完全解耦**：在 `main` 上立刻交付降噪与廉价模型剧本收益，同时与并行推进的 Inbox 第一阶段分支零冲突。
2. **S4 与 S5 统一采用瞬态切模 fail-closed**：确保廉价模型渠道不可用时绝不静默退化到昂贵主模型发送 prompt。
3. **逻辑抽离纯模块 + 极薄宿主挂载**：将 `SessionOverviewPanel.tsx`（+34 行）、`EventInboxPanel.tsx`（+18 行）和 `AutofixPrWatchesDialog.tsx`（+9 行）牢牢控制在 `ts-file-size-ratchet` 限额内。

## 约束与风险

- **穷尽式信号 switch 耦合**：`OverviewPrSignalKind` 新增 `'failingVerification'` 后，`event-inbox-presentation.ts` 的 `formatPrSignalLabel` 必须补齐对应分支，确保合并与独立拆 PR 均可通过严格 TypeScript 检查。
- **瞬态切模路由归属**：`setSessionModel` 挂在 `DaemonClient`（live-session-owner 路由）而非 `WorkspaceDaemonClient`，调用前必须校验工作区信任与会话归属。
- **零 raw-px 字号与五语种齐全**：全部新增文案按功能模块归置并补齐 EN / zh-CN / zh-TW / ru / ar 五语种，不膨胀共享 `i18n.tsx`。

## 验证计划与验收标准

1. 整仓 `npm run build` 与 `npm run typecheck` 零报错通过。
2. `packages/web-shell` 全部 S4、S5、S6 及跨片单元测试全绿，含 `i18n.test.ts`、`overview-i18n.test.ts`、`event-inbox-i18n.test.ts`、`watch-fleet-messages.test.ts` 与 `raw-px-font-size-ratchet.test.ts`。
3. `node scripts/ts-file-size-ratchet.mjs --base 7d92f69f02f2cdaa56515e7b14e3e5f360060e7e` 全部改动生产文件通过。
4. 在打包后的 Web Shell 产物上以无头 Chromium（桌面 `1280×800` + 手机 `390×844` 零横向溢出）目视验收 S4（PR 细分筛选 + 批量派发弹窗）、S5（已合入折叠组 + PR 行内剧本弹窗）和 S6（碰撞安全排序 + 碰撞标签 + 合后受影响兄弟提示卡）。
