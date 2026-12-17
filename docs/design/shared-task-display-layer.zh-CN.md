# 共享任务展示层（tasks-core）

[English](shared-task-display-layer.md) | [简体中文](shared-task-display-layer.zh-CN.md)

状态：已在本 PR 实现（Managed/Daemon Web Shell 统一工程的 S7 切片）。

## 问题陈述

Web Shell 通过两套独立实现展示后台任务与子 Agent：

- **Daemon**：`TasksStatusMessage.tsx`（任务列表、`TaskDetail`、
  `MonitorTaskDetail`、`ShellTaskDetail`）与 `SubagentDetail.tsx`（子 Agent
  右栏详情）。
- **Managed**：`ManagedTaskPanel.tsx`（任务列表、详情、事件、产物），数据来自
  `use-managed-tasks.ts` / `use-managed-task-cancel.ts`，走 Java managed-agent
  HTTP 协议。

状态徽章、停止按钮操作入口、状态操作行与详情字段 markup 在这些表面之间重复。
`TasksStatusMessage.module.css`（`.monitorStatusTag`）与
`SubagentDetail.module.css`（`.statusTag`）的徽章 CSS 几乎相同，停止按钮 CSS
（`.monitorStopButton` / `.stopButton`）逐字节相同。状态别名处理
（`success`/`error`/`canceled`/`in_progress`）与终态/活跃谓词在各表面各自重写。
修一处会与其他副本静默漂移；Managed 面板只显示无色调的 secondary 徽章，而
Daemon 显示带色调圆点的徽章。

## 目标

1. 一个共享的、与协议无关的展示层（`client/tasks-core/`），覆盖任务**状态
   徽章**、**停止操作入口**、**状态操作行**与**详情字段**，由 Daemon 与
   Managed 两侧共同消费。
2. 一套共享状态词汇：别名归一化、活跃与终态谓词。
3. Daemon 表面零行为、零视觉变化（CSS 值逐像素相同、标签相同、Daemon
   shell/monitor 任务协议发出的规范状态 `data-status` 值相同；`SubagentDetail`
   的协议别名归一化为规范 `data-status`，渲染色调不变）。
4. Managed 的状态徽章与详情字段向共享展示收敛（色调 + 圆点徽章；堆叠详情
   字段）。
5. 保留能力门控：控件只在调用方供入能力与数据时渲染；不伪造任何内容。
6. 绝不合并或混淆任务类型：各协议保留自己的 kind 分类与标签。

## 范围边界（留在各自侧的部分）

- **列表容器与交互模型**：Daemon 的键盘导航、窗口化、树排序 TUI 风格列表 vs
  Managed 的点击卡片列表 + 游标分页。统一它们会改变 Daemon 行为。
- **kind 分类与标签**：Daemon `agent`/`shell`/`monitor`/`workflow` vs Managed
  `child_agent`/`workflow`/`background_shell`/`monitor`/`automation_run`/
  `channel_delivery`。共享层从调用方取展示标签；绝不把一个协议的 kind 映射
  到另一个协议。
- **取消语义**：Daemon `cancelTask`/`controlWorkflowTask` 加用户阻塞两步确认；
  Managed 请求 → 确认 → 提交/恢复，受 `actionCapabilities` 与宿主 `canCancel`
  门控。共享停止按钮只是 `MonitorTaskDetail`、`ShellTaskDetail`、
  `SubagentDetail` 使用的单按停止入口的展示；Managed 保留自己的确认流程。
- **确认展示**：两套确认 UI（Daemon 操作栏提示 + 按钮、Managed 内联确认/继续
  运行）保留各自 markup。
- **协议特有详情内容**：Managed 事件/产物、Daemon workflow 执行图、shell
  运行时输出、子 Agent 转录。
- **计时格式**：Managed `toLocaleString`/`notStarted`；Daemon
  `formatClockTime`/`formatRuntime`。共享字段渲染调用方格式化好的字符串；
  不统一时钟。
- **TUI 文本状态展示**：`TasksStatusMessage.tsx` 的
  `statusClassName`/`statusLabel`/`terminalStatusIcon` 服务键盘列表与详情头
  文本，是与徽章不同的视觉语言；保留。

## 提议的改动

