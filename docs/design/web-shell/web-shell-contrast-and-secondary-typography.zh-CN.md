# Web Shell 主题对比度与次级排版可读性设计

[English](web-shell-contrast-and-secondary-typography.md) | [简体中文](web-shell-contrast-and-secondary-typography.zh-CN.md)

状态：提案 / 实现中（Web Shell 老年友好与字号可读性改造 切片 2）
日期：2026-12-14

## 1. 问题陈述

老年及弱视用户在使用 Web Shell 时，即便尚未调大字号，也会立即遭遇两类底层可读性障碍：

1. **浅色与深色主题存在低于 WCAG 标准的弱对比度硬伤**：
   - 在 `.themeLight` 中，`--muted-foreground`（`#a3a3a5`）在 `#ffffff` 上对比度仅 **2.52:1**，在 `--secondary` / `--muted`（`#f3f3f5`）上仅 **2.27:1**，导致思考摘要、时间戳、提示文案、弹窗说明与次级元信息几乎难以辨认。
   - 在 `.themeLight` 中，`--secondary-foreground`（`#747476`）在 `#f3f3f5` 上仅 **4.21:1**、在 `--sidebar-background`（`#fafafa`）上仅 **4.47:1**；`--agent-gray-500`（`#808598`）在 `#ffffff` 上仅 **3.67:1**、在 `#f3f3f5` 上仅 **3.31:1**；`--chat-editor-text-dimmed`（`#8b8d84`）在 `#ffffff` 上仅 **3.36:1**、在 `#f2f2f3` 上仅 **3.01:1**；`--warning-color`（`#9a6a00`）在 `#f3f3f5` 上降至 **4.27:1**。
   - 在 `.themeDark` 中，`--chat-editor-text-dimmed`（`#666`）在 `--chat-editor-bg-primary`（`#2f2f2f`）上仅 **2.33:1**、在 `--chat-editor-bg-tertiary`（`#1e1e1e`）上仅 **2.90:1**；`--muted-foreground`（`#808598`）在 `#1e1e1e` 上仅贴着 4.5:1 边界（**4.55:1**），在 `#2f2f2f` 上更降至 **3.65:1**。
   - `DialogShell.module.css` 为挂载在 `.app` 之外的 Portal 弹窗重复声明了主题变量，携带同样偏弱的 `--muted-foreground`（`#a3a3a5` / `#808598`）且缺少 `--secondary-foreground`。
2. **次级区域存在 `< 12px` 极小字与大字号下固定高度垂直裁切**：
   - 工具卡片、Diff、增强表格、弹窗、顶栏上下文、输入辅助条以及右侧面板与产物视图中，存在大量写死的 `10px`、`11px`、`11.5px` 极小字，以及配合小字写死的固定 `height`（`20px`/`22px`/`24px`/`26px`/`28px`/`32px`/`38px`）与硬像素 `line-height`（`14px`/`18px`/`22px`）。
   - 在 `150%` 缩放（`--web-shell-font-scale: 1.5`）下，写死尺寸要么不随字号放大，要么在固定高度的胶囊、行条目、工具栏和角标内发生垂直裁切。

## 2. 目标与范围边界

### 目标

- 将 `App.module.css` 与 `DialogShell.module.css` 中 `.themeLight` 与 `.themeDark` 的全部核心前景/背景组合稳定提升至 **WCAG 2.1 AA（≥ 4.5:1）**，同时保持主 > 次 > 弱三级清晰视觉层次。
- 新增自动化对比度守卫测试（`packages/web-shell/client/styles/theme-contrast.test.ts`），直接解析真实 CSS 源码（支持 hex、`rgb()`/`rgba()`、`oklch()` 与 `color-mix()`），模拟生产层叠，在任一核心组合低于 4.5:1 或 `DialogShell.module.css` 与 `App.module.css` 漂移时立即阻断。
- 消除范围内次级 CSS 模块中的 `9px–11.5px` 可读极小字，默认缩放（`1.0`）下统一托底至 `≥ 12px`。
- 以零前置依赖的方式接入 `--web-shell-font-scale`（以及可选的 `--web-shell-text-*` token），切片 1 未合入时默认按 `1` 计算，使切片 1 与切片 2 可按任意顺序独立合入。
- 将易裁切的固定像素 `height` 与固定像素 `line-height` 改造为 `min-height`、按比例缩放的高度以及无单位 `line-height`（`1.35–1.5`），保证 `150%` 缩放时既无文字垂直裁切、也无整页横向溢出。
- 通过真实浏览器（Playwright）150% 缩放回归测试与单元测试验证效果。

