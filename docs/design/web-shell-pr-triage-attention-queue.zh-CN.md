# Web Shell 跨工作区 PR 交付作战室与全局待我处理队列（Attention Queue）

[English](web-shell-pr-triage-attention-queue.md) | [简体中文](web-shell-pr-triage-attention-queue.zh-CN.md)

状态：已实现

## 问题背景

当单台 Qwen Code daemon 作为高并发批处理引擎同时驱动数十个已注册工作区、并行会话、子会话与开放 PR 时，逐个点进聊天窗巡检效率极低——尤其是在手机端窄屏场景下，用户直接通过 Web Shell 替代 GitHub 做判断与决策：

1. **阻塞项分散在各工作区中**：等待工具审批、等待 `AskUserQuestion` 回答、本轮执行报错以及需要人工决策的 PR（Changes Requested、未解评审线程、合并冲突）埋在侧栏各自的工作区行内，用户只能逐个翻找才能发现被卡住的会话。
2. **缺少跨工作区 PR 交付分诊视图**：单会话上虽能看到关联 PR 活动状态（`DaemonSessionSummary.prs[].activity`），但缺少面向交付决策的跨工作区分桶视图（可直接合并 / 需回应评审 / CI 失败 / 落后或冲突 / 检查进行中 / 已合并待收尾）。
3. **PR 合并后的收尾操作繁琐且存在误删风险**：PR 合入或关闭后，归档会话与移除关联 worktree 需要跨多个弹窗手动操作，且缺少前置安全检查预览来避免误删包含未提交改动的 dirty worktree。
4. **移动端可用性不足**：依赖悬停展示（hover-only）的摘要与过小的点击热区使手机（如 `390×844`）单手巡检与处置十分困难。

## 目标

- 提供**零占位全局待我处理粘性顶条（`AttentionQueueBar`）**与 **Queue Mode 聚焦抽屉（`AttentionQueueDrawer`）**，在不增加额外后台轮询的前提下跨全部已加载可信工作区聚合阻塞态。
- 支持在 Queue Mode 抽屉内**原地批准/拒绝权限**、处理完成后**自动推进到下一条**，并可一键跳转到对应会话。
- 提供**跨工作区 PR 交付作战室（`PrTriagePanel`）**，以「会话 × PR」聚合所有工作区关联 PR，按 6 个决策分桶展示，支持按桶/按工作区筛选、单条/批量刷新 PR 快照、一键跳转会话，以及针对已合并/已关闭 PR 的安全**一键收尾（Closeout）**预览与分步执行。
- 保持**纯 Web Shell 前端实现**，全部核心模块收口在 `packages/web-shell/client/components/triage/`，`App.tsx` 净增严格 ≤ 25 行、`WebShellSidebar.tsx` 净增严格 ≤ 15 行，守住 TypeScript 文件行数棘轮余量。
- 独立拆分 `triage-messages.ts` 国际化目录及 `.transcript-stub.ts`，确保只读 `/export html` 转录 JS 产物不引入任何分诊文案与组件代码，并补齐 Web Shell 全部 5 个 locale（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

## 范围与正交边界

- **范围内**：
  - 新建目录 `packages/web-shell/client/components/triage/`，包含纯数据模型、异步动作编排、hooks、UI 组件、独立 i18n 模块与 transcript stub，以及按主题拆分的单元/DOM 测试。
  - 在 `SessionCatalogStore` 上新增轻量只读观测接口（`subscribeAnyWorkspacePages`、`peekAllLoadedActiveSessions`），使全局 Attention Queue 直接复用已加载目录页和 live-state 增量更新，零额外 HTTP 轮询。
  - 在 `packages/web-shell/client/App.tsx`、`packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`、`packages/web-shell/vite.lib.config.ts` 以及 5 个 `i18n*.ts` 入口做最小接线。
- **明确排除（与并行工作及在途 PR 正交）**：
  - 不修改 `SessionPrHeaderStatus.tsx`、`SessionOverviewPanel.tsx`、`SplitView.tsx`、`GitWorktreesDialog.tsx`、`DaemonStatus*.tsx`、`EnvironmentPanel.tsx`、`packages/sdk-typescript/**`、`packages/cli/**`。
  - 绝不自动使用 `--force` 删除 worktree；dirty、locked、受保护或状态不可读的 worktree 一律默认严格跳过。

