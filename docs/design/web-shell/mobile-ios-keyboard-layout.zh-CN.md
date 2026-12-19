# 移动端 iOS 键盘视口留白修复与控件去重设计

[English](mobile-ios-keyboard-layout.md) | [简体中文](mobile-ios-keyboard-layout.zh-CN.md)

状态：已实现并验证。基线：`origin/main` `04c661548333`（2026-12-14）。

## 背景与问题

在 iPhone 浏览器（iOS Safari、iOS Chrome/Edge 及主屏幕 PWA，底层均为 WebKit）中，聚焦触屏输入框 `<textarea>` 弹出软键盘时，键盘上方会出现三处叠加的竖屏空间与交互问题：

1. **不可移除的系统表单辅助栏与 Web Shell 收起键盘按钮重复**：只要网页内任意可编辑元素获得焦点，iOS WebKit/UIKit 都会在键盘上方强制挂载原生表单辅助栏（Form Input Accessory Bar，iOS 26 Liquid Glass 为悬空胶囊 `∧ ∨ ✓`，iOS 18 及更早版本为 `‹ › 完成`）。网页侧无任何标准 API 可以隐藏 `inputAccessoryView`。在单输入框聊天页里，左侧 `∧ ∨` 始终置灰无用，右侧 `✓` 则与 Web Shell 在编辑栏及展开编辑弹窗里自带的 `Hide keyboard`（`<KeyboardIcon />`）按钮完全重复。
2. **底部安全区 `env(safe-area-inset-bottom)` 被重复扣除导致黑边空隙**：`.app` 始终声明了 `padding-bottom: env(safe-area-inset-bottom)`（Face ID 机型竖屏约 `34px`），已经把内部 `.chatPane` 底边从 `.app` 边框底边上移了 `34px`。但 `App.tsx` 计算 `--web-shell-visual-viewport-inset-bottom` 时使用包含这 `34px` 内边距的 `root.getBoundingClientRect().bottom`，随后 `App.module.css` 又将完整的 inset 再次应用到 `.chatPane` 和 `.chatViewWrap` 上。软键盘弹起覆盖 Home Indicator 时，这 `34px` 安全区被扣了两次，在 iOS 键盘辅助栏上方留出一条明显的纯黑空带。
3. **输入态底部统计栏额外占用一行高度**：`ComposerUsageStats`（`[data-web-shell-composer-usage]`，含外边距约 `26px`）在软键盘已把对话区压到仅剩几行时仍继续展示，进一步挤压可见对话区域。

## 目标

- 消除 `.chatPane` 与 `.chatViewWrap` 在活跃会话和紧凑欢迎态下的底部安全区双倍扣除问题，同时不影响视口固定定位弹层（`Dialog`、`AlertDialog`、`Drawer`、抽屉表单、全屏表格）的布局，也不影响键盘收起时的 Home Indicator 安全区保护。
- 在紧凑移动端视口被软键盘遮挡时，隐藏输入框下方的统计栏以回收约 `26px` 竖屏空间；键盘收起后立即恢复显示，且不卸载组件、不重复请求 `/stats`。
- 在 iOS / iPadOS WebKit 浏览器中隐藏重复的 `Hide keyboard` 按钮（含行内编辑栏与展开编辑弹窗），同时保留失焦时的 `Hide input`（`data-web-shell-mobile-collapse-composer`）、保持 `<= 313px` 窄容器下单按钮尾部的等宽排版，并保持 Android 与非 iOS 设备的 `Hide keyboard` 行为不变。

## 非目标

- 在网页侧隐藏 iOS Safari 的原生表单辅助栏（`∧ ∨ ✓`）——iOS WebKit 不向网页暴露隐藏 `inputAccessoryView` 的能力，只有原生 `WKWebView` 壳层能够覆写。
- 修改桌面端/精细指针输入框布局、Android Chrome 的 `Hide keyboard` 交互或视口固定弹层几何。

## 设计方案

### 1. 拆分内容区 inset 与完整视口 inset

- 在 `packages/web-shell/client/utils/visualViewportInset.ts` 新增 `visualViewportContentBottomInset(inset, paddingBottom)`：
  - 计算 `Math.max(0, inset - reserved)`，其中 `reserved` 在 `paddingBottom` 为有限正数时取 `paddingBottom`，否则为 `0`。
- `packages/web-shell/client/hooks/useVisualViewportInset.ts`（由 `App.tsx` 与 `ManagedAgentWebShell.tsx` 调用）保持 `--web-shell-visual-viewport-inset-bottom` 为基于边框底边的完整遮挡量 `inset`（确保所有 `position: fixed` 及 portal 弹层的视口定位语义不变），同时新增写入 `--web-shell-chat-viewport-inset-bottom`，值为 `contentInset = visualViewportContentBottomInset(inset, Number.parseFloat(getComputedStyle(root).paddingBottom))`。
- `data-visual-viewport-occluded` 改为按 `contentInset > 0` 切换：
  - 当 `paddingBottom === 0`（Android、非全面屏、桌面端）时，`contentInset === inset`，行为完全不变。
  - 当 `paddingBottom === 34`（全面屏 iPhone）时，若 `visualViewport` 仅因浏览器工具栏微动产生 `<= 34px` 收缩（并未侵入安全区以上的内容区），不会误触发 `data-visual-viewport-occluded`，从而避免欢迎页跳动或统计栏闪烁。
  - 当软键盘弹出（`inset > 34`）时，相对 `root.bottom` 的总抬升量恰好为 `paddingBottom + (inset - paddingBottom) = inset`，输入框紧贴键盘及系统辅助栏上方。
  - 每次同步（hook 内 `sync`）实时读取 `getComputedStyle(root).paddingBottom`，自动适应横竖屏切换（`34px` ↔ `21px`）及宿主覆写 `.app` 底部内边距的场景。
