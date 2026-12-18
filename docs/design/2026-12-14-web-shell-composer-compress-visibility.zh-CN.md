# Web Shell 输入框手动压缩可见性（切片 2）

[English](2026-12-14-web-shell-composer-compress-visibility.md) | [简体中文](2026-12-14-web-shell-composer-compress-visibility.zh-CN.md)

状态：已在切片 2 中实现。

## 问题

Web Shell 输入框的手动上下文压缩是一次同步 LLM 调用，但输入框几乎没有就地反馈。压缩进行时上下文圆环保持静态、鼠标移出圆环后浮层结果可能随即消失、没有前后对比数值或耗时、失败后没有就地重试入口，高上下文占用也缺乏温和引导。移动端尤其是极简输入框布局下，用户完全看不到压缩状态。

## 当前状态

本切片之前：

- 上下文圆环是 `ChatEditor.tsx` 内的内联 SVG，只消费百分比和严重级别，不读取 `contextUsageControls.compressing` 或 `contextUsageControls.result`。
- 压缩反馈只存在于悬停/触屏浮层和右侧上下文面板，输入框上方没有常驻条。
- 输入框上方状态栈只渲染排队消息和当前目标，宿主也只按这两个条件挂载。
- 输入框没有针对高上下文占用的主动引导。

## 目标

- 将上下文圆环按钮抽离为可复用组件，透传 ref 与展开属性到底层原生按钮，保留全部既有钩子和无障碍契约，并缩减 `ChatEditor.tsx`。
- 在圆环上显示清晰的运行态（`aria-busy`、`data-compressing`、遵守减少动态效果的旋转加载弧，以及宽容器下紧凑的本地化「压缩中…」文案），并在压缩成功后显示约 1.5 秒的完成高亮。
- 在输入框上方新增紧凑单行压缩条，由状态栈承载，从而在桌面端、触屏端及移动端极简输入框都可见。
- 压缩条按优先级呈现三种互斥状态：运行中带耗时和可选取消/查看操作；完成/无需压缩的瞬态反馈或失败/取消/中断/刷新失败的常驻反馈并带对应操作；以及 80% 以上的高水位主动引导和按会话隔离的忽略记忆。
- 压缩条不依赖切片 1 的压缩 hook 改动，而是在本地记住压缩前读数并消费现有 `ContextCompressionControls` 契约。

## 非目标

- 不重构浮层、不修改浮层去重，也不改变桌面端点击圆环打开右侧面板的行为（切片 1/3）。
- 不支持手动压缩时一次性选择模型。
- 不修改斜杠命令解析或 Managed 后端契约。

## 设计

### 上下文圆环按钮

新组件负责渲染按钮和 SVG 圆环。它仍是浮层锚点的直接子元素，通过 `React.forwardRef` 将锚点 ref 透传到原生 `<button>`，并展开锚点的事件与 ARIA 属性。按钮保留 `data-hide-during-mobile-voice`、`data-web-shell-context-usage`、禁用规则以及原有点击行为契约。

新增可选属性 `compressing` 与 `resultKind`。压缩进行时，按钮设置 `aria-busy="true"` 和 `data-compressing="true"`，圆环切换为旋转的局部弧线，无障碍标签切换为压缩进行中文案，宽容器下将百分比文字替换为紧凑的本地化「压缩中…」。当 `compressing` 从 true 变为 false 且结果为 `completed` 或 `compressed` 时，按钮设置 `data-just-compressed="true"` 持续 1.5 秒，配合平滑的 `stroke-dashoffset` 过渡和成功色高亮。旋转动画和过渡在 `prefers-reduced-motion: reduce` 下禁用。

圆环专属样式迁移到独立 CSS 模块；移动端内边距重置通过 `:global([data-web-shell-mobile-composer])` 限定，使迁移后的样式仍与移动端输入框外壳一致。

### 压缩条

新组件 `ComposerCompressionStrip` 按优先级渲染三种互斥状态之一：

1. **进行中**：旋转指示器、本地化「正在压缩上下文…」文案、耗时秒数（如 `6s`）；提供 `onCancelCompress` 时显示紧凑「取消」按钮，提供 `onOpenContextUsage` 时显示「查看」按钮。
2. **结果**：
   - `completed` / `compressed`：当压缩前读数和压缩后读数都存在时，按本地化模板显示 `上下文已压缩：84.2% → 21.5%（释放 62.7k tokens）`；否则显示本地化完成文案。约 5 秒后自动收起，也支持立即关闭。
   - `noop`：本地化「当前上下文无需压缩」文案，4 秒后自动收起，也可手动关闭。
   - `failed` / `cancelled` / `interrupted` / `refreshFailed`：常驻直到用户关闭或再次发起压缩。`failed` 附带就地「重试」按钮，仅在 `controls.canCompress` 为真时可用。`refreshFailed` 在提供 `onOpenContextUsage` 时附带「查看详情」按钮。所有结果状态都有关闭按钮。
