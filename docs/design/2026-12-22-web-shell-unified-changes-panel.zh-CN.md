# Web Shell 统一 Changes 面板

语言：[English](./2026-12-22-web-shell-unified-changes-panel.md) | 中文

## 问题

Web Shell 会话右侧面板在 `+` 菜单和空态卡片中并排暴露了两个看改动的入口：

- **Changes / 文件更改**（`review`）：基于单轮工具调用（`edit` / `write_file`），
  支持展开逐行 diff（`DiffView` / `CodeMirrorDiff`）、文件树、文件预览和下载，
  但仅限单轮范围，不感知 shell 修改、commit 或 PR 边界。
- **Change overview / 变更总览**（`changeOverview`）：按 git 交付单元组织
  （`Uncommitted`、绑定 PR、未入 PR 的 loose commits），但仅是只读文件清单，
  无法点开看 diff，也无法打开文件预览。

两个入口在位置、命名和 `+/-` 图标上高度重合，同时把核心能力割裂在两处：能看
逐行 diff 的只有单轮范围，能看全会话范围的却点不开 diff。

## 目标

1. 右侧面板只保留**一个**入口与单例页签（**Changes / 文件更改**），消除重复入口。
2. 在面板顶部提供统一的范围（scope）切换条，将 git 交付单元（`Uncommitted`、按
   绑定时间倒序的绑定 PR、loose commits）与单轮工具编辑（`Turn`）融在同一面板中。
3. 复用现成只读 daemon 路由，让 git 范围具备真实可操作性：
   - `Uncommitted` 列表每行可点击展开语法高亮的逐行 diff（调用
     `workspaceGitDiffFile`），并与 `GitDiffDialog` 共享高亮渲染组件。
   - 当会话运行在已注册的工作区根目录（`gitCwd === workspaceCwd`）且该根目录被
     确认为 Git 根目录（通过 stat 确认 `.git` 存在于工作区根）时，为
     `Uncommitted`（非删除文件）与 `Commit` 行提供工作区文件预览按钮；不为仓库
     子目录工作区猜测 git 根相对路径。
4. 保持对宿主定制（`WebShellRightPanelItem`）、对话流 `TurnOutputs` 跳转、非 git
   工作区、worktree 会话以及浏览器 `localStorage` 中既有 `change_overview` 页签
   的向后兼容。

## 范围边界

- 纯 Web Shell 前端整合；不新增 daemon 路由、capability 标签或 SDK 方法。
- 保持只读；不新增 stage、commit、push 或 PR 变更操作。
- `PR` 与 `Commit` 的单文件逐行 diff 在本统一面板暂不纳入；`PR` 保留 `Open PR`
  外链（PR 面板自身的 Changes 标签页会渲染 PR 单文件 diff），`Commit` 在安全前提下
  支持打开工作区文件预览。

## 设计方案

### 入口整合与宿主定制契约

- `WebShellRightPanelItem` 联合类型同时保留 `'review'` 与 `'changeOverview'`，
  确保外部嵌入宿主与穷举测试源码兼容。只要 `rightPanel.items` 包含其中任意一个或
  两者，`ArtifactPanel` 在 `+` 菜单和空态动作中都**只渲染一个** **Changes**
  （`turnOutputs.review`）入口。
- 门控语义保持严格：
  - `items` 仅含 `'review'`：入口仅打开轮级 `Turn` 变更，绝不调用
    `useChangeOverview`。
  - `items` 仅含 `'changeOverview'`（如新建会话空白页）：入口打开统一页签并落在
    `Uncommitted`（仅 git 交付单元）。
  - `items` 同时含 `'review'` 与 `'changeOverview'`（默认配置与独立 Web Shell）：
    入口打开统一页签，同时具备 `Turn` 与 git 交付单元范围。从右边栏 `+` 菜单或
    空态打开默认落在 `Uncommitted`（若已有轮级编辑一并带入 `latestReviewChanges`，
    一键可切 `Turn`）；从对话流 `TurnOutputs` 卡片点击则默认落在 `Turn` 并展开
    目标文件。
- 若 `rightPanel.items` 不含 `'review'` 但宿主提供了回调（`onRightPanelOpen` 或
  `onFileReviewOpen`），对话流中的文件变更入口仍保留给宿主接管。侧栏菜单与空态
  入口继续严格遵循原始 `rightPanel.items`；只有宿主对具体请求返回 `false` 交还
  操作时，才打开一次内置回退的 Turn 页签。两种内置 Changes 范围都禁用时跳过恢复
  的 review 页签。
- 当单例 `Changes` 页签（`kind === 'review'`）已打开、用户再次点击对话中的某轮
  `TurnOutputs` 卡片或文件行时，更新页签的 `changes`、`selectedPath`、
  `initialScope: 'turn'` 并递增单调计数 `scopeRequestId`，面板立即切回 `Turn`
  范围并展开所选文件。

