# Web Shell 移动端收起态输入框语音与 Live 语音交互设计

[English](web-shell-mobile-collapsed-composer-voice.md) | [简体中文](web-shell-mobile-collapsed-composer-voice.zh-CN.md)

状态：已实现（2026-12-09；扩展 [Web Shell 移动端输入框收起功能设计](web-shell-mobile-composer-collapse.zh-CN.md)）

## 问题陈述与现状

在触控浏览器（`(hover: none) and (pointer: coarse)`）中，收起移动端输入框会通过 `.composerHidden`（`display: none`）隐藏 `ChatEditor`，并在 `.collapsedComposerBar` 中仅渲染一颗 44×44px 圆形展开按钮（`data-web-shell-collapsed-composer-expand`）。该设计适合纯阅读，但对语音听写（`VoiceButton`）与实时语音（`LiveVoiceButton`）存在三处明显的体验与 iOS Safari 缺陷：

1. **Live 语音通话中收起输入框会丢失全部状态与控制入口。** 手机聊天视图下侧边栏抽屉关闭时，`WebShellSidebar` 不挂载 `liveVoiceSlot`（要求 `mobileOpen || width > 760`），而 `liveVoicePageSlot` 仅存在于 Live 设置页。聊天输入框一旦收起为 `display: none`，`LiveVoiceButton` 随之消失。用户在 Live 通话期间收起输入框浏览长回复时，无法看到当前处于 `listening / thinking / speaking` 或是否丢帧，也不能直接静音麦克风，必须先展开输入框再打开弹窗（3 步操作）。
2. **未通话时从收起态发起 Live 语音需要 3 步，且在 iOS Safari 上会打断同步音频手势链。** 移动端 `ChatEditor` 将未激活的 `LiveVoiceButton` 藏在 `AddMenu` 内（`hideInactiveTrigger={isSimple || (isMobile && Boolean(showAddMenuAction))}`），收起态需经「展开 → `+` → Live」3 步。更严重的是，`AddMenu` 通过 `closeAndRun` 将 `onLiveVoice` 推迟到抽屉关闭后的 `onCloseAutoFocus` 执行，随后 `LiveVoiceButton` 又在渲染后的 `useEffect` 里异步调用 `browserHost.connect()`——脱离了 iOS Safari 创建并 `resume()` 16 kHz 采集与 24 kHz 播放两个 `AudioContext` 所需的同步用户手势调用栈。
3. **语音听写无法在收起态直达，且 iOS 长按录音缺少选字/系统菜单防护。** 阅读时想口述追问必须先展开约 165–220px 的完整输入框；同时 `VoiceButton.module.css` 当前缺少 `touch-action: none`、`user-select: none`、`-webkit-user-select: none` 和 `-webkit-touch-callout: none`，在 iOS Safari 的 `hold` 长按模式（`HOLD_THRESHOLD_MS = 250ms`）下容易被系统拦截为文本选择或滚动，触发 `pointercancel` 直接中止录音。

## 目标

- 将 `.collapsedComposerBar` 升级为自适应毛玻璃胶囊：当语音听写与 Live 语音均不可用时，保持与当前单颗 44×44px 圆形展开按钮像素级一致；任一或两者可用时，按需展示 44px 触控热区的紧凑控件。
- 让进行中的 Live 语音通话在收起态持续可见、可控：展示实时状态（及丢帧或异常断开提示）、提供安全的一键麦克风静音切换、点击状态入口直接打开 Live 控制弹窗，同时将破坏性的「挂断」按钮留在弹窗内（延续 `#19425` 右下角拇指热区不放破坏性一键操作的原则）。
- 为 Live 语音（收起态直接 `<DialogTrigger>` + `AddMenu` 点击时同步预连接）与语音听写（单实例 Portal 并在 `connecting → recording` 期间保持 `setPointerCapture` 不丢失）保住 iOS Safari 同步用户手势链。
- 在收起态提供两条顺手的听写流程：松手/停止后审阅（写入草稿并自动展开输入框，但不程序性 `focus()` 文本框以避免拉起或卡死 iOS 软键盘），以及免展开直接发送（通过 `flush()` 结束听写并直接提交，同时保持输入框收起）。
- 在 240px–430px 手机与平板视口下保证与 `scrollToBottomButton`、`TodoPanel`、`/btw` 和最末一条消息零几何重叠，同时严格满足 `scripts/ts-file-size-ratchet.json` 行数上限（`App.tsx <= 31414`、`ChatEditor.tsx <= 6100`）。