3. **高水位**：仅在非压缩中、没有未关闭的结果条、`controls.canCompress` 为真、用量已知且百分比不低于 80% 时显示。展示当前百分比、「立即压缩」按钮和「忽略」控件。

压缩条在压缩开始时用 ref 记住压缩前的 `tokenCount` 与 `contextWindow`，因此完成前后对比不依赖切片 1。对于 `completed` 结果且携带有效 daemon 用量时，压缩后读数取自结果的 usage，并要求会话一致；否则在 props 读数已知时回退到当前 props 读数。释放的 token 数使用现有上下文 token 格式化器（小写 `k` / `M`，保留一位小数）。`cancelCompress()` 钩子同时负责两条路径的取消：能力路径中止进行中的 `compressContext` 请求，daemon prompt 路径则调用会话动作的 `cancel()`，作用于当前压缩 prompt，不触发宿主 turn 取消对排队 shell 命令或 prompt 取回的影响。手动输入 `/compress` 在后端提供 `compressContext` 能力或当前 controls 可压缩时路由到与压缩条、浮层相同的压缩 controls；否则保留既有回退，继续按普通 prompt 转发或回合中排队，从而让 `contextUsage: false` 配置和忙碌会话保持基线行为。压缩条仅在 `controls.canCancel` 不为 false 时显示取消按钮：钩子在压缩后用量刷新开始前清空取消句柄，因此刷新期间隐藏取消按钮而不是留下无效控件。手动输入 `/compress` 附带图片、文件或输入注解时会以本地化错误拒绝并返回 false 以保留草稿。当 daemon 声明内置 `compress` 命令时，`/compress` 后的尾随文本会通过与浮层相同的 `compress({ instructions })` 钩子路径作为保留说明透传。ChatPane 即使宿主未提供可选的 `onOpenContextUsage` 查看回调也会用现有 controls 挂载压缩条，而 ChatEditor 的 `contextUsageControls` 属性仍保持既有宿主门控。

### 高水位记忆

水位阈值为 80%、90%、100%。忽略引导会记录当前会话 ID 与当时所处的最高阈值。同一会话在同一阈值或更低时引导保持隐藏；当用量继续上涨跨越下一个更高阈值（例如从低于 90% 涨到至少 90%）时再次出现。会话 ID 变化时清除记忆。压缩结果为 `completed` 或 `compressed` 时同样清除记忆，使用量再次回升到 80% 以上时可以重新引导。

### 可见性 helper 与宿主接线

无依赖策略模块提供 `buildComposerCompressionStripProps(...)`、百分比/高水位辅助函数以及 80/90/100 阈值。宿主只在 controls 存在时挂载压缩条，由组件自行门控可见性：运行中或结果态优先，高水位还要求 `controls.canCompress` 为真、用量已知且百分比不低于 80%。

`ComposerStatusStack` 新增可选 `compression` 插槽，在排队提示条和目标提示条之后渲染压缩条。其共享子元素重置和分隔线规则纳入新条，`.root:empty` 在压缩条是唯一候选且当前返回 null 时隐藏状态栈。主 App 界面与分屏 ChatPane 用现有 `contextUsageControls`、token 计数、上下文窗口、会话 ID、可选打开上下文用量回调与焦点交还回调构建属性，并在 controls 存在时持续挂载状态栈，使按会话隔离的忽略/关闭记忆能在暂时禁止压缩的普通轮次后保留。取消回调直接取自 `controls.cancelCompress`，不再回退到宿主整轮取消。输入框属性中的原有 token/window/controls 表达式与圆环点击接线改为复用同一份归一化数值，使 App 与 ChatPane 保持在 +15 行切片预算内。

### 移动端与无障碍

在窄视口（`(max-width: 520px)`）下，输入框不再为上下文压缩单独占用一整行外框横条：

- 高水位不再渲染独立横条；改为仅在上下文达到 80% 及以上（或正在压缩中）时，于移动端极简输入框右侧内联露出 44px 圆形的 `ContextUsageRingButton`，点击走现有 `ContextUsagePopover` 发起压缩，降回 80% 以下后自动收起以回收输入宽度。
- 窄视口压缩进行时，`ComposerCompressionStrip` 返回 `null`，直接复用上方 `StreamingStatus` 单行展示 `压缩中… · <耗时> · 取消`（取消回调接 `onCancelCompress`），在 daemon 与 managed/backend 两条路径上都避免双行双计时重复。
- 压缩结果（完成、失败、取消、无需压缩等）以无外框紧凑单行（`data-compact="true"`）与短文案（例如 `已压缩 84.2% → 20.0%（-64.2k）`）展示，保证窄屏下前后百分比与释放量不被截断，并通过 `::after` 扩展紧凑按钮触控热区。

