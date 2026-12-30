# 桌面侧栏：全高列表与资源入口

[English](sidebar-compact-s4.md) | [简体中文](sidebar-compact-s4.zh-CN.md)

## 问题

桌面展开时即使关闭读数，底栏也在两列下方常驻一行。收起时设置和更多发生位移。关闭固定读数还会移除 Activity 入口。

## 设计

- `WebShellSidebar` 在桌面展开和收起时都复用 `SidebarRail` 的纵向 Activity、设置、横向三点「更多」；「更多」仅在有内容时显示，其重复的设置项由 [sidebar-settings-s71](sidebar-settings-s71.zh-CN.md) 移除。版本留在更多。移动抽屉、显式宿主底栏内容、权限门控和会话行不变。
- 默认桌面网格中列表跨两行。`WebShellSidebar.module.css` 在 `SidebarHealthStrips` 无内容时不预留底部空间。仅有数据且开启 `ui.sidebar.showResourceStrip` 时，正常字号下常驻一行 28–32 px 的正常读数；关怀模式保留更大的最小热区。不增加配置或轮询。
- 有数据且宿主允许 `daemonStatus` 入口时，桌面图标栏的 `DaemonResourcePills` 无需开启固定读数也支持悬停或聚焦看摘要、激活看详情。在 Activity 可用的桌面图标栏中，非正常压力由 Activity 显示唯一的黄点或红点，显式宿主底栏展开时同样如此；默认紧凑布局正常态不显示健康点，显式宿主底栏展开时正常态保留原有底栏状态点。固定读数 pill 仍保留自身告警配色；移动抽屉沿用原有状态指示与告警。默认「更多」正常时无绿点，仅当 `connection.status === 'disconnected'` 时显示红点。保留独立告警、溢出导航及短窗口键盘访问。
- 默认紧凑桌面布局中，固定读数仅保留在会话栏底部单行；显式宿主底栏内容和移动抽屉沿用原有水线位置。收起的首页预览浮层有意不再重复显示固定读数；告警仍会显示，Activity 也仍提供摘要与详情。读数行复用 `data-web-shell-unified-footer` 以沿用紧凑 pill 与关怀模式规则；它不是宿主底栏 API。

## 验收

在相同视口下分别测量开关两态改动前后的实际滚动区。检查焦点、详情跳转、版本、收起、宿主覆盖、手机、关怀模式和大字。无待决问题。
