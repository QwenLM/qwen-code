# Web Shell 核心交互卡片面排版缩放与防裁切

[English](web-shell-interactive-cards-typography.md) | [简体中文](web-shell-interactive-cards-typography.zh-CN.md)

状态：已实现并完成本地验证（2026-12-17）

## 问题背景

Web Shell 适老化与字号可读性第一批切片引入了共享的 `--web-shell-font-scale` 与语义化 `--web-shell-text-*` token。但 8 个高频交互 CSS Module 仍声明硬编码的像素 `font-size`（含 `9px`–`11px` 极小字）、固定像素 `line-height` 或大字下会裁切文本的固定 `height`，未能随 `--web-shell-font-scale` 响应。在较大档位（`150%`）下这些界面会裁切文字与控件；在关怀模式（`130%`）下则明显小于周边壳层字号。

本片建立在关怀模式 ↔ 字号缩放同步片（`docs/design/web-shell-care-font-sync.zh-CN.md`）之上，后者让关怀模式通过 `--web-shell-font-scale` 与 `--web-shell-text-base` 发布有效 `1.3` 倍率。

## 目标

1. **补齐 8 个正交高频核心交互 CSS Module 的排版缩放与防裁切**：
   - `packages/web-shell/client/components/messages/ToolApproval.module.css`
   - `packages/web-shell/client/components/messages/AskUserQuestion.module.css`
   - `packages/web-shell/client/components/messages/PlanExecutionView.module.css`
   - `packages/web-shell/client/components/messages/WorkflowExecutionView.module.css`
   - `packages/web-shell/client/components/event-inbox/EventInboxPanel.module.css`
   - `packages/web-shell/client/components/overview/SubSessionsOverview.module.css`
   - `packages/web-shell/client/components/SplitView.module.css`
   - `packages/web-shell/client/components/Editor.module.css`
2. **新增独立 PostCSS AST 契约测试**（`packages/web-shell/client/styles/interactive-cards-typography.test.ts`），验证上述 8 个样式表 0 处硬编码 `px` `font-size`、`1.0x` 下有效字号 `>= 12px`、随 `--web-shell-font-scale` 严格放大、行高为无单位比例值，并具备防裁切边界。
3. **扩展真实浏览器关怀模式工具审批测试**，断言 `ToolApproval` 标题、面板、代码块与操作按钮随关怀模式托底同步放大（面板/标题 `>= 16.5px`、代码 `>= 15.5px`、按钮 `>= 44px`）。

## 范围边界

- **仅包含卡片排版改造**：关怀模式 ↔ `FontScaleProvider` / xterm 联动位于配套同步片（[web-shell-care-font-sync.zh-CN.md](web-shell-care-font-sync.zh-CN.md)）。
- **与切片 5（S5）严格正交**：不修改 `packages/web-shell/client/styles/secondary-typography.test.ts`，也不修改 S5 负责的弹窗/二级面板样式表（`ScheduledTasksDialog`、`SessionWorkflowInspector`、`ChannelEditorDialog`、`ChannelsManagerPage`、`BranchPickerPopover`、`GitModePopover`、`UsageDashboardTab`、`tasks-detail`、`GitHubPrDetailView`、`GitHubPrsDialog`、`GoalsDialog`、`GitDialog`、`GitLogDialog`、`WorktreeCleanup`、`CodeReviewArtifactDetail`、`ThreadsPage`、`ManagedLocalOpsCard`）。
- **不新增 i18n 文案键**：避免增加 `web-templates` 文档运行时体积。
- **不改组件逻辑**：仅涉及 CSS Module 排版与边界、契约测试、相关 e2e 断言及本设计文档。

## 方案与设计决策

对 8 个高频 CSS Module 统一执行以下规则：

- 将全部 `font-size` 迁移至 `--web-shell-text-*` 语义变量及带缩放兜底的表达式：
  - `<= 12px`（含 `9px`、`10px`、`11px`）→ `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))`
  - `13px` 界面文本 → `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
  - `13px` 等宽代码 → `var(--web-shell-text-code, calc(13px * var(--web-shell-font-scale, 1)))`
  - `14px` → `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
  - `15px` → `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
  - `16px` → `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
