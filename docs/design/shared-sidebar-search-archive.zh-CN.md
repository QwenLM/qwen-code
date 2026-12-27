# 共享侧栏搜索与归档（sidebar-core S5）

[English](shared-sidebar-search-archive.md) | [简体中文](shared-sidebar-search-archive.zh-CN.md)

## 问题与现状

Web Shell 左栏有两套后端——本地 Daemon 与托管 Managed agent——但搜索弹窗与归档会话列表此前各按后端各写一份。`components/sidebar/SessionSearchDialog.tsx` 把弹窗外壳（portal、焦点、IME 安全的 Escape、查询头部、滚动主体、键盘提示脚部）与 Daemon 正文搜索控制器（`use-session-search`）混在一起。`components/sidebar/ArchivedSessionsPanel.tsx` 虽是纯展示布局，却绑定到 `DaemonSessionSummary` 与 Daemon 的筛选联合类型，Managed 适配器要不引入 Daemon SDK 就无法驱动它。`components/managed/ManagedArchivedSessions.tsx` 又自写了一套加载 / 错误重试 / 加载更多标记。重复的外壳与反馈标记各自演进，无障碍或移动端修复要做两遍。

## 目标

- 把真正可共用、与后端无关的 UI 抽到 `client/sidebar-core`：搜索弹窗外壳、归档会话布局、异步列表反馈（错误 + 重试、加载更多）。
- 把共享模块接入现有生产路径，使每块 UI 只有一份。
- 保留全部现有行为：portal 与焦点处理、归档延迟加载、分页、不同来源各自独立的失败与取消、Managed 绝不回退 Daemon、不为 Managed 伪造正文搜索。

## 范围边界

范围内：`SessionSearchDialog.tsx`、`ArchivedSessionsPanel.tsx`、`ManagedArchivedSessions.tsx`、`WebShellSidebar.tsx` 的搜索/归档区（仅在接线需要时）、新增的 `sidebar-core` 模块、其测试，以及本双语设计。

范围外（归其他切片）：会话行、工作区分组、侧栏外框 Rail、`App.tsx`、`ManagedSessionsPage.tsx`、`ManagedAgentWebShell.tsx` 及任何后端。跨入口搜索接线（让 Managed 经共享外壳接入自己的标题搜索来源）属切片 S7。

## 方案

`client/sidebar-core` 下三个共享模块，均不引入后端：

- `SearchDialogShell.tsx` —— 弹窗外壳。Props：`query`、`onQueryChange`、`onClose`、`restoreFocus`、`loading`、`showNavigateHints`、`contentRef`、`inputAriaControls`、`inputActiveDescendant`、`statusRegion`、`children`。它持有 portal 标记（`data-web-shell-dialog`、`data-keyboard-scope`）、输入框自动聚焦、关闭时焦点还原、IME 安全的 Escape 守卫、查询头部（图标、输入框、spinner、关闭）、滚动主体（查询变化时重置滚动）与脚部提示。结果列表、进度与失败处理由调用方供入。
- `ArchivedSessionsLayout.tsx` —— 归档布局，对会话行类型 `T` 泛型、筛选值用 string。渲染筛选工具栏、各工作区分组（各自独立的分页与失败/重试）、`managedContent` / `standaloneContent` 槽位与空态。
- `AsyncListFeedback.tsx` —— `ListErrorRetry`（inline 或 stacked）与 `ListLoadMore`（居中 outline 带 spinner，或 ghost）。两者在加载期间禁用，避免对同一来源重复请求。

适配器把后端细节留在边界：

- `SessionSearchDialog.tsx` 成为 Daemon 适配器：仍调用 `useSessionSearch`，持有 scope/选择/键盘导航，并把进度区、横幅与 listbox 作为 `SearchDialogShell` 的 children 渲染。
- `ArchivedSessionsPanel.tsx` 成为 `ArchivedSessionsLayout<DaemonSessionSummary>` 之上的薄 Daemon 类型门面，重导出 Daemon 选项类型，并把布局的 string 筛选回调 cast 回 Daemon 联合类型。`WebShellSidebar.tsx` 的导入保持不变。
- `ManagedArchivedSessions.tsx` 消费 `ListErrorRetry` 与 `ListLoadMore`（ghost）来展示错误与分页；其 provider 调用、取消与状态回调不变。

## 设计决策与理由

- 外壳接收 `children` 加 `statusRegion` 槽位，而非泛型搜索控制器，因为 Managed 没有正文搜索且不得伪造。未来 Managed 标题搜索来源（S7）接入同一外壳，外壳无需知道任一后端。
- 布局对 `T` 泛型、筛选值用 string，使其不引入任何 SDK 类型。Daemon 门面在边界恢复精确联合类型，现有调用方与测试保持其类型。
- 反馈组件保留单个外观开关（`inline`、`ghost`），以在本切片保留各调用方现有像素，而非收敛外观；行为（alert role、加载期间禁用、spinner）共用。
- 专门的 `sidebar-core/boundary.test.ts` 镜像 `chat-core` 守卫：递归扫描 `sidebar-core/**`，零 Daemon 导入（值或类型、静态或动态），并带负对照，使门禁不会空转通过。

## 约束

- `sidebar-core/**` 不得引入 `@qwen-code/sdk`、Daemon client、Daemon React SDK 或任何 `daemon/` 模块——即便仅类型。managed-host 打包图（由 `chat-core/boundary.test.ts` 守卫）经 `ManagedArchivedSessions` 触达 `AsyncListFeedback`，故此约束保持 managed-host 边界干净。
- 共享组件内不得有 `managedMode` 分支；能力差异留在适配器。
- 不复制 UI：每块标记在 `sidebar-core` 只存一份。

## 风险

- 把 IME Escape 守卫与焦点处理移入外壳可能回归弹窗关闭或焦点还原；由 `SearchDialogShell.test.tsx` 与现有 `SessionSearchDialog` 测试覆盖。
- 门面的 string 到联合类型 cast 可能掩盖非法筛选值；Daemon 调用方只会传入其自身选项列表中的值。
- Managed 外观经 `ghost`/stacked 开关保留；外观收敛延后，以避免在此引入未经验证的视觉变更。

## 验证计划

- 仓库根 `npm run build` 与 `npm run typecheck`。
- 定向 vitest：`sidebar-core/*.test.tsx`、`sidebar-core/boundary.test.ts`、`components/sidebar/SessionSearchDialog*.test.tsx`、`components/sidebar/ArchivedSessionsPanel.test.tsx`、`components/managed/ManagedArchivedSessions.test.tsx`，以及 `WebShellSidebar` 搜索/归档套件。
- `npm run build:managed-host --workspace=@qwen-code/web-shell` 加 `chat-core/boundary.test.ts` 验证 managed-host 依赖边界。
- 浏览器验证 Daemon 侧栏搜索弹窗与归档面板（portal、焦点、分页、重试）。Managed 独立形态在无托管后端时视觉验证受限；以 managed-host 构建与边界守卫替代。

## 验收标准

- 三个共享模块存在并被生产适配器消费。
- 全部定向测试、构建、类型检查与 managed-host 边界通过。
- Daemon 搜索/归档行为不变；Managed 归档行为不变且绝不回退 Daemon。
- `sidebar-core/**` 零 Daemon 导入。

## 待解问题与后续

- S7 把 Managed 标题搜索来源接入 `SearchDialogShell`，并决定是否跨后端收敛反馈外观。