在宽视口（`> 520px`）下，压缩条挂载在输入框上方的 `ComposerStatusStack` 中，触控控件在 `@media (pointer: coarse)` 下使用 44px 最小宽高。状态条使用 `role="status"`，失败和刷新失败反馈使用 `role="alert"`。纯图标控件带有本地化无障碍标签与标题。耗时秒数对辅助技术隐藏，使 live region 只播报状态变化。会移除自身焦点控件的操作会把焦点交还输入框，但粗指针设备跳过交还，保留既有的软键盘保护。

### 本地化

独立消息模块为英文、简体中文、繁体中文、俄文和阿拉伯文提供 `composerCompression.*` 键。该模块接入全部语言目录，并配置只读 transcript 构建的 stub 别名，使只读 transcript 包不携带交互式输入框文案。

## 约束与风险

- 本切片不修改 `ContextUsagePopover.tsx`、`ContextCompressionFeedback.tsx`、`ContextUsagePanel.tsx` 或 `localCommands.ts`；压缩 hook 为可中止 `compressContext` 能力和通过会话取消动作的 daemon prompt 路径新增作用域限定的取消能力，使压缩能够及时离开运行态且不触发宿主整轮取消的副作用。
- `ChatEditor.tsx` 比之前更小；App 与 ChatPane 保持在 +15 行切片预算内，并远低于 5000 行文件增长门禁。
- 响应动效依赖 CSS 过渡；在减少动态效果模式下状态仍可见但无动画。
- 本地压缩前读数绑定会话 ID，切换会话时会连同瞬态结果与忽略状态一起清除。

## 验证计划

- 圆环按钮新增单测覆盖 ref/属性透传、禁用与未知标签、压缩钩子、`completed` 与 `compressed` 的 1.5 秒完成高亮、失败不高亮、521px 容器可见性规则与 ChatEditor 容器，以及减少动态效果/移动端样式契约。
- 压缩条新增单测覆盖进行态与 aria-hidden 耗时计数、可选取消/查看操作、含释放与零差值分支的完成前后对比、跨会话读数拒绝、会话切换捕获、自动收起与立即关闭、失败/取消/中断/刷新失败常驻反馈、重试启用条件、焦点交还回调、80/90/100% 精确阈值边界、阈值/会话忽略行为、压缩完成后的重置、五语种翻译与 zh-TW 字形一致性、transcript stub 接线，以及 AST 级粗指针 44px 与减少动态效果 CSS 规则。
- 宿主测试覆盖手动 `/compress` 经压缩 controls 路由、上下文用量禁用时的回退转发与 controls 不可压缩时的回合中排队、能力路径 `AbortSignal` 取消、prompt 路径 `actions.cancel()` 取消（含竞态后中止）及压缩条操作后的输入框焦点交还；状态栈测试覆盖插槽顺序与 CSS 选择器。
- 运行现有 `i18n.test.ts`、`build-artifact.test.ts`、相关 ChatEditor/ChatPane/ContextUsagePopover 测试、改动文件 ESLint、TypeScript 文件行数棘轮、web-shell/根类型检查与包构建；真实浏览器 Playwright 检查覆盖桌面、窄屏移动、手动 `/compress`、普通轮次后忽略持久性及焦点交还。

## 验收标准

- 压缩进行时，圆环和压缩条都显示运行态，压缩条显示耗时秒数，可选取消/查看操作可用。
- 压缩成功时，在两次读数都可用时显示前后对比，约 5 秒后自动收起且可立即关闭；无需压缩约 4 秒后自动收起；失败常驻直到关闭，并可在允许压缩时重试。
- 达到 80% 以上时，宽视口出现高水位引导（支持当前会话与阈值内忽略、跨入下一阈值或切换会话重显、压缩完成后重置）；窄视口（`<= 520px`）不占独立横条，改为极简输入框内联露出圆环、压缩中复用单行 `StreamingStatus`、结果以无外框紧凑短文案单行完整显示指标。
- 全部五语种均包含新文案，且只读 transcript 构建中通过 stub 排除。
- 既有圆环点击/浮层行为、移动端属性与测试保持完整，本地文件行数棘轮通过。
