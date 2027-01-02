# 共享侧边栏会话操作菜单

[English](shared-sidebar-action-menu.md) | [简体中文](shared-sidebar-action-menu.zh-CN.md)

## 范围

此前本地会话与托管（含远程 Personal Worker 节点）会话在桌面端菜单上存在分裂：触屏抽屉已共用 `sidebar-core/SidebarActionSheet`，但桌面下拉菜单分成两套——`components/sidebar/SessionActionMenuItems`（耦合了 daemon 分组颜色和固定本地枚举）与 `components/managed/ManagedSessionActions` 里手写的纯文本 `DropdownMenu`。本切片将桌面端会话菜单下沉至 `sidebar-core`，使本地与托管共用同一套容器样式、菜单项排版、分组分割线、危险操作标红和子菜单渲染，不修改后端协议，也不扩大两侧能力集。

## 设计

- 新增 `sidebar-core/SidebarActionMenu`，提供 `SidebarActionMenuContent`（统一 `w-auto min-w-32 max-w-80` 宽度——即托管下拉菜单原有的 8rem 最小值，本地会话菜单保留其历史 12rem 最小宽度——以及 portal `z-index` 样式）和 `SidebarActionMenuItems`，与 `sidebar-core/SidebarActionSheet` 复用同一套后端无关的 `SidebarSheetAction` 数据模型。
- 为 `SidebarSheetAction` 补充可选字段 `description`、`hasSubmenu`、`subActionGroups`、`dataAttributes` 与 `onSelectAnchor`，使桌面子菜单与触屏子页（如本地 PR 操作、托管导出格式）从同一份动作定义渲染，同时严格保持 `sidebar-core` 零 daemon / 零 Managed 后端依赖。
- `components/sidebar/SessionMenu` 与 `components/sidebar/SessionActionMenuItems` 收敛为 `SidebarActionMenuContent` / `SidebarActionMenuItems` 的薄适配器，保留行锚定、分组颜色圆点、禁用原因无障碍属性（`aria-hidden="true"`）及既有项顺序。
- `components/managed/ManagedSessionActions` 合并桌面与触屏为同一份分组动作模型：补齐 16px Lucide 图标、桌面与触屏统一的 `delete` 危险标红、将 HTML / Markdown 导出收拢为紧凑的「导出对话记录」子菜单/子页，并将进行中或失败的生命周期状态改为独立样式化状态头，替代原先混在菜单中的纯文本禁用项。保持既有键盘相邻顺序（`Hooks` 后紧接 `Git`）与 Shadow DOM 焦点交接不变。
- Shadow 宿主的键盘处理按菜单作用域隔离：方向键助手忽略落在自身菜单 DOM 之外的事件，因此 Portal 渲染的子菜单不再被父菜单劫持；子菜单打开时若 Radix 自带聚焦无法穿透 shadow 边界，则由子菜单自行聚焦首个可选项。托管外壳把菜单层级固定在对话框之下，避免关闭中的菜单盖住刚打开的对话框；触屏抽屉在子页内保留状态提示，Back 返回时把焦点还给触发它的动作行。
- 菜单项说明文字不进入可访问名称（名称由 `aria-label` 承载），且保留在可访问树中、通过 `aria-describedby` 关联，读屏会朗读；禁用行不再显示无法打开的子菜单箭头。

## 验收

- `sidebar-core/boundary.test.ts` 验证 `sidebar-core` 零 daemon/Managed 依赖，并验证 `SessionMenu`、`SessionActionMenuItems` 与 `ManagedSessionActions` 均导入 `sidebar-core/SidebarActionMenu.tsx`。
- 单元测试覆盖 `SidebarActionMenu`、`SidebarActionSheet` 内联 `subActionGroups` 子页、`SessionActionMenuItems`、`ManagedSessionActions` 及 `ManagedSessionsPage` 导出失败回传路径。
- 真实浏览器验证确认 Shadow DOM 键盘/指针焦点（`managed-git-menu.spec.ts`）、Hooks 弹窗入口（`managed-hooks.spec.ts`），以及桌面/移动端、浅色/深色主题下本地与托管（含远程节点失败生命周期状态）会话菜单的视觉一致性。
- 全仓构建、类型检查与 lint 全部通过。
