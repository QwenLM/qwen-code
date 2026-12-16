# Web Shell 移动端新建会话易用性优化

[English Version](./mobile-new-session-usability.md)

状态：进行中

## 问题背景

在窄屏触控设备（尤其是 iPhone Safari 竖屏，320–440 px 宽）上，即便在合入窄屏审批模式与模型独立配置行（#19689）之后，新建会话全流程仍存在四类高频易用性痛点：

1. **聚焦打字时工作区与 Git 模式整行消失**：`resolveMobileComposerRows` 在文本框聚焦时会隐藏 `mobileBelowContextRow`（`!mobileFocused || contextMenuOpen`），而空态顶栏又设置了 `hideWorkspaceIcon`。用户打字中途全屏看不到当前目标仓库与 Git 模式（当前分支 / 新建分支 / Worktree），切换前必须先收起键盘再操作，极易发错仓库或主分支。
2. **三个新建会话核心选择器仍停留在桌面浮层**：模型选择器与 `+` AddMenu 已采用底部抽屉（`Drawer`）并带安全区留白与 44 px 粗指针触控区，但其余三个常用控件仍使用桌面弹层：
   - **审批模式**显式排除了底部抽屉（`!modePopover`）。
   - **工作区选择器（`WorkspaceSelector`）**使用桌面 `DropdownMenu`，行高紧凑、无搜索过滤，且「新建工作区」挂在窄屏极难操作的侧滑二级菜单 `DropdownMenuSub` 中。
   - **Git 模式选择器（`GitModePopover`）**使用固定 `310px` 宽的桌面 `Popover`，缺少 `max-height` 与滚动（软键盘弹起后易被裁切），Portal 内部按钮偏小，且分支名 `<input>` 缺少 `autoCapitalize="none"` / `autoCorrect="off"`。
3. **从已有会话发起新建会话路径偏深**：移动端会话页顶栏缺少一键「新建会话」按钮，用户必须先够左上角汉堡菜单拉出抽屉，再点击侧栏中高度仅 `32px` 的按钮。
4. **空态切换工作区时未发草稿看似丢失**：新建会话草稿按工作区 `cwd` 分桶存储；在空态写完一段 prompt 后才发现选错仓库并切换到一个无待发草稿的工作区时，刚写好的内容会留在原工作区存储键下而从输入框中消失。

## 目标

- 在窄屏移动端新建会话页，将「工作区 + Git 模式」常显且可点地放入空态顶栏，聚焦打字与软键盘弹起期间始终可见、可随时切换。
- 在移动端（`MODEL_SHEET_QUERY`）将审批模式、工作区、Git 模式统一升级为共享 `Drawer` 底部抽屉，具备安全区留白、粗指针 44 px 触控标准、适配软键盘高度的内部滚动，并在工作区抽屉中以扁平操作区替代 `DropdownMenuSub`。
- 修复 iOS 上 Git 分支输入框的输入体验（禁用自动大写与自动纠错、`spellCheck={false}`、`enterKeyHint="done"`、16 px 触控字号）。
- 在移动端会话页顶栏增加一键「新建会话」入口，并将 `ChatContextHeader` 与侧栏 `.newChatButton` 在粗指针设备上的命中区提升至 44 px。
- 在空态通过工作区选择器切换仓库且目标工作区无既有待发草稿时，自动将未发草稿迁移到目标工作区，且绝不覆盖目标工作区已有的待发草稿。
- 完整保持宽屏桌面（640 px 及以上）与已有会话页的原有行为，并在 480 px 及以上保持 composer 自身上下文行的位置不变（顶栏上下文条只在 460 px 以下接管）。640 px 以下时三个选择器沿用模型选择器既有的 `MODEL_SHEET_QUERY` 门控，因此窄屏鼠标窗口同样使用抽屉——见方案设计 §2。

## 非目标

