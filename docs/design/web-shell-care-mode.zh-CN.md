# Web Shell 关怀模式（纯属性驱动的一键适老预设）

[English](web-shell-care-mode.md) | [简体中文](web-shell-care-mode.zh-CN.md)

状态：提案与实现中（2026-12-14）

## 问题陈述

Web Shell 默认面向高信息密度的开发者工作流：正文为 `14px`、辅助文字对比度偏低（白底 `#a3a3a5`，对比度仅约 2.5:1）、边线极细（`1px` `#e3e4e6`）、图标按钮紧凑（`24px–32px`）、思考标题带流光渐变动画，且消息操作栏（复制、时间、思考展开/收起/翻译）在桌面端默认隐藏，需要鼠标悬停（`:hover`）才会出现。

对于老年用户或希望轻松阅读的用户而言，逐一调整字号、对比度、按钮尺寸等零散设置存在明显学习门槛。他们需要一个**一键可逆的总开关（「关怀模式 / Care Mode」）**——由家人协助或本人轻点一次即可同时改善字号可读性、WCAG AAA 导向的高对比度与清晰轮廓、大尺寸防误触热区（`>= 44×44px`）、操作按钮常显以及醒目的语音输入入口。

## 现状

- Web Shell 在独立站与嵌入式库构建（`vite.lib.config.ts` 通过原生 `@scope` 包裹规则）中均将样式严格隔离在 `[data-web-shell-root][data-web-shell-shadcn]` 与 `[data-web-shell-portal-root][data-web-shell-shadcn]` 之内。
- 浅/深色主题通过在 root 与 portal-root 上切换 `.dark` 类生效；`App.tsx`、`ManagedAgentWebShell.tsx` 与 `ShadowDomBoundary.tsx` 负责把 CSS 自定义属性及根属性同步到各类 portal 容器与 ShadowRoot 挂载点。
- 浏览器本地界面偏好（`builtin:chat-width`、`builtin:browser-notifications`、`builtin:arrow-key-history`）挂载于 `SettingsMessage.tsx` 的 `UI` 分组，并通过 `settings-search.ts` 纳入搜索索引。
- 仅用于交互界面的文案采用模块化消息文件配合 `.transcript-stub.ts` 桩文件，并在 `vite.lib.config.ts` 中登记 alias，以保证 `packages/web-templates` 的离线 HTML 导出不超过运行时 JS 字节门禁。

## 目标

1. **一键可逆预设与可靠持久化**：使用 `localStorage` key `qwen-code-web-shell-care-mode` 持久化（默认关闭），通过 `storage` 事件支持跨标签页同步、通过自定义事件支持同窗口多组件同步，并在存储不可用或抛出异常时安全降级为关闭态。
2. **双根属性同步**：开启时将 `data-web-shell-care-mode="true"` 同时同步到 `[data-web-shell-root]` 与全部 `[data-web-shell-portal-root]`（覆盖独立站、嵌入式宿主、插件 ShadowRoot 挂载点与宿主导航插槽），关闭时彻底清除该属性，绝不污染宿主全局样式。
3. **纯作用域视觉增强（`care-mode.css`）**：不侵入既有百余个 CSS Module，提供五项核心适老能力：
   - **WCAG AAA 导向的高对比度与清晰轮廓**：显著提升浅/深双主题下文字、次要说明、边框、输入框边界与按钮轮廓对比度；提供 `>= 2.5px`（实设 `3px`）粗 `focus-visible` 焦点环；禁用低透明度弱化与思考标题流光渐变动画，还原清晰实色文字。
   - **适老可读字号兜底并与切片 1 平滑协同**：通过派生变量 `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)`，单独启用本 PR 时立即将消息正文提升至约 `18px`（行高 `1.8`）并联动标题层级、输入框、侧栏标题与弹窗文案；切片 1 合入后若用户显式选择了更大的 `--web-shell-font-scale`，则尊重更大字号且绝不双重放大。
   - **消除悬停才显示的隐藏操作**：在关怀模式下强制让消息操作栏（复制、时间）及思考块展开/收起/翻译控件常显（`opacity: 1; pointer-events: auto`），避免桌面端老人找不到按钮。
   - **大点击热区（`>= 44×44px`）与防误触间距**：确保核心交互控件（发送/停止、语音/Live 入口、输入工具栏、侧栏会话行与导航按钮、审批确认/拒绝、弹窗与设置页操作控件）满足 `min-height: 44px` 并拉大按钮间距，同时杜绝横向溢出。
   - **视觉减噪与语音入口突出**：强化语音输入/Live 按钮轮廓与底色辨识度；收敛分散注意力的装饰性闪烁/流光动画，同时完整保留发送中、待审批、错误提示及上下文告警等关键信息。