- 将固定像素 `line-height`（`14px`、`16px`、`18px`、`20px`、`22px`）改为无单位比例行高（`1.25`–`1.55`）。
- 将 150% 大字下会裁切文本的固定 `height`（`AskUserQuestion` 的 `.collapseButton`/`.customInput`/`.button`/`.ignoreButton`/`.detailsButton`/`[data-shortcut]::after`、`EventInboxPanel` 的 `.searchInput`/`.workspaceSelect`、`SplitView` 的 `.maximizedTab`、`Editor` 的 `.tagRemove`/`.imageRemove`、`ToolApproval` 的 `button.option`）改为 `min-height` + `height: auto`。
- 将 `WorkflowExecutionView` 的 `.historyRunSelect` 固定数值列宽（`68px 48px 44px 56px`）升级为 `minmax(..., auto)`，防止大字下数字截断。

### 契约测试

`interactive-cards-typography.test.ts` 使用 PostCSS 解析 8 个样式表并执行：

- 通过一个小型 CSS 长度求值器在 `1.0` 与 `1.5` 倍率下求值每个 `font-size` 表达式，拒绝未缩放值、`1.0` 下低于 `12px` 的值、非 `px` 结果或未随倍率增大的表达式，并拒绝非关键字的 `font` 简写。
- 校验各模块的定向防裁切规则：`ToolApproval` / `AskUserQuestion` / `Editor` 选择器使用无单位比例行高；固定高度控件改为 `min-height` + `height: auto`；`EventInboxPanel` / `Editor` 控件拥有随倍率变化的 `min-height`；`WorkflowExecutionView` 账本列宽为 `minmax(68px, auto)`。

## 风险与缓解

- **既有样式契约测试回归风险**（`ToolApproval.css.test.ts`、`PlanExecutionView.css.test.ts`、`visual-capture-contracts.test.ts`、`rtl-code-direction.css.test.ts`）：完整保留所有结构性声明（`.option:disabled`、`.floating` 滚动布局、`.dagCanvas` 边距与媒体查询、`direction: ltr`），并在 Vitest 中全部回归验证。
- **姊妹切片依赖**：关怀模式工具审批 e2e 排版断言依赖配套同步片发布 `--web-shell-font-scale: 1.3`；CSS 自身仍以 `var(--web-shell-font-scale, 1)` 兜底，可独立响应任意显式字号偏好。

## 验证计划与验收标准

1. 工作区 `npm run build` 与 `npm run typecheck` 全部通过。
2. 定向 Vitest 套件全部通过：
   - `client/styles/interactive-cards-typography.test.ts`
   - `client/components/messages/ToolApproval.css.test.ts`、`PlanExecutionView.css.test.ts`、`ToolApproval.test.tsx`
   - `client/components/Editor*`、`SplitView*`、`AskUserQuestion*`、`WorkflowExecutionView*`、`EventInboxPanel*`、`SubSessionsOverview*` 样式/契约套件
   - `visual-capture-contracts.test.ts`、`rtl-code-direction.css.test.ts`
3. 真实 Chromium Playwright 对生产 `vite preview` 产物验证 `web-shell.care-mode.spec.ts` 中的关怀模式 `ToolApproval` 排版断言（`rootFontScale >= 1.29`、标题 `>= 16.5px`、代码 `>= 15.5px`、按钮 `>= 44px`），以及 `ToolApproval` 与 `AskUserQuestion` 在 `100%` / 关怀模式 `130%` / `150%` 下的截图与测量；其余六个界面由 PostCSS 契约测试、组件套件与既有样式契约套件覆盖，并在 `/data/tmp/ws-a11y-s4-shots/` 保存前后对比截图。
4. `prettier --experimental-cli --check`、增量 ESLint/Oxlint、diff-scoped TS 与测试体积门禁全部通过。