## 架构与设计决策

### 1. 数据聚合与工作区作用域隔离

- **全局 Attention Queue（被动订阅、零额外轮询）**：
  - 通过 `useSyncExternalStore` 订阅 `SessionCatalogStore` 的单调 `pagesVersion`，任意已加载工作区目录页或 live-state 补丁落地时立即刷新。
  - 严格遵守工作区信任边界与宿主锁定：`lockedWorkspaceCwd` 生效时仅聚合锁定工作区，未受信任（untrusted）工作区一律排除。
  - 每个 `(workspaceCwd, sessionId)` 行按「无 cursor 的列表头最优先（先于任何续页切片，包括归属工作区自己的切片）→ 归属列表优先于从其他工作区页合并来的行 → commit 序号」排序。cursored 页的行受 cursor 边界围栏，因此后取到的续页切片绝不能把列表头已清除的阻塞态复活；仅存在于续页切片的会话仍会被纳入。
  - 分阶段 reconcile 提交（`commitWorkspaceRefresh`）与页面提交、live-state 补丁推进同一个 any-page 版本号，因此即使到达的 live-state 载荷已与新列出的阻塞态一致，新条目仍会唤醒队列。
  - 按需详情读取以条目的稳定 id 为键，因此无关的易变 live-state 补丁不会取消在途补全、让聚焦卡片永久停在加载态。
  - 跨活跃（非归档）会话聚合四类阻塞态：
    1. `permission`（`pendingInteractions` 中 `kind === 'permission'`，或 `isWaitingForPermission === true`）
    2. `question`（`pendingInteractions` 中 `kind === 'user_question'`，或 `isWaitingForUserQuestion === true`）
    3. `turn_error`（`hasTurnError === true` 或存在 `turnError`）
    4. `pr_decision`（开放的交付 PR，排除 `source === 'review'`，满足 `reviewDecision === 'changes_requested'`、`unresolvedReviewThreads > 0`、`mergeable === 'conflicting'` 或 `mergeStateStatus === 'dirty'`）
  - 按 `(priority asc, updatedAtMs desc, sessionId asc, id asc)` 确定性排序，确保待审批排在最前、刷新时不跳卡。
- **PR 交付作战室（跨工作区主动视图）**：
  - 打开作战室页面时，主动加载主工作区（或锁定工作区）及所有已注册可信非主工作区（复用 `useOtherWorkspaceSessions` / `useSessionCatalogQueries`），按 `${workspaceCwd}\0${sessionId}` 去重会话、按 `${workspaceCwd}\0${sessionId}\0${pr.number}` 去重 PR 条目。
  - 过滤纯评审提及的 PR（`pr.source === 'review'`），与 `useChangeOverview.ts` 保持一致。
  - 施加与 Attention Queue 相同的逐行信任门：由于 daemon 会把其他工作区的活跃行合并进主工作区页，已注册但不受信任的工作区绝不会成为可操作的 triage 卡片、工作区筛选项或会话跳转目标。

### 2. Attention Queue 顶条与 Queue Mode 聚焦抽屉

- **无阻塞零占位**：当阻塞队列为空时，`AttentionQueueBar` 直接返回 `null`（0 DOM 节点、0px 高度，不产生常驻视觉噪声）。
- **粘性顶条**：非空时挂载于 `contextShell` 内 `contextBody` 上方，展示阻塞总数徽标、按类别计数 chips（点击可直接定位到该类别第一条进入抽屉）以及存在 PR 决策项时的作战室快捷入口；所有可点控件满足 ≥ 44px 触控热区高度。
- **Queue Mode 聚焦抽屉**：
  - 复用共享 `components/ui/drawer`（经 `useWebShellPortalRoot()` 挂载到 portal root，兼容 Shadow DOM 与语义色 token）。
  - 单条聚焦卡片展示：进度 `1 / N`、所属工作区与会话标题，底部单手可触达的「上一条 / 跳过 / 下一条」导航栏。
  - **按需详情补全**：轻量 live-state 仅同步布尔标志位（`isWaitingForPermission`、`isWaitingForUserQuestion`、`hasTurnError`）。当聚焦卡片缺少内嵌 `pendingInteractions` 或 `turnError` 时，抽屉按需调用 `client.sessionStatus(sessionId)`（带加载态与重试）补全工具名称、命令/参数摘要、审批选项、问题预览或错误详情。
  - **原地权限审批**：能力包含 `session_permission_vote` 时调用 `client.respondToSessionPermission(sessionId, requestId, response)`（旧 daemon 降级调用 `client.respondToPermission(requestId, response)`），随后刷新工作区目录、在本地标记已处理并自动推进到下一条待处理项；遇到 404（`accepted === false`，表示已在别处处理）同样按已解决推进，避免卡死队列。