- `packages/web-shell/client/App.module.css` 将 `.app[data-compact-sidebar] .chatPane, .app[data-visual-viewport-occluded] .chatPane` 的 `padding-bottom` 和 `.app:not(.appChatEmpty)[data-compact-sidebar] .chatViewWrap` 的 `bottom` 更新为 `var(--web-shell-chat-viewport-inset-bottom, var(--web-shell-visual-viewport-inset-bottom, 0px))`，在外部仅注入 `--web-shell-visual-viewport-inset-bottom` 时仍可回退兼容。

### 2. 键盘遮挡态通过 CSS 隐藏 `ComposerUsageStats`

- 在 `packages/web-shell/client/App.module.css` 增加规则：
  ```css
  .app[data-compact-sidebar][data-visual-viewport-occluded]
    [data-web-shell-composer-usage] {
    display: none;
  }
  ```
- 适用于任何带 `.app[data-compact-sidebar]` 的紧凑外壳根节点：`App.tsx` 渲染的外壳（含 `ManagedSessionsPage.tsx`），以及独立的 `ManagedAgentWebShell`——它同样引入 `App.module.css` 的 `.app` 类并在低于 `COMPACT_SHELL_BREAKPOINT`（`760px`）时设置 `data-compact-sidebar`；`ManagedSessionsPage.tsx` 渲染 `ComposerUsageStats`，因此键盘遮挡时该宿主的统计条也会隐藏。`data-compact-sidebar` 由 `App.tsx` 与 `ManagedAgentWebShell.tsx` 写入；两个 inset 变量与 `data-visual-viewport-occluded` 由共享 hook `useVisualViewportInset`（二者共用）写入。
- 使用 CSS 隐藏而非卸载组件，键盘收起下一帧即可恢复统计条，不会丢失快照或触发额外的 `/stats` 网络请求。

### 3. 在 iOS / iPadOS WebKit 浏览器中省略重复的 `Hide keyboard`

- `packages/web-shell/client/utils/iosBrowser.ts` 导出纯 `isIosBrowser(nav?)`（由 `hooks/useIsTouchComposer.ts` 再导出）与 `isIosMobileDevice(use)`——后者把 Playwright 项目的设备模拟映射到同一判定，使 e2e 与运行时走同一决策：
  - 当 `userAgent` 包含 `iPhone`、`iPad` 或 `iPod`（且不含 `Android`），或桌面 UA 模式下的 iPadOS 满足 `maxTouchPoints > 1` 且 `userAgent` 含 `Macintosh` 或 `platform === 'MacIntel'` 时返回 `true`。
  - 对 Android、桌面 macOS（`maxTouchPoints <= 1`）、桌面 Linux/Windows 及缺失 `navigator` 返回 `false`。
  - 同时兼容真机 iOS 与 Playwright Linux `mobile-webkit`（`iPhone 13` 配置的 `maxTouchPoints` 为 `0`，但 `userAgent` 含 `iPhone`）。
- `packages/web-shell/client/components/ChatEditor.tsx`：
  - 在 `.mobileEditingTail` 中：`!mobileFocused && onCollapseComposer` 仍渲染 `mobile-collapse-composer`（`Hide input`）；其余分支在 `isIosBrowser()` 为 `true` 时直接返回 `null`（不渲染 `mobile-hide-keyboard` 及欢迎态下的隐藏占位符）。
  - 在 `.mobileExpandedHeader` 中：`isIosBrowser()` 为 `true` 时省略 `<KeyboardIcon />` 按钮，保留 `Done` 与系统辅助栏。
- `packages/web-shell/client/hooks/useComposerCore.ts`：`handleMobileBlur` 现在同时关闭 `@` 提及菜单。被删除的行内按钮原本自己调用 `closeAtMenu()`，而系统辅助栏不会产生页面内指针事件，`ChatEditor` 的 window 级 outside-pointer 守卫收不到这次收起。当焦点是移入面板自身时（`relatedTarget` 位于 `[data-web-shell-mobile-at-mention-panel]` 内），或输入框的 400ms 面板指针窗口（`keepAtMenu`）仍处于活动期时跳过关闭——iOS 会在 `touchend` 与行点击的合成 `click` 之间触发 `relatedTarget` 为 `null` 的 `focusout`，此时单纯关闭会吞掉这次点击。同一指针窗口原本就守卫斜杠面板，现在两个面板共用。
- `packages/web-shell/client/components/ChatEditor.module.css`：
  - 在 `@container (max-width: 313px)` 内新增 `.editorShell[data-web-shell-mobile-composer] .mobileEditingTail:has(> :only-child) { flex: 1 1 0; }`，确保 iOS 省略 `Hide keyboard` 后仅余单个 `Expand editor` 按钮时与左侧 6 个编辑键按 `1/7` 等宽分配，而不被双按钮的 `flex: 2 1 0` 拉伸为两倍宽。

