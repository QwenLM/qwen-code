# Web Shell 输入框上下文压缩可见性

[English](2026-12-14-web-shell-composer-compress-visibility.md) | [简体中文](2026-12-14-web-shell-composer-compress-visibility.zh-CN.md)

状态：已在切片 2 中实现。

## 问题

Web Shell 输入框的手动上下文压缩是一次同步 LLM 调用，但输入框之前几乎没有就地反馈：压缩进行时上下文圆环保持静态、鼠标移出圆环后浮层结果可能随即消失、没有前后对比数值、失败后没有就地重试入口，移动端极简输入框中用户也看不到高水位或进行中的压缩态。同时，由于系统本身支持自动压缩（auto-compact），无论桌面端还是移动端，都不应在输入框上方常驻高水位引导横幅去打扰用户或白占纵向空间。

## 当前状态

本切片之前：

- 上下文圆环是 `ChatEditor.tsx` 内的内联 SVG，只消费百分比和严重级别，不读取 `contextUsageControls.compressing` 或 `contextUsageControls.result`。
- 压缩反馈只存在于悬停/触屏浮层和右侧上下文面板，输入框区域没有轻量结果摘要。
- 输入框上方状态栈只渲染排队消息和当前目标，宿主也只按这两个条件挂载。

## 目标

- 将上下文圆环按钮抽离为可复用组件，透传 ref 与展开属性到底层原生按钮，保留全部既有钩子和无障碍契约，并缩减 `ChatEditor.tsx`。
- 在圆环上显示清晰的运行态（`aria-busy`、`data-compressing`、遵守减少动态效果的旋转加载弧，以及宽容器下紧凑的本地化「压缩中…」文案），并在压缩成功后显示约 1.5 秒的完成高亮。
- 桌面端与移动端平时在输入框上方均**零高水位引导横幅**（常规压缩由自动压缩处理，手动压缩保持通过圆环浮层或 `/compress` 按需触发）；移动端极简输入框仅在上下文达到 80% 及以上或正在压缩时在输入框右侧内联露出 44px 圆环，降回 80% 以下后自动收起。
- 压缩进行中在桌面端与窄屏端统一复用输入框上方既有的单行 `StreamingStatus`，呈现进度、单计时与作用域限定的取消按钮，避免叠出第二行横条或双计时。
- 压缩结算结果（`completed` / `compressed`、`noop`、`failed`、`cancelled`、`interrupted`、`refreshFailed`）以无外框紧凑单行展示前后对比、释放 token 数、完成/无需压缩自动收起与重试/查看/关闭操作，不依赖切片 1。

## 非目标

- 不重构浮层、不修改浮层去重，也不改变桌面端点击圆环打开右侧面板的行为（切片 1/3）。
- 不在输入框上方新增主动高水位引导横幅。
- 不支持手动压缩时一次性选择模型。
- 不修改斜杠命令解析或 Managed 后端契约。

## 设计

### 上下文圆环按钮

新组件 `ContextUsageRingButton` 负责渲染按钮和 SVG 圆环。它仍是浮层锚点的直接子元素，通过 `React.forwardRef` 将锚点 ref 透传到原生 `<button>`，并展开锚点的事件与 ARIA 属性。按钮保留 `data-hide-during-mobile-voice`、`data-web-shell-context-usage`、禁用规则以及原有点击行为契约。

新增可选属性 `compressing` 与 `resultKind`。压缩进行时，按钮设置 `aria-busy="true"` 和 `data-compressing="true"`，圆环切换为旋转的局部弧线，无障碍标签切换为压缩进行中文案，宽容器下将百分比文字替换为紧凑的本地化「压缩中…」。当 `compressing` 从 true 变为 false 且结果为 `completed` 或 `compressed` 时，按钮设置 `data-just-compressed="true"` 持续 1.5 秒，配合平滑的 `stroke-dashoffset` 过渡和成功色高亮。旋转动画和过渡在 `prefers-reduced-motion: reduce` 下禁用。

圆环专属样式迁移到独立 CSS 模块；移动端内边距重置通过 `:global([data-web-shell-mobile-composer])` 限定，使迁移后的样式仍与移动端输入框外壳一致。在移动端极简输入框（`isSimple`）中，`ChatEditor` 仅在非语音态且用量 ≥ 80% 或正在压缩时，于 `toolbarRight` 内联露出该圆环，降回 80% 以下后自动收起回收宽度。

### 复用单行 `StreamingStatus` 显示压缩进度

当 `controls.compressing` 为真时，桌面端与窄视口统一由 `StreamingStatus` 呈现进行态（`data-compression-status="compressing"`），同时兼容在 daemon 回合之外运行的 backend/managed 路径（`streamingState === 'idle'`）。该单行展示旋转指示器、本地化「正在压缩上下文…」（窄视口 `<= 520px` 用短文案「压缩中…」）、既有单计时器，以及接在 `controls.cancelCompress()` 上的取消按钮（`controls.canCancel === false` 时隐藏），非触屏点击后通过 `onReturnFocus()` 交还焦点。压缩进行中 `ComposerCompressionStrip` 返回 `null`，避免出现第二行横条或重复计时。