### 非目标与正交文件边界

- 不新增 UI 设置项、字号切换控件或任何 i18n 文案（归切片 1 负责）。
- 不改动切片 1 与切片 3 的独占文件：`settings.ts`、`SettingsMessage.tsx`、`settings-search.ts`、`App.tsx`、`WebShellSidebar.tsx`、`WebShellSidebar.module.css`、`WorkspaceSection.module.css`、`ChatEditor.tsx`、`ChatEditor.module.css`、`Markdown.module.css`、`UserMessage.module.css`、`AssistantMessage.module.css`、`globals.css`、`terminal-surface.ts`。
- `App.module.css` 仅修改 `.themeDark` 与 `.themeLight` 中的主题色值变量，不动任何布局规则。

## 3. 设计方案

### 3.1 主题对比度色值升级

在 `packages/web-shell/client/App.module.css` 更新以下色值，并同步镜像到 `packages/web-shell/client/components/dialogs/DialogShell.module.css`：

#### 浅色主题（`.themeLight`）

| 变量名                                  | 改前      | 改后      | 关键前后景对比度（改前 -> 改后）                                                                                                                                               |
| --------------------------------------- | --------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--secondary-foreground`                | `#747476` | `#484b52` | 白底 `#ffffff`：4.66 -> **8.74**；灰底 `#f3f3f5`：4.21（不达标）-> **7.88**；侧栏 `#fafafa`：4.47（不达标）-> **8.37**                                                         |
| `--muted-foreground`                    | `#a3a3a5` | `#595b63` | 白底 `#ffffff`：2.52（不达标）-> **6.77**；灰底 `#f3f3f5`：2.27（不达标）-> **6.11**；侧栏 `#fafafa`：2.41（不达标）-> **6.49**；表头灰底 `#f3f4f6`：2.29（不达标）-> **6.15** |
| `--agent-gray-500`                      | `#808598` | `#595b63` | 白底 `#ffffff`：3.67（不达标）-> **6.77**；灰底 `#f3f3f5`：3.31（不达标）-> **6.11**                                                                                           |
| `--warning-color` / `--git-mode-branch` | `#9a6a00` | `#8a5a00` | 白底 `#ffffff`：4.73 -> **5.93**；灰底 `#f3f3f5`：4.27（不达标）-> **5.35**；叠加 `--warning-bg`：4.22（不达标）-> **5.16**                                                    |
| `--chat-editor-text-secondary`          | `#5f6259` | `#4c4f47` | 白底 `#ffffff`：6.22 -> **8.34**；辅助底 `#f2f2f3`：5.56 -> **7.46**                                                                                                           |
| `--chat-editor-text-dimmed`             | `#8b8d84` | `#5d6058` | 白底 `#ffffff`：3.36（不达标）-> **6.40**；辅助底 `#f2f2f3`：3.01（不达标）-> **5.72**                                                                                         |

浅色主/次/弱视觉层次保持清晰：`--foreground`（`#0a0a0b`，19.79:1）> `--secondary-foreground`（`#484b52`，8.74:1）> `--muted-foreground`（`#595b63`，6.77:1）。

#### 深色主题（`.themeDark`）