### 范围模型与排序规则

范围组装与选中回退逻辑抽在
`packages/web-shell/client/components/changes/unified-changes-scopes.ts`：

1. git 可用时，`Uncommitted` 始终排在首位。
2. 存在轮级编辑（`changes.length > 0`）时，`Turn` 紧随 `Uncommitted` 之后。
3. 绑定 PR 排在 `Turn` 之后，按绑定时间倒序（最新绑定在前，排除 `source === 'review'`）。
4. 未被 PR 覆盖的 loose commits 排在 PR 之后。

降级与界面精简规则：

- 未启用 git 总览（`!gitOverviewEnabled`）时，不渲染顶部 scope 切换条和刷新按钮，
  直接呈现轮级 diff 视图，零额外视觉负担。
- 启用 git 总览且探测结果为非 git 仓库（`gitAvailable === false`），同时存在轮级
  编辑时，自动回退选中 `Turn` 并隐藏「不是 git 仓库」提示，使非 git 工作区体验无缝。
- 当 `selectedScope === 'turn'` 时，即使 git 范围仍在加载或瞬时失败，也立即渲染
  轮级 diff，不互相阻塞；存在轮级编辑时，若 git 加载瞬时失败，原本选中的
  `Uncommitted` 也自动回退到 `Turn` 并保留刷新按钮，避免轮级 diff 不可达。
- 无轮级编辑且 git 处于非 git、加载中或失败态时，保留工具栏和刷新按钮，确保瞬时
  错误可重试恢复。

### 共享 Diff 渲染与行内交互

- 新增 `packages/web-shell/client/components/changes/GitDiffHunks.tsx`，从
  `GitDiffDialog.tsx` 提取 Shiki 双边语法高亮 diff 渲染组件，`GitDiffDialog` 与
  `UnifiedChangesPanel` 共享同一实现。
- `ChangeOverviewFile` 从 `workspaceGitDiff` 透传 `oldPath`、`isUntracked`、
  `isDeleted`；`useChangeOverview` 暴露解析后的 `gitCwd`、`refreshGeneration` 计数
  以及 `enabled` 参数（默认 `true`；为 `false` 时不发任何请求）。
- 在 `Uncommitted` 范围下，每条文件行可点击懒加载
  `workspaceGitDiffFile(file.path, file.oldPath, gitCwd, sessionId)` 并展开
  `GitDiffHunks`（二进制、截断、失败均给出明确提示）。点击刷新按钮会递增
  `refreshGeneration`，使单文件 diff 缓存失效并驱动已展开行重新拉取最新内容。
- **worktree 与子目录工作区文件预览安全边界**：`readWorkspaceFile` 相对路径绑定在
  已注册的主工作区根目录，而 git diff 路径相对仓库根目录。因此 `Uncommitted`
  （非删除文件）与 `Commit` 的行内 `Preview` 按钮仅在提供 `onOpenFilePreview`、
  `gitCwd === workspaceCwd` 且工作区根被确认为 Git 根目录（通过 stat 确认该根
  存在 `.git`）时显示；worktree 与仓库子目录工作区仍通过
  `workspaceGitDiffFile` 准确展开懒加载 diff，避免错误路径预览。

### 工作区信任边界与持久化迁移

- `ArtifactPanel` 既有的 workspace-not-found 守卫继续生效：当 `review` 页签没有
  内联记录 diffs、或宿主隐藏了 Turn 渲染，且 `!activeWorkspaceActions` 时，渲染
  缺失工作区告警，绝不针对已移除或不可信工作区调用 `useChangeOverview`。当有
  内联 diffs 但无工作区权限且 Turn 渲染启用时，强制 `gitOverviewEnabled = false`，
  保证历史 diff 可读且不发 git 请求；Turn 渲染被隐藏时显示缺失工作区告警而不是空白面板。
