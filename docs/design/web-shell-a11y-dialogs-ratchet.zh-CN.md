# Web Shell 剩余弹窗排版缩放与硬编码 px 字号防回退守卫（第二波 · 切片 5）

语言：[English](./web-shell-a11y-dialogs-ratchet.md) | **简体中文**

- **状态**：已实现（Web Shell 老年友好与字号可读性专项 · 第二波切片 5）
- **范围**：补齐 17 个剩余高频弹窗/二级面板的语义字号缩放与 150% 防裁切，并建立全仓 `packages/web-shell/client/**/*.css` 上限式 PostCSS 硬编码 `px` `font-size` 防回退守卫。

## 1. 背景与问题陈述

第一波（PR `#20460`、`#20462`、`#20455`）在主阅读区和首批二级样式表上落地了 `--web-shell-font-scale` / `--web-shell-text-*` 语义字号体系、主题对比度提升与一键关怀模式，但仍存在两类结构性缺口：

1. **高频弹窗与二级面板尚未接入缩放**：剩余 17 个高频弹窗、浮层、任务详情、渠道管理、评审详情与本地运维卡片中仍残留 305 处硬编码 `px` `font-size`，包含 `10px–11.5px` 极小字号、像素级固定 `line-height` 以及在 `150%`（`xxlarge`）字号下会裁切文字的固定 `height` 容器。
2. **缺少自动化防回退守卫**：第一波合入仅数天，新合并的 Web Shell 页面就又带入了上百处硬编码 `px` `font-size`。纯靠人工事后扫荡不可持续。

## 2. 目标与正交范围边界

### 纳入范围（切片 5）

1. 将以下 17 个目标 CSS Module 中的 305 处硬编码 `px` `font-size` 全部迁移至 `--web-shell-text-*` / `--web-shell-font-scale` 语义缩放，保证 `1.0x` 下文字下限 `>= 12px`、行高比例化，以及 `150%` 字号下采用 `min-height` / `height: auto` 不裁切且不产生横向溢出。
2. 将这 17 个文件全部纳入 `packages/web-shell/client/styles/secondary-typography.test.ts` 的 `SCOPED_SECONDARY_STYLESHEETS` 严格契约检查，并补充第二波防裁切断言，同步对齐既有组件 CSS 契约单测。
3. 新建全仓 PostCSS AST 扫描守卫（`packages/web-shell/client/styles/raw-px-font-size-ratchet.test.ts`）及其上限式遗留白名单数据文件（`packages/web-shell/client/styles/raw-px-font-size-ratchet.json`）。

### 明确排除范围（与并行切片 4 正交）

- **不改动** `client/typography/*`、`client/care-mode/*`、`App.tsx`、`ManagedAgentWebShell.tsx`、`settings.ts`、`SettingsMessage.tsx`、`e2e/web-shell.care-mode.spec.ts`、`e2e/web-shell.font-scale.spec.ts`，以及并行切片 S4 负责的 8 个 CSS Module（`ToolApproval.module.css`、`AskUserQuestion.module.css`、`PlanExecutionView.module.css`、`WorkflowExecutionView.module.css`、`EventInboxPanel.module.css`、`SubSessionsOverview.module.css`、`SplitView.module.css`、`Editor.module.css`）。
- **不新增或修改任何 i18n 文案**，保持 `web-templates` 文档运行时产物 `0` 字节增长。

## 3. 17 个目标弹窗与二级面板清单

以下 17 个样式表已全部清零硬编码 `px` `font-size` 并接入 `SCOPED_SECONDARY_STYLESHEETS`：

