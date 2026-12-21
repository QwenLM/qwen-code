# Web Shell Split View 改进 — 切片 1：头部状态、返回语义、快捷键与 Picker 体验

[English](2026-12-10-web-shell-split-view-slice1-ux.md) | [简体中文](2026-12-10-web-shell-split-view-slice1-ux.zh-CN.md)

**状态：** 已实现
**日期：** 2026-12-10
**范围：** `packages/web-shell`（Split View 体验改进切片 1）

## 1. 问题背景与现状

Web Shell 的 Split View 允许用户并排监控并操作最多 `MAX_SPLIT_PANES`（6）个会话，但在日常高频使用中仍存在以下体验断层：

1. **每个窗格头部重复渲染全局二维码按钮：** `App.tsx` 在 `defaultPaneHeaderActions` 中渲染了 `LocalControlQrButton`，导致挂载 N 个窗格时出现 N 个完全相同的全局「移动访问」二维码图标。
2. **窗格头部可扫视性不足且缺少快捷恢复入口：** `ChatPane` 头部目前只显示工作区标签与标题（运行状态、git 分支、PR 状态都需要 hover 触发 `SessionDetailsTooltip` 才能看到）；没有从单个窗格一键切回单会话视图的入口；`.connectionError` 连接异常横幅也没有重连按钮。
3. **工具栏返回按钮无条件跳往 Session Overview：** `App.tsx` 中的 `handleSplitExit` 始终调用 `openPanel('sessions')`，即使用户是从单聊页通过侧栏按钮、`Cmd/Ctrl+\` 或侧栏会话菜单进入分屏，点返回也会被迫跳去 Session Overview。
4. **`Cmd/Ctrl+\` 快捷键不可反向关闭且缺少分屏内基础导航快捷键：** 在分屏内再次按下 `Cmd/Ctrl+\` 无效，无法切回原视图；在分屏内跳往下一个待审批窗格或在窗格间切换时也必须依赖鼠标点击。
5. **最大化窗格后切换目标成本高：** 最大化单个窗格会隐藏其余窗格，切换到另一个最大化窗格必须先「还原 → 找目标窗格 → 再最大化」。
6. **`+ 添加会话` Picker 功能单一：** 当前 `SplitView.tsx` 中的选择器只是一个无搜索、无方向键导航、无运行态/更新时间元信息的纯 `<ul>`。

## 2. 目标与非目标

### 目标（切片 1）

1. 将 `LocalControlQrButton` 从每窗格的 `defaultPaneHeaderActions` 移除，改为在启用 `header.showMobileAccess` 时于 Split View 工具栏中至多渲染一次（单聊头部原有入口保持不变）。
2. 升级 `ChatPane` 头部与连接错误横幅：
   - 在窗格标题前常驻紧凑状态指示点，区分 `error`、`approval`、`running` 状态（优先级：`error > approval > running`，`idle` 时不展示以免视觉噪音）。
   - 在空间允许时展示紧凑只读的 git 分支与最新 PR 摘要，并遵循 `PaneHeaderActions` 的窄宽退让策略（窄宽时优先隐藏只读元信息，再折叠宿主操作按钮，不破坏既有 `SessionDetailsTooltip` 交互）。
   - 在窗格头部尾部操作区增加「在单会话中打开」（`onOpenInChat`）按钮，退出分屏并切换到对应会话（正确携带多工作区 `workspaceCwd`）。
   - 在 `.connectionError` 横幅中增加「重新连接」按钮，使用对应会话上下文调用 `actions.loadSession` 重载重连。
3. 记录并遵守进入 Split View 的导航来源（`'sessions' | 'chat'`），随分屏会话集合一同持久化到 `sessionStorage`，确保页面刷新后仍保留返回语义，同时不破坏 Session Overview、`?split=` 链接和受控宿主模式的默认预期。
4. 将 `Cmd/Ctrl+\` 改为真正的 Toggle（当分屏处于当前可见视图 `mainView === 'split' && activePanel === null` 时退出分屏返回原视图；否则打开分屏），并在 Split View 内补充不冲突的快捷键（`Alt+Shift+P` 跳往下一个待审批窗格、`Alt+Shift+[` / `Alt+Shift+]` 在窗格间切换，以及加固后的 `Escape` 退出最大化），严禁窃取输入框、CodeMirror 编辑器、审批浮层、模态框、菜单/弹层或 Web Terminal 的按键。
5. 当 `maximizedPaneId !== null` 且至少挂载 2 个窗格时，在 Split View 工具栏下方展示紧凑可横向滚动的窗格标签条，显示各已挂载窗格标题与状态点，支持点击与方向键直接切换最大化目标窗格且保留草稿。
6. 将 `+ 添加会话` 选择器抽离并升级为独立组件 `SplitViewSessionPicker.tsx`，提供即时搜索（按标题、会话 ID、工作区标签、分支过滤）、完整键盘导航（`ArrowDown`、`ArrowUp`、`Enter`、`Escape`）、轻量状态/更新时间副文本、有界宽度（`max-width: min(560px, calc(100cqi - 28px), calc(100vw - 28px))`）、RTL 逻辑对齐，以及 React 18/19 `forwardRef` 支持。

### 非目标（留给切片 2 / 切片 3）

- 网格布局、拖拽调宽、窗格重排、分屏内新建会话、复制分屏分享链接（切片 2 负责）。
- SSE 连接多路复用或外层 SSE 架构改造（切片 3 负责）。
- 改动 `useScopedSessions` 对侧栏排序偏好的接线（独立推进；新 Picker 严格保留 `SplitView` 传入的会话顺序）。

## 3. 方案设计与关键决策

### 3.1 Split View 工具栏单实例全局二维码入口

- `App.tsx` 从 `defaultPaneHeaderActions` 中移除 `LocalControlQrButton`（当上下文用量与 token 用量按钮均未开启时返回 `null`）。
- `SplitView` 新增可选 `toolbarActions?: ReactNode` 插槽，仅在 `<header className={styles.toolbar}>` 末端渲染一次。
- `App.tsx` 仅在 `showMobileAccess` 开启时通过 `toolbarActions` 传入 `<LocalControlQrButton onOpenSettings={handleOpenLocalControlSettings} />`，彻底消除每窗格重复图标，同时保留「移动访问」配置开关与 Daemon 设置深链。

### 3.2 窗格头部状态点、只读元信息、单聊聚焦与断连重试

- **状态指示点（`ChatPaneStatus = 'idle' | 'running' | 'approval' | 'error'`）：**
  - 在 `ChatPane` 内基于实时连接/轮次/审批状态计算：
    1. `error`：`Boolean(connection.error) || connection.status === 'error'`（`--error-color`，常亮）
    2. `approval`：`approvalActive`（`--warning-color`，脉冲）
    3. `running`：`streamingState !== 'idle' || sessionHasActivePrompt`（`--success-color`，脉冲）
    4. `idle`：不渲染，保持静默窗格清爽
  - 渲染在标题之前且位于 `SessionDetailsTooltip` 锚点之外，带 `data-web-shell-pane-status`、`role="img"` 与本地化 `aria-label` / `title`（不使用 `role="status"`，避免干扰 Split View 工具栏的实时状态播报契约），并遵守 `prefers-reduced-motion: reduce`。
  - 通过可选回调 `onStatusChange(sessionId, status)` 上报给 `SplitView`，驱动最大化标签条实时显示各窗格状态点。
- **只读分支 / PR 摘要与三阶段窄宽退让（`PaneHeaderActions`）：**
  - `PaneHeaderActions` 新增可选 `meta?: ReactNode` 与 `status?: ChatPaneStatus`，宽度测算同时扣减 `[data-web-shell-pane-status]` 与 `[data-web-shell-pane-workspace]`，并在 `status` 切换时重新测量，确保状态点出现/消失即使没有触发容器尺寸变化也能及时更新宽度预算。
  - 窄宽时按三个确定性阶段依次退让：
    1. 空间充足时，`meta` 与宿主操作按钮全部内联显示，同时保底 `TITLE_MIN_WIDTH_PX`（64px）与尾部固定按钮。
    2. 空间收窄时，优先隐藏只读 `meta`（移入脱离文档流的隐藏测量槽，持续可测量宽度且避免 `ResizeObserver` 抖动），保留宿主操作按钮内联。
    3. 空间继续收窄时，再将宿主操作按钮折叠进 `…` 溢出菜单；只读 `meta` 永不进入操作溢出菜单。
- **在单会话中打开（`onOpenInChat` / `onOpenSessionInChat`）：**
  - 当传入 `onOpenInChat` 时，在 `ChatPane` 尾部固定操作区（最大化/关闭之前）渲染 `ArrowUpRightIcon` 按钮。
  - `SplitView` 透传 `onOpenSessionInChat(id, paneWorkspaceCwd ?? summary?.workspaceCwd)`，未解析出 `workspaceCwd` 时不误兜底到主工作区。
  - `App.tsx` 复用 `handleOpenSessionFromOverview(sessionId, workspaceCwd, explicitContext)`，确保离开分屏时清理 `sessionStorage` 持久化、通知受控宿主、取消待恢复的窄屏折叠状态、切回单聊页，并在外层连接已指向同一 `(sessionId, workspaceCwd)` 时直接聚焦输入框而免去多余重载。
- **连接错误重连按钮（`.connectionError`）：**
  - `ChatPane` 新增可选 `sessionId?: string`（由 `SplitView` 透传），保证即使首次加载失败导致 `connection.sessionId` 尚未赋值也能定位目标会话。
  - 点击「重新连接」调用 `actions.loadSession(targetSessionId, targetContext ? { sessionContext: targetContext } : undefined)`，而不调用 `actions.reloadSession`（首次加载失败时 `sessionRef.current` 为空，`reloadSession` 会直接抛错）。同时通过同步 `reconnectingRef`、单调递增的尝试计数器以及 `connection.status === 'connecting'` 防止同帧双击与旧请求 `finally` 覆盖，并将焦点停靠到窗格根节点（`tabIndex={-1}`），避免按钮禁用或横幅卸载时焦点掉回 `<body>`。

### 3.3 返回按钮的导航来源语义

- 在 `splitUrl.ts` 中新增 `SplitReturnTarget = 'chat' | 'sessions'` 以及受 `splitOwner()` 隔离的 `saveSplitReturnTarget` / `loadSplitReturnTarget`，并由 `clearSplitSessions()` 一并清理。
- `App.tsx` 使用 `splitReturnTargetRef = useRef<SplitReturnTarget>('sessions')` 记录来源：
  - 在 `activePanel === 'sessions'` 时进入分屏（Session Overview 内的「分屏打开」，或在 Overview 页触发侧栏/快捷键）记为 `'sessions'`。
  - 从单聊页进入分屏（侧栏按钮、`Cmd/Ctrl+\`、侧栏会话菜单「添加到分屏」、`shellRef.openSplitView()`）记为 `'chat'`。
  - 已在分屏内继续添加窗格时，不覆盖已记录的返回目标。
  - URL `?split=` 链接与受控 `splitSessionIds` 挂载默认记为 `'sessions'`，保持既有 Overview 返回契约不变。
  - 刷新页面从 `sessionStorage` 恢复分屏时，同步恢复保存的返回目标（缺失时默认 `'sessions'`）。
- `handleSplitExit` 在目标为 `'chat'` 时设置 `focusComposerAfterSplitCloseRef.current = true` 并调用 `returnToChat()`；在目标为 `'sessions'` 时调用 `openPanel('sessions')`。

### 3.4 `Cmd/Ctrl+\` 切换与分屏内快捷键

- `App.tsx` 中 `Cmd/Ctrl+\` 改为 Toggle：当 `mainView === 'split' && activePanel === null` 时执行 `handleSplitExit()`，否则执行 `openSplitViewFromSidebar()`。
- 新增独立 hook `packages/web-shell/client/hooks/useSplitViewShortcuts.ts` 管理分屏内快捷键：
  - `Alt+Shift+P`（`e.code === 'KeyP'`）：跳往下一个待处理窗格（`goToPendingPane`），仅在 `pendingIds.length > 0` 时调用 `preventDefault()`。工具栏待处理按钮补充 `aria-keyshortcuts="Alt+Shift+P"`，同时保持既有 `title` 文案不变。
  - `Alt+Shift+]` / `Alt+Shift+[`（`BracketRight` / `BracketLeft`）：在已挂载窗格间前后循环切换焦点（最大化状态下同步切换最大化目标窗格），仅在 `paneIds.length > 1` 时生效。
  - `Escape`：当 `maximizedPaneId !== null` 时退出最大化恢复平铺，并将焦点交还给原最大化窗格，避免标签条卸载时焦点掉回 `<body>`。
- 所有分屏快捷键统一经过严格守卫 `shouldIgnoreSplitShortcut`，在命中 `defaultPrevented`、IME 组合输入（`isComposing` / `keyCode === 229`）、Picker 打开（`pickerOpen`）、可编辑目标（`isEditableTarget`，覆盖输入框、`textarea`、`contenteditable` 与 `.cm-editor`）、Web Terminal（`[data-web-terminal]`）、审批/提问浮层（`[data-web-shell-permission-panel]`、`[data-web-shell-ask-panel]`、`[role="alertdialog"]`）、打开中的菜单/列表/弹层，或 `document` 与 `useWebShellPortalRoot()` 中存在打开态模态框时一律放行。

### 3.5 最大化窗格标签条

- 新增独立组件 `packages/web-shell/client/components/SplitViewMaximizedTabs.tsx`，仅在 `maximizedPaneId !== null && paneIds.length > 1` 时渲染在 `<header className={styles.toolbar}>` 下方。
- 将其置于 `<header>` 外作为紧凑子行，既避免在窄屏下挤爆工具栏，也保持 `<header>` 单行高度及首个按钮仍为返回按钮的既有结构。
- 标签条高度紧凑（约 32px）、支持横向滚动，使用 `role="tablist"` 与 `role="tab"` 呈现每个已挂载窗格的实时状态点与截断标题；点击直接切换 `maximizedPaneId` 且不卸载任何窗格、不丢草稿；无修饰键的 `ArrowLeft`/`ArrowRight`/`Home`/`End`（适配 RTL 方向）移动焦点时自动激活对应标签，保持 `tabIndex={0}` 漫游停靠点始终跟随焦点，带修饰键组合仍留给浏览器/系统。

### 3.6 升级 `+ 添加会话` 选择器（`SplitViewSessionPicker.tsx`）

- 从 `SplitView.tsx` 拆出独立组件 `packages/web-shell/client/components/SplitViewSessionPicker.tsx`，并使用 `React.forwardRef` 满足 React 18/19 ref 透传要求。
- 保留组件容器内的 `[role="listbox"]` 与非交互式 `<li role="option">` 行结构（将 `aria-label` 与 `aria-describedby` 直接挂在 option 行自身，对齐 `dialogs/SessionRow.tsx`），保证 `aria-activedescendant` 指向承载状态/时间描述的元素且不让内层交互元素抢占 Tab 焦点，同时兼容 Shadow DOM 与单测容器查询；仅在 `.toolbar` 上设置 `container-type: inline-size`（避免设在 `.split` 上影响 `MessageList`/`ChatEditor` 内部的 `position: fixed` 浮层），配合 `.pickerPanel` 的 `max-width: min(560px, calc(100cqi - 28px), calc(100vw - 28px))` 与 `inset-inline-end: 0` 实现宽度有界与 RTL 对齐。
- 内置即时搜索框（配置 `role="combobox"`、`aria-expanded="true"`、`aria-controls` 与 `aria-activedescendant`），按标题、会话 ID、工作区标签与分支过滤，并严格保留调用方传入的会话排序。因该选择器没有持久“已选值”，option 行省略 `aria-selected`，统一由搜索框上的 `aria-activedescendant` 与单一高亮类（由无修饰方向键与 `onMouseMove` 共同驱动，去掉竞争性的 `:hover` 背景规则）表达漫游光标。
- 完整键盘导航：仅无修饰键的 `ArrowDown` / `ArrowUp` 驱动列表导航，避免吞掉搜索框内的 `Shift+ArrowDown` 或 `Cmd+ArrowDown` 等文本快捷键；输入非空查询时自动高亮第 0 项，回车即可直接添加首选匹配（空查询且 `activeIndex === -1` 时回车保持安全空操作）；`Enter` 选中与 `Escape` 关闭均在焦点位于选择器内部时将焦点还给触发按钮，且不会误退出已最大化窗格。按 Tab 将焦点移出选择器时通过 `focusout` 关闭（弹层内指针按下期间跳过，确保点击不可聚焦的 option 行时 click 完整落盘），避免 `pickerOpen` 卡在 `true` 导致分屏快捷键失效。
- 仅在会话具备运行/等待状态或有效 `updatedAt` 时渲染状态点与副文本（通过 `formatRelativeTime` 格式化），无元信息时不产生多余分隔符或占位噪音。

## 4. 约束与风险

- **TS 文件行数棘轮（`scripts/ts-file-size-ratchet.json`）：** `packages/web-shell/client/App.tsx` 受严格行数上限约束（`31414`，当前 `31412`）。所有新组件和 hook（含负责 `?split=` 初始化与 `sessionStorage` 持久化的 `useSplitViewPersistence.ts`）均拆到独立文件，使 `App.tsx` 相对 `origin/main`（`639ca792b13`）净减 `12` 行并稳居棘轮上限以内。
- **`position: fixed` 包含块风险：** 若将 `container-type: inline-size` 加在 `ChatPane` 祖先节点上，会劫持 `MessageList` 和 `ChatEditor` 中的 `position: fixed` 定位。通过将其严格限定在 `.toolbar` 上彻底规避。
- **键盘焦点与审批安全：** 跳往待审批窗格时只聚焦窗格外层容器（`[data-pane-session-id]`），绝不自动聚焦审批按钮，防止误触 `Enter`/`Escape` 自动确认。
- **i18n 多语言一致性：** `packages/web-shell/client/i18n.test.ts` 按显式枚举的功能分组做一致性校验，而非全局扫描全部词表键。本切片补充了独立的 `splitView slice 1 catalog parity` 测试，显式校验 10 个新增 `splitView.*` 键在全部 5 套语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中的完整性及 `zh-TW` 字形规范。

## 5. 验证计划与验收标准

### 自动化验证

- `npm run build && npm run typecheck`
- `npm run lint` 与 Prettier 格式校验
- `node scripts/tests/ts-file-size-ratchet.test.js`（或 `npm run test:scripts:unit`）
- `packages/web-shell` 单元测试：
  - `client/utils/splitUrl.test.ts`
  - `client/components/PaneHeaderActions.test.tsx`
  - `client/components/ChatPane.test.tsx` 与 `client/components/ChatPane.split-header.test.tsx`
  - `client/components/SplitView.test.tsx` 与 `client/components/SplitView.slice1.test.tsx`
  - `client/components/SplitViewSessionPicker.test.tsx`
  - `client/components/SplitViewMaximizedTabs.test.tsx`
  - `client/hooks/useSplitViewShortcuts.test.tsx`
  - `client/i18n.test.ts`
  - `client/AppRuntimeAndPanels.test.tsx` 与 `client/AppRuntimeAndPanels.split-view.test.tsx`
  - `client/AppPresentation.test.tsx` 与 `client/AppPresentation.split-view-toggle.test.tsx`
- Diff 范围测试文件体积门禁（`.github/scripts/check-test-file-size.mjs`）——0 红 0 黄。
- Chromium Playwright 端到端测试（`packages/web-shell/client/e2e/web-shell.split-persist.spec.ts` 及 `packages/web-shell/client/e2e/generated-ui.retention.spec.ts` 中的 Split View 用例），外加基于隔离本地真实 `qwen serve` daemon 的 Chromium 全链路验证。

### 验收标准

1. 分屏打开 N 个窗格时，各窗格头部均不出现 `LocalControlQrButton`；启用 `header.showMobileAccess` 时在 Split View 工具栏中至多渲染一次。
2. 每个窗格头部常驻显示实时状态点（`error > approval > running`，`idle` 隐藏）；有分支/PR 信息时空间允许即展示，窄宽下先于宿主操作按钮隐藏；头部「在单会话中打开」按钮可切回对应单会话并保留多工作区 `workspaceCwd`；`.connectionError` 横幅提供可用的「重新连接」按钮。
3. 从 Session Overview（或 `?split=` / 受控挂载）进入分屏后点返回回到 Session Overview；从单聊页（侧栏按钮、`Cmd/Ctrl+\`、侧栏「添加到分屏」）进入分屏后点返回回到单聊页，刷新页面后语义不丢。
4. `Cmd/Ctrl+\` 支持双向 Toggle；`Alt+Shift+P` 与 `Alt+Shift+[` / `]` 可在分屏内导航窗格且不窃取输入框、编辑器、审批浮层、模态框、菜单或 Web Terminal 的按键。
5. 最大化单窗格时，工具栏下方显示紧凑窗格标签条（含实时状态点），点击或键盘激活其他标签可直接切换最大化窗格并保留各窗格草稿。
6. `+ 添加会话` 选择器支持即时搜索、`ArrowUp`/`ArrowDown`/`Enter`/`Escape` 键盘导航、有界宽度与 RTL 对齐，以及运行态/更新时间副文本。