- 重构欢迎区标题、推荐提示条样式或空态页整体垂直居中方案。
- 将 `AddWorkspaceDialog` 的路径输入替换为移动端文件系统浏览器。
- 改变目标工作区已保存独立草稿时的按工作区隔离策略。
- 重写 `useComposerCore` 已具备的 `visibilitychange` / `pagehide` 草稿刷盘逻辑（当前已覆盖 CodeMirror 与移动端 `<textarea>`）。

## 方案设计

### 1. 窄屏新建会话顶栏上下文条

- 适用范围——按实际落地的完整判定书写，使本节可用于验收行为而不只是描述意图。以下条件须全部成立：
  - `isChatEmptyState && chatHeaderEnabled && !managedMode && !renderChatHeader && mainView === 'chat' && !activePanel && composerVariant !== 'simple'`。宿主关闭对话顶栏、自带顶栏内容或选用 simple composer 时不渲染顶栏条。
  - `isTouchComposer` 且窄屏移动视口 `(max-width: 459px)`——扣除左右各 20 px 边距后精确对应 composer `< 420px` 窄屏档，覆盖 320–440 px 全部 iPhone 竖屏，同时不影响 480 px+ 分屏/平板布局。
  - `!(headerGitBranchEligible && !gitModeEligible)`。该排除项刻意优先于工作区条件：仓库有分支但 Git 模式不可用时，顶栏会在工作区切换器旁留一个缺失的 Git 槽位、看起来像半行坏掉，因此整条顶栏让位，由 composer 保留自己的上下文行。
  - `composerNamesWorkspace`、`headerGitBranchEligible && gitModeEligible`、托管工作区菜单三者至少一项成立。其中工作区条件还要求宿主在 `composerToolbarActions` 中保留 `'workspace'`，因此移除该动作的宿主不会反而从顶栏拿到切换器。
- 激活时行为：
  - 渲染内置顶栏行（`emptyStateChatHeader` 为 `true`，由规整顶栏取代浮动汉堡按钮）。
  - 在 `ChatContextHeader` 的 `content` 槽位挂载轻量的 `MobileNewSessionHeaderContext`，横向并排放置 `WorkspaceSelector` 与 `GitModePopover`，并为两者挂载相同的触摸按下防失焦守卫（`touchDownGuard`），确保聚焦打字时点击不会被键盘收起位移吞掉。
  - 隐藏重复的前置静态文件夹图标（`hideWorkspaceIcon={true}`）。
  - 向 `ChatEditor` 传入 `contextChipPlacement="external"`，令 `resolveMobileComposerRows` 不再在输入框下方重复渲染上下文行（`mobileBelowContextRowVisible: false`）。
- 由于 `.chatHeaderRow` 位于 `.chatPane` 与 `visualViewport` 底部预留区之外，无论是否聚焦输入或弹起软键盘，工作区与 Git 模式都稳定停靠在屏幕顶部。
- 顶栏内的触控尺寸：工作区与 Git 模式触发器保持 44×44 px。Git 重置（`✕`）是刻意例外，宽 28 px × 高 44 px——它相对两个选择器是次要操作，给到 44 px 宽会在 320–390 px 下挤占工作区与分支标签的空间。容器宽度低于 150 px 时两个标签收起，触发器仍保持 44 px 命中区。

### 2. 移动端统一底部抽屉（`MODEL_SHEET_QUERY`）

三个选择器统一复用与模型选择器相同的 `useIsLargeScreen(MODEL_SHEET_QUERY)` 门控以及 `@media (hover: none) and (pointer: coarse)` 44 px 触控尺寸约束。`MODEL_SHEET_QUERY` 即 `(hover: none) and (pointer: coarse), (max-width: 639px)`，是模型选择器在 #19689 就已采用的门控：窄屏鼠标窗口下锚定浮层放不进 composer 旁边，因此抽屉同样取代桌面浮层。只有 44 px 尺寸下限按指针门控，浮层形态的选择不按指针门控。

