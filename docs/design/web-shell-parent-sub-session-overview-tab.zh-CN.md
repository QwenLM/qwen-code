# Web Shell 会话内子会话总览迁入右侧工作面板 Tab

[English](./web-shell-parent-sub-session-overview-tab.md)

## 背景

此前在父会话内点击「会话总览」（`composer-fleet-open-overview`）时，`ParentSubSessionOverview` 以模态 `<Dialog>`（`sm:max-w-5xl`）弹出。在多子会话协同场景下，弹出框形态存在四个实际痛点：

1. **连续巡检割裂**：在 `parentScope` 模式下点击任意子会话行会在右侧 `ArtifactPanel` 打开该子会话，但模态框遮住了背后面板，迫使 `ParentSubSessionOverview` 在 `onOpened: close` 时直接关闭弹窗。逐个排查多个子会话时，每次都要重新打开弹窗，搜索词、状态筛选、勾选与滚动位置全部丢失。
2. **遮挡父会话上下文**：模态框覆盖父会话消息区与输入框草稿，无法边对照父会话上下文边分诊或决定追派内容。
3. **弹窗套弹窗**：`SubSessionsOverview` 内部的批量追派（`<Dialog>`）与批量停止确认（`<AlertDialog>`）本身是弹窗，外层再包一层 `<Dialog>` 导致模态层级过重。
4. **心智分裂**：同一会话内右侧 320px `EnvironmentPanel` 已展示轻量 `SubSessionFleetPanel`，完整搜索与批量操作却另起模态框，二者缺少顺畅的衔接入口。

## 目标

- 将父会话级子会话总览作为一等 Tab（`kind: 'sub_sessions'`）托管在现有右侧工作面板 `ArtifactPanel`（`RightPanelShell`）中。
- 在总览 Tab 中点击打开子会话时，于同一右侧面板新开 `session` Tab 并**保持总览 Tab 打开且挂载保活（非激活时 `hidden`）**，切回总览 Tab 时保留搜索词、筛选条件、多选状态与滚动位置。
- 复用现有右侧面板的桌面停靠、宽度拖拽（最小 `320px`、默认 `500px`）、一键全屏展开与窄屏 `<Drawer>` 能力，不新增第三个独立侧边栏槽位。
- 让 `SubSessionsOverview` 支持容器宽度自适应（`@container (max-width: 680px)`），确保 320–680px 停靠/抽屉宽度下无横向溢出，拉宽或全屏时自动恢复桌面横排布局。
- 在 `EnvironmentPanel` 的「子会话」分区头增加直达入口（`environment-sub-sessions-open-overview`），使 320px 轻量集群摘要能一键升级到完整总览与批量操作 Tab。
- 延续原有无打扰约束：打开/关闭不改 URL、不清空未发送父会话草稿、短暂断连保持打开、身份/工作区/锁定/所有权失效时自动清理，且懒加载失败被隔离在 `PageBoundary` 内。

## 非目标

- 不新增第三个独立侧边栏，也不拓宽 `EnvironmentPanel` 的 320px 固定宽度。
- 不改动全局顶层「会话总览」页面（`activePanel === 'sessions'`）及其 `OverviewWithSideSession` 左右分栏。
- 不修改后端 daemon 协议，也不新增 `WebShellRightPanelItem` 显式配置项（保持宿主定制向后兼容，与 `artifacts`、`context_usage`、`token_usage`、`team`、`swarm` 一致）。

## 设计决策

### 1. Tab 契约与兄弟模块拆分

为满足 `App.tsx` 与 `ArtifactPanel.tsx` 的大文件净增行数棘轮限制，将 Tab 契约与宿主视图提取到独立兄弟模块：

- `packages/web-shell/client/components/overview/sub-sessions-overview-tab.ts`：
  - 定义 `SubSessionsOverviewPanelTabData`：`{ id: 'sub-sessions:<sessionId>', kind: 'sub_sessions', title, sessionId, workspaceCwd }`。
  - 提供纯函数：`subSessionsOverviewTabId`、`parsePersistedSubSessionsOverviewTab`、`serializePersistedSubSessionsOverviewTab`、`restoreSubSessionsOverviewTab`、`isSubSessionsOverviewTabValid`。
- `packages/web-shell/client/components/overview/SubSessionsOverviewTabHost.tsx`（及 `.module.css`）：
  - 导出 `SubSessionsOverviewTabIcon`（`GitForkIcon`）与 `SubSessionsOverviewTabHost`。
  - 提供占满高度的纵向 Flex 容器（带 `container-type: inline-size`），内包 `<PageBoundary onBack={() => onCloseTab(tab.id)}>` 与 `<SessionOverviewPanel parentScope={...} pollingPaused={!active} />`。
  - 点击打开子会话时向 `onOpenSessionInPanel` 传入 `{ isCurrent }`（结合组件挂载状态与 `useDaemonSessionOwnerGuard`），**不再传入 `onOpened: close`**，从而保留总览 Tab。
  - 在显式打开或重复触发时将焦点移入总览搜索框（不可用时回退到宿主容器）；焦点请求 `{ tabId, seq }` 与该 Tab 绑定。

### 2. `ArtifactPanel` 保活渲染

