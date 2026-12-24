# Web Shell 侧栏：Working 运行中会话折叠区设计

[English](2026-12-22-web-shell-sidebar-working-fold.md)

## 概述

在 Web Shell 中同时运行几十路并行会话时，大量正在自主执行、无需人工干预的会话会占满侧栏首屏，把真正需要人工处理的会话（待审批权限、待回答问题、运行报错、未读完成结果、中断待续跑）挤出视野。

本设计引入可选的 **折叠运行中会话（Fold working sessions）** 侧栏显示开关（`foldWorking`，默认关闭 `false`）：开启后，将正在运行且无需人工介入的会话收纳到各列表底部的单行紧凑 **运行中（Working）** 折叠区；一旦任一会话完成、报错或需要人工决策，立即脱离折叠区浮回活跃列表。

## 非目标

- 不改后端 / daemon 协议、不做服务端 Settlement 或 Worktree 改动。
- 不引入 Snooze（稍后提醒）或服务端持久化分组状态。
- 不破坏 `packages/web-shell` `managed-host` 零 daemon 运行时依赖边界，不增加 `/export html` 导出包字节体积。
- 开关关闭（默认 `false`）时对现有用户零行为与零 UI 变更。

## 分类与豁免规则

纯函数模块 `packages/web-shell/client/components/sidebar/working-fold.ts` 零 React、零 DOM、零网络依赖，全侧栏视图共用同一套判定口径。

### 运行中信号（Ongoing Work）

单会话满足以下任一条件即视为有进行中的自主工作：

- `hasLiveWork(session)`（`hasActivePrompt === true`、`activeWorkState === 'active'` 或 `hasRunningBackgroundTasks === true`）
- `(pendingPromptCount ?? 0) > 0`
- `backgroundTurn !== undefined`

### 人工介入与交互豁免（Exemptions）

单会话只要满足以下任一条件，就**不可**进入 Working 折叠区，必须留在活跃列表：

1. **待审批权限**：`isWaitingForPermission === true`
2. **待回答问题**：`isWaitingForUserQuestion === true`
3. **存在未决交互**：`(pendingInteractionCount ?? 0) > 0` 或 `(pendingInteractions?.length ?? 0) > 0`
4. **运行报错**：`hasTurnError === true` 或存在非空 `turnError`
5. **中断待续跑**：`needsContinuation === true`
6. **已完成未读待审阅**：`isSessionUnread(session) === true`
7. **当前正在查看的会话**：`isCurrentSession(session) === true`
8. **已置顶会话**：`session.isPinned === true` 或 `isPinnedSession(session) === true`
9. **正在内联重命名的会话**：`isEditingSession(session) === true`

注：自动退避重试中的活跃回合（`hasActivePrompt === true` 且带 `retryStatus`、无报错无人工介入）仍属于自主运行中；一旦重试耗尽转为 `hasTurnError: true`，立即浮回活跃列表。

### 父子会话树与 PR Stack 兼容

- **家族原子性**：当前列表中的父子会话树（根会话及其同列表子会话，按 `(workspaceCwd, sessionId)` 作用域匹配）作为原子单元整体归属同一分区，绝不把父子拆散到不同分区。
  - 当且仅当家族内**至少一个**成员有运行中工作（含父会话空闲但正在等待子会话运行完成），且**没有任何**成员命中豁免条件时，整个家族归入 **Working**。
  - 即使父会话正在运行，只要任意子会话存在待审批、待提问、报错、未读完成、当前查看、已置顶或重命名中，整个家族必须留在活跃列表。
  - 父会话不在当前列表中的孤儿子会话按单成员单元独立判定。
- **PR Stack 信息保持**：`useSessionTree` 与 `deriveSidebarStacks` 仍基于完整工作区页数据推导 `stackPosition`、`stackSize` 与 `stackChain`。同父子会话 Stack 随家族整体保留顺序；顶层 Stack 成员即使有兄弟折叠进 Working，仍保留完整正确的 Stack 标识。
- **顶层家族计数**：折叠头显示 `workingRootCount`（Working 区的顶层家族数），与展开后看到的顶层行数严格一致，避免展开子会话造成计数波动。
- **精准唤醒回顶部**：分区结果完全由实时会话快照纯函数派生，不存在陈旧缓存；任一 Working 会话一旦完成（`hasActivePrompt: false` / 未读）、报错或触发权限/提问请求，下次渲染立即脱离 Working 浮回活跃列表。

## 视图覆盖与边界处理

开启 `foldWorking` 时覆盖侧栏全部活跃列表视图：

| 视图表面                                 | 折叠持久化 Scope ID                 | 说明                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主工作区（`WebShellSidebar`）            | `ws:${primaryWorkspaceExpansionId}` | 覆盖平铺列表、颜色/命名/定时任务分组、Channel 分组。进入批量选择模式（`selectionMode`）时自动暂停折叠，保证全选与多选可见性一致。                          |
| 次工作区（`WorkspaceSection`）           | `ws:${storageId}`                   | 仅对已信任工作区且非批量选择模式生效（`!readOnly && !selectionToggle`）。通过 `WorkspaceGroup` 的中立 `footer` 插槽渲染在 `Show more` / `Load more` 之后。 |
| 近期会话（`RecentSessions`）             | `recent`                            | 对可渲染条目（已过滤掉置顶与跳过项）分区；展开时同步可见行 key；`selectionMode` 激活时暂停折叠，保证可选中行全部可见。                                     |
| 无工作区会话（`StandaloneRecents`）      | `standalone`                        | 仅作用于活跃列表（`archiveState === 'active'`），不影响已归档列表。                                                                                        |
| 按活动日期分组（`ActivityDateSessions`） | `activity-date`                     | 在日期分桶前统一抽离 Working，在底部仅渲染一个聚合 Working 折叠区，避免 4 个日期组重复出现 4 个折叠头。                                                    |