- **审批模式（`ChatEditor.tsx` / `ChatEditor.module.css`）**：
  - 移除 `mobileSheet` 上的 `&& !modePopover` 排除条件。
  - 审批模式抽屉使用独立标记 `data-web-shell-mode-sheet`（桌面仍保留 `[data-web-shell-mode-popover]`，且与模型抽屉 `[data-web-shell-model-sheet]` 互不干扰），并将 `[data-web-shell-mode-sheet]` 纳入 `ChatEditor` 模式禁用/卸载时的焦点交接查询。
  - 在审批模式抽屉中点选模式后立即关闭抽屉（不同于模型抽屉为调整推理强度而保持打开）。
  - 为 `[data-web-shell-mode-sheet]` 补齐粗指针 44 px 行高/按钮下限与标签换行规则。
- **工作区选择器（`WorkspaceSelector.tsx` / `WorkspaceSelector.module.css`）**：
  - `menuItems` 支持结构化 `WorkspaceSelectorMenuItem[]`（同时在桌面端向后兼容既有 `ReactNode`，若外部调用方传入不透明的 Radix 菜单项则安全回退）。
  - 移动端抽屉模式渲染 `DrawerContent[data-web-shell-workspace-sheet]`，列表保持 `role="menu"` 与 `role="menuitemradio"` 按钮，带底部安全区留白与自适应软键盘的滚动区；可选项达到 5 项及以上时展示搜索框（`type="search"`、16 px 字号、禁用自动大写与纠错、打开时不自动聚焦）；底部用扁平的「新建工作区」操作区（「从零开始 / 打开已有目录」）彻底替代 `DropdownMenuSub`，同时在触发器上保留悬停 `<Tooltip>` 以兼顾窄桌面窗口。
- **Git 模式选择器（`GitModePopover.tsx` / `GitModePopover.module.css`）**：
  - 移动端抽屉模式渲染 `DrawerContent[data-web-shell-git-mode-sheet]`，带底部安全区留白，高度受限于 `min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))` 并支持内部滚动，同时在触发器上保留悬停 `<Tooltip>` 以兼顾窄桌面窗口。
  - 桌面端与移动端分支 `<input>` 均补齐 `autoCapitalize="none"`、`autoCorrect="off"`、`spellCheck={false}`、`autoComplete="off"` 与 `enterKeyHint="done"`。
  - 在 `[data-web-shell-git-mode-sheet]` 内将粗指针选项、分支输入框（16 px / 44 px 高度）与确认按钮均提升至 44 px；桌面 `.popover` 同步补齐 `max-height` 与 `overflow-y: auto`。
- **分支选择器与添加工作区弹窗（`BranchPickerPopover.tsx` / `BranchPickerPopover.module.css` / `AddWorkspaceDialog.tsx`）**：
  - 在 `MODEL_SHEET_QUERY` 下将 `BranchPickerPopover` 渲染为 `DrawerContent[data-web-shell-branch-picker-sheet]`，粗指针下跳过搜索框与内联表单 `autoFocus`，全部分支与远端输入框禁用自动大写/纠错/拼写检查，在 `TOUCH_COMPOSER_QUERY` 下统一 16 px 输入框与 44 px 触控目标，保留 Escape 先退出远端视图行为，并为 `ChatEditor` 中的 `BranchPickerPopover` 触发按钮接上 `touchDownGuard`。
  - 在粗指针设备上为 `AddWorkspaceDialog` 的 4 个 `<Input>` 字段加上 `h-11 min-h-11 md:text-base`，避免横屏大屏手机与平板（`>= 768px`）回落到 14 px 触发 iOS Safari 自动放大。

### 3. 移动端会话页顶栏一键「新建会话」与 44 px 触控区