## 范围边界

包含范围：

- `App.tsx` 中的触控收起态底栏（抽离为 `packages/web-shell/client/components/composer/CollapsedComposerBar.tsx`）及 `App.module.css` 样式契约。
- `VoiceButton` 的单实例 Portal 能力（`portalContainer`、`portalVariant="collapsed"`、`onAvailableChange`、`onSend`、`sendDisabled`、`sendLoading`）以及 `VoiceButton.tsx` / `VoiceButton.module.css` 的 iOS 触屏长按加固。
- `LiveVoiceButton` 的收起态 Portal 形态（`portalVariant="collapsed"`）和同步手势预连接句柄（`LiveVoiceButtonHandle.prepareOpenFromGesture`），并接入 `ChatEditor.tsx` 与 `AddMenu.tsx`。
- 单元测试、CSS 契约测试以及 Playwright 移动端 E2E（同时覆盖 `mobile-chromium` 与 `mobile-webkit`）。

不包含范围：

- 桌面端 / 细指针浏览器（不渲染收起态底栏）。
- `composerVariant="simple"`、分屏 `ChatPane` 以及 `ManagedSessionsPage`。
- 在收起态胶囊中直接放置破坏性的回合停止（Stop）或 Live 挂断（Hangup）按钮。
- 绕过浏览器 `navigator.mediaDevices.getUserMedia` 的 HTTPS / 安全上下文限制。
- 新增 i18n 文案键（全部无障碍标签与提示复用现有五语言 `composerMobile.*`、`voice.*`、`live.*` 和 `editor.send` 键）。

## 设计方案

### 1. 自适应多槽 `CollapsedComposerBar`

将 `App.tsx` 中收起态底栏 JSX 抽离到 `packages/web-shell/client/components/composer/CollapsedComposerBar.tsx`（继续消费 `App.module.css`，保持 `App.css.test.ts` 全部样式契约不变）：

- **槽位顺序（左 → 右）：** `[Live 槽位]` `[语音听写槽位]` `[展开按钮]`。展开按钮始终位于最右侧，保持 `right: max(16px, env(safe-area-inset-right))` 的拇指肌肉记忆。
- **单槽退化（`!hasExtras`）：** 当 Live 语音与语音听写均未投射进收起栏时，两个槽位容器均为空（`:empty { display: none; }`），整体呈现为与现状完全一致的单颗 44×44px 圆形展开按钮。
- **多槽毛玻璃胶囊（`hasExtras === true`）：** `.collapsedComposerBarCapsule` 将可用槽位与展开按钮包成高度 48px 的圆角胶囊（`1px` 边框 + `1px` 上下呼吸内边距 + `44px` 按钮，定位在 `bottom: calc(100% + 8px)`，顶边严格对齐既有 `56px` `COLLAPSED_COMPOSER_INSET_PX`）。所有可交互按钮保持 `>= 44px` 触控宽高。
- **零破坏性按钮：** 收起态不渲染回合停止按钮，也不渲染 Live 挂断按钮。

### 2. 单实例 Portal 与状态生命周期

`LiveVoiceButton` 与 `VoiceButton` 继续作为单实例挂载在 `ChatEditor` 内部，确保收起与展开切换绝不中断活跃的 WebSocket、`AudioContext` 或状态探针：

