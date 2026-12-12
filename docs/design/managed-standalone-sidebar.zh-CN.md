# Managed 网关侧栏（S7）

[English](managed-standalone-sidebar.md) | [简体中文](managed-standalone-sidebar.zh-CN.md)

## 问题与范围

只有 `ManagedStandaloneApp.tsx` 的 `managedOnly` 启动路径需要自带侧栏。扁平列表缺少工作区分组、拖宽与移动抽屉。保持宿主槽位、`hostSessionOnly`、ACP、双轨、对话控件和 provider 契约不变。不引入 Daemon 外壳，不提供后端不支持的排序或全文搜索。

## 设计

在网关子树内部标记入口，不改变宿主 API。在 `ManagedSessionsPage.tsx` 将既有导航内容交给 `ManagedStandaloneSidebar`，使用 `ManagedWorkspaceNavigation` 与共享会话行。复用 `SidebarShell`、`SidebarHeader`、折叠按钮和拖宽 hook。紧凑抽屉在选择、点击遮罩或按 Escape 时关闭，不取消回合、不抢嵌套弹窗事件。对话保持挂载。焦点在行菜单按钮上时 Escape 关闭抽屉，但输入法组合期间除外。退出触屏模式会卸载操作面板并清除触发按钮引用，回到窄屏后不会重开旧菜单。

触屏无法悬停查看详情，因此触屏会话行在标题下显示生命周期状态或运行阶段。使用 `SearchDialogShell` 搜索标题。保留单一分页查询与归档切换：外部归档槽不接收 `titleQuery`，完整归档工具栏要求未支持的筛选。复用共享列表反馈。在 `ManagedSessionActions.tsx` 使用 `SidebarActionSheet` 承载触屏操作，沿用桌面权限和确认规则。

## 验收

运行定向 Vitest，并以 Vite 和 Chromium 验证桌面、手机宽度。检查仅网关启用、拖宽、折叠、新建、刷新、归档懒加载、标题过滤、触屏重命名与抽屉关闭。使用夹具响应，不使用生产凭据。仓库构建和依赖门禁由集成负责。