- 为 `ChatContextHeader` 新增可选属性 `onNewSession?: () => void`，渲染与侧栏一致的 `SquarePenIcon` 图标按钮（`data-testid="chat-header-new-session"`、`aria-label={t('sidebar.newChat')}`）。
- 在 `App.tsx` 中仅于触控或窄屏已有会话页传入 `onNewSession`（`!isChatEmptyState && mainView === 'chat' && !managedMode && !approvalOverlayActive && !isExtraNarrowMobileViewport && (isTouchComposer || isNarrowMobileViewport)`）。这里刻意不把侧栏自身的 `showCompactToggle` 选项纳入门控：它对所有宿主默认为 true，据此判断会让宽屏桌面顶栏也出现这个移动端按钮；点击后调用 `createNewSession({ kind: 'inherit', leaveLive: true })`，默认沿用当前会话所在工作区新建草稿，同时用户可在新建页顶栏一键切换其他仓库。`createNewSession` 改为调度 `focusChatAfterNavigation`，避免触屏设备在非用户手势栈中对 textarea 调用 `.focus()`（规避 iOS Safari 抢占焦点却不弹键盘的卡死现象），桌面细指针仍保持自动聚焦编辑器。
- 在 `@media (hover: none) and (pointer: coarse)` 下，将 `ChatContextHeader` 的 `.header` 纵向内边距收紧为 `padding-block: 4px`（单行总高仍保持 52 px），并将 `.workspaceIcon` 与 `.action:not([data-web-shell-session-pr-summary])` 高度提升至 44 px（次要辅助图标保留 30 px 紧凑宽度，核心 `chat-header-new-session` 按钮保持 `44px × 44px`；紧凑 PR 摘要图标保留 30×30 px，且在 `<= 359px` 极窄屏上退让 `chat-header-new-session` 以免 320 px 顶栏挤压标题或裁切尾部图标）；并将侧栏 `WebShellSidebar` 的 `.newChatButton` 高度提升至 44 px（折叠态同步放宽至 `width: 44px`）。

### 4. 空态切换工作区时自动迁移未发草稿

- 在 `EditorHandle` 上暴露 `carryDraftToWorkspace?(nextScopeKey: string | undefined): Promise<void>`，把草稿迁移逻辑收敛到 `useComposerCore` 自身的存储键切换 effect 中（且仅在存储键真实变化时消费挂载目标，避免旧存储键在重渲染时被回写或被同键重渲染提前吞掉）。
- 挂载迁移前先读取目标键在 IndexedDB 中的持久化附件。内存里的 `ComposerDraftSession` 映射只保存本页挂载过的 composer，因此「本页从未打开过」或「刷新前打开过」的目标工作区即便存有附件也会被误判为空。该读取只要返回任何图片或文件就不挂载迁移；读取返回后重新校验会话与存储键前提，使 await 期间发生的提交或作用域变更取消这次挂载。
- 当 `App.tsx` 在空态新建会话中切换工作区或切换到无工作区模式（`!connectionRef.current.sessionId` 且目标发生变化）时，先 await 对下一作用域键（目标工作区 `cwd` 或 `'standalone'`）的挂载，再更新 `selectedWorkspaceCwd` / `pendingSessionContext`。
- 在 `useComposerCore` 的存储键切换 effect 中：
  - 仅在非历史浏览/搜索态且目标键与已挂载迁移目标一致时生效；
  - 若目标工作区已存在非空草稿（文本、引用标签，或共享草稿会话中可见的附件），则**不覆盖**，保持各自工作区草稿独立；这条同步检查是上述持久化读取之后的第二道防线；
  - 若目标工作区为空且当前存在非空草稿（文本或待发附件），则将文本与待发附件写入目标键、清空原工作区键及其附件，并清除仅属于原仓库的文件标签，同时原样保留编辑器中的文本、选区与附件。

## 约束与风险