- **Live 语音 Portal 优先级：** `liveVoicePortalContainer = liveVoiceSlot ?? liveVoicePageSlot ?? (effectiveComposerCollapsed ? collapsedLiveSlot : null)`；命中收起槽位时传入 `liveVoicePortalVariant="collapsed"`（否则为 `'sidebar'`）。
- **语音听写 Portal：** `voicePortalContainer = effectiveComposerCollapsed ? collapsedVoiceSlot : null`。
- **状态同步：** `VoiceButton` 通过 `onAvailableChange(voiceEnabled)` 上报可用态，`LiveVoiceButton` 通过 `onActiveChange(statusActive)`（配合既有 `onSupportedChange`）上报通话态。`ChatEditor` 仅在状态变化时向 `App.tsx` 同步 `{ voiceAvailable, voiceActive, liveAvailable, liveActive }`，不引入常规打字热路径重渲染。

### 3. Live 语音收起态控件与 iOS 同步手势启动

- **未通话 / 已断开（`!active`）：** 渲染 44×44px 的 `<DialogTrigger asChild>` 图标按钮（`data-web-shell-collapsed-live-trigger`）。点击时直接在同步点击手势内触发 `changeOpen(true)` → `browserHost.connect()`，使两个 `AudioContext` 在 iOS Safari 手势内直接解锁。若存在 `browserHost.closeReason`（如 iOS 切后台/锁屏导致断开），展示异常提示圆点（`data-web-shell-collapsed-live-closed-dot`）与重连文案，点击一次即可重连。当语音听写处于录音/转写态（`voiceActive`）且 Live 未通话时，自动隐藏未激活的 Live 图标，为窄屏录音胶囊腾出水平空间。
- **通话中（`active`）：** 渲染一组非破坏性双控件：
  1. **状态 / 管理触发按钮**（`<DialogTrigger asChild>`、`data-web-shell-collapsed-live-trigger`、`data-active="true"`、`data-state={status.state}`、`data-dropping={inputDropping}`）：展示带动画的状态光点（弹窗关闭期间通过轻量 250 ms 轮询同步音频丢帧态）和 `<LiveIcon />`，点击打开 Live 控制弹窗以执行挂断、扬声器静音或屏幕共享。
  2. **快捷麦克风静音切换**（`data-web-shell-collapsed-live-mute`、`aria-pressed={status.inputMuted === true}`）：一键切换 `setMute({ inputMuted: !status.inputMuted })`，安全且可逆。
     通话进行期间（`liveActive`），对称隐藏空闲态语音听写触发按钮（`.collapsedComposerBarLiveActive [data-web-shell-collapsed-voice-trigger]`），避免胶囊内同时出现两颗含义冲突的麦克风图标或在 iOS Safari 上争抢麦克风。
- **展开态移动端 `AddMenu` 同步修复：** 为 `LiveVoiceButton` 增加 `forwardRef<LiveVoiceButtonHandle>`，暴露 `prepareOpenFromGesture()`。`AddMenu.tsx` 点击 Live 行时在 `onClick` 内先同步调用 `mobileActions.onPrepareLiveVoice?.()`（在手势栈内启动 `browserHost.connect()` 与 `AudioContext`），再执行 `closeAndRun(mobileActions.onLiveVoice!)` 等抽屉关闭后经 `onCloseAutoFocus` 干净打开弹窗。

### 4. 语音听写收起态控件与 iOS 触屏长按加固

