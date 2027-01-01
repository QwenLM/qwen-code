# 共用侧栏会话行

[English](shared-sidebar-row.md) | [简体中文](shared-sidebar-row.zh-CN.md)

## 问题与范围

Daemon 侧栏和 Managed 工作区导航共用 CSS，却分别实现可聚焦的会话行和标题。单侧改动容易导致对齐或键盘交互不一致。第一步保留现有行为，不替换独立页面的扁平导航、归档行或多选行。

## 决策

将 `SessionRow` 和标题提取到 `client/sidebar-core`。`WebShellSidebar` 和 `ManagedSessionNavigationRow` 提供选中态、运行态、状态指示器和尾部控件。沿用现有 CSS、详情浮层和 DOM 顺序。转发真实 div 的 ref 和宿主事件，保证浮层触发和触屏手势仍然有效。Daemon 长按、编辑、会话树控件和额外状态语义留在共享视图之外。Managed 保留阶段映射和操作权限。不引入后端依赖，不新增请求或修改协议。

## 验收

在两个使用方验证选中和运行状态切换、长标题、键盘选择、菜单事件隔离和悬停详情。验证 Daemon 触屏操作、行内重命名、会话树控件以及 Managed 宿主依赖边界。共享会话行不得新增包裹层或改变焦点目标。

## 桌面操作菜单增量

上面的第一切片只共享了行与标题。本增量共享两端本就同形的桌面操作菜单表面：`SessionActionsSlot`（尾部 `sessionActions` 包裹层，把单击、双击和键盘事件与行隔离）与 `SessionMenuTrigger`（`sessionActionButton` 省略号按钮，转发 ref 使 Radix `asChild` 继续持有焦点与 ARIA）。`WebShellSidebar` 的桌面默认与最近会话动作组同时使用两者；`ManagedSessionNavigationRow` 使用动作槽，`ManagedSessionActions` 的侧栏形态使用触发器。

菜单内容、条目权限、禁用态、无障碍名称和菜单容器仍归各使用方：Daemon 保留行内置顶/重命名/导出/删除按钮、portal 样式和触屏 Action Sheet 分支；Managed 保留生命周期能力门控和带会话名的无障碍名称。两处刻意对齐：Managed 动作槽现在也拦截双击（Managed 行上游没有双击消费方），Daemon 触发器图标与 Managed 一致带上 `aria-hidden`（按钮本身已有无障碍名称）。触屏 Action Sheet、长按、行外框、工作区分组和搜索均未改动。

本增量验收：两个入口悬停行时露出同形触发器；点击或键盘激活打开各自菜单且不选中行；Escape 关闭并归还焦点；触屏激活保持各端既有路径（Daemon Action Sheet、Managed 下拉）。单测钉住动作槽的手势隔离与触发器的 ref/ARIA 转发；Managed 宿主依赖边界必须仍然通过。