### 无外框紧凑结果单行

`ComposerCompressionStrip` 仅在压缩已结算且未关闭时渲染（`data-state="result"`、`data-compact="true"`），空闲或高水位均返回 `null`：

- `completed` / `compressed`：在压缩开始时通过 ref 记录压缩前的 `tokenCount` 与 `contextWindow`，按同会话校验选取压缩后读数，展示前后百分比与释放 token 数（宽屏如 `上下文已压缩：84.2% → 21.5%（释放 62.7k tokens）`，窄视口 `<= 520px` 用短文案 `已压缩 84.2% → 21.5%（-62.7k）`），无压缩前读数时回退到本地化完成文案。约 5 秒后自动收起，支持立即关闭。
- `noop`：本地化提示，4 秒后自动收起，支持手动关闭。
- `failed` / `cancelled` / `interrupted` / `refreshFailed`：常驻直到用户关闭或重新发起压缩。`failed` 提供就地「重试」按钮（`controls.canCompress` 为真时可用）；`refreshFailed` 在提供 `onOpenContextUsage` 时提供「查看详情」（窄视口用「查看」）。全部结果态均配有关闭按钮，并通过 `::after` 扩展触控热区。

当 `ComposerCompressionStrip` 是 `ComposerStatusStack` 的唯一子元素（无排队消息、无活跃目标）时，状态栈自动去掉外框、顶部圆角与背景，使结果以无外框轻量单行紧贴输入框上方展示。

### 作用域取消、手动 `/compress` 与宿主接线

`useContextUsageControls` 同时负责两条路径的取消：能力路径通过 `AbortController` 中止进行中的 `compressContext` 请求，daemon prompt 路径调用作用域限定在当前压缩 prompt 上的 `actions.cancel()`，不触发宿主整轮取消副作用。触发取消后或进入压缩后用量刷新前即清空取消句柄（`canCancel: false`）。

手动输入 `/compress` 在后端提供 `compressContext` 或 `controls.canCompress` 为真时路由到同一压缩控制逻辑，将尾随文本通过 `compress({ instructions })` 透传为保留说明，并在附带图片、文件或输入注解时以本地化错误拒绝并保留草稿；其余情况保持原有回退转发或回合中排队行为。

### 本地化

独立消息模块为英文、简体中文、繁体中文、俄文和阿拉伯文提供 `composerCompression.*` 键（含窄视口紧凑文案）。该模块接入全部语言目录，并配置只读 transcript 构建的 stub 别名，使只读 transcript 包不携带交互式输入框文案。

## 约束与风险

- 不修改 `ContextUsagePopover.tsx`、`ContextCompressionFeedback.tsx`、`ContextUsagePanel.tsx` 或 `localCommands.ts`。
- `ChatEditor.tsx` 比之前更小；`App.tsx` 与 `ChatPane.tsx` 保持在 +30 行硬红线内，并远低于文件体积门禁。
- 全部新增 CSS 排版均使用 `--web-shell-text-*` 字号缩放 token（零新增原始 px `font-size`）。
- 压缩前读数与关闭状态绑定 `sessionId`，切换会话时自动清除。

## 验证计划

- 单元测试覆盖 `ContextUsageRingButton`（ref 透传、压缩中钩子、1.5 秒完成高亮、减少动态效果、CSS token）、`ComposerCompressionStrip`（空闲/高水位/压缩中不渲染、含释放与零差值的前后对比、窄视口短文案、跨会话守卫、自动收起与关闭、失败重试与刷新失败、五语种一致性与繁体字形、transcript stub、无外框 CSS 规则）、`StreamingStatus` 压缩复用（宽/窄文案、空闲 backend 路径、作用域取消与 `canCancel: false`）、`ChatEditor` 极简模式圆环内联门控，以及宿主 `/compress` 路由、保留说明、附件拒绝与作用域取消。
- 完整执行 `npm run build`、`npm run typecheck`、Prettier、测试文件体积门禁、raw-px 字号棘轮、Playwright 桌面与移动端压缩 E2E 套件，以及本地真实 `qwen serve` + Chromium 环境验证脚本。

## 验收标准

- 桌面端与移动端平时在输入框上方均无高水位引导横幅；移动端极简输入框仅在 ≥ 80% 或压缩中内联露出 44px 圆环，降回 80% 以下自动收起。
- 压缩进行中，圆环呈现运行态，桌面端与移动端统一由 `StreamingStatus` 单行展示压缩进度、耗时与作用域取消，无第二行横条。
- 压缩完成后以无外框紧凑单行展示前后对比（宽屏完整文案，窄屏 `<= 520px` 不截断短文案），约 5 秒自动收起且可立即关闭；无需压缩约 4 秒自动收起；失败常驻直到关闭且可重试。
- 五语种完整并从只读 transcript 构建中 stub 排除，全部既有圆环/浮层测试、样式棘轮与体积门禁通过。