| 变量名                         | 改前      | 改后      | 关键前后景对比度（改前 -> 改后）                                                                                                                                                      |
| ------------------------------ | --------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--secondary-foreground`       | `#a3a3a5` | `#bcc0ca` | 主底 `#0d0d0d`：7.72 -> **10.67**；卡片 `#161616`：7.19 -> **9.94**；次级底 `#1e1e1e`：6.62 -> **9.15**                                                                               |
| `--muted-foreground`           | `#808598` | `#99a0b4` | 主底 `#0d0d0d`：5.30 -> **7.44**；卡片 `#161616`：4.93 -> **6.93**；浮层 `#1a1a1a`：4.75 -> **6.66**；次级底 `#1e1e1e`：4.55 -> **6.38**；编辑区 `#2f2f2f`：3.65（不达标）-> **5.13** |
| `--agent-gray-500`             | `#808598` | `#99a0b4` | 次级底 `#1e1e1e`：4.55 -> **6.38**；编辑区 `#2f2f2f`：3.65（不达标）-> **5.13**                                                                                                       |
| `--chat-editor-text-secondary` | `#a0a0a0` | `#bcc0ca` | 编辑区 `#2f2f2f`：5.12 -> **7.35**                                                                                                                                                    |
| `--chat-editor-text-dimmed`    | `#666`    | `#a1a6b4` | 编辑区 `#2f2f2f`：2.33（不达标）-> **5.50**；辅助底 `#1e1e1e`：2.90（不达标）-> **6.85**                                                                                              |

深色主/次/弱视觉层次保持清晰：`--foreground`（`#fafafa`，`#1e1e1e` 上 15.97:1）> `--secondary-foreground`（`#bcc0ca`，9.15:1）> `--muted-foreground`（`#99a0b4`，6.38:1）；编辑区 `#2f2f2f` 上：primary（`#e4e4e4`，10.53:1）> secondary（`#bcc0ca`，7.35:1）> dimmed（`#a1a6b4`，5.50:1）。

`DialogShell.module.css` 在 `.themeDark` 与 `.themeLight` 中同步镜像 `--muted-foreground`、`--secondary-foreground` 与 `--warning-color`，确保 Portal 弹窗获得一致对比度。

### 3.2 零前置依赖的 CSS 字号缩放表达式

范围内的次级模块统一使用向后兼容的 CSS 表达式，在切片 1 合入前默认按 `1` 缩放，切片 1 合入后无缝联动：

- 极小字 / 辅注 / 徽章下限（替代 `10px`、`11px`、`11.5px`、`12px`）：
  `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))`
- 紧凑胶囊标签（`12.5px`）：
  `var(--web-shell-text-xs, calc(12.5px * var(--web-shell-font-scale, 1)))`
- 次级正文 / 工具行（`13px`）：
  `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
- 标准正文 / 标题（`14px`）：
  `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
- 强调指标数值（`15px`）：
  `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
- 弹窗标题（`16px`）：
  `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
- 大字 KPI 指标（`TokenUsagePanel.module.css`）：
  使用带上限的 `clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px)` 与 `clamp(30px, calc(30px * var(--web-shell-font-scale, 1)), 42px)`，兼顾大字清晰与窄面板防溢出。

纯装饰性图标字形（如 `ParallelAgentsGroup.module.css` 中 `role="img"` 的运行圆点 `●`）不受 `12px` 正文字号下限约束，但仍与状态槽位一起按 `--web-shell-font-scale` 等比缩放（`calc(8px * var(--web-shell-font-scale, 1))` 置于缩放的 `14px` 盒内）。

### 3.3 防裁切治理与覆盖模块清单

覆盖的次级模块：