1. `packages/web-shell/client/components/dialogs/ScheduledTasksDialog.module.css`
2. `packages/web-shell/client/components/workflow/SessionWorkflowInspector.module.css`
3. `packages/web-shell/client/components/channels/ChannelEditorDialog.module.css`
4. `packages/web-shell/client/components/channels/ChannelsManagerPage.module.css`
5. `packages/web-shell/client/components/BranchPickerPopover.module.css`
6. `packages/web-shell/client/components/GitModePopover.module.css`
7. `packages/web-shell/client/components/dialogs/UsageDashboardTab.module.css`
8. `packages/web-shell/client/components/tasks/tasks-detail.module.css`
9. `packages/web-shell/client/components/dialogs/GitHubPrDetailView.module.css`
10. `packages/web-shell/client/components/dialogs/GitHubPrsDialog.module.css`
11. `packages/web-shell/client/components/dialogs/GoalsDialog.module.css`
12. `packages/web-shell/client/components/dialogs/GitDialog.module.css`
13. `packages/web-shell/client/components/dialogs/GitLogDialog.module.css`
14. `packages/web-shell/client/components/dialogs/worktree-cleanup/WorktreeCleanup.module.css`
15. `packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.module.css`
16. `packages/web-shell/client/components/workspace-agents/ThreadsPage.module.css`
17. `packages/web-shell/client/components/managed/ManagedLocalOpsCard.module.css`

### 缩放与防裁切规则

- **语义字号映射**：
  - `10px–12px` → `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))`（确保 `1.0x` 下有效字号 `>= 12px`）
  - `13px` → `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
  - `14px` → `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
  - `15px` → `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
  - `16px` → `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
  - 大号 KPI 展示数字（`UsageDashboardTab` 与 `CodeReviewArtifactDetail` 中 `18px–44px`）→ `clamp(<base>, calc(<base> * var(--web-shell-font-scale, 1)), <cap>)`，在平滑放大的同时设定上限，防止撑破卡片网格。`UsageDashboardTab .heroNumber` 在 `1.0x` 保留响应式首选值 `min(8vw, 44px)`，同时让首选值与上限随 `--web-shell-font-scale` 放大。
  - 粗指针触控端 iOS 防自动放大输入框（`BranchPickerPopover`、`GitModePopover`）→ `max(16px, var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1))))`，在 `1.0x` 时保留 `>= 16px` 触控下限，在 `150%` 时仍可继续放大。
- **防裁切与防横向溢出**：
  - 将会在 `150%` 字号下裁切内容的固定 `height` / `width` 改为 `min-height` + `height: auto`（或按 `--web-shell-font-scale` 缩放的 `min-width` / `min-height`），覆盖徽章、图标操作按钮、工具栏控件、输入盒与序号圆形标（如 `.expandButton`、`.runtimeBadge`、`.chip`、`.filterInput`、`.toolbarButton`、`.linkedSessionBadge`、`.resetFiltersBtn`、`.iconAction`、`.platformMark`、`.stepIndex`、`.dependencyNumber`、`.activityAvatar`、`.fileStatusBadge`）。
  - 将像素级固定 `line-height`（`16px`、`18px`）改为无单位比例值（`1.35`–`1.5`），避免放大后上下裁切。
  - 为密集 flex/grid 工具栏与卡片列补充可折行/可收缩轨道（`flex-wrap: wrap`、`minmax(min(100%, ...), 1fr)`、自适应徽章列宽），避免 `150%` 字号下出现横向滚动溢出。
- **范围与交互细节说明**：
  - 上述字号下限与防裁切保证适用于列出的 17 个样式表；其内部共享控件若所属样式表仍在遗留清单中（例如 `GitHubPrsFilterBar` 标签、用量图表坐标轴标签、工作区胶囊/页面标题，以及共享 `Button` `sm` 的 Stop 按钮），仍由遗留上限与后续切片覆盖。
  - `BranchPickerPopover` 中的 `.actionHint` 在 `150%` 下按设计的单行 `nowrap` + 省略号交互截断，并非溢出裁切。

## 4. 全仓上限式防回退守卫（Ratchet Guard）

### 结构设计

- **守卫单测**：`packages/web-shell/client/styles/raw-px-font-size-ratchet.test.ts`
- **遗留清单数据**：`packages/web-shell/client/styles/raw-px-font-size-ratchet.json`（数据外置为独立 JSON，使测试文件保持精简清晰，避免触发 diff-scoped 测试文件体积门禁）。
- **合入后守卫即抓**：守卫合入后立刻拦下了并行主干合入新增的 `ChannelsHubPage.module.css` 中 `.title` 的裸 `px`；跟进提交将其迁移为 `--web-shell-text-base` 并移除残留的遗留额度，使棘轮钉住这次迁移。