### 3. PR 交付作战室分桶与操作

PR 状态解析直接复用 `utils/prAttention.ts` 的 `derivePrAttention`，保证可合并、冲突、落后、CI 与未解线程语义与全站保持单一事实来源：

| 分桶                               | 优先级 | 分类规则                                                                                      |
| ---------------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| `ready`（可直接合并）              | 0      | 开放交付 PR 且 `derivePrAttention().isMergeReady === true`                                    |
| `needs_review`（需回应评审）       | 1      | 开放交付 PR 且 `reviewDecision === 'changes_requested'` 或 `unresolvedReviewThreadsCount > 0` |
| `ci_failing`（CI 失败待修）        | 2      | 开放交付 PR 且 `hasFailingCi` 或 `failingChecksCount > 0`                                     |
| `behind_or_conflict`（落后或冲突） | 3      | 开放交付 PR 且 `hasConflict`、`mergeStateStatus === 'dirty'` 或 `isBehind`                    |
| `checks_pending`（检查进行中）     | 4      | 其余开放交付 PR（检查进行中、草稿、待评审、合并规则阻断或尚未首次同步）——绝不静默丢弃         |
| `closeout`（已合并待收尾）         | 5      | `state === 'merged'` 或 `state === 'closed'` 的交付 PR                                        |

- 每张卡片**原地直接展示全部有效信号徽章**（无 hover-only 隐藏信息），确保手机（`390×844`）与桌面均一眼可读。
- **单条与批量刷新**：复用 `components/sidebar/session-pr-refresh.ts` 的 `resolveSessionPrWorkspaceScope` 与 `createSessionPrRefreshAction`，严格按工作区信任/作用域校验；批量刷新限制并发为 3、展示实时进度（`N/M`）并逐项保留失败提示。

### 4. 已合并/已关闭 PR 的安全一键收尾（Closeout）

- **执行前只读预览（`probePrCloseoutPreview`）**：
  - 先通过 `resolveSessionPrWorkspaceScope` 校验作用域；unknown 或 untrusted 工作区直接拒绝，绝不回退到 primary runtime。
  - 步骤 1（归档会话）：检查会话是否未归档且支持 `session_archive`（非主工作区还要求 `workspace_qualified_rest_core`）。
  - 步骤 2（移除干净 worktree）：若存在 `session.worktree?.path` 且未标记 `worktreeRemoved`，通过 `client.workspaceByCwd(scope.cwd)` 依次查询 `workspaceGitWorktrees()` 与 `workspaceGitWorktreeStatus(path)`，严格执行安全判定：
    - 受保护（`isMain`、`isWorkspace`、`bare`）、已锁定（`locked`）、状态不可读（`!status.available`）或脏工作树（`staged + unstaged + untracked + conflicted > 0`）均标记为**跳过**，并展示明确原因与未提交变更计数。
    - 已不在 git worktree 列表中的路径标记为 `already_removed`。
    - 仅当未锁定、非受保护、状态可读且变更数为 0 时才标记为 `removable_clean`。
- **分步执行（`executePrCloseout`）**：
  - 步骤 1 在所属工作区调用 `archiveSessionsData([sessionId], { requireIdle: true })`；步骤 2 **仅在 `removable_clean` 时**调用 `workspaceGitRemoveWorktree(path, { force: false })`，绝不传 `force: true`。
  - 执行时重新校验归档能力：若预览后 daemon 失去 `workspace_qualified_rest_core`，非主工作区归档会以 `archive_unsupported` 跳过，绝不回退到主客户端。
  - 逐项回报执行结果（成功 / 已跳过及原因 / 失败及错误文案），刷新工作区目录，并在归档当前打开会话时通知上层退出该会话。

