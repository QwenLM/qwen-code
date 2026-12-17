# Web Shell 作用域隔离字号缩放核心基础设施（切片 1）

语言：[English](./web-shell-font-scale-core.md) | **简体中文**

- **状态**：草案（「Web Shell 老年友好与字号可读性改造」切片 1）
- **范围**：作用域隔离的排版缩放基础设施、用户可见字号设置与快捷入口，以及最高频阅读/输入/导航/终端面的缩放接入

## 1. 动机与问题陈述

当前 Web Shell 在 CSS Modules、CodeMirror 主题和 xterm 配置中大量硬编码了 `14px` 正文、`11px–13px` 辅助信息与侧栏文字，并且将 Markdown `h1`–`h6` 全部压平为 `14px`；与此同时，Tailwind v4 工具类（`text-xs` 到 `text-lg`）基于宿主页面 `<html>` 字号使用 `rem` 计算。

这给视力偏弱用户和老年用户带来了三个直接的可读性障碍：

1. **缺乏作用域内的字号缩放控制**：浏览器整页缩放会挤压对话有效宽度并破坏紧凑布局，而 CSS `zoom` 属于非标准特性，容易造成指针坐标和弹层定位异常。
2. **Tailwind `rem` 与 CSS Module `px` 缩放割裂**：即便在独立站场景下用户调大了浏览器/系统默认字号，Tailwind 工具类会跟随 `<html>` 变化，而 CSS Modules、CodeMirror 输入框和终端却停留在 `11px–14px`。
3. **标题层级扁平且固定高度裁切**：Markdown `h1`–`h6` 均为 `14px` 缺乏视觉层次；`11px–12px` 极小标签按线性放大时在大号档下仍然偏小；侧栏部分行使用固定 `height`，字号放大后文字会被垂直裁切。

## 2. 切片边界（与切片 2、切片 3 正交）

本设计仅覆盖 **切片 1（PR 1）**：

- **本切片范围内（切片 1）**：
  - 独立排版缩放模块（`packages/web-shell/client/typography/`）：状态管理、持久化、跨标签页同步与非线性托底语义字号变量计算。
  - 将缩放 CSS 变量与 `data-web-shell-font-scale` 属性同时同步到 `[data-web-shell-root]` 与 `[data-web-shell-portal-root]`，兼容独立站、嵌入式 React/ESM 宿主、ShadowRoot portal、`ManagedAgentWebShell` 与 `ManagedStandaloneApp`。
  - 设置页字号控制组件（`builtin:font-size`，带实时预览气泡）、设置页搜索支持，以及侧栏快捷切换控件（`FontSizeQuickSwitcher`）。
  - 最高频核心面接入：`globals.css` / `preflight.css` 作用域内 Tailwind `--text-*` 映射、Markdown（恢复 `h1`–`h6` 相对阶梯）、用户/助手消息、ChatEditor、Sidebar 与 WorkspaceSection，以及 `TerminalSurface`（动态更新 xterm `fontSize` 并触发 `fit()`）。
  - 模块化国际化目录与 transcript stub 登记，确保导出 HTML 文档体积不突破 `web-templates` 预算。
- **明确不在本切片范围内**：
  - `App.module.css` 中 `.themeDark` / `.themeLight` 色值与对比度调整，以及工具卡片、Diff、次级弹窗、表格与产物面板 CSS（归 **切片 2**）。
  - 一键关怀模式开关、高对比边框、全局 44px 触控热区与常显悬停操作按钮（归 **切片 3**）。

## 3. 不可妥协的工程约束

