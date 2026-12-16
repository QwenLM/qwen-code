# Web Shell 移动端输入框收起功能设计

[English](web-shell-mobile-composer-collapse.md) | [简体中文](web-shell-mobile-composer-collapse.zh-CN.md)

状态：已实现（2026-11-30；2026-12-07 更新：移除收起态独立停止按钮，改为在展开按钮上显示非破坏性运行环；2026-12-10 更新：新增可选 `defaultMobileComposerCollapsed?: boolean | 'always'` prop，支持有内容的触控会话及欢迎/空白页默认收起）

## 问题陈述与现状

在独立版 Web Shell（`packages/web-shell/client/main.tsx`）中，触控设备默认使用 `composerVariant = 'default'`。在粗指针手机浏览器（`(hover: none) and (pointer: coarse)`）中，即使输入框为空，也会垂直堆叠三层触控尺寸行以及内边距、边框和可选的用量统计条（`ComposerUsageStats`）：

1. 移动端编辑栏（`.mobileEditingActions`，36px 按钮配合 44px 触控热区，以及可选的行内或框下工作区/Git 上下文行）。
2. 文本输入区（`.editorArea` / `.mobileTextarea`，最小高度 44px，多行时最高可扩展到 `min(480px, 60dvh)`）。
3. 工具栏行（`.toolbar`，44px 按钮，在极窄屏上可能折成两行）。
4. 框下可选的 `ComposerUsageStats` 统计条，以及框上堆叠的状态条（`StreamingStatus`、`ComposerStatusStack`）。

合计下来，在常见手机浏览器可用视口高度约 640px–710px（横屏或小屏手机更低）的环境下，空输入框静态就要占用约 165px–220px 的垂直高度。手机端使用 Web Shell 的高频场景是阅读长回复、代码块、diff 与工具输出，长期展开完整输入框会吃掉四分之一到一半的阅读空间。

当前触控输入框已经提供了向上扩展的全屏编辑弹窗（`Expand editor`）和收起软键盘按钮（`Hide keyboard`），但缺少将输入框本身收起以释放消息阅读空间的能力。

## 目标

- 允许触控输入框用户将聊天输入框收起为右下角紧凑悬浮展开入口，把完整的底部文档流高度还给消息列表。
- 在收起与展开的全过程中 100% 保留未发送状态（草稿文本、光标选区、粘贴图片、文件附件、标签、排队消息与上传进度）。
- 在不把破坏性一键取消按钮放入右下角拇指热区的前提下，保持收起态关键状态可见：显示未发送草稿角标，并在回合运行期间于展开按钮外缘展示非破坏性运行环。
- 保证 320px 紧凑屏 7 键编辑栏零宽度回归，并与居中回到底部按钮、底部悬浮 `TodoPanel` 以及最末一条消息零几何重叠。

## 范围边界

包含范围：

- 触控输入框模式（`useIsTouchComposer() === true`）下，由 `App.tsx` 与 `ChatSurface` 渲染的主聊天视图（`mainView === 'chat'`）。
- 默认输入框样式（`composerVariant !== 'simple'`）且会话有可收起内容，或在开启 `defaultMobileComposerCollapsed` 时正在加载已有会话回放（`!isChatEmptyState && (hasCollapsibleChatContent || (Boolean(defaultMobileComposerCollapsed) && isLoadingSessionTranscript))`），以及开启 `defaultMobileComposerCollapsed === 'always'` 时的空白/欢迎页会话。
- Web Shell 全部五种内置语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）及对应一致性测试。

不包含范围：

- 桌面端 / 细指针浏览器（不显示收起按钮和悬浮入口）。
- `composerVariant="simple"` 模式（本身已是 54px 单行胶囊，且不渲染 `.mobileEditingActions`）。
- 分屏 `ChatPane`、嵌入式侧任务编辑器以及 `ManagedSessionsPage`（本次改动均不传入 `onCollapseComposer`）。
- 将收起状态持久化到 `localStorage` 跨刷新保留。
- 基于滚动方向的自动隐藏（仅显式手动切换，避免布局跳动与 iOS 惯性滚动抖动）。
- 隐藏宿主传入的 `renderFooter`（`CustomFooter`）；当宿主渲染自定义底栏时，悬浮入口自动定位在其上方。