- `App.tsx` 恢复 `localStorage` 持久化页签时保持只读向后兼容：
  - 若持久化项为旧 `kind: 'change_overview'` 且宿主 `rightPanel.items` 不再包含
    `'changeOverview'`，直接丢弃（维持宿主关闭门禁）。
  - 否则自动迁移为统一的 `id: 'review'`、`kind: 'review'` 页签，设置
    `initialScope: 'uncommitted'`，与可能并存的旧 `review` 页签去重合并，并将
    `activeTabId: 'change_overview'` 重映射为 `'review'`。
  - `initialScope: 'uncommitted'` 或 `'turn'` 的已保存 `review` 页签在内存找不到
    轮次编辑时保留 `sourceTurnId` / `sourceToolCallIds` 与 `selectedPath`：立即显示
    `Uncommitted`，并在后台按标识加载历史 Turn。进行中请求只在发起 owner 仍有效
    时合并，切换会话后会重新请求；临时失败保留重试状态，历史返回后展开保存的
    文件。仅启用 `changeOverview` 的宿主不依赖 Turn 恢复成功即可打开 Git 视图。
  - 旧版未写 `initialScope` 的 `review` 页签在准备阶段保留“未指定”信息，由去重
    确定默认范围且不覆盖已保存的显式范围：带轮次标识的旧 `review`（含保留各自
    ID 的嵌套 `review:<session>:<turn>` 页签）即使不在活动页签也默认 `Turn`；
    活动 `change_overview` 合并后在历史加载完成时仍保持 `Uncommitted`（恢复出的
    `Turn` 仍可手动切换）。
- 在新建会话空白页（尚无 `sessionId`）打开统一 `review` 页签后，首条消息创建
  会话时，reconciliation effect 自动把 `sourceSessionId` 写入该页签，使其无需
  重开即可加载 worktree 与绑定 PR 范围。

## 风险与应对

- **大文件行数棘轮**：`ArtifactPanel.tsx` 与 `App.tsx` 均超过 5,000 行。新面板、
  范围逻辑与共享 diff 渲染均拆分到 `packages/web-shell/client/components/changes/`，
  并移除冗余的 `ChangeOverviewPanel` 分支，确保两个大文件净减少或严格受控。
- **既有 E2E 与键盘无障碍**：`Turn` 范围完整保留原 `ReviewChanges` 的 DOM 结构
  （文件行按钮、扩展名徽章、CodeMirror diff 编辑器）；scope `tablist` 保持
  roving tabindex 键盘导航（`ArrowLeft`/`ArrowRight`/`Home`/`End` 及 RTL）。
- **二级字号下限规范**：新增 CSS Modules（`UnifiedChangesPanel.module.css` 与
  `GitDiffHunks.module.css`）均采用 `--web-shell-text-*` 可缩放字号并登记到
  `secondary-typography.test.ts`。

## 验证计划

- 单元测试：
  - `packages/web-shell/client/components/changes/unified-changes-scopes.test.ts`
  - `packages/web-shell/client/components/changes/UnifiedChangesPanel.test.tsx`（含行内 `GitDiffHunks` 覆盖）
  - `packages/web-shell/client/components/artifacts/useChangeOverview.test.tsx` 与 `useChangeOverview.unified.test.tsx`
  - `packages/web-shell/client/components/artifacts/ArtifactPanel.changes.test.tsx`
  - `packages/web-shell/client/components/artifacts/ArtifactPanel.test.tsx` 与 `ArtifactPanel.shell-fidelity.test.tsx`
  - `packages/web-shell/client/components/dialogs/GitDiffDialog.test.tsx`
  - `packages/web-shell/client/components/rtl-code-direction.css.test.ts`
  - `packages/web-shell/client/components/changes/use-review-turn-history-hydration.test.tsx`
  - `packages/web-shell/client/App.test.tsx`、`App.changes-restore.test.tsx`、`App.changes-restore.history.test.tsx`、`App.changes-entry.test.tsx` 与 `AppTasksAndWorkflows.test.tsx`
  - `packages/web-shell/client/i18n.test.ts` 与 `packages/web-shell/client/styles/secondary-typography.test.ts`
- 构建、typecheck、lint、文件行数棘轮（`scripts/ts-file-size-ratchet.mjs`）与目录
  形状检查（`scripts/check-folder-shape.mjs`）。
- 真实打包构建 Web Shell 的桌面与移动端浏览器交互与视觉验收（单一 `Changes` 入口、
  范围切换、`Uncommitted` 逐行 diff 展开、`Turn` 视图）。

## 验收标准

- 右侧面板 `+` 菜单与空态仅展示一个 **Changes / 文件更改** 入口，不再出现独立的
  **Change overview / 变更总览** 入口。
- 从右侧面板打开 **Changes** 默认落在 `Uncommitted`（scope 栏包含 `Turn`、按绑定
  时间倒序的 PR 以及 loose commits）；从对话轮次卡片点击则落在 `Turn` 并展开对应文件。
- 在 `Uncommitted` 下点击文件行可展开语法高亮的逐行 diff，点击刷新可失效缓存并
  重新拉取已展开行的 diff。
- worktree 会话下 `Uncommitted` 准确展示 worktree diff，不提供误读主仓库的预览按钮。
- 持久化存储中的旧 `change_overview` 页签在启用 `changeOverview` 时自动迁移，禁用时
  正确丢弃。
- 非 git 工作区且存在本轮编辑时自动回退到 `Turn`，不弹出阻塞性的非 git 错误提示。