1. **绝不使用 CSS `zoom`**。
2. **绝不修改宿主 `<html>`（`document.documentElement`）的 `font-size`**，也不向 Web Shell 作用域外泄漏全局样式。
3. **嵌入式宿主安全隔离**：在嵌入式场景（`StandaloneContext === false`）下，`'system'` 档绝不读取或修改宿主 `<html>`，安全回退为 `1.0`。
4. **标准档（`1.0`）在 16px 宿主根字号下保持既有阅读体验**：浏览器默认 16px 时，正文、辅助文字与全部 Tailwind 工具类（`text-xs` = 12px、`text-sm` = 14px、`text-base` = 16px、`text-lg` = 18px、`text-xl` = 20px、`text-2xl` = 24px、`text-3xl` = 30px）保持改造前的像素尺寸，换算后的行盒与原行盒高度偏差不超过 `0.001px`。四处有意为之且可见的例外属于本特性目标，列于 §4.4。
5. **兼容 iOS 触屏输入框防缩放**：触屏 WebKit 规则改为 `font-size: max(16px, var(--web-shell-text-base, 14px))`，既在标准档维持 `16px` 下限防止 Safari 自动放大，又不将大号/特大/超大档输入框压回 `16px`。
6. **严控文件行数棘轮**：`ChatEditor.tsx` 净增 `0` 行、`App.tsx` 净增 `<= 20` 行、`WebShellSidebar.tsx` 净增 `<= 15` 行、`SettingsMessage.tsx` 净增 `<= 25` 行。
7. **React 18/19 与 Portal 规范**：接收或透传 ref 的封装统一使用 `React.forwardRef`；弹层继续通过 `useWebShellPortalRoot()` 挂载。

## 4. 缩放模型与非线性托底语义字号变量

### 4.1 5 档偏好与持久化

- 持久化键：`localStorage` key `qwen-code-web-shell-font-scale`（无效值或存储不可用/抛异常时安全回退至 `'standard'`）。
- 跨标签页与同页多实例同步：监听 `window` `storage` 事件（含 `localStorage.clear()` 时的 `event.key === null`），并维护模块内订阅器以同步同页多实例。
- 5 档偏好（`FontScalePreference`）：

