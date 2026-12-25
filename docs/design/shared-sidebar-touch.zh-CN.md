# 共享侧栏触屏操作

[English](shared-sidebar-touch.md) | [简体中文](shared-sidebar-touch.zh-CN.md)

## 范围

触屏行打开操作面板和恢复焦点不应依赖 Daemon 会话数据。原样复用 `useLongPress` 和 `useTouchSidebarActions`，混合设备上的触摸手势仍独立于主指针类型。移动侧栏外框仍由 `App.tsx` 管理，包括尺寸变化、滚动锁定与其他浮层的 Escape 仲裁。本次不改 Managed 导航。

## 设计

`sidebar-core/SidebarActionSheet` 接收目标标识、标题、可选详情、有序操作、可选异步子页和焦点返回元素。关闭过程中保持挂载。复用 `Drawer` 的作用域 portal，保留浮层选择器、触摸滚动和堆叠顺序。`SessionActionSheet` 为侧栏和 PR 页头提供 Daemon 详情及分组控件。共享组件不取数据，也不推断权限。

## 验收

测试不带会话数据的操作面板。即使父层清空触发元素引用，Escape 仍应将焦点恢复到仍在 DOM 的触发元素；交接对话框时仅执行一次且不抢回焦点。目标变化后忽略迟到的子页加载结果。运行触屏及浮层回归、长按、分组和重命名移动浏览器流程、managed-host 边界测试和构建，以及全仓构建和类型检查。