4. **易发现的入口与完整多语种支持**：
   - 设置页 `UI` 分组顶部提供清晰的「关怀模式」开关卡片（`CareModeSettingsRow`），直观列出大字号、高对比、大按钮、常显操作四项收益。
   - 提供轻量化一键开关入口（`CareModeQuickToggle`）：在设置页筛选工具栏常驻（服从 `builtin:care-mode` 可见性配置），开启后在聊天顶栏显示清晰的「关怀模式已开启」状态标识按钮以便随时关闭。
   - 通过 `care-mode-messages.ts` 与 `care-mode-messages.transcript-stub.ts` 完整覆盖 EN / ZH（`zh-CN`）/ ZH_TW（`zh-TW`）/ RU / AR 五套翻译目录。

## 范围边界

- **纳入范围**：
  - 新增独立自包含模块 `packages/web-shell/client/care-mode/`（`care-mode.ts`、`useCareMode.ts`、`care-mode.css`、`CareModeSettingsRow.tsx`、`CareModeQuickToggle.tsx`、`care-mode-messages.ts`、`care-mode-messages.transcript-stub.ts`、`index.ts` 与同目录单测）。
  - 最小化入口接线：`settings.ts`（`builtin:care-mode`）、`settings-search.ts`、`SettingsMessage.tsx`（净增 `<= 15` 行）、`App.tsx`（净增 `<= 15` 行）、`ManagedAgentWebShell.tsx`、`ShadowDomBoundary.tsx`、`vite.lib.config.ts` 以及五个 `i18n*.ts(x)` 目录入口。
- **明确排除（与切片 1 / 2 保持正交）**：
  - 不修改 `App.module.css`、`globals.css`、`Markdown.module.css`、`UserMessage.module.css`、`AssistantMessage.module.css`、`ChatEditor.tsx`、`ChatEditor.module.css`、`WebShellSidebar.module.css`、`WorkspaceSection.module.css`、`ToolChrome.module.css`、`DiffView.module.css`、`DialogPrimitives.module.css`、`EnhancedMarkdownTable.module.css`、`terminal-surface.ts`、`WebShellTranscript.tsx`（仓内没有调用方传入关怀模式属性，保持 transcript 入口不动也可守住文档导出 JS 体积预算）、`VoiceButton.module.css`（拥有 `.iconBtn`）或 `LiveVoiceButton.module.css`（拥有 `.trigger`）。
  - 不改动服务端/Daemon 设置持久化与协议（关怀模式为浏览器本地偏好，离线或配置加载前即可即时生效）。

## 提案方案

### 1. 持久化与状态同步（`care-mode.ts`、`useCareMode.ts`）

- `readCareMode(storage?)` 仅在读取 `qwen-code-web-shell-care-mode` 为 `'true'` 或 `'1'` 时返回 `true`，捕获 `SecurityError` 等存储异常并安全回退为 `false`。
- `writeCareMode(enabled, storage?)` 开启时写入 `'true'`，关闭时调用 `removeItem` 清理键值，并在 `window` 上派发 `CustomEvent('qwen-web-shell-care-mode-change')`，使同页挂载的 `App`、`SettingsMessage`、`CareModeQuickToggle`、`ManagedAgentWebShell` 即时联动。
- `subscribeCareMode(listener)` 同时监听同窗自定义事件与跨标签页 `storage` 事件（兼容针对该 key 的变更以及 `localStorage.clear()` 触发的 `event.key === null`）。
- `applyCareModeAttribute(elements, enabled)` 在开启时设置 `data-web-shell-care-mode="true"`，关闭时移除该属性。
- `useCareMode({ override })` 返回 `{ enabled, setEnabled, toggle }`；传入布尔 `override` 时服从外部宿主控制，未传时自动使用浏览器本地持久化状态。