## 设计方案

### 1. `ChatEditor` 收起触发入口（复用第 6 槽位）

在 `origin/main` 上，`.mobileEditingKeys` 恰好包含 7 个按键（`↑`、`↓`、`→`、`/`、`History`，以及 `.mobileEditingTail` 中的 `Hide keyboard` 和 `Expand editor`）。在 320px 视口（280px 容器）下，7 个按键在零间隙时已达到 Chromium 与 WebKit 单行不溢出的宽度极限。

第 6 槽（`.mobileEditingTail` 的第一颗按钮）目前在文本框失焦（`!mobileFocused`）时仅作为不可见占位符存在（`visibility: hidden`、`disabled`、`aria-hidden="true"`）。我们按状态动态复用该槽位：

| 文本框聚焦状态                    | 是否传入 `onCollapseComposer` | 第 6 槽控件                                                                                            | 交互行为                                                                                                                                                                 |
| --------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 聚焦（`mobileFocused === true`）  | 任意                          | `KeyboardIcon`（`composerMobile.hideKeyboard`）                                                        | 非 iOS：失焦文本框并收起软键盘。iOS/iPadOS WebKit：不渲染任何控件——收起由系统原生表单辅助栏负责（见 [iOS 键盘布局](web-shell/mobile-ios-keyboard-layout.zh-CN.md)）。    |
| 失焦（`mobileFocused === false`） | 已传入                        | `PanelBottomCloseIcon`（`composerMobile.collapseComposer`，`data-web-shell-mobile-collapse-composer`） | 关闭已打开的输入框弹层/菜单（`slash`、`@`、不重新聚焦地关闭历史搜索、模式/模型/分支下拉框），并调用 `onCollapseComposer()`。即使输入框 `disabled` 为 true 仍保持可点击。 |
| 失焦（`mobileFocused === false`） | 未传入                        | 不可见的 `Hide keyboard` 占位符（`.mobileKeyboardPlaceholder`）                                        | 非 iOS：保持空白会话、`ChatPane` 及独立编辑器测试夹具的既有行为不变。iOS/iPadOS WebKit：不渲染占位符，尾部只剩 `Expand editor`。                                         |

在非 iOS 触控浏览器上，这样在同一拇指位置形成自然的两段式节奏：输入时点一次收起软键盘，再点同一位置即可收起输入框进入沉浸阅读。两颗按钮使用不同的 React `key`（`mobile-hide-keyboard` 与 `mobile-collapse-composer`），避免某些触控 WebView 在合成 `click` 前提前触发文本框失焦而导致单次轻点穿透到新切换的收起按钮。在 iOS/iPadOS WebKit 上，第一次收起由系统原生表单辅助栏负责——聚焦时第 6 槽不渲染任何控件、整行只有 7 键——因此只有原本的第二段（此时是输入框内的第一次轻点）会收起输入框；参见 [iOS 键盘布局](web-shell/mobile-ios-keyboard-layout.zh-CN.md)。

### 2. `App.tsx` 与 `ChatSurface` 的收起态呈现

当 `effectiveComposerCollapsed` 为 `true` 时：