- **iOS 长按防护（展开态与收起态一并生效）：** 为 `VoiceButton.module.css` 的 `.iconBtn` 和 `.pill` 增加 `touch-action: none`、`user-select: none`、`-webkit-user-select: none`、`-webkit-touch-callout: none`，并在 `hold` 模式下阻止 `contextmenu`，防止 iOS Safari 将长按劫持为选字或触发 `pointercancel`。
- **同节点复用保住 `setPointerCapture`：** 在 `idle → connecting → recording` 切换期间，保持主 `{control}` `<button>` 始终位于 `.root` 的第 0 个子节点，避免 React 卸载重建 `<button>` 导致长按中途丢指针捕获。
- **原地录音胶囊与多行实时预览卡片：** 收起态使用紧凑 8 柱波形（视口宽 `<= 300px` 时隐藏波形柱）。流式 `interimText` 通过 `.collapsedRoot { position: static }` 直接锚定到 `.collapsedComposerBar`（`right: 0`，宽度受 `min(360px, calc(100vw - max(32px, env(safe-area-inset-left) + env(safe-area-inset-right))))` 约束），以全宽多行可滚动卡片呈现（`14px`、`white-space: normal`、`max-height: min(160px, 28vh)`，新字到达自动滚到底部），在 LTR 与 RTL 下均对称齐平、零魔法偏移、零溢出。
- **防盲发直发 + 停录后原地确认预览卡片：**
  - 录音胶囊旁的直发按钮（`data-web-shell-collapsed-voice-send`）仅在已有可见 `interimText` 时显示（非流式/批式 ASR 录音中不显示直发，杜绝盲发）；点击经 `core.submitText()` → `voiceButtonRef.flush()` 直接提交并保持收起。
  - 常规松手 / 点停止后，`onFinal(text)` 不立即撑开整块输入框，而是在胶囊上方原地展示紧凑确认预览卡片（`data-web-shell-collapsed-voice-review`），完整多行展示转写全文并提供三个 `>= 44×44px` 触控热区的明确动作：**丢弃**（不污染草稿）、**编辑**（无聚焦写入草稿并展开输入框修改）与**发送**（无聚焦写入并直接提交、继续保持收起）。同会话内手动点展开按钮时自动无损带入待确认文本；切换会话、切换工作区或关闭语音时自动清空状态，并丢弃前会话迟到的异步 `final` 结果。

### 5. 窄屏避让（`<= 560px`、320px、240px）

- `!collapsedComposerHasExtras` 时，`.scrollToBottomLayerCollapsed` 与 `.btwPanel` 行为与现状完全一致（大于 280px 水平并排，`<= 280px` 垂直堆叠）。
- `collapsedComposerHasExtras` 为 `true` 时，附加 `.scrollToBottomLayerCollapsedStacked` 与 `.btwPanelCollapsedStacked`，在 `max-width: 560px`（覆盖 240px、320px、390px、412px、430px 全部竖屏手机）自动将回到底部按钮堆叠到 56px 胶囊上方，并为 `/btw` 叠加 `--web-shell-collapsed-scroll-clearance`（`42px`），保证任意屏宽零重叠，同时保留平板（`> 560px`）水平并排布局。

## 关键设计决策与权衡

| 决策点                     | 选定方案                                                               | 备选方案及弃用原因                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 复用单实例 vs. 双实例      | 从 `ChatEditor` 用 React Portal 投射到 `CollapsedComposerBar` 槽位     | 在 `App.tsx` 另挂一套组件会造成重复轮询、WebSocket/AudioContext 状态割裂，且展开收起会打断进行中的通话或录音。                  |
| 破坏性按钮放置位置         | 挂断留在 Live 弹窗内、回合停止继续省略；仅在胶囊暴露安全的一键静音切换 | 在右下角拇指热区放置一键挂断或一键停止易造成触屏误触（`#19425`）。                                                              |
| 收起态听写完成后的聚焦策略 | 写入草稿并自动展开，但不调用 `focus()`                                 | 在异步 WebSocket 回调中调用 `textarea.focus()` 在 iOS Safari 上会抢占 `document.activeElement` 却不弹键盘，或强弹键盘遮挡对话。 |
| 窄屏回到底部按钮避让       | 多槽胶囊在 `<= 560px` 堆叠回到底部按钮，单展开键维持既有 280px 规则    | 3 槽或录音胶囊在 320px–390px 屏宽下与居中的回到底部按钮直接水平重叠。                                                           |
| TS 文件行数棘轮约束        | 抽离 `CollapsedComposerBar.tsx`，CSS 保留在 `App.module.css`           | `App.tsx` 距 31,414 行上限仅余 7 行、`ChatEditor.tsx` 距 6,100 行上限仅余 24 行，直接堆积会触发 CI 棘轮红灯。                   |

