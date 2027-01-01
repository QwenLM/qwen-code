# 托管工作区侧栏排序

[English](2026-12-31-managed-workspace-order.md) | [简体中文](2026-12-31-managed-workspace-order.zh-CN.md)

## 问题与范围

原侧栏先按名称确定槽位，再按 Daemon 顺序填入本地目录。托管分组缺少拖拽和菜单操作。混合模式支持自由穿插，独立模式支持托管排序。不改变发现分页、默认工作区或会话选择。

## 数据归属

- `WorkspaceOrderController` 提供 POST `/api/agent/web-shell/v1/workspaces/order/query` 和 `/set`，使用 `workspaceIds`，通过 `capabilities.workspaceOrder` 声明。`ManagedWorkspaceOrderStore` 在 V31 `ma_actor_workspace_order` 按租户和用户保存偏好，写入时去重并过滤不可读或已移除的 ID，读取时复查权限，最多接受 1000 个、每个最长 128 字符的 ID。未认证返回 401。并发保存按最后写入生效并返回 200；409 仅用于并发删除导致无行可更新的情况。刷新后恢复，不实时同步。仅旧服务使用按提供方隔离的浏览器降级存储。服务端空数组重置顺序。读取只做过滤（已撤权授权与已移除工作区都不返回），下一次保存才丢弃这些 ID；因此在未保存前恢复的工作区仍保留原位置。
- 本地目录仍归 Daemon 管理。`use-mixed-workspace-order.ts` 按 Daemon 和托管提供方隔离浏览器布局，只存可重复的 `local` / `managed` 标记。不向 Java 发送本机路径，不迁移实验版标识列表。
- `MixedWorkspaceList.tsx` 与 `SessionSortMenu.tsx` 共用展示算法：默认按名称确定槽位，有保存布局则按来源分别填入排好序的行。跳过多余槽位，剩余行追加；发现列表变化不触发写入。重排时保留未加载页中托管工作区 ID 的已保存索引。本地项目列表完整，因此只向 Daemon 提交当前项目的路径。提供方未启用工作区绑定时，本地项目仍可排序。

## 交互与验收

`ManagedWorkspaceNavigation` 在 React Portal 内部处理投放。拖拽和上移、下移一次只移动一行，比较操作前后的可见子序列。仅布局变化时零写请求；否则只写相对顺序变化的一端，成功后保存布局。写入失败或取消时保留原布局并恢复原顺序，不做补偿写。单侧读取失败不阻塞另一侧。搜索和筛选期间禁用排序。

验证双向投放、触屏操作、刷新、账户隔离、分页、空顺序、未启用工作区绑定或移除项目后的本地排序，以及写入失败或取消。Java 契约、访问控制与迁移单独验证。跨设备布局和并发编辑合并不在范围内。无待决问题。