- **仅隐藏不卸载**：`App.tsx` 通过向 `ChatSurface` 的 `composerClassName` 附加 `styles.composerHidden`（`display: none`）隐藏输入框，保持 `ChatEditor` 及其内部 `useComposerCore` / `useFileUpload` 挂载，确保草稿、选区、标签、附件和上传状态完整留存。
- **隐藏内置 `ComposerUsageStats`**：收起态下暂停渲染 `footerTrailing` 中的 `ComposerUsageStats`，使 `.footer` 真正归零文档流占位高度（存在宿主 `CustomFooter` 时除外）。
- **渲染右下角悬浮展开入口**（`data-web-shell-collapsed-composer-fab`）：挂载在 `.footer` 内、定位在 `bottom: calc(100% + 12px); right: max(16px, env(safe-area-inset-right))`，外层 `pointer-events: none`、按钮 `pointer-events: auto`：
  - **展开按钮**（`data-web-shell-collapsed-composer-expand`）：唯一一颗 44×44px 圆形按钮，图标使用 `PenLineIcon`（通过 `.collapsedComposerIcon` 设为 15px 以在视觉上与相邻的 Live / 麦克风图标保持一致；收起态下提供更直观的“撰写/唤起输入”语义，侧边栏与会话总览中的重命名入口统一使用 `PencilIcon`，展开态第 6 槽收起按钮仍保留 `PanelBottomCloseIcon`），沿用与 `.scrollToBottomButton` 一致的半透明毛玻璃浮层风格。收起态不渲染独立停止按钮，避免在右下角滚动/展开拇指热区误触中止运行中的回合。
  - **草稿/排队角标**（`data-web-shell-collapsed-composer-draft-dot`）：当 `hasComposerText || Boolean(hasComposerAttachments) || queuedPrompts.length > 0` 时，在展开按钮右上角显示 9px 强调色圆点（`z-index: 1`），并将 `aria-label` 切换为 `composerMobile.expandComposerWithDraft`（回合运行中则为 `composerMobile.expandComposerRunningWithDraft`）。
  - **运行态提示环**（`data-web-shell-collapsed-composer-running-indicator`）：当 `streamingState !== 'idle' || sessionHasActivePrompt` 时，在展开按钮外缘渲染一圈不可交互（`pointer-events: none`）的 `--status-running-fg` 旋转环（在 `prefers-reduced-motion: reduce` 下退化为静态淡色运行边框），并将 `aria-label` 切换为 `composerMobile.expandComposerRunning`（或 `composerMobile.expandComposerRunningWithDraft`）。中止回合统一通过两步安全路径完成：先点展开（不弹出软键盘），再点输入框内或 `StreamingStatus` 中的停止按钮。

### 3. 与悬浮面板及消息列表的布局协同

- **与 `scrollToBottomButton` 避让**：34px 回到底部按钮继续水平居中；44px 展开按钮靠右对齐（`right: max(16px, env(safe-area-inset-right))`）。在宽度大于 `280px` 时（例如 320px 下居中按钮占 143px–177px、展开按钮占 260px–304px，水平净距 83px），无 `showBottomPanels` 时 `scrollToBottomLayer` 与展开按钮垂直中线对齐；在 `max-width: 280px`（覆盖 240px 等超窄视口）下，`.scrollToBottomLayerCollapsed` 自动垂直堆叠到悬浮入口上方（`bottom: calc(100% + var(--web-shell-collapsed-composer-inset, 0px) + 8px)`），保持充足触控间距。
- **与 `TodoPanel`（`bottomPanels`）垂直避让**：收起态时 `contentStyle` 下发 `--web-shell-collapsed-composer-inset: 56px`（未收起为 `0px`）。`.bottomPanels` 将该变量计入 `bottom` 偏移，`.scrollToBottomLayerWithTodos` 随之继续位于 `bottomPanels` 上方。
- **`MessageList` 与 `.btwPanel` 底部阅读留白**：`MessageList.module.css` 消费 `--web-shell-bottom-panel-inset` 控制 `padding-bottom` 和 `scroll-padding-bottom`，`.btwPanel` 则将 `--web-shell-collapsed-composer-inset` 计入底部内边距（并在 `max-width: 280px` 且无 `TodoPanel`、出现回到底部按钮时额外叠加 `--web-shell-collapsed-scroll-clearance: 42px`，确保堆叠后的回到底部按钮不会压住 `/btw` 文字）。无 `TodoPanel` 的收起态下，仅由紧邻底栏的最末元素独自承担这 `56px` 留白：存在活动 `/btw` 卡片时，`bottomPanelInset` 保持 `0`，由 `.btwPanel` 独自让出 `56px`，不在消息列表与卡片之间产生多余空白带；否则由 `App.tsx` 向 `MessageList` 提供 `56px` inset（底部总留白 64px）。有 `TodoPanel` 时，将 `effectiveComposerCollapsed` 加入现有 `useLayoutEffect` 依赖，重新测量 `footerRect.top - panelRect.top`，自动包含上移后的 `TodoPanel` 高度。
- **展开时多行文本框高度重同步**：在不支持 CSS `field-sizing: content` 的浏览器（如 Safari/WebKit 回退路径）上，`useComposerCore` 通过 `ResizeObserver` 监听触控文本框宽度变化，使收起态（`display: none`，`scrollHeight === 0`）期间写入的多行草稿在重新展开时自动恢复到完整内容高度。
- **底部安全区**：`.app` 已应用 `padding-bottom: env(safe-area-inset-bottom)`，悬浮按钮组天然避开 iOS Home Indicator。