- **工具与 Diff**：`ToolChrome.module.css`、`DiffView.module.css`、`SubAgentPanel.module.css`、`ParallelAgentsGroup.module.css`
- **增强表格**：`EnhancedMarkdownTable.module.css`
- **弹窗与原语**：`DialogPrimitives.module.css`、`DialogShell.module.css`、`ModelDialog.module.css`、`HelpDialog.module.css`、`DaemonStatusDialog.module.css`、`ApprovalModeDialog.module.css`、`RewindDialog.module.css`
- **顶栏上下文与输入辅助条**：`ChatContextHeader.module.css`、`ComposerUsageStats.module.css`、`ComposerTaskChips.module.css`、`MessageTimestamp.module.css`、`TurnCollapseRow.module.css`（`ComposerStatusStack.module.css` 为纯布局外框，无字号与固定高度，保持不动；无组件引用的孤立样式表 `Editor.module.css`、`LegacyTool.module.css`、`ToolStatus.module.css` 刻意保持不动，而实际输入区附件标签位于切片 1 独占的 `ChatEditor.module.css`，不在本切片边界内）
- **右侧面板与产物视图**：`ArtifactPanel.module.css`、`ArtifactsListPanel.module.css`、`ContextUsagePanel.module.css`、`TokenUsagePanel.module.css`、`TokenUsageTrend.module.css`、`ChangeOverviewPanel.module.css`、`EnvironmentPanel.module.css`、`TodoPanel.module.css`、`SessionOverviewPanel.module.css`

关键防裁切改造：

- `DiffView.module.css`：`.line` 将固定 `line-height: 18px` 改为 `line-height: 1.5; min-height: calc(18px * var(--web-shell-font-scale, 1))`；`.lineNo` 与 `.marker` 宽度同步随 `--web-shell-font-scale` 缩放。
- `EnhancedMarkdownTable.module.css`：`--toolbar-height`、`.headerCell`/`.fillerHeaderCell` 与 `--table-row-height` 随 `--web-shell-font-scale` 缩放；`.toolbar`、`.selectionCopyButton`、`.toolbarControl` 以及合并 main 新增的筛选胶囊/搜索控件（`.activeFiltersClearButton`、`.tableSearchField`、`.tableSearchInput`）均接入缩放 token 与自适应高度；窄容器 `@container table-scroller (max-width: 320px) .detailItem` 的标签列宽也随缩放。
- `DialogShell.module.css`：缩放弹窗正文、`[data-slot='dialog-title']`（`line-height: 1.35`，覆盖 `leading-none`）与 `[data-slot='dialog-description']`（`line-height: 1.45`），不动 `.viewportPanel` 软键盘高度契约。
- `DialogPrimitives.module.css`：`.tools-status-badge` 将硬 `line-height: 18px` 改为 `line-height: 1.5`。
- `ChatContextHeader.module.css`：`.parentBreadcrumb`、`.parentBreadcrumbReadOnly`、`.stackEntry`、`.artifactAction` 与 `.scheduledAction` 由固定 `height: 22px/26px/30px` 改为 `min-height` + `height: auto` + `line-height: 1.35`（保留窄屏 `<= 640px` 纯图标按钮 30x30 及粗指针 `44px`/`32px` 触摸下限）。
- `ComposerUsageStats.module.css`：`.reading` 将硬 `line-height: 18px` 改为 `line-height: 1.5`。
- `ComposerTaskChips.module.css`：`.chip` 将固定 `height: 26px; line-height: 1` 改为 `min-height: 26px; height: auto; padding-block: 3px; line-height: 1.35`；窄容器 `@container (max-width: 480px)` 覆盖也接入缩放 `xs` token。
- `TurnCollapseRow.module.css`：保留 `origin/main` 新增的窄屏换行布局类，同时将所有规则字号（`12px`/`12.5px`/`13px`/`14px`）接入缩放并保持无单位行高。
- `ArtifactPanel.module.css`：`.fileIcon`（`height: 20px; font-size: 10px`）、`.treeRow`（`height: 32px`）与 `.sideTaskListTime`（`line-height: 18px`）均改为 `min-height`、`height: auto` 与无单位 `line-height`。
- `EnvironmentPanel.module.css`：`.agentTag`（`font-size: 10px; line-height: 14px`）提升至 `12px` 托底与 `line-height: 1.35`。
- `TokenUsagePanel.module.css`：`.rowHead` 占比列由固定 `48px` 改为 `minmax(48px, auto)`；hero 数字使用带上限的缩放 `clamp()`。
- `TokenUsageTrend.module.css`：将 `11px`/`11.5px`/`12px` 指标切换、提示、图例与说明文字接入缩放 `xs` token，并纳入自动守卫。
- `SessionOverviewPanel.module.css`：`.progressPill` 由静态 `11px` 改为缩放 `xs` token。
- `DaemonStatusDialog.module.css`：`.infoHintButton` 按 `--web-shell-font-scale` 缩放 `min-width`/`min-height`，同时保留粗指针 `28px` 下限。
- `ParallelAgentsGroup.module.css`：`.rowStatus` 的 `14px` 槽位与全部状态图标随 `--web-shell-font-scale` 缩放（含活动状态的 `8px` 圆点），避免 `150%` 下更大的 `✓`/`×` 图标溢出槽位。

