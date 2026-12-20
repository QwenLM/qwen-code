# 移动端新建会话输入框独立模式/模型配置行

[English](mobile-new-session-controls-row.md) | [简体中文](mobile-new-session-controls-row.zh-CN.md)

状态：已实现并验证。基线：`origin/main` `7eeb28f931b`（2026-12-09）。

> **更新（2026-12-17）：** 审批模式在桌面端与手机端均改为纯图标触发器。可见文字与下拉箭头已移除，`showModeLabel` 和工具栏的 `mode` 测量条目一并退役；悬停提示与 `aria-description` 提供当前模式名称，完全访问权限保留警示色。独立配置行及其 44 px 触控目标保持不变。下文关于审批模式文字标签的描述属于原始基线。

## 问题

在竖屏手机（375–430 px 视口）上，`.footer`（`padding-inline: 20px`）与 `.content`（`padding: 12px` + `1.5px` 边框）叠加后，留给 `.toolbar` 的总宽度仅剩 308–363 px。移动端触控按钮统一要求 `min-width: 44px; height: 44px`，扣除固定按钮（`+`、审批模式、模型、发送，以及启用语音时的麦克风）后，留给审批模式与模型文字共同展开的总预算只有 80–139 px。

`ChatEditor` 的 `toolbarLabelVisibility` 通过离屏 `.toolbarMeasurements` 测量未截断的完整宽度，并按 `[mode, plan, workflow, model]` 顺序执行非 0 即 1 的整段隐藏。在几乎所有竖屏 iPhone 上，审批模式会首先退化为隐藏了下拉箭头的裸图标；而模型名称只要稍长（超过约 10–12 字符）或带有推理强度后缀（如 `qwen3.5-plus · 高`），同样会整段消失成裸图标。移动端没有 hover tooltip，用户在新建会话页发送首条消息前无法一眼确认审批权限与当前模型。

## 目标

- 在新建会话页的竖屏手机视口上，让审批模式、激活中的 Plan/Workflow 芯片以及当前模型（含推理强度）始终清晰展示文字标签。
- 保持已有会话页、横屏/平板、桌面端、简易模式（`simple`）以及语音录制态的输入框布局完全不变。
- 保持 44 px 触控目标、键盘/VoiceOver 阅读顺序、焦点移交以及带附件场景下的 iOS 软键盘避让空间。

## 范围边界

- 仅作用于新建会话输入框（`App.tsx` 中 `isChatEmptyState` 为真时，以及托管新建会话页 `WorkspaceBindingCreator.tsx`）。
- 不改动已有会话的单行工具栏、桌面/细指针设备，或容器宽度 `>= 420px`（`medium`/`wide` 档）的触控布局。
- 不改动桌面端 `.footer` 内边距、`toolbarDropdown` 单行折叠顺序，或模型选择底部抽屉内部结构。

## 设计

### 显式开关与门控条件

`ChatEditorProps` 新增显式可选属性 `mobileControlsRow?: boolean`（默认 `false`）：

- `App.tsx` 传入 `mobileControlsRow: isChatEmptyState`。
- `WorkspaceBindingCreator.tsx` 传入 `mobileControlsRow`。

`packages/web-shell/client/components/toolbarDropdown.ts` 中的 `resolveMobileComposerRows` 仅在以下六个条件同时满足时启用独立配置行：

1. `controlsRowEnabled`（`Boolean(mobileControlsRow)`）
2. `isMobile`（触控移动端编辑器）
3. `!isSimple`
4. `!mobileVoiceActive`
5. `tier === 'narrow'`（容器宽 `< 420px`，覆盖从 375 px iPhone SE 到 430 px Pro Max 的全部竖屏手机，横屏 `>= 420px` 时自动恢复单行）
6. `hasSessionControls`（审批模式、Plan、Workflow 或模型至少存在一项，避免渲染空占位行）

当 `showMobileControlsRow` 为真时：