### 4. 状态生命周期与自动展开规则

由 `useMobileComposerCollapseState` / `useMobileComposerCollapseController`（`packages/web-shell/client/hooks/useMobileComposerCollapse.ts`）统一维护内存布尔态 `mobileComposerCollapsed` 与收起态底部留白联动，初始值取自 `WebShellProps` / `WebShellWithProvidersProps` 上的可选配置 `defaultMobileComposerCollapsed?: boolean | 'always'`（默认 `false`，保持独立版 Web Shell 既有默认展开行为不变）。

- **可收起条件（`canCollapseMobileComposer`）**：`isTouchComposer && mainView === 'chat' && composerVariant !== 'simple' && (defaultMobileComposerCollapsed === 'always' || (!isChatEmptyState && (hasCollapsibleChatContent || (Boolean(defaultMobileComposerCollapsed) && isLoadingSessionTranscript))))`，其中 `hasCollapsibleChatContent` 为 `displayMessages.length > 0 || showFloatingTodos || Boolean(btwMessage)`，`isLoadingSessionTranscript` 为 `Boolean(connection.sessionId) && (connection.status === 'connecting' || Boolean(connection.loadingTranscript) || Boolean(connection.catchingUp))`。
  - 传入 `defaultMobileComposerCollapsed={true}` 时，已有会话在异步加载 transcript 期间保持可收起并默认收起，从而确保有内容的触控会话从首帧即直接渲染为收起态、不在回放落地前闪烁展开输入框，且用户在加载中点开后仍可通过 `Hide input` 重新收起；若该会话加载完成后确认无任何可阅读内容，则自动落回展开态并清除 `mobileComposerCollapsed`，而无 `sessionId` 的全新空白会话从一开始即保持展开。
  - 传入 `defaultMobileComposerCollapsed="always"` 时，欢迎页/空白会话也允许并默认以收起态进入（适用于在 `renderWelcomeFooter` 中渲染公告、卡片或推荐项的嵌入式移动宿主）。收起空白态下通过 `.footerCollapsedEmpty` 将悬浮展开入口（及宿主 `CustomFooter` / `bottomPanels`）锚定到 `.chatPane` 底部（解除 `.footerWithCustomFooter` 的 `display: contents`）。当宿主同时开启 `mobileWelcomeFooterMiddle={true}` 与 `renderWelcomeFooter` 时，欢迎底部内容经 `.mobileWelcomeGroup` 渲染在欢迎标题下方：在紧凑壳层（`[data-compact-sidebar]`，`<= 760px`）下由 `.mobileWelcomeGroupCollapsed` 承担 `56px` 底部留白（并将内层 `MessageList` 的 inset 置零），仅当紧凑悬浮侧栏按钮实际渲染时再叠加 `.mobileWelcomeGroupCollapsedWithFloatingToggle` 的 `56px` 顶部避让；在更宽触控壳层（`!compactShell`）下 `.mobileWelcomeGroup` 保持 `display: contents`，底部 `56px` 留白由 `MessageList` 继续通过 `--web-shell-bottom-panel-inset` 承担。未开启 `mobileWelcomeFooterMiddle` 时，`renderWelcomeFooter` 渲染在 `.footerCollapsedEmpty` 内的 `.emptyWelcomeFooter` 中。内置 `WelcomeSuggestions` 渲染在 `composerStatus` 内，因此在 `'always'` 收起空态下随输入框一并隐藏，展开后即可正常使用；使用 `'always'` 的宿主通过 `renderWelcomeFooter` 提供收起态欢迎页卡片或入口。
  - 桌面/细指针浏览器、`composerVariant="simple"` 及非主聊天视图（`mainView !== 'chat'`，如分屏/侧任务）在所有取值下均保持展开且输入零额外重渲染。