## 4. 设计决策与权衡

- **自包含回退表达式（`var(--web-shell-text-*, calc(... * var(--web-shell-font-scale, 1)))`）**：实现与切片 1 的完全解耦与任意合入顺序。切片 1 未合入前 `--web-shell-font-scale` 退化为 `1`，立即生效对比度修复与 `≥ 12px` 下限；切片 1 合入并在 `[data-web-shell-root]` 上设置 `--web-shell-font-scale`（及可选 `--web-shell-text-*`）后，所有次级模块（含经由 `App.tsx` 既有 `MutationObserver` 自动同步变量的 Portal 弹窗）无缝联动放大。
- **在 `DialogShell.module.css` 中使用 unlayered 规则覆盖弹窗排版**：Tailwind v4 工具类（`text-sm`/`text-base`/`leading-none`/`text-xs`）位于 `@layer utilities` 内，CSS Modules 规则优先级天然高于工具类，无需修改 `DialogShell.tsx` 或共享 UI 原语即可使全部弹窗标题与正文缩放且避免 `leading-none` 裁切。
- **`theme-contrast.test.ts` 直接解析源码 CSS**：用 PostCSS 真实解析样式表而非在测试里手工抄写 hex 常量，可有效防止未来色值回退以及 `App.module.css` 与 `DialogShell.module.css` 不同步。

## 5. 约束与风险

- **既有 CSS 源码契约测试**：`EnhancedMarkdownTable.css.test.ts` 原本断言字面量 `38px` 与 `14px`，需同步更新为校验缩放表达式 `calc(38px * var(--web-shell-font-scale, 1))` 与 `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`；其余既有 CSS 契约测试（`App.css.test.ts`、`DiffView.css.test.ts`、`ChatContextHeader.test.tsx`、`DialogShell.test.tsx`、`DaemonStatusDialog.metrics-sync.test.tsx`、`EnvironmentPanel.css.test.ts`、`visual-capture-contracts.test.ts`）均保持严格通过。
- **默认密度微调**：将 `10px`/`11px` 极小标签托底至 `12px` 会在 `1.0` 倍下增加 1–2px 高度，所有胶囊与容器均采用自适应伸缩与省略号截断，不破坏原有水平排版。
- **范围外**：`globals.css` 中的基础 oklch 变量（为避让并行切片边界不改动；浅色模式下 `.themeLight` 以同等 `(0,1,0)` 特异性顺序覆盖 `globals.css`，深色模式下 `[data-web-shell-shadcn].dark` `(0,2,0)` 保留共享 shadcn token 的 `oklch(0.708 0 0)` ≥ 5.65:1，而 `.themeDark` 生效于 `--chat-editor-text-dimmed`、`--chat-editor-text-secondary`、`--agent-gray-500` 以及非 shadcn 暗色宿主）以及切片 1/3 负责的主内容与侧栏文件（`Markdown.module.css`、`ChatEditor.module.css`、`WebShellSidebar.module.css`）。