- `showPlanLabel` 与 `showWorkflowLabel` 保持 `true`；审批模式在配置行中保持纯图标。
- `showModelLabel` 严格等于 `modelLabelReady`，避免模型尚未加载完成时渲染空文本标签，也避免泄漏跳过单行测量后残留的 `toolbarLabelVisibility.model` 初始 `true`。
- 跳过单行 `toolbarLabelVisibility` 测量副作用；当 `showMobileControlsRow` 切回 `false` 时自动恢复测量。

### DOM 位置、焦点移交与 CSS 布局

- 启用时，`sessionControls`（审批模式、Plan/Workflow 芯片、模型）渲染在 `.content` 内 `.toolbar` 正上方的 `[data-web-shell-mobile-controls-row]` 中，保证 DOM/Tab/VoiceOver 顺序与视觉顺序一致（`配置行 → 动作行`），同时让发送按钮稳居右下角。
- `ChatEditor.tsx` 中 `modeControlHadFocusRef` 解析 `mobileControlsRowRef.current ?? toolbarLeadingRef.current ?? toolbarRef.current`（即使配置行与前置工具栏同时卸载，例如切入简易模式，仍可通过始终挂载的 `toolbarRef.current` 读取文档焦点、避免掉到 `document.body` 或误抢外部元素焦点），`handOffChipFocus` 解析 `mobileControlsRowRef.current ?? toolbarLeadingRef.current`。审批模式 `ToolbarPopover` 同时以 `open={modeDropdownOpen && !modeControlGone}` 门控（`modeControlGone` 即 `modeControlsDisabled || availableModes.length === 0`），避免退出独立配置行与锁定审批模式在同一渲染发生时短暂挂载已打开弹层并由关闭清理抢走焦点。
- `packages/web-shell/client/hooks/useMobileComposerTier.ts` 中的 `useMobileComposerTier` 与 `useRestoreMovedSessionControlFocus` 在跨 `420px` 边界切换档位前通过 `getShadowAwareActiveElement` 实时记录当前聚焦的会话控件（审批模式、模型、Plan 芯片/开关、Workflow 芯片/开关；若同一渲染帧内抖动回已提交档位则立即清空待恢复选择器），并额外在渲染阶段（React 变更 DOM 之前）再捕获一次，使 prop 驱动的行卸载（首次发送翻转 `isChatEmptyState`）同样把焦点交还给迁移后的控件，而不是掉到 `document.body`。用户主动失焦时渲染阶段读到的就是「无聚焦控件」，因此不会误抢焦点，也不会从输入框抢走焦点。恢复时只跳过原生 `disabled` 目标（对其调用 `.focus()` 本就无效）；`aria-disabled` 的 Plan/Workflow 芯片按设计仍可聚焦，因此忙碌中的芯片在行迁移后仍保留用户焦点位置，而不会掉到 `document.body`。
- `ChatEditor.module.css` 样式规则：
  - `.mobileControlsRow` 采用 `flex-wrap: nowrap` 单行弹性布局，以 `overflow-x: auto; scrollbar-width: none` 作为极端窄宽（如 240 px 同时存在 4 个控件）时的兜底防止页面横向溢出，并固定 `flex: 0 0 auto; min-height: 44px`，使输入框高度上限永远无法把该行压到 44 px 触控下限以下（`overflow-x: auto` 会让计算出的 `overflow-y` 变为 `auto`，从而归零自动最小块尺寸，长草稿加附件时本会裁切触控目标）。
  - 当审批模式右侧存在兄弟控件时（`:has(.modeToolBtn):not(:last-child)`），其容器设 `flex-shrink: 0; max-width: 48%`，既保住 `完全访问权限` 等短文案不被截断，又限制超长本地化文案挤占模型空间；若右侧无其他控件则可使用整行宽度。
  - `.mobileControlsRow .toolBtnText` 设为 `display: block; min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap`（覆盖默认工具栏的 `inline-flex`，因为 WebKit 与 Chromium 不会在 `inline-flex` 直接文本子节点上绘制省略号），同时为图标和下拉箭头设置 `flex-shrink: 0`。
  - `.mobileControlsRow + .toolbar` 去掉多余的 `4px` 上内边距（`padding-top: 0`），并在 `.container:has(.mobileControlsRow)` 下将 `--chat-editor-attachments-max-height` 从 `136px` 调整为 `96px`（减少 40 px），抵消独立配置行净增的 40 px，使带附件的新建会话输入框在 iOS 软键盘上方保持与改前一致的总高上限，并为附件区设 `min-height: 56px` 下限，确保钉住配置行后附件区不会被压到不足一张可读卡片（否则末条卡片的删除按钮将无法触及）。