- **实际生效态（`effectiveComposerCollapsed`）**：`canCollapseMobileComposer && mobileComposerCollapsed && !approvalOverlayActive && !projectHooksApprovalActive`。
- **审批 / 问答 / Hooks 卡片**：这些卡片渲染在 `.composer` 之外的 `ChatSurface` `decisionCards` / `panels` 槽位。激活期间 `effectiveComposerCollapsed` 临时为 `false`，干净隐藏悬浮按钮而不覆盖用户的收起偏好；审批完成后恢复先前的阅读态。
- **点击展开行为**：点击悬浮展开按钮将 `mobileComposerCollapsed` 置为 `false`，不主动调用文本框 `focus()`，避免用户在只想点工具栏按钮（语音、附件、模型选择）时于 iOS/Android 上误弹软键盘。
- **会话切换与自动展开规则**：
  1. 切换至其他已有会话（`connection.sessionId` 变化）且不存在活动阻断告警时，按 `defaultMobileComposerCollapsed` 重置（开启该选项的宿主进入已有内容会话从首帧起即处于阅读收起态、无首帧闪烁；默认 `false` 则保持自动展开）。进入空白新会话（`isChatEmptyState === true`）时，`false`/`true` 展开，`'always'` 在无阻断告警时进入收起态。从空白草稿首次提交物化出的新会话（`mobileComposerMaterializedSessionRef`）保持展开。当 `defaultMobileComposerCollapsed !== 'always'` 时，任何非加载中且无任何可阅读内容的会话（`!isLoadingSessionTranscript && !hasCollapsibleChatContent`，如执行 `/clear` 或已有会话加载完成后为空）都会清除 `mobileComposerCollapsed` 恢复展开，从而保证后续无论从普通发送、`/plan` 还是其他客户端写入首条消息时，已展开的输入框都不会被意外收起。运行期修改 `defaultMobileComposerCollapsed` 在开启与关闭两个方向均对称生效。
  2. 位于 `composerStatus` 内的阻断型恢复/告警条在**首次进入时已激活或出现上升沿（`false -> true`）**时（`runtimeStopped`、`standaloneWriterBlocked`、`standaloneCreationRecovery`、`working_directory_missing`、`working_directory_compromised`、`sessionLimitReached && workspaceContextActive`，或可操作的 `SessionRecoveryBanner` 恢复状态）。自动展开既能确保新告警和已有阻断态立即可见，也允许用户在阅读完提示后主动再次收起查看历史。
  3. 显式向输入框写入或回填内容的用户动作：点击“使用技能”（`handleUseSkill`）、点击“在对话中提及”（`onMentionAgent`）、从定时任务或工作流页面点击“通过对话创建”（`onCreateViaChat`）、从 `ComposerTaskChips` 返回输入（`handleReturnToEditor`）、从 `ArtifactPanel` 插入文件标签、编辑排队消息（`editQueuedPrompt` / `editLastQueuedPrompt`）、应用跨宿主切换带入的草稿、取消无产出回合退回原提示词（`takeBackCancelledPrompt`），以及当单条后续建议采纳回调（`onAccept`）被程序性调用时的防御性展开（单条触控回填芯片在收起态随输入框隐藏；多条可点击后续建议列表渲染在对话流尾部，点击时直接提交而不展开输入框）。Generated UI 卡片在后台静默同步上下文标签（`mcpAppModelContext.attach`）**不会**触发自动展开。

## 关键设计决策与权衡