### PostCSS AST 检测规则

守卫递归解析 `packages/web-shell/client/` 下全部 `*.css` 文件（跳过 `node_modules` 与隐藏目录），并检查所有 `font-size` 与 `font` 声明（属性名大小写不敏感）：

1. 允许 CSS 全局关键字（`inherit`、`initial`、`unset`、`revert`、`revert-layer`）与非 `px` 相对单位（如 `em`）。
2. `font-size` / `font` 引用的**同规则内**自定义属性（如 `--probe-size: 12px; font-size: var(--probe-size)`）会先展开再检查，包括未定义 `var()` 的 fallback 内部（`var(--missing-size, var(--probe-size))`）；CSS 函数名按 ASCII 大小写不敏感匹配（`VAR()` 与 `var()` 等价展开），而只有当前文件精确有效的缩放 token 名（8 个 `--web-shell-text-*`、`--web-shell-font-scale`，以及仅限 `care-mode/care-mode.css` 的 `--web-shell-care-font-scale`）会原样保留；相似但非法的 token 名会继续展开 fallback。跨规则或继承的自定义属性属于已知的静态分析边界。
3. 任何包含 `px` 字面量（`/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?px\b/i`）的声明，只有显式引用有效缩放 token 才算合规：
   - `--web-shell-text-(3xs|2xs|xs|sm|base|md|lg|code)` 或 `--web-shell-font-scale`，并在 `*` 两侧拦截零等价乘数绕过（`0`、`0px`、`0%`、`0e0`、`0e1`、`-0px`、`-0%`、`-0.0px` 等），包括带括号的零因子（`(0px) *`）、同一乘积中不相邻的零因子（`var(...) * 1px * 0`）、带符号数与一元正号、算术或 CSS 数学函数产生的常量零结果（`(1 - 1)`、`(-1 + 1)`、`(+1 - 1)`、`(1 / 2 - 0.5)`、`(2 / 2 - 1)`、`min(0px, 1px)`、`min(0px, 1vw)`、`max(0px, 0px)`、`clamp(0px, 0px, 0px)`、`abs(0px)`、`mod(1px, 1px)`、`rem(1px, 1px)`、`round(0px, 1px)`、`sin(0deg)`、`cos(90deg)`、`cos(100grad)`、`tan(0deg)`、`asin(0)`、`acos(1)`、`atan(0)`、`atan2(0, 1)`、`pow(0, 2)`、`sqrt(0)`、`hypot(0px, 0px)`、`log(1)`、`sign(0)`、`(exp(0) - 1)`），以及动态抵消形态（含代数恒等、系数与重排求和：`(var(--web-shell-font-scale, 1) - var(--web-shell-font-scale, 1))`、`(var(--web-shell-font-scale, 1) * 1 - var(--web-shell-font-scale, 1))`、`(var(--web-shell-font-scale, 1) / 1 - var(--web-shell-font-scale, 1))`、`(var(--web-shell-font-scale, 1) + var(--web-shell-font-scale, 1) - 2 * var(--web-shell-font-scale, 1))`、`(var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 1)`、`(2 * var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 2)`、`(var(--web-shell-font-scale, 1) / 2 * 2 - var(--web-shell-font-scale, 1))`、`((var(--web-shell-font-scale, 1) + 1) * (var(--web-shell-font-scale, 1) + 1) - (1 + var(--web-shell-font-scale, 1)) * (1 + var(--web-shell-font-scale, 1)))`、`round/mod/rem(0px, calc(1px * var(--web-shell-font-scale, 1)))`、`max(0px, -1px * var(--web-shell-font-scale, 1))`）。
   - 除数中的缩放 token（`calc(12px / var(--web-shell-font-scale, 1))`）不算对字号缩放；`px` 字面量也覆盖指数写法（`2e1px`）；`font` 简写只有 `/` 之前的字号分量可提供缩放 token（仅出现在行高槽位不构成缩放授权）。
   - `--web-shell-care-font-scale` **仅**在 `care-mode/care-mode.css` 内被视为有效缩放 token，禁止在普通组件中借用。