- 在 `ArtifactPanel` 中为 `activeTab?.kind === 'sub_sessions'` 启用 `bodySideTask`（去掉外层 padding 与滚动，由宿主内部固定搜索栏并让列表独立滚动）。
- 参照 `files` 与 `web_preview` Tab，将已打开的 `sub_sessions` Tab 以 `<div className="h-full" hidden={tab.id !== activeTab?.id}>` 形式保持挂载。
- 由于 `SubSessionsOverview` 在 `parentScope` 模式下将 `discoveryCards` 置空，保活宿主会传入 `pollingPaused={!active}`，使面板的列表、实时状态与状态轮询在隐藏时保持空闲；行数据仍由父会话的 `tasks` 实时属性驱动，搜索、筛选、勾选与滚动位置在切换子会话 Tab 后保持。
- 宿主会把 `App.tsx` 传入的上下文（含内联 `refresh` 闭包）归一化为稳定对象并对自身做 memo，使挂载保活但隐藏的总览不会因无关的 App 重渲染（例如流式 token）而重渲染，同时始终调用最新的 `refresh`。

### 3. 生命周期、持久化与工作区锁定

- `useParentSubSessionOverview`（`App-parent-sub-session-overview.tsx`）改为管理 `ArtifactPanel` 的 `sub_sessions` Tab 打开、聚焦请求与失效清理：
  - 仅在 `!managedMode`、`status === 'connected'`、存在 `sessionId`/`workspaceCwd` 且满足 `(!lockedWorkspaceCwd || lockedWorkspaceCwd === workspaceCwd)` 时提供 `open`。
  - 短暂断连（`status === 'disconnected'`）时 `open` 变为 `undefined`，已打开的 `sub_sessions` Tab 保持开启。
  - 当前会话发生 `managedMode` 切换、`workspaceCwd` 变更、`lockedWorkspaceCwd` 不匹配或 `owner.isCurrent() === false` 时关闭失效的 `sub_sessions` Tab；`utils/composerTasks.ts` 的 `lockedWorkspaceTabs` 同步过滤不匹配的 `sub_sessions` Tab。
  - 切换会话时继续交由 `App.tsx` 按会话保存/切换 `ArtifactPanel` 状态，不误删原会话已保存的 Tab。
  - 焦点请求携带 `{ tabId, seq }` 且只由匹配的 Tab 消费，避免会话切换后重新挂载的宿主误消费其他会话的请求。
- 持久化遵循 `team` / `swarm` / `artifacts` 模式：`localStorage` 仅记录 `{ id, kind: 'sub_sessions', title, sessionId, workspaceCwd }`，恢复时校验 `!managedMode`、与当前会话 `sessionId`/`workspaceCwd` 一致且符合工作区锁定约束。

### 4. 容器宽度自适应布局

- 在 `SubSessionsOverview.module.css` 的 `.root` 增加 `width: 100%; container-type: inline-size;`：在 `@container (max-width: 680px)` 下收紧内边距与批量操作栏对齐并保留桌面停靠的三列紧凑排布（避免单个图标白占一行），在 `@container (max-width: 390px)` 下将 `.rowActions` 折至第二行以适配极窄拖拽与移动端抽屉。
- 桌面停靠（`320–680px`）与移动端抽屉（`359px`）均无横向溢出；向右拉宽超过 `680px` 或点击全屏后自动恢复桌面横排展示。

### 5. 入口与无障碍

- `ComposerTaskChips` 的两个 `composer-fleet-open-overview` 入口（集群弹层内按钮与全部确认后的独立芯片）移除 `aria-haspopup="dialog"`，与右侧 Tab 行为一致。
- `EnvironmentPanel` 的「子会话」分区头增加可选 `onOpenSubSessionsOverview` 动作按钮（`data-testid="environment-sub-sessions-open-overview"`，沿用定时任务分区的 `sectionHeaderRow` + `sectionHeaderAction` 样式）。
- 从触发按钮打开面板（当 `ArtifactPanel` 此前关闭）时在 `artifactPanelTriggerRef` 记录触发元素；无论是抽屉模式还是桌面停靠模式，关闭面板后若触发按钮仍挂载则恢复焦点到该按钮，若触发按钮已消失（例如子会话全部清空）则回退聚焦到输入框。
- 从总览打开子会话会使宿主隐藏，持有焦点的行按钮会失去焦点落到 `document.body`；打开成功后宿主会把焦点移到同一面板中新选中的 Tab，保持键盘用户方向感。

## 验收标准

1. 从 `ComposerTaskChips`（活跃集群弹层或确认异常后的独立芯片）及 `EnvironmentPanel` 点击「会话总览」，均在 `ArtifactPanel` 打开并聚焦「子会话」Tab，不改 URL、不丢失父会话未发送草稿。
2. 在总览 Tab 点击子会话行时，于同一 `ArtifactPanel` 新开对应 `session` Tab 且总览 Tab 保持打开；切回总览 Tab 后搜索词、筛选条件、多选状态与滚动位置完整保留。
3. 桌面停靠（`1280×820` 默认 `500px`）、最窄拖拽（`320px`）、全屏及移动端抽屉（`375×760` 暗色主题）均无横向溢出或按钮被裁切。
4. 批量追派 `<Dialog>` 与批量停止 `<AlertDialog>` 在停靠、抽屉与全屏状态下均正常叠在面板上方，无弹窗套弹窗。
5. 短暂断连保持 Tab 打开；工作区锁定不匹配、会话所有权失效或切入 `managedMode` 时自动清理；懒加载失败隔离在 `PageBoundary` 内且点击返回可关闭该 Tab。
6. 关闭由触发按钮打开的 `ArtifactPanel` 时，触发按钮仍在 DOM 中则焦点回到触发按钮，已卸载则回退至父会话输入框。
7. 总览在子会话标签页背后隐藏时，除应用自身基线外不产生任何会话列表或状态轮询（由父会话总览 E2E 固定）。