### 2. 作用域 CSS 架构（`care-mode.css`）

全部样式规则均锚定在以下作用域前缀下：

```css
:is(
  [data-web-shell-root]:where([data-web-shell-shadcn]),
  [data-web-shell-portal-root]:where([data-web-shell-shadcn])
)[data-web-shell-care-mode='true']
```

- 在 **独立站构建**（`vite.config.ts`）中，该选择器直接命中带有 `data-web-shell-care-mode="true"` 的 Web Shell 根节点与 portal 根节点，特异性 `(0, 2, 0)` 高于 `.themeLight` / `.themeDark` 的 `(0, 1, 0)`，无需在自定义属性上使用 `!important`。
- 在 **嵌入式库构建**（`vite.lib.config.ts`）中，`scopeComponentCss` 的 `COMPONENT_ROOT_SCOPE_RE` 会将该前缀精准转换为 `@scope ([data-web-shell-root][data-web-shell-shadcn], [data-web-shell-portal-root][data-web-shell-shadcn])` 内的 `:scope[data-web-shell-care-mode='true']`，零泄漏给宿主页面且完整兼容 ShadowRoot portal。关怀模式 token 块还会把取值直接声明在 `[data-web-shell-dialog]` / `[role='dialog']` / `[role='alertdialog']` 上，避免被 DialogShell 自带的主题 token 块遮蔽；弹窗规则不再设置无层级的 `max-width`，宽度上限完全交由 DialogShell（`sm:max-w-[420px]` 等）控制。
- 字号缩放通过 `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)` 派生，避免 CSS 自定义属性循环引用，并与切片 1 无缝叠加而不重复放大。

### 3. 设置入口与可搜索性

- `settings.ts` 在模块私有的 `BUILTIN_IDS` 中登记 `'builtin:care-mode'`，再通过 `WEB_SHELL_SETTING_ITEM_IDS` 公开。
- `settings-search.ts` 在 `UI` 分组中为关怀模式建立搜索索引，包含本地化标题、说明、键值（`ui.careMode`、`builtin:care-mode`）以及中英文高频关键词（`care mode`、`关怀模式`、`老年`、`大字`、`高对比`、`accessibility`、`senior`、`elderly`、`high contrast`）。
- `CareModeSettingsRow`（使用 `React.forwardRef`）位于设置页 `UI` 分组第一项，展示清晰状态徽章、四项功能要点标签、说明文案与共享 `Switch` 开关。
- `CareModeQuickToggle`（使用 `React.forwardRef`）在设置页顶部工具条常驻（受 `presentation` 可见性控制），同时以 `showWhenOff={false}` 挂载在 `App.tsx` 默认聊天顶栏，开启后展示高辨识状态标识按钮，一键即可关闭。

### 4. React 18/19 与离线导出兼容

- `CareModeSettingsRow` 与 `CareModeQuickToggle` 均使用 `React.forwardRef`，兼容 React 18 与 React 19 宿主 ref 传递。
- `vite.lib.config.ts` 的 transcript 构建将 `care-mode-messages.ts` 替换为空桩 `care-mode-messages.transcript-stub.ts`，确保 `@qwen-code/web-templates` 离线 HTML 导出不增加交互文案 JS 体积。
- `WebShellTranscript` 有意保持不动：仓内没有调用方会传入关怀模式属性，新增该属性只会把死代码与额外字节带进每份离线 HTML 导出。其 transcript 入口不导入 `care-mode.css`（仅交互式外壳与托管宿主导入），因此离线 HTML 导出既不携带未使用的关怀模式 CSS，也不携带关怀模式代码。

## 设计决策与理由