- **文件行数棘轮**：`App.tsx`、`ChatEditor.tsx`、`useComposerCore.ts` 与 `WebShellSidebar.tsx` 受 `scripts/ts-file-size-ratchet.mjs` 约束；新增顶栏上下文条与工作区抽屉样式独立成模块（`MobileNewSessionHeaderContext.tsx`、`WorkspaceSelector.module.css`），确保受控文件净增量远低于上限。
- **Portal 作用域、非模态一键切换与 React 18/19 兼容**：全部底部抽屉复用共享 `Drawer` / `DrawerContent` 原语，统一挂载到 `useWebShellPortalRoot()` 并在 React 18/19 下保持 `forwardRef` 兼容。
  - **模态抽屉（Vaul 默认路径）**：默认开启 `noBodyStyles = true`，防止 Vaul 在 iOS Safari 上写 `body { position: fixed; height: auto }` 令背景输入区上跳（所有调用方均已传 `shouldScaleBackground={false}`）；在 `DrawerOverlay` 与 `DrawerContent` 上添加 `data-[state=closed]:pointer-events-none!`，避免 500 ms 退场动画吞掉对相邻控件的点击。由于重开可能发生在 `onCloseAutoFocus` 之前，`AddMenu` 的 `handleOpenChange` 在重开时立即冲刷尚未执行的待办动作（由 `AddMenu.test.tsx` 与 `web-shell.btw-composer.mobile.spec.ts` 双层验证）。移动端抽屉在 `DrawerContent` 上显式设置 `style={{ touchAction: 'pan-y' }}` 以覆盖 Vaul 运行时注入的非分层 `[data-vaul-drawer]{touch-action:none}`；`BranchPickerPopover` 将抽屉与遮罩 z-index 提升至 `--web-shell-popover-z-index` 之上，确保从窄屏侧栏 `WorkspaceDetailsTooltip` 打开时不会被详情卡片遮挡。
  - **非模态上下文选择器（`WorkspaceSelector` 与 `GitModePopover`）**：Vaul 1.1.2 转发给 Radix `Dialog.Root` 时漏传了 `modal`，导致 `<Drawer modal={false}>` 仍会挂载 `DialogContentModal`（对外层挂 `aria-hidden` 且锁死焦点）。`ui/drawer.tsx` 将显式 `modal={false}` 的抽屉直接路由到 Radix `Dialog.Root(modal={false})`，保留相同的 `useWebShellPortalRoot()` 挂载与底部抽屉外观；同时在 `App.tsx` 提升共享 `activeContextMenu` 与 `gitModeDraft`（供 `MobileNewSessionHeaderContext` 与 `ChatEditor` 共用），使 Workspace 与 Git 抽屉无需先按 Escape 即可一键直切，宿主扩展行打开的对话框不会被延迟关闭逻辑抢焦，未确认分支草稿与展开态可跨 390 ↔ 528 px 顶栏/输入区切换完整保留（显式按 Escape 关闭仍按既有契约重置回已提交的 intent）。由于这两个选择器绕过了 Vaul，这里刻意以不提供下滑拖拽手势为代价换取非模态一键直切，点外部、Escape、再点触发器（含 Shadow DOM 门户场景）及抽屉内 `Done` 按钮均可关闭。