| 偏好值               | 标称倍率          | 行为说明                                                                                                                                                                                                                                                                                                        |
| -------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'system'`           | 动态 `[1.0, 1.6]` | 仅独立站生效：读取 `parseFloat(getComputedStyle(document.documentElement).fontSize) / 16` 并安全 clamp 到 `[1, 1.6]`（无效时回退 `1`）；除 `resize`、`focus` 外，还通过隐藏 `1rem` 探针盒的 `ResizeObserver` 在根字号变化时立即重读，因此会话中途修改浏览器默认字号会即时生效。嵌入式场景始终安全回退为 `1.0`。 |
| `'standard'`（默认） | `1.0`             | 保持既有体验（正文 `14px`）。                                                                                                                                                                                                                                                                                   |
| `'large'`            | `1.15`            | 舒适大号（正文约 `16px`）。                                                                                                                                                                                                                                                                                     |
| `'xlarge'`           | `1.3`             | 清晰特大号（正文约 `18px`）。                                                                                                                                                                                                                                                                                   |
| `'xxlarge'`          | `1.5`             | 超大号（正文 `21px`）。                                                                                                                                                                                                                                                                                         |

### 4.2 非线性托底语义字号变量

对于有效倍率 $s \in [1.0, 1.6]$，令 $\Delta = s - 1$，通过非线性系数让极小辅助字加速托底至易读尺寸，同时温和克制大号标题避免过度膨胀：

| CSS 变量                    | 计算公式                   | `1.0`  | `1.15`   | `1.3`    | `1.5`    | `1.6`    |
| --------------------------- | -------------------------- | ------ | -------- | -------- | -------- | -------- |
| `--web-shell-font-scale`    | `s`                        | `1`    | `1.15`   | `1.3`    | `1.5`    | `1.6`    |
| `--web-shell-text-3xs`      | `10 * (1 + Δ * 1.24)`      | `10px` | `11.9px` | `13.7px` | `16.2px` | `17.4px` |
| `--web-shell-text-2xs`      | `11 * (1 + Δ * 1.18)`      | `11px` | `12.9px` | `14.9px` | `17.5px` | `18.8px` |
| `--web-shell-text-xs`       | `12 * (1 + Δ * 1.12)`      | `12px` | `14px`   | `16px`   | `18.7px` | `20.1px` |
| `--web-shell-text-sm`       | `13 * (1 + Δ * 1.05)`      | `13px` | `15px`   | `17.1px` | `19.8px` | `21.2px` |
| `--web-shell-text-base`     | `14 * s`                   | `14px` | `16.1px` | `18.2px` | `21px`   | `22.4px` |
| `--web-shell-text-md`       | `15 * (1 + Δ * 0.90)`      | `15px` | `17px`   | `19.1px` | `21.8px` | `23.1px` |
| `--web-shell-text-lg`       | `16 * (1 + Δ * 0.80)`      | `16px` | `17.9px` | `19.8px` | `22.4px` | `23.7px` |
| `--web-shell-text-code`     | `13 * (1 + Δ * 0.96)`      | `13px` | `14.9px` | `16.7px` | `19.2px` | `20.5px` |
| `--web-shell-leading-body`  | `min(1.8, 1.6 + Δ * 0.36)` | `1.6`  | `1.65`   | `1.71`   | `1.78`   | `1.8`    |
| `--web-shell-leading-scale` | `leading-body / 1.6`       | `1`    | `1.0313` | `1.0688` | `1.1125` | `1.125`  |

在 `[1.0, 1.6]` 全区间内严格保持单调层级：`3xs < 2xs < xs < sm < base < md < lg`。

`--web-shell-leading-body` 是正文绝对行高，供基线行高本就是 `1.6` 的面使用（Markdown 正文、输入框）。基线行高不同的面（用户气泡与思考过程 `1.5`、定时任务提示词与翻译面板 `1.55`）改用 `calc(<基线> * var(--web-shell-leading-scale, 1))`，在大号档按同一比例放宽，同时标准档行盒保持不变。

### 4.3 作用域内 Tailwind v4 变量映射（`globals.css`）

在 `:is([data-web-shell-root]:where([data-web-shell-shadcn]), [data-web-shell-portal-root]:where([data-web-shell-shadcn]))` 作用域内声明：

```css
--text-xs: var(--web-shell-text-xs, 12px);
--text-sm: var(--web-shell-text-base, 14px);
--text-base: var(--web-shell-text-lg, 16px);
--text-lg: calc(var(--web-shell-text-lg, 16px) * 1.125);
--text-xl: calc(var(--web-shell-text-lg, 16px) * 1.25);
--text-2xl: calc(var(--web-shell-text-lg, 16px) * 1.5);
--text-3xl: calc(var(--web-shell-text-lg, 16px) * 1.875);
```

在 `scale = 1.0` 时严格匹配 Tailwind 默认的 `0.75rem / 0.875rem / 1rem / 1.125rem / 1.25rem / 1.5rem / 1.875rem`（`12 / 14 / 16 / 18 / 20 / 24 / 30px`），并消除 Tailwind `rem` 与 CSS Module `px` 之间的缩放割裂。`build-artifact.test.ts` 钉住主题声明的每个字号 token 都在 Web Shell 作用域内被重新绑定。

### 4.4 标准档下有意为之的偏差

§3.4 的约束针对的是「不要悄悄重排版」。以下四处在标准档下有意且可见地改变，属于本切片的目标而非意外：

1. **恢复 Markdown 标题层级。** `h1`–`h6` 原本全部压平为 `14px`，现按正文的 `1.45 / 1.25 / 1.12 / 1.05em` 分级。这正是本 PR 要解决的可读性问题，因此标题有意不同于旧的压平基线。
2. **固定 `px` 行高改为无单位比值。** 固定 `20px` 行盒会在特大档裁切 `19.8px` 文字，因此行高必须改为按比例。每个比值由原始数对推导（`原行盒 / 字号`，向上保留五位小数），使标准档下每个换算后的行盒与原高度偏差不超过 `0.001px`，且避免 1/64px 布局单元取整把行盒切到原高度以下。原本已是无单位的行高一律不动。
3. **两处一次性尺寸并入字号阶梯。** 归档卡片标题 `13.5px → 14px`（`+0.5px`，并入正文 token）；Markdown 行内代码 `0.9em → var(--web-shell-text-code)`（正文下 `12.6px → 13px`，且在标题内不再随各级标题变化而保持一致）。其余原本 `10px`／`11px` 的文字通过 `--web-shell-text-3xs` / `--web-shell-text-2xs` 精确保留原基线。
4. **Tailwind 工具类不再跟随非 16px 的宿主根字号。** 改造前 `--text-xs`…`--text-lg` 基于 `rem`，浏览器默认字号 20px 的独立站用户看到的 `text-sm` 是 17.5px。现在它们绑定到 Web Shell token，标准档一律按 16px 基线解析（20px 根字号下 `text-sm` 在此为 14px 而非 17.5px）。需要按浏览器字号放大的用户改选 `system` 档，由它根据根字号缩放整套 token。

## 5. 作用域同步与组件架构

### 5.1 Context 与目标节点同步（`typography/font-scale-context.ts`、`typography/useFontScale.ts`）

- `FontScaleProvider` 默认读取 `StandaloneContext`（也可通过 `standalone` prop 覆盖），维护当前偏好与有效倍率，并提供 `{ preference, scale, standalone, setPreference, step, cycle, canDecrease, canIncrease }`。
- 嵌套的 `FontScaleProvider` 在 `standalone` 一致时复用外层状态，避免 `ManagedStandaloneApp` 包裹 `App` 时重复订阅。
- `useSyncFontScaleToElements` / `FontScaleRootSync` 与 `applyFontScaleToElement(el, preference, scale)` 将 `data-web-shell-font-scale` 与全部 `--web-shell-*` 排版变量同步写入 `[data-web-shell-root]` 与 `[data-web-shell-portal-root]`（完整覆盖 `App.tsx` 与 `ManagedAgentWebShell.tsx` 中的文档级 portal 和 ShadowRoot portal）。

### 5.2 用户控制入口

1. **`FontSizeSettingsControl.tsx`（`builtin:font-size`）**：
   - 挂载于设置页 UI 分组，紧邻 `builtin:chat-width`，纳入 `WEB_SHELL_SETTING_ITEM_IDS` 并接入 `settings-search.ts` 搜索。
   - 展示 5 档选择并支持 WAI-ARIA 方向键导航；在嵌入式场景中选中 `'system'` 时明确提示不会读取宿主页面根字号并将回退至 `100%`。
   - 内置**实时预览样例气泡**（含标题、正文、辅助说明），使用当前语义排版变量实时渲染，方便老年用户直观判断可读性。
2. **`FontSizeQuickSwitcher.tsx`**：
   - 作为侧栏 footer 项 `'fontScale'` 纳入 `DEFAULT_FOOTER_ITEMS`（同时尊重宿主显式传入 `footer.items` 或 `footer={false}` 的裁剪）。
   - 在 rail 布局下（包括桌面展开/收起态与手机导航抽屉），统一收进左下角「更多」菜单 / `SidebarFooter`，与主题切换同级展示，不在桌面会话列表底部常驻占位；在普通单栏布局（`single`）中渲染于 `SidebarFooter`，并在窄侧栏（`footerCompact`）或 `56px` 折叠态下自动切换为单按钮紧凑循环控件（`Aa`），确保绝不溢出侧栏宽度边界。
   - 在 `ManagedStandaloneSidebar` 中，展开态以紧凑 `Aa` 按钮置于侧栏头部操作区，收起态置于底部窄栏中，同样不挤占会话列表纵向空间。

### 5.3 高频核心面接入

- **`Markdown.module.css`**：正文（`.content`、`.table`）接入 `--web-shell-text-base` 与 `--web-shell-leading-body`；恢复 `h1`–`h6` 相对阶梯字号（`h1: 1.45em`、`h2: 1.25em`、`h3: 1.12em`、`h4–h6: 1.05em`）；内联代码与代码块接入 `--web-shell-text-code`；代码块标签与图片兜底接入 `--web-shell-text-xs`，代码块复制按钮接入 `--web-shell-text-2xs`。
- **`UserMessage.module.css` 与 `AssistantMessage.module.css`**：用户气泡、助手正文、思考过程、时间戳、作者名与标签接入语义排版变量。
- **`ChatEditor.tsx` 与 `ChatEditor.module.css`**：`CHAT_EDITOR_THEME` 原地将 `'14px'` 替换为 `'var(--web-shell-text-base, 14px)'`、`'1.6'` 替换为 `'var(--web-shell-leading-body, 1.6)'`（`ChatEditor.tsx` 净增 0 行）；输入区、移动端输入框（`max(16px, var(--web-shell-text-base, 14px))`）、斜杠菜单、工具栏与附件卡片接入缩放变量并使用 `min-height` 避免大字裁切。
- **`WebShellSidebar.module.css` 与 `WorkspaceSection.module.css`**：侧栏会话标题、分组名、工作区名称、搜索摘要与操作按钮接入缩放变量，并将承载文字的固定 `height` 改为 `min-height` 防止垂直裁切。
- **`terminal-surface.ts`**：根据容器所在作用域的 `--web-shell-font-scale` 按 `Math.max(10, Math.round(13 * scale))` 初始化并响应变化（通过 `MutationObserver` 监听所在 `[data-web-shell-root]`/`[data-web-shell-portal-root]` 属性变化，并配合 `subscribeFontScaleDomApplied` 接收 DOM 写入后通知），在不重建 WebSocket 连接的前提下动态更新 `terminal.options.fontSize` 并调用 `fit()` 与 `sendResize()`。

### 5.4 模块化国际化与导出文档体积隔离

- 新建 `packages/web-shell/client/typography/font-scale-messages.ts`，覆盖 `EN` / `ZH` / `ZH_TW` / `RU` / `AR` 五语的 `fontScale.*` 与 `settings.*.ui.fontSize` 键。
- 配套 `packages/web-shell/client/typography/font-scale-messages.transcript-stub.ts` 并在 `vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 登记，确保只读导出入口 `@qwen-code/web-shell/transcript` 不引入任何交互式字号文案字节。