| 决策点       | 选定方案                                                                                                                                         | 备选方案及弃用原因                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 收起入口位置 | 失焦时复用 `.mobileEditingTail` 第 6 槽（`PanelBottomCloseIcon`）                                                                                | 在 `.mobileEditingKeys` 新增第 8 颗键会在 320px WebKit 下溢出；新增独立一行则与释放垂直空间的目标背道而驰。                                          |
| 隐藏实现方式 | CSS `display: none`（`styles.composerHidden`），保持 `ChatEditor` 挂载                                                                           | 卸载 `ChatEditor` 会销毁 `useComposerCore`、`useFileUpload`、选区和语音状态引用。                                                                    |
| 展开聚焦策略 | 展开输入框但不自动聚焦文本框                                                                                                                     | 非直接点击输入框的程序性聚焦在 iOS Safari 不可靠，且在用户只想点工具栏按钮时会弹出软键盘遮挡半屏。                                                   |
| 切换会话策略 | 切换到已有会话时重置为 `defaultMobileComposerCollapsed`（默认 `false` 即自动展开）；切到空白新会话默认展开，除非配置为 `'always'` 则以收起态打开 | 跨会话继承临时手动收起容易让独立版用户在切到目标会话准备输入时产生困惑；同时允许宿主通过 `defaultMobileComposerCollapsed` 一致地启用阅读优先默认态。 |
| 阻断告警处理 | 进入时已激活与上升沿（`false -> true`）均自动展开一次                                                                                            | 在告警期间永久禁止收起会剥夺用户在停机或降级会话中收起阅读历史的权利。                                                                               |
| 运行态处理   | 收起态不渲染停止按钮；展开按钮外缘展示非破坏性运行环，展开后再停止                                                                               | 在右下角拇指热区放置紧邻展开键的一键停止按钮即使弱化颜色仍易在 iOS 触屏误触中止回合；展开不弹软键盘使“先展开再停止”成为低摩擦两步防误触确认。        |

## 受影响文件