- **测试文件体积门禁**：上游按 diff 评分的守卫会阻断「超过 2,500 行且本次净增超过 +30 行」的测试文件。本设计触及的六个超 2,500 行老套件均保持在预算内（`AppCommands.test.tsx` +1、`AppWorkspaceActions.test.tsx` +3、`ChatEditor.test.tsx` +13、`web-shell.composer.mobile.spec.ts` +14、`AppComposer.test.tsx` +26、`useComposerCore.dom.test.tsx` +29，净增范围 +1 至 +29 行，另含共享夹具 `test/app-fixture.tsx`），新增覆盖落在 1,000 行以内的主题 sibling 文件（`AppPresentation.mobile-header.test.tsx`、`AppWorkspaceActions.draft-carry.test.tsx`、`AddWorkspaceDialog.touch-inputs.test.tsx`、`BranchPickerPopover.mobile-sheet.test.tsx`、`ChatEditor.mobile-sheet.test.tsx`、`WorkspaceSelector.mobile-sheet.test.tsx`、`ui/drawer.test.tsx`、`composerWorkspaceSelector.test.ts`、`useComposerCore.mobile-draft-handoff.dom.test.tsx` 与 `web-shell.composer-new-session.mobile.spec.ts`）。没有删除或弱化任何断言。新增 Playwright 文件保留 `.mobile.spec.ts` 后缀，因为两个 mobile 项目都按该后缀选取用例——换成别的后缀会把这些用例静默挪到桌面项目。
- **按指针门控触控尺寸**：所有 44 px 触控放大规则均保留在 `@media (hover: none) and (pointer: coarse)` 内，避免窄桌面鼠标窗口变得臃肿。
- **既有 E2E 同步更新**：`web-shell.composer.mobile.spec.ts` 中此前针对窄屏空态断言 `[data-web-shell-mode-popover]` 或 `[data-web-shell-composer-context-row]` 的用例需同步更新为验证顶栏上下文条与底部抽屉，同时保持 480 px+ 平板/分屏用例不变。

## 验收标准与验证计划

1. 单元测试覆盖：
   - `WorkspaceSelector`：移动端底部抽屉渲染、5 项及以上搜索过滤、无 `DropdownMenuSub` 的扁平新建工作区按钮、结构化 `menuItems`、桌面 `DropdownMenu` 保持不变、桌面二级菜单关闭时重置，以及触发器 tooltip 保持不弹出——抽屉路径需要两条夹具，因为它的守卫有两个子句（宿主受控打开钉住「菜单已打开」子句，不做 pointerleave/blur 的关闭钉住抑制 latch）；桌面路径有自己的守卫和自己的夹具。
   - `GitModePopover`：移动端底部抽屉渲染、分支输入框属性（`autoCapitalize="none"`、`autoCorrect="off"`、`spellCheck={false}`）、确认/重置行为及桌面弹层保持不变。
   - `BranchPickerPopover`：粗指针下抽屉打开时不聚焦搜索框，展开「新建分支 / checkout 引用 / 在此创建分支」表单时也不聚焦其输入框——每个输入各一条断言，使每处 `autoFocus={!touchDevice}` 都被单独钉住。
   - `ChatEditor` 与 `toolbarDropdown`：审批模式底部抽屉（`[data-web-shell-mode-sheet]`）打开、点选即关，以及 `contextChipPlacement="external"` 抑制下方/行内上下文行。
   - `ChatContextHeader`：`onNewSession` 按钮渲染/点击及 CSS 粗指针 44 px 门禁检查。
   - `App`：顶栏按钮在触控设备与窄屏非触控窗口渲染，在宽屏非触控会话顶栏保持缺席（门控的每个子句各配一条夹具）。
   - `useComposerCore`：空态切工作区在目标为空时带走文本/附件且清空旧键、目标非空时不覆盖既有草稿（含目标仅有 IndexedDB 持久化附件的情形，并配空记录正对照），以及移动端 `<textarea>` 的 `pagehide` 刷盘见证。
   - `MobileNewSessionHeaderContext`：触摸按下防失焦守卫在聚焦态不丢点击。
2. 全量构建（`npm run build`）、类型检查（`npm run typecheck`）、Lint、格式化与 TS 行数棘轮检查。
3. 运行 Playwright 移动端 E2E（`web-shell.composer.mobile.spec.ts` 与 `web-shell.composer-new-session.mobile.spec.ts`），并采集 Chromium 与 WebKit（iPhone 13 引擎）截图，覆盖新建页顶栏上下文条（常态与聚焦态）、审批模式抽屉、工作区抽屉、Git 模式抽屉及会话页顶栏新建按钮。