## 6. 验证计划与验收标准

1. **自动化 WCAG 对比度守卫（`packages/web-shell/client/styles/theme-contrast.test.ts`）**：
   - 直接读取并解析 `globals.css`、`App.module.css` 与 `DialogShell.module.css`。
   - 验证 hex、`rgb()`/`rgba()` 透明合成、`oklch()` 与 `color-mix(in srgb, ...)` 精确求解。
   - 断言 `.themeLight`、`.themeDark` 以及生产 `[data-web-shell-shadcn].dark` 层叠态的全部核心前景/背景组合均满足 WCAG 2.1 AA **≥ 4.5:1**（涵盖 `--muted-foreground`、`--secondary-foreground`、`--agent-gray-500`、`--warning-color`、`--error-color`、`--success-color`、`--chat-editor-text-secondary`、`--chat-editor-text-dimmed` 在主底、次级灰底、侧栏底、表头底、编辑区底及状态半透明底上的组合）。
   - 断言 `DialogShell.module.css` 与 `App.module.css` 的共享主题变量保持一致。
2. **次级排版下限与缩放契约测试（`packages/web-shell/client/styles/secondary-typography.test.ts`）**：
   - 使用 PostCSS 解析全部目标次级 CSS 模块，断言每条 `font-size` 声明都引用 `--web-shell-font-scale`，在 scale `1` 下求值出有效 `px` 字号 `>= 12px`，并在 scale `1.5` 下严格增大（支持 `var()` 回退、`calc()`、`clamp()`、`min()`、`max()`，对无法识别的算术、单位或恒定/反向缩放表达式 fail closed），仅对已记录的装饰图标选择器豁免下限但仍要求其缩放。
   - 拒绝范围内模块中的非关键字 `font` 简写，防止绕过 `font-size` 守卫。
   - 扫描生产 CSS 中的 `--web-shell-text-*` 定义，要求其保持未定义或随 `--web-shell-font-scale` 缩放。
   - 断言目标规则不存在已修复的固定高度 / 像素行高裁切回归，并钉住关键防裁切声明。
3. **真实浏览器 150% 防裁切 E2E 测试（`packages/web-shell/client/e2e/web-shell.a11y-scale.spec.ts`）**：
   - 打上 `@smoke` 标签，使其进入 CI 的 web-shell smoke 套件而不只在本地运行。
   - 在 Playwright Headless Chromium 中对 `[data-web-shell-root]` 设置 `--web-shell-font-scale: 1.5`（并验证自动同步至 `[data-web-shell-portal-root]`）。
   - 覆盖顶栏上下文标题、展开的编辑工具步骤、右侧 Changes Diff 面板（`ArtifactPanel` `.fileIcon` 徽章 + CodeMirror Diff）、增强 Markdown 表格与工具栏按钮以及 Portal `/help` 弹窗（`DialogShell` + `HelpDialog`）。
   - 断言计算字号按 ~1.5x 放大、被测文本容器与按钮无垂直裁切（`scrollHeight <= clientHeight + 2`）、页面无整页横向溢出（`document.documentElement.scrollWidth <= window.innerWidth + 1`）。
4. **真实浏览器前后对比配图**：
   - 浅色与深色模式对比度修复前后对比图（展示工作区元信息、工具步骤、表格工具栏、输入框提示与 `/help` 弹窗清晰度变化）。
   - 150% 缩放下顶栏上下文 / 工具步骤 / 增强表格 / 右侧 Changes Diff 面板 / `/help` 弹窗防裁切实测图。
5. **工程门禁**：
   - `npm run build`、`npm run typecheck`、定向 `vitest` 套件、`scripts/tests/ts-file-size-ratchet.test.js` 与改动文件 `eslint` / `oxlint` 全部通过。