关键边界保护：

- **零空态占屏**：当 `workingRootCount === 0` 时，`WorkingSessionsFold` 直接返回 `null`（不生成任何 DOM）。
- **杜绝误报空列表**：当列表内全部会话都折叠进 Working 时，不显示 `"No sessions"` / `"暂无会话"` 空态提示。
- **搜索自动展开（带搜索查询的组件表面）**：当列表表面通过既有搜索属性接收到激活的查询时（`WorkspaceSection.searchQuery` 或活跃 `StandaloneRecents.searchQuery`），`WorkingSessionsFold` 强制展开（`forceExpanded`）以直接呈现匹配项，且不改写用户的持久化收起偏好；清空查询后自动恢复原状。在当前交付的 Web Shell 中，全局搜索是独立的 `SessionSearchDialog`（自带结果列表），侧栏列表不会收到内联搜索查询；Recent 与按活动日期视图同样没有内联搜索输入。
- **活跃预览配额隔离**：主列表的 `SIDEBAR_SESSION_PREVIEW_LIMIT` 仅统计活跃会话，避免运行中会话挤占预览名额。
- **平铺与分组统一单次家庭归类**：`WorkspaceSection` 与主侧栏均基于完整目录只做一次家庭分区（含置顶会话），再从活跃结果按可见集过滤出平铺行、Ungrouped、分组与 Channel 分组，确保置顶家族成员在平铺和分组布局下一致豁免整个家族。
- **已知分组稳定登记**：主侧栏用折叠前的完整目录派生并登记已有分组 id，避免某分组仅因会话被折叠而暂时消失、在会话清醒为待审批/报错时被误判为新分组自动收起并持久化。
- **编辑期间临时展开分组**：当正在重命名的会话移回一个已收起的分组时（如从 Working 折叠区发起重命名），该分组临时展开显示而不改写已持久化的收起偏好；完成或取消重命名后恢复用户原偏好。
- **仅 Recent 宿主重命名扩展预览**：当内联重命名由 Recent 承载（`editingRecent`）时，超出预览配额的豁免编辑行会扩展预览覆盖该行并同步 `visibleKeys`；工作区宿主重命名不会扩展 Recent 预览或隐藏 `Show more`。
- **按活动日期分组编辑展开**：在按活动日期分组视图中，承载当前内联重命名的日期组临时展开且不改写其收起偏好，保存/取消后恢复；由 Recent 承载的重命名（`editingRecent`）不会展开或改变日期组。
- **编辑身份按工作区作用域匹配**：`WorkspaceSection` 以 `(workspaceCwd, sessionId)` 匹配当前内联重命名，其他工作区的同 ID 会话既不会触发展开分组，也不会被错误移出 Working 折叠区。

## UI 极简纪律与持久化

- **显示选项开关**：在桌面端 `SessionSortMenu`（`DropdownMenuCheckboxItem`）与移动端 `SessionSortSheet`（`menuitemcheckbox`）的「显示选项」中提供 `Fold working sessions` / `折叠运行中会话` 开关；持久化键为 `web-shell:session-fold-working`（默认 `false`），点击「恢复默认」时同步复位为 `false`。
- **折叠态跨刷新持久化**：在 `collapsedSessionSections.ts` 中以 `qwen.web-shell.sidebar.expanded-working-sections` 记录**已展开**的 scope ID 集合（`readWorkingSectionExpanded` / `writeWorkingSectionExpanded`）。Working 折叠区默认**收起**，用户主动展开的分区跨刷新保持展开，不同工作区/视图互不覆盖。
- **严格单行紧凑折叠头**：复用 `.sessionGroupHeader` 视觉语言（桌面端单行 32px；手机抽屉与粗指针端 `min-height: var(--sidebar-touch-target)` 40px 单行触摸目标）。仅包含 8px 柔和状态圆点、短标题（`Working` / `运行中`）、内联计数（`· N`）与展开箭头——无副标题、无常驻大徽章、无旋转动画噪音、无卡片边框。
- **i18n 与导出包体积保护**：在 `working-fold-messages.ts` 补齐 6 种语言（`en`、`ja`、`zh-CN`、`zh-TW`、`ru`、`ar`）共 2 个文案 key（`sidebar.foldWorking`、`sidebar.workingSection`），并配空 `working-fold-messages.transcript-stub.ts` 注册至 `vite.lib.config.ts` 的 `TRANSCRIPT_STUBS`。

## 验收标准

1. 纯函数单测覆盖运行中判定、全部 9 条豁免规则、父子家族原子性（运行中父+需关注子、空闲父等运行中子、未读子、当前选中子、孤儿子）、跨工作区作用域隔离以及精准唤醒回顶部状态迁移。
2. 组件与集成单测覆盖：
   - 默认关闭态零渲染、零顺序影响；
   - 桌面菜单与手机端 Sheet 开关切换、持久化及「恢复默认」复位；
   - 无 Working 会话时零渲染；
   - Working 折叠区默认收起、展开/收起跨刷新持久化；
   - 全部会话均为 Working 时不误显空态提示；
   - 列表表面收到激活的搜索查询时强制展开且不污染持久化状态；
   - Stack 元数据跨折叠区完整保留；
   - 移动端与粗指针 CSS 契约（`min-height: var(--sidebar-touch-target)` 与单行截断）；
   - 6 语言 i18n 完备性与空 transcript stub 校验；
   - `sidebar-core` 及 `chat-core` / `managed-host` 零 daemon 边界测试持续通过。
3. 受影响包构建、`build:managed-host`、typecheck、lint、format 检查与全部相关单测通过。