## 约束与风险

- **文件行数棘轮**：`App.tsx` 距上限余量紧张。所有状态协调、抽屉/顶条渲染与全页壳均收口在 `components/triage/TriageWorkspaceMount.tsx`，确保 `App.tsx` 净增 +25 行（≤ 25）、`WebShellSidebar.tsx` 净增 +15 行（≤ 15）。
- **转录导出体积门**：`packages/web-templates` 对只读转录导出 JS bundle（`export-transcript-document.js`）设有严格字节门限，伴随的组件样式表单独记录但不设预算。在 `vite.lib.config.ts` 中将 `triage-messages.ts` 映射到 `triage-messages.transcript-stub.ts`，可使全部分诊文案与组件不进入 JS 产物（仅保留 i18n spread 接线，约 165 字节）。Tailwind 的源码扫描仍会识别 `components/triage/**` 中用到的工具类并写入共享组件样式表，转录构建将其抽到 `export-transcript-document.css`；已验证合并树上转录入口总计 +8,618 字节（CSS +8,453、JS +165），仍处于 JS 门限之内，且分诊文案确认缺席。
- **控制字符安全**：所有外部可控文本（会话标题、工具名、命令输入、错误文案、worktree 路径）渲染前均经控制字符净化处理。
- **预览与执行之间的竞态**：若 worktree 在预览后、确认前产生新改动，固定传 `force: false` 可保证 daemon 拒绝删除而不会丢弃未提交工作，对话框将清晰回报步骤 2 拒绝结果且不掩盖步骤 1 归档成功。

## 验证计划与验收标准

1. **纯模型单测（`triage-model.test.ts`）**：覆盖全部 6 个 PR 分桶、多信号优先级、`source: 'review'` 过滤、确定性排序、跨工作区 Attention Queue 聚合、权限选项解析与全部 worktree 安全分类。
2. **动作编排单测（`triage-actions.test.ts`）**：覆盖跨工作区 `respondToSessionPermission` 与旧版降级、404 视为已处理、按工作区归档与干净 worktree 移除（`force: false`）、严格跳过 dirty/locked/protected/unknown worktree，以及 unknown/untrusted 工作区的拒绝、daemon 缺少 `workspace_qualified_rest_core` 时非主工作区拒绝走旧版归档接口（绝不回退 primary），以及预览与执行之间该能力消失时同样拒绝回退。
3. **i18n 对齐与 stub 单测（`triage-messages.test.ts`）**：通过 `getTranslator` 与 `lazyCatalogs` 逐 key 校验 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`，校验参数插值、`zh-TW` 零简体专用字及 transcript stub 为空对象。
4. **组件 DOM 测试（`AttentionQueue.dom.test.tsx`、`PrTriagePanel.dom.test.tsx`）**：覆盖零阻塞零占位、跨工作区聚合、Queue Mode 按需补全 + 原地审批/拒绝 + 自动推进 + 跳过恢复、在途补全不被无关 live-state tick 打断、6 分桶与工作区筛选、合并进来的不受信任行被排除出卡片/筛选/跳转、单条/批量刷新、Closeout 预览与 dirty 跳过、44px 触摸热区语义及非英语（`zh-CN`）渲染。
5. **被动观测存储单测（`session-catalog-store.attention-peek.test.ts`）**：覆盖无 cursor 的列表头优先于后取到的续页切片、仅存于切片的会话仍被纳入、归档查询与归档行被跳过、外来行保留自身工作区归属，以及 live-state 补丁、摘要元数据补丁、缓存过期释放与 dispose 均触发 any-page 订阅且两次变更之间快照稳定。
6. **仓库门禁与真实浏览器截图**：通过 `npm run build`、`npm run typecheck`、`oxlint` + `eslint`、`prettier --check`、`scripts/tests/ts-file-size-ratchet.test.js`、`.github/scripts/check-test-file-size.mjs`，并在桌面端与手机窄屏（`390×844`）真实浏览器截取前后对比截图验收。