### 新模块 `packages/web-shell/client/tasks-core/`

| 文件                    | 职责                                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task-status.ts`        | `normalizeTaskStatus`（别名映射 `success→completed`、`error→failed`、`canceled→cancelled`、`in_progress→running`；其余值原样通过）、`isActiveTaskStatus`（`running`/`pausing`/`paused`）、`isTerminalTaskStatus`（`completed`/`failed`/`cancelled`）。 |
| `TaskStatusBadge.tsx`   | `Badge variant="outline"` + 共享徽章类 + `data-status={normalizeTaskStatus(status)}`；标签由调用方供入。                                                                                                                                               |
| `TaskStopButton.tsx`    | 单按停止入口；`busy` 同时驱动禁用态与 `common.loading` 标签；空闲标签 `tasks.action.stop`；`onClick` 由调用方供入。                                                                                                                                    |
| `TaskStatusActions.tsx` | Flex 操作行包装（徽章 + 可选停止按钮），经 `children`。                                                                                                                                                                                                |
| `TaskDetailField.tsx`   | 带 `role="group"` / `aria-labelledby` 语义关联的堆叠标签/内容详情字段；`machine` 设 `dir="ltr"`。复杂或带色调内容的自定义字段直接组合共享 CSS 类。                                                                                                     |
| `tasks-core.module.css` | 徽章基础 + 圆点 + 按归一化 `data-status` 键控的色调规则；状态操作行；停止按钮（+hover/disabled）；详情字段/标签/内容。值从两个现有模块逐字复制。                                                                                                       |
| `boundary.test.ts`      | tasks-core 不得导入 daemon SDK、daemon 目录或 managed/messages/artifacts 组件。                                                                                                                                                                        |

徽章色调规则（归一化 `data-status`）：

- `running` → `--agent-blue-500` 混合（逐字来自两个模块）。
- `completed` → `--success-bg` / `--success-color` 混合。
- `failed`、`cancelled` → `--error-color` 混合。
- `paused` → `--warning-color` 混合（来自 `SubagentDetail.module.css`）。
- `pending`、`waiting` → muted 色调（新增；仅 Managed 发出）。
- `degraded` → warning 色调；`recovery_blocked` → error 色调（新增；仅
  Managed 发出）。

当前没有消费方发出的状态（如徽章里的 `pausing`）不设色调规则；适用基础
outline 样式。不做投机性规则。

### 消费方改动

- `ManagedTaskPanel.tsx`：列表与详情徽章 → `TaskStatusBadge`；详情 `<dl>`
  网格 → `TaskDetailField` 列表（标签相同、条件渲染相同、Managed 时钟格式
  相同）；`childStatus` 的终态判断 → `isTerminalTaskStatus`。取消流程、分页、
  事件、产物、焦点管理不变。
- `use-managed-tasks.ts`：`isManagedTaskTerminal` 委托 `isTerminalTaskStatus`
  （保留导出供现有消费方）。
- `TasksStatusMessage.tsx`：`isActive` → `isActiveTaskStatus`；
  `MonitorTaskDetail`/`ShellTaskDetail` 状态操作行 → `TaskStatusActions` +
  `TaskStatusBadge` + `TaskStopButton`；`TaskDetail` 的本地 `DetailField` →
  `TaskDetailField`；自定义详情字段 div 使用共享 CSS 类。删除本地
  `DetailField`。公共导出不变。
- `SubagentDetail.tsx`：状态操作行 → 共享组件；`isRunning` →
  `normalizeTaskStatus(metrics.status) === 'running'`；`statusLabel` 将别名折叠
  委托给 `normalizeTaskStatus`，保留其 `subagent.*` i18n 键。
- CSS：从 `TasksStatusMessage.module.css` 删除已迁移规则
  （`.monitorStatusActions`、`.monitorStatusTag*`、`.monitorStopButton*`、
  `.detailField`、`.detailFieldLabel`、`.detailContent`），从
  `SubagentDetail.module.css` 删除（`.statusActions`、`.statusTag*`、
  `.stopButton*`）。其余规则不动。

### data-status 归一化

共享徽章把归一化状态写入 `data-status`。Daemon shell/monitor 协议发出的每个
状态（`running`、`completed`、`failed`、`cancelled`）本就已是归一化值，现有
断言（`ShellTaskDetail.test.tsx`、`ArtifactPanel.test.tsx`）取值不变。
`SubagentDetail` 的别名状态（`success`、`in_progress`、`error`、`canceled`）
归一化为规范值；被迁移规则之外没有测试或 CSS 读取原始别名属性。

## 设计决策与理由

1. **仅共享展示层。** 数据 hook、协议、权限与取消语义留在各自侧，镜像
   `chat-core` / `sidebar-core` 模式。这保住 managed-host 零 daemon 边界：
   `tasks-core` 只导入 React、UI 原语与 i18n。
2. **调用方供入标签。** 各表面 i18n 键不同（`tasks.*`、`subagent.*`、
   `managed.tasks.*`）；共享组件除停止按钮的两个通用键外不拥有标签文本。
3. **CSS 逐字迁移。** Daemon 像素一致性靠把精确 CSS 值复制进共享模块达成，
   而非重新推导。
4. **Managed 收敛，Daemon 不动。** Managed 徽章获得圆点 + 色调语义，详情字段
   获得堆叠布局；这是预期的可见统一。Daemon 表面渲染完全相同。
5. **不统一 kind。** 合并 kind 分类会跨协议混淆任务类型；标签归调用方所有。

## 约束

- `managed-host.tsx` 传递零 daemon 导入边界（`chat-core/boundary.test.ts`）
  必须保持绿。
- 不新增 i18n 键；不改协议或 API；不回退 Daemon API。
- S1 拥有 `App.tsx` / `ArtifactPanel.tsx` / `ManagedSessionsPage.tsx`；本切片
  不编辑它们。公共组件 API 不变，S1 接线不受影响。
- 租户隔离：Managed 任务读取保持会话作用域（`use-managed-tasks` 身份校验
  不动）。

## 风险

- **迁移期 CSS 漂移**：以逐字复制与现有套件
  （`TasksStatusMessage.test.tsx`、`ShellTaskDetail.test.tsx`、
  `SubagentDetail*.test.tsx`、`ArtifactPanel.test.tsx`、
  `ManagedTaskPanel.test.tsx`）加真实浏览器截图缓解。
- **Managed 视觉变化**：预期内；由前后对比截图覆盖。
- **别名归一化改变 `data-status`**：仅影响 SubagentDetail 别名状态，没有测试
  或剩余 CSS 读取它们。

## 验证计划

1. 单元：新 `tasks-core` 测试（归一化、谓词、徽章 `data-status`/色调、停止
   按钮 busy/disabled、详情字段 `dir`、边界）加上述全部现有套件。
2. `npm run build && npm run typecheck && npm run bundle`。
3. 真实浏览器（Chromium）桌面 1280px 与移动 390px 截图：Daemon shell/monitor
   详情（徽章 + 停止按钮）与 Managed 任务面板（列表 + 详情），同一夹具前后
   对比。
4. 浏览器 E2E 规格：`packages/web-shell/client/e2e/tasks-display-layer.spec.ts`
   （刻意不打 `@smoke`，避免拉长受时限约束的 PR smoke 分片；在本地验证与浏览器
   回归中执行）。

## 验收标准

- Daemon 与 Managed 两侧的状态徽章与详情字段均由 `tasks-core` 渲染；停止入口
  与状态操作行仅由 Daemon 各表面消费（Managed 保留自己的请求 → 确认 → 恢复
  取消流程——见范围边界）。
- Daemon 截图前后像素一致；Managed 徽章显示共享色调 + 圆点，详情字段显示
  共享堆叠布局。
- Daemon 带色调组合的详情标签（resume-blocked / error / stopped-because）保持
  标签为 foreground 色、仅值带色调，与 base 一致；标签只带共享类，结果绝不依赖
  跨模块 CSS 引入顺序。
- 全部现有与新单元测试通过；build/typecheck/bundle 通过。
- `tasks-core` 边界测试与 `chat-core/boundary.test.ts` 通过。
- 没有无能力的控件出现；没有任务类型被跨协议重标签。

## 开放问题

- Daemon 键盘列表与 Managed 卡片列表是否日后共享行原语，推迟到 S1 容器集成；
  本切片刻意把交互模型留在各自侧。