## 约束与风险

- `ChatEditor.tsx` 已高于 `scripts/ts-file-size-ratchet.mjs` 的 5000 行硬上限（`HARD_LIMIT_LINES = 5000`），该 diff 级守卫允许它每个 PR 最多净增 30 行（`HARD_MAX_NET_GROWTH = 30`）。iOS 检测辅助函数放在独立模块中，以不占用该预算。
- 本 Linux 环境无法直接运行物理 iOS 真机；布局与 iOS 浏览器行为已在 Chromium 与 Debian 12 容器内 Playwright WebKit（`devices['iPhone 13']`，WebKit 26.5）双引擎上通过显式 `padding-bottom: 34px` 安全区与 `visualViewport` 键盘模拟完成实测。Linux WebKit 与物理 iOS Safari 的差异在于 `maxTouchPoints === 0`、不支持 `-webkit-touch-callout` 及无原生 UIKit 键盘，这些差异均不影响 `isIosBrowser()`（通过 `iPhone` UA 命中）、`visualViewportContentBottomInset` 及本次验证的 CSS 布局规则。

## 验证与验收标准

- 单元测试与 CSS 契约测试：
  - `visualViewportInset.test.ts`：覆盖底部安全区扣减、低于安全区时的 `0` 钳位，以及 `0`/负数/`NaN` 内边距处理。
  - `useIsTouchComposer.test.tsx`：覆盖 iPhone Safari/Chrome、Playwright WebKit iPhone、iPad/iPod、桌面 UA iPadOS、Android（含 `Android ... iPhone` 负例）、桌面 macOS（`maxTouchPoints` 为 0 和 1）及 `undefined`；同时钉住 `isIosMobileDevice` 在 iPhone、桌面 UA iPadOS、`Android ... iPhone`、Pixel 7 与无触控桌面形态下与 `isIosBrowser` 一致。
  - `ChatEditor.ios-keyboard.test.tsx`：覆盖 iPhone 与桌面 UA iPadOS 下行内与展开弹窗省略 `Hide keyboard`、失焦时保留 `Hide input`，以及 Android 下行内与展开弹窗 `Hide keyboard` 正常工作；并覆盖提及面板穿过 iOS 点按顺序（`touchstart`/`touchend` → `focusout(null)` 仍保持 `keepAtMenu: true`），而裸辅助栏失焦会关闭它且 400ms 窗口会过期。
  - `useComposerCore.mobile.dom.test.tsx`：钉住真实 hook 的 `handleMobileBlur` 尊重 `keepAtMenu`（面板保留）与普通失焦（面板关闭）的差异。
  - `App.css.test.ts`：覆盖 `.chatPane` 与 `.chatViewWrap` 的 `--web-shell-chat-viewport-inset-bottom` 及回退链、键盘遮挡态 `[data-web-shell-composer-usage]` 的 `display: none`，以及 `@container (max-width: 313px)` 下 `:has(> :only-child) { flex: 1 1 0; }`。
- 双引擎移动端 Playwright E2E（`mobile-chromium` Pixel 7 与 `mobile-webkit` iPhone 13）：
  - `web-shell.ios-keyboard-layout.mobile.spec.ts`（`@smoke`）：验证 34px 安全区去重（完整 `356px` vs 内容区 `322px`）、小于安全区的 `12px` 抖动不触发遮挡、输入框底边距键盘顶边控制在 `<= 16px`（从 `74px` 降至 `14px`，回收 `60px`）、统计栏键盘态隐藏且收起后零新增 `/stats` 请求即刻恢复、欢迎态同样消除 34px 黑带、WebKit 在 `240px`/`310px` 窄屏下 `Expand editor` 与编辑键等宽，以及 iOS 与 Android 的 `Hide keyboard` 分叉行为。
  - `web-shell.ios-keyboard-layout.mobile.spec.ts` 同时钉住提及面板的收起：输入框失焦后 `[data-web-shell-mobile-at-mention-panel]` 卸载；而点击分类行时面板保持挂载且其搜索框获得焦点。删除 `closeAtMenu()` 调用、或去掉其"焦点移入面板"守卫，都会让该用例在 WebKit 上变红。
  - 同步更新受 iOS 7 键聚焦态影响的既有移动端 E2E（`web-shell.composer.mobile.spec.ts`、`web-shell.followup.mobile.spec.ts`、`web-shell.welcome.mobile.spec.ts`、`web-shell.slash-menu-height.mobile.spec.ts`），并完整保留 Android 8 键断言。其中斜杠菜单覆盖用例已带 `@smoke` 标签，使其 iOS 分支能在按该标签过滤的 `mobile-webkit` 项目下真实执行。