## 行内控件的触摸按下守卫

所有可能渲染在配置行中的会话控件（模式、模型、Plan 芯片/开关、Workflow 芯片）都挂上 composer 既有的 `touchDownGuard`。缺少它时，手指按下会让输入框失焦、移动端键盘占位收起，配置行在 `mousedown` 与 `mouseup` 之间发生位移：指针落到工具栏上，浏览器把 `click` 重定向到共同祖先（`inputRow`），触发器的处理函数永不执行。在真实守护进程 390x844 选中模式后实测的事件时序为 `pointerdown/mousedown -> 触发器`、`focusout TEXTAREA`、`mouseup -> 工具栏`、`click -> inputRow`，导致选择器再也打不开；宽档工具栏因为没有键盘占位而不受影响。该守卫只对触摸按下抑制兼容性 `mousedown` 的默认行为，鼠标交互与程序化聚焦不变。

## 实测标签边界

375px 及以上两个标签均完整渲染。更窄时审批模式标签是省略截断而非消失：在选中超长模型名的条件下实测，模式文本 span 在 320px 为 client 68 / scroll 78，240px 为 client 30 / scroll 78（375px 与 390px 均为 78/78）。标签节点仍在、下拉箭头仍可见、行不产生页面横向溢出，因此降级仅表现为截断——「两个标签均可读」的目标在 >= 375px 达成，更窄时优雅降级。

## 约束与风险

- `ChatEditor.tsx` 与 `App.tsx` 受 `scripts/ts-file-size-ratchet.json` 行数棘轮约束（上限分别为 `6100` 与 `31414` 行）。将 `resolveMobileLayoutTier` 与 `resolveMobileComposerRows` 抽至 `toolbarDropdown.ts` 后，两文件均保持在上限以内。
- 手机跨 `420px` 宽度横竖屏切换时，`sessionControls` 会在 `.mobileControlsRow` 与 `.toolbarLeft` 之间切换挂载点。`modeDropdownOpen` 与 `modelDropdownOpen` 由 `ChatEditor` 受控保留，仅弹出层内部的局部搜索词会在跨档旋转时重置。
- Debian 12 容器内的 Linux Playwright `mobile-webkit`（iPhone 13）可实测真实 WebKit 布局与触控行为，但其 `CSS.supports('-webkit-touch-callout', 'none')` 返回 `false`；依赖该特性的样式规则仍由 CSS 合同测试兜底，不等价于真机 iOS Safari。

## 验证计划与验收标准

- 单元测试（`toolbarDropdown.test.ts`、`ChatEditor.test.tsx`、`ChatEditor.css.test.ts`、`AppTasksAndWorkflows.test.tsx`、`WorkspaceBindingCreator.test.tsx`）覆盖全部六个门控分支、`modelLabelReady` 未就绪态、省略号 CSS 合同、附件键盘高度上限、焦点移交、调用方 props 接线，以及完全省略 `mobileControlsRow` 时对外默认保持关闭。
- 移动端 Playwright E2E（`web-shell.composer.mobile.spec.ts` `@smoke`）在 `mobile-chromium` 与 `mobile-webkit`（iPhone 13）双引擎通过，验收：
  - 390×844 与 375×667 竖屏新建会话页在 `+`/语音/发送行上方以 44 px 单行清晰展示审批模式与模型标签，零页面横向溢出。
  - 超长模型名在同行内优雅省略且不裁切审批模式。
  - 横屏（`844×390`）与已有会话页（`gotoSession`）均不渲染 `[data-web-shell-mobile-controls-row]`。
  - 软键盘欢迎页回归测试保持欢迎头与发送按钮均位于键盘之上可视区内。
