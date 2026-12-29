# 桌面侧栏：全高列表与资源入口

[English](sidebar-compact-s4.md) | [简体中文](sidebar-compact-s4.zh-CN.md)

## 问题

桌面展开时即使关闭读数，底栏也在两列下方常驻一行。收起时设置和更多发生位移。关闭固定读数还会移除 Activity 入口。

## 设计

- `WebShellSidebar` 在桌面展开和收起时都复用 `SidebarRail` 的纵向 Activity、设置、横向三点「更多」。版本留在更多。移动抽屉、显式宿主底栏内容、权限门控和会话行不变。
- 默认桌面网格中列表跨两行。`WebShellSidebar.module.css` 在 `SidebarHealthStrips` 无内容时不预留底部空间。仅有数据且开启 `ui.sidebar.showResourceStrip` 时常驻一行 28–32 px 的正常读数。不增加配置或轮询。
- 有数据且宿主允许 `daemonStatus` 入口时，`DaemonResourcePills` 始终支持悬停或聚焦看摘要、激活看详情。资源压力仅由 Activity 黄点或红点表示。默认「更多」正常时无绿点，仅当 `connection.status === 'disconnected'` 时显示红点。保留独立告警、溢出导航及短窗口键盘访问。
- 固定读数仅保留在会话栏底部单行。收起的首页预览浮层有意不再重复显示固定读数；告警仍会显示，Activity 也仍提供摘要与详情。读数行复用 `data-web-shell-unified-footer` 以沿用紧凑 pill 与关怀模式规则；它不是宿主底栏 API。

## 验收

在相同视口下分别测量开关两态改动前后的实际滚动区。检查焦点、详情跳转、版本、收起、宿主覆盖、手机、关怀模式和大字。无待决问题。