## 约束与风险

- **iOS 真机安全上下文前提：** `navigator.mediaDevices.getUserMedia` 依赖安全上下文（`https://` 或 `localhost`）。通过局域网明文 HTTP IP 访问时 iOS Safari 无法开麦，不受 UI 位置影响。
- **iOS 切后台与锁屏：** 锁屏或切应用会挂起 WebKit 音频并可能触发 `useLiveBrowserHost` 的 `pagehide` 断开。异常提示圆点与一键重连降低了恢复摩擦，不假称后台通话持续保活。
- **本机 Linux 宿主 WebKit 限制：** 宿主缺少系统多媒体依赖无法直接运行 Playwright WebKit，`mobile-webkit` 回归与截图需在 `node:22-bookworm` 容器内运行，并与宿主 `mobile-chromium` 成对验证。

## 验证计划与验收标准

1. **单元测试与样式契约（`vitest`）：**
   - `VoiceButton.test.tsx`：收起态 Portal 渲染、`onAvailableChange`、紧凑 8 柱波形与直发按钮、`connecting → recording` 期间 `hold` 指针捕获与 DOM 元素复用、`hold` 模式 `contextmenu` 阻止，以及 `VoiceButton.module.css` 的 iOS 触屏长按防护声明（`touch-action: none`、`-webkit-user-select: none`、`-webkit-touch-callout: none`）。
   - `LiveVoiceButton.test.tsx`：`portalVariant="collapsed"` 未通话触发（点击回调内同步调 `browserHost.connect()`）、异常断开圆点、通话中状态按钮 + 快捷静音切换（收起槽内绝不出现挂断按钮）、弹窗关闭期间 `inputDropping` 更新，以及 `prepareOpenFromGesture()` 同步预连接。
   - `AddMenu.test.tsx` 与 `ChatEditor.test.tsx`：抽屉关闭前同步调用 `onPrepareLiveVoice`、`onCollapsedVoiceStateChange`、收起态听写结束无聚焦插入 + `onVoiceTranscriptInserted` 自动展开，以及点击直发走 `flush()` 保持收起提交。
   - `AppPresentation.test.tsx` 与 `App.css.test.ts`：语音与 Live 均不可用时单槽像素等价、可用时多槽胶囊与回到底部 / `/btw` 堆叠类联动、Portal 优先级（`liveVoiceSlot` > `liveVoicePageSlot` > `collapsedLiveSlot`），以及既有 `#19425` 运行环/无停止按钮 CSS 契约。
2. **移动端浏览器 E2E（`web-shell.composer.mobile.spec.ts`，双引擎 `mobile-chromium` + `mobile-webkit`）：**
   - 开启语音与 Live 后，在 390px、320px、240px 视口验证收起态胶囊无水平溢出、按钮热区 `>= 44px`、与 `scrollToBottomButton`、`TodoPanel`、`/btw` 及最末消息零重叠。
   - 收起态语音听写：原地变形为紧凑录音胶囊，点直发可在收起态直接提交；常规停止则写入草稿并自动展开且不聚焦文本框。
   - 收起态 Live 语音：通话中状态光点与快捷静音可见可控，点击状态打开弹窗；未通话点击同步触发浏览器端 Host 连接。
   - 同时产出 Chromium 与 WebKit 截图证据。
3. **构建与静态门禁：** `node scripts/ts-file-size-ratchet.mjs`、`npm run build`、`npm run typecheck`、`npm run lint` 以及目标 vitest 和 Playwright 套件全部通过。

## 未决问题

无。