4. 其余所有含 `px` 的 `font-size` / `font` 声明均计为硬编码 `px` 违规。

### 上限式棘轮与合并顺序无关性

- **未列入白名单的任何 CSS 文件（含所有已达标文件与未来新增 CSS 文件）**：上限为 `0`。只要新增 1 处硬编码 `px` 即刻红灯失败，并输出文件名、行号、选择器、声明值与替换建议。
- **白名单中的遗留文件（`raw-px-font-size-ratchet.json`，当前共 95 个文件 / 540 处）**：采用**上限式棘轮**（`actual <= allowedMax`），而非严格相等：
  - 往旧文件新增任意 1 处硬编码 `px`：`actual > allowedMax`，立即失败拦下；
  - 减少或清零旧文件（例如并行切片 S4 将其负责的 8 个文件降为 `0`）：`0 <= allowedMax`，**无论 S4 与 S5 谁先合入，守卫均保持 100% 绿灯**；
  - 后续清理完某个遗留文件后，将其条目从 `raw-px-font-size-ratchet.json` 中移除（并建议加入 `SCOPED_SECONDARY_STYLESHEETS` 锁定 `>= 12px` 严格契约）。

### 豁免规则与清单健康检查

- **基础设施样式表豁免（`EXEMPT_ROOT_STYLESHEETS`）**：
  - `styles/preflight.css`：根作用域 reset，将根 `font-size` 绑定到 `--web-shell-text-base` 并用 `font: inherit` 重置子元素。
  - `styles/globals.css`：定义 `--web-shell-text-*` 语义变量及 `@supports (-webkit-touch-callout: none)` 下的 iOS Safari 16px 防缩放规则 `max(16px, var(--web-shell-text-base, 14px))`。
  - 另有独立用例校验这两个豁免文件自身不含任何未接入缩放变量的裸 `px` `font-size`。
- **清单健康检查**：
  - 白名单中的每个路径必须对应磁盘上真实存在的文件，不得包含豁免文件，上限值必须为正整数（`> 0`），且键名保持确定性码点升序。

## 5. 验证计划与验收标准

1. **单测与契约检查**：
   - `secondary-typography.test.ts` 全量通过（涵盖全部新增的 17 个样式表：0 处裸 `px`、`1.0x` 下限 `>= 12px`、`1.5x` 严格增大、防裁切断言）；视口相对单位（`vw`）按最窄支持移动端 `320px` 参考宽度求值，避免在窄视口下掩盖低于 12px 的文字。`--web-shell-text-*` 基数表按与操作数顺序无关方式从 `globals.css` 解析，必须覆盖全部 8 个声明 token；未知的 `--web-shell-text-*` 名称会 fail-closed 而不是信任调用方 fallback。
   - `raw-px-font-size-ratchet.test.ts` 通过全仓 170 个客户端 CSS 文件扫描与健康检查。
   - 与这 17 个样式表关联的全部既有 CSS 契约单测与组件单测全部通过。
   - **正负变异验证**：临时向受控样式表插入 `font-size: 11px`，确认双守卫立即变红；模拟 S4 将 `ToolApproval.module.css` 降为 `0`，确认棘轮守卫保持绿灯；复原后全绿。
2. **构建、类型与静态门禁**：
   - `npm run build` 与 `npm run typecheck` 通过。
   - 改动文件通过 `prettier --experimental-cli --check`、`oxlint`、`eslint` 与 diff-scoped TS/测试文件体积门禁。
3. **真实浏览器 Playwright 验证**：
   - 以 `vite preview` 托管生产构建产物（独立端口，零 inotify watcher）跑通 `web-shell.a11y-scale.spec.ts`。
   - 在真实无头 Chromium 中对 8 个代表性弹窗/面板（`GitHubPrsDialog`、`GitHubPrDetailView`、`GitLogDialog`、`BranchPickerPopover`、`GoalsDialog`、`ScheduledTasksDialog`、`ChannelsManagerPage`、`ChannelEditorDialog`）在 `1.0x` 与 `1.5x` 缩放下进行实测渲染核验，验证计算字号放大、无纵向裁切（`scrollHeight <= clientHeight + 2`）、无横向溢出，并保存对比截图。