- `packages/web-shell/client/components/ChatEditor.tsx` — 新增可选 `onCollapseComposer` prop，并在失焦时复用 `.mobileEditingTail` 第 6 槽。
- `packages/web-shell/client/hooks/useMobileComposerCollapse.ts` — 封装 `mobileComposerCollapsed` 状态、可选 `defaultMobileComposerCollapsed`（`false | true | 'always'`）生命周期、异步加载首帧收起、运行期 prop 对称切换、阻断告警展开、收起态语音桥接以及 `--web-shell-collapsed-composer-inset` / 底部留白联动。
- `packages/web-shell/client/App.tsx` — 在 `WebShellProps` / `WebShellWithProvidersProps` 上暴露 `defaultMobileComposerCollapsed?: boolean | 'always'`，接入 `useIsTouchComposer()` 与 `useMobileComposerCollapse*`、控制收起态 `ComposerUsageStats` 隐藏与空态 `.footerCollapsedEmpty` / `.mobileWelcomeGroupCollapsed` 锚定，并渲染带非破坏性运行环的右下角悬浮展开按钮。
- `packages/web-shell/client/App.module.css` — 新增悬浮展开入口样式、草稿圆点角标、运行态旋转环（含减少动态效果回退）、`.btwPanel` 收起态底部留白、空态 `.footerCollapsedEmpty` / `.mobileWelcomeGroupCollapsed` 锚定样式，以及 `.bottomPanels` / `.scrollToBottomLayer` 的收起态偏移规则。
- `packages/web-shell/client/hooks/useComposerCore.ts` — 在不支持 CSS `field-sizing: content` 的浏览器上通过按元素复用的 `ResizeObserver` 在从 `display: none` 展开时重同步多行触控文本框高度。
- `packages/web-shell/client/i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、`i18n-ru-part2.ts`、`i18n/ar-interactive.ts`、`i18n.test.ts` — 补齐 `composerMobile.*` 收起/展开文案键的五语言翻译与一致性测试。
- `packages/web-shell/client/components/ChatEditor.test.tsx`、`packages/web-shell/client/hooks/useMobileComposerCollapse.test.tsx`、`packages/web-shell/client/AppPresentation.test.tsx`、`packages/web-shell/client/AppPresentation.mobile-composer-collapse.test.tsx`、`packages/web-shell/client/App.css.test.ts`、`packages/web-shell/client/hooks/useComposerCore.mobile.dom.test.tsx`、`packages/web-shell/client/e2e/web-shell.composer.mobile.spec.ts`、`packages/web-shell/client/e2e/web-shell.composer-default-collapsed.mobile.spec.ts` — 单元测试、样式契约守卫与移动端 Playwright E2E 覆盖。
- `packages/web-shell/README.md`、`docs/design/web-shell-mobile-composer-collapse.md` 与 `docs/design/web-shell-mobile-composer-collapse.zh-CN.md` — 宿主接入文档与中英双语设计文档。

## 约束与风险

- **本机 WebKit 运行限制**：本机 Linux 宿主缺少系统依赖库（如 `libx264`）无法直接运行 Playwright WebKit，WebKit 校验需在 `node:22-bookworm` 容器或 CI smoke 分片内执行，并与本地 `mobile-chromium`（Pixel 7 与 320px 窄屏）成对覆盖。由于第 6 槽复用严格保持 7 键数量且不改动 `.mobileEditingKeys` 的宽度布局，WebKit 溢出风险已降至最低。
- **草稿状态同步**：`hasComposerText` 在 `effectiveComposerCollapsed` 进入 `true` 时从 `composerTextRef` 同步，且仅在实际收起期间（`effectiveComposerCollapsedRef.current === true`）于 `handleComposerTextChange` 中更新，确保桌面端、`simple` 变体与移动端展开输入热路径零 `App` 级状态更新与重渲染。已在 `useComposerCore.ts` 核实全路径（编辑、会话加载、清空、提交）均回调 `onInputTextChange`。

## 验证计划与验收标准

1. **第 6 槽状态切换（`ChatEditor.test.tsx`）**：失焦且传入 `onCollapseComposer` 时渲染可用的 `Hide input` 按钮（即使 `disabled=true` 也可用），点击时关闭已打开的 slash/`@`/历史搜索面板且不重新聚焦，并调用 `onCollapseComposer`；在非 iOS 上，聚焦时显示 `Hide keyboard`，失焦且未传回调时保持不可见占位符。在 iOS/iPadOS WebKit 上这两种情况均不渲染任何控件（`ChatEditor.ios-keyboard.test.tsx`），而上面失焦时的 `Hide input` 分支保持不变。
2. **状态生命周期与数据保留（`useMobileComposerCollapse.test.tsx`、`AppPresentation.test.tsx`、`AppPresentation.mobile-composer-collapse.test.tsx`、`App.css.test.ts`）**：收起后隐藏输入框与 `ComposerUsageStats`，仅显示右下角展开按钮（绝不渲染收起态停止按钮）；保留草稿文本与附件并展示草稿圆点角标；运行态在展开按钮上展示不可交互的运行环并更新 `aria-label`；审批卡片激活时临时隐藏悬浮入口并在审批结束后恢复；按 `defaultMobileComposerCollapsed` 驱动切换与初始默认态（`false` 自动展开，`true` 在打开已有会话时含异步加载窗口在内从首帧即收起并在空白会话或 `/clear` 展开，`'always'` 连欢迎/空白页也默认并保持收起），支持运行期 prop 对称切换，并在切会话、进入空态、阻断告警上升沿以及显式写入输入框的动作时自动展开。
3. **移动端浏览器 E2E（`web-shell.composer.mobile.spec.ts`、`web-shell.composer-default-collapsed.mobile.spec.ts`）**：
   - 有消息的移动端会话收起输入框后，消息列表可视高度至少增加 150px。
   - 320px 视口下编辑栏 7 键仍严格单行且无水平溢出。
   - 回合运行期间，收起态仅展示带运行环的展开按钮（无停止按钮），与 `scrollToBottomButton`、`TodoPanel`、`/btw` 以及最末一条消息均无几何重叠，点展开（不聚焦文本框）后可通过输入框内停止按钮正常中止回合。
   - 草稿文本与附件在“收起 → 滚动阅读 → 展开”后完整保留并可正常提交。
   - 桌面端 / 细指针会话既不显示收起按钮，也不显示悬浮入口。
4. **构建与静态门禁**：`npm run build`、`npm run typecheck`、`npm run lint` 以及目标 vitest 与 Playwright 套件全部通过。

## 未决问题

无。所有交互细节（由 `defaultMobileComposerCollapsed?: boolean | 'always'` 驱动的切换与欢迎页默认态、展开态第 6 槽收起按钮保留 `PanelBottomCloseIcon` / 收起态展开入口采用 `PenLineIcon`、展开不自动拉起软键盘）均已确认。