## 6. 验收标准与验证计划

1. **单元与组件测试**：
   - `font-scale.ts`：覆盖 5 档偏好、独立站 `'system'` 读取与 `[1, 1.6]` clamp、嵌入式 `'system'` 安全回退 `1.0` 且不触碰 `<html>`、`localStorage` 读写与异常降级、跨标签页 `storage` 同步、非线性托底单调性与 `1.0` 基线精确度、步进切换边界。
   - `FontSizeSettingsControl.test.tsx`：覆盖档位切换、实时预览气泡样式、非英语（`zh-CN`）渲染，以及 `en` / `zh-CN` / `zh-TW`（无简体专用字）/ `ru` / `ar` 逐语种 key 精确门禁。
   - `FontSizeQuickSwitcher.test.tsx`：覆盖 `A-` / `A+` 步进、边界禁用、紧凑 `Aa` 循环切换与本地化标签。
   - `SettingsMessage` 与 `settings.test.ts`：覆盖 `builtin:font-size` 白名单/排除、搜索匹配（`font size` / `字号`）与 UI 分组挂载。
   - `terminal-surface.test.ts`：覆盖初始缩放 `fontSize`、`--web-shell-font-scale` 变化后动态更新 `fontSize` + `fit()` + `sendResize()` 及 `dispose()` 清理监听。
   - `standard-line-box.test.ts`：§3.4 不变量——所有由固定 `px` 换算为比值的行高在标准档与原行盒偏差不超过 `0.001px` 且不低于原行盒；`.sessionDetailsTitle` 必须声明自己的行高，而不是继承提示层的比值。
   - 样式契约测试（`Markdown.css.test.ts`、`WebShellSidebar.css.test.ts`、`ChatEditor.css.test.ts`）：共享标题块无字号且逐级阶梯字号、胶囊与「更多」菜单行使用 `min-height`、折叠开关基规则 `min-height`、两个输入框的 `max(16px, …)` 下限、`.container` 上带缩放的附件上限，以及缩放缩略图内受约束的上传说明。
2. **构建与静态门禁**：
   - `npm run build`、`npm run typecheck`、`build-artifact.test.ts`（含 iOS `max(16px, ...)` 契约、Tailwind 字号 token 绑定检查与 transcript stub 隔离断言）、`scripts/tests/ts-file-size-ratchet.test.js`、改动文件 `npm run lint`，以及 `packages/web-templates` 构建与体积门验证。
3. **真实浏览器前后对比验证**：
   - `client/e2e/web-shell.font-scale.spec.ts`（标准基线与快捷切换用例带 `@smoke` 标签以进入 PR 车道）在 Chromium 中用 mock daemon 跑真实整应用：标准基线、100 → 150% 缩放、`system` 跟随经 CDP 触发的真实浏览器默认字号变更、刷新与跨标签页同步、设置页实时预览，以及标准档下详细会话行保持 48px。
   - 使用 Playwright / Headless Chromium 对比 `standard (100%)` 与 `xlarge (130%)` / `xxlarge (150%)` 的真实渲染效果（Markdown 标题与正文、输入框、侧栏快捷切换、设置页实时预览），直接校验 DOM `getComputedStyle(...).fontSize` 数值并输出对比截图。