1. **属性驱动的单一作用域样式表，而非改动百余个 CSS Module**：直接修改各组件 CSS Module 会与并行推进的切片 1、切片 2 产生大量合并冲突，并使适老规则分散难维护。将规则收敛在 `[data-web-shell-care-mode='true']` 单文件下，关闭时零开销，开启时整体生效且完全可逆。
2. **使用 `max()` 派生 `--web-shell-care-font-scale`**：直接重写 `--web-shell-font-scale` 会触发 CSS 自定义属性循环失效；使用独立派生变量 `max(var(--web-shell-font-scale, 1), 1.2857)` 既确保单独启用本 PR 时正文即达约 `18px`，又在切片 1 选择更大倍率时无缝尊重而不双重放大。
3. **聊天顶栏快捷标识默认关闭时隐藏（`showWhenOff={false}`）**：避免在默认开发者模式下挤压顶栏宽度或影响既有测试，同时确保一旦开启关怀模式，用户随时能在对话顶部一眼确认当前状态并一键退出。
4. **以稳定属性钩子取代哈希后的 CSS Module 类名**：消息操作栏、时间戳、思考箭头/翻译与子代理展开开关均带专用 `data-web-shell-*` 属性，关怀模式不再依赖 Vite 生成的类名，且不改动任何 CSS Module。仅保留由 `VoiceButton.module.css`（`.iconBtn`）与 `LiveVoiceButton.module.css`（`.trigger`）拥有的两个子串钩子；任一类名改名都必须同步更新 `care-mode.css` 与构建产物门禁。该门禁用 PostCSS / selector-parser 解析样式表，校验每个选择器分支的首个复合选择器内都以正向属性节点形式带属性门，并通过 TypeScript AST 扫描逐个核对每个 `data-*` 钩子确实出现在非测试生产组件的 JSX 属性位置（注释与字符串字面量不算数）。

## 约束与风险

- **文件体积门禁**：`scripts/ts-file-size-ratchet.mjs` 执行 `HARD_LIMIT_LINES = 5000` 与 `HARD_MAX_NET_GROWTH = 30`（无静态清单）。本改动为 `App.tsx` 净增 +15 行、为 `SettingsMessage.tsx` 净增 +14 行，仍处于 30 行增长上限内。
- **CSS Module 类名约定**：仅剩的两个输入框子串钩子仍依赖 Vite 局部类名格式；由构建产物测试在 `dist/` 中钉住这两个名字，并配合真实 Chromium 计算样式断言防漂移。轮次展开/收起行是 `div[role=button]` 而非 `<button>`，因此单独有一条热区规则。
- **大字号下的窄容器溢出风险**：放大字体与 `>= 44px` 热区可能在窄侧栏或移动端触发横向滚动条；通过 `max-width: 100%; min-width: 0; overflow-wrap: break-word` 约束并在真实 Chromium 中断言 `scrollWidth <= clientWidth`。

## 验证计划

1. **单元测试（Vitest / jsdom）**：
   - `care-mode.test.tsx`：覆盖持久化读写、默认关闭、存储异常安全降级、关闭清理 key、同标签自定义事件、跨标签 `storage` 事件（含 `clear()`）、`applyCareModeAttribute` 同步与清除，以及经生产 `applyTo` 路径的多消费者施加/清除。
   - `care-mode-messages.test.ts`：校验 EN / ZH / ZH_TW / RU / AR 五语种键集合完全一致、值非空、`zh-TW` 不含简体专用字，以及 transcript-stub 导出集合完整匹配。
   - `CareModeComponents.test.tsx`：校验 `CareModeSettingsRow` 与 `CareModeQuickToggle` 渲染、可访问名称与状态语义、受控/非受控组合、`forwardRef`、`showWhenOff`、非英语（`zh-CN`）本地化文案、以及 `ShadowDomBoundary` 插件挂载点在重建后的属性同步（包含显式 `careMode={false}` 覆盖且不改写存储的用例）；transcript 产物不含关怀模式 CSS（`--web-shell-care-font-scale` 缺失）。
   - `care-mode-settings.test.tsx` 与 `settings.test.ts`：校验 `builtin:care-mode` 导出、`UI` 分组展示、`includeItems`/`excludeItems` 过滤以及中英文搜索（「关怀模式」「老年」「Care mode」「accessibility」）。
   - `care-mode-managed-sync.test.tsx`、`care-mode-build-artifact.test.ts` 与 `build-artifact.test.ts`：校验 `ManagedAgentWebShell` 双根与宿主插槽 portal 同步，以及 `dist/` 中 `@scope` 规则重写与 transcript 空桩。
2. **真实浏览器渲染见证（Playwright / Headless Chromium，独立未占用端口）**：
   - 实测核心交互控件渲染盒高度 `getBoundingClientRect().height >= 43.5`（发送、语音、侧栏行、设置开关、审批按钮）。
   - 实测非 hover 状态下消息操作栏与思考块展开/收起按钮计算样式 `opacity === '1'` 且可点击。
   - 实测正文与输入框计算字号（`>= 18px`）与行高提升，以及叠加 `--web-shell-font-scale: 1.5` 时正文计算字号为 `21px`（无双重放大）。
   - 实测对话页与设置页均无水平溢出（`scrollWidth <= clientWidth`）。
   - 以真实 Tab 按键实测键盘 `:focus-visible` 焦点环宽度（`>= 2.5px`）。
   - 在浅色与深色双主题下实测正文与操作栏时间戳的 WCAG 文字对比度（`>= 7:1`，AAA）。
   - 覆盖深色主题与 RTL 阿拉伯语（`dir=rtl`），在设置页可用开关上实测选中/未选中圆点的移动方向与轨道内位置。
   - 展开折叠的轮次行（`div[role=button]`），实测其自身 `>= 43.5px` 热区与展开后思考箭头的可见性。
   - 实测 DialogShell `size="sm"` 宽度仍受上限约束（`<= 440px`），弹窗自身主题块上携带关怀模式边框与 token 值（描述文字颜色 `rgb(43, 49, 61)` 且对比度 `>= 7:1`），全部弹窗操作按钮均提升至 `>= 43.5px` 方形盒。
   - 实测时间戳 `opacity === '1'` 后才计算对比度（合成透明度并通过 canvas 解析现代颜色空间）；上下文用量 `error`/`warning` 保持 opacity 1、`normal` 才弱化；输入框辉光节点被隐藏、`FieldLabel` 字号提升、带 `voice_transcribe` 能力时语音控件无条件渲染、图标尺寸按钮、紧凑输入框控件与导航栏控件达到 `>= 43.5px`，且状态色（已激活操作栏标记、危险模式、禁用语音透明度）不被关怀模式覆盖。
   - 关怀模式 spec 中每个用例均打 `@smoke` 标签，使 CI 的 web-shell E2E 任务（`--grep @smoke`）在后续每次改动时复跑这份证据。
   - 截取浅色模式下普通模式 vs 关怀模式的真实前后对比图（对话页 + 常显操作栏 + 设置页关怀模式入口）。
3. **仓库门禁**：`npm run build`、`npm run typecheck`、`scripts/tests/ts-file-size-ratchet.test.js`、`npm run lint` 及 `@qwen-code/web-templates` 文档导出体积门禁测试。

## 验收标准

- 在设置页开启关怀模式后，`[data-web-shell-root]` 与 `[data-web-shell-portal-root]` 立即同步 `data-web-shell-care-mode="true"`，并持久化到 `localStorage` 与跨标签同步；关闭后属性与存储键均被彻底清理。
- 真实 Chromium 实测开启关怀模式后：消息正文计算字号约 `18px`（行高 `1.8`）、非 hover 消息操作栏 `opacity === '1'`、核心交互控件渲染高度 `>= 43.5px`、叠加 `--web-shell-font-scale: 1.5` 时平滑协同不双重放大、无水平溢出。
- 五个语种目录完整无遗漏且通过精确键集门禁，transcript 离线导出包零新增交互文案体积。
- 零修改任何正交禁改文件，`App.tsx` 与 `SettingsMessage.tsx` 各自净增 `<= 15` 行。
- 全部单测、构建产物门禁、棘轮测试、lint、typecheck 与真实浏览器 Playwright 验证均通过。
