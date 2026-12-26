# 左栏待处理会话目录

[English](sidebar-action-catalog.md) | [简体中文](sidebar-action-catalog.zh-CN.md)

## 问题与范围

左栏可见行遗漏折叠的子会话、未展开工作区和后续页。S3 只提供当前 daemon 的会话摘要，不渲染界面、不判定待办、不按 PR 去重、不轮询 GitHub，也不逐个请求 PR。

## 契约

`packages/web-shell/client/components/sidebar/use-session-action-catalog.ts` 中的 `useSessionActionCatalog` 接收 `enabled`、`client`、`scopeKey`（主机和授权代次）、展示筛选前已授权的 `workspaces`、可选 `lockedWorkspaceCwd`，以及 `includeStandalone`（由调用方检查能力和跳转权限）。只纳入路径为绝对路径的可信工作区。传入 `organizationEnabled` 和 `sortBy` 以匹配 Activity 的 `organized/all` 查询和排序。共享缓存按客户端隔离，不同 daemon 和授权上下文应使用不同客户端。已挂载的 Hook 观察到同一客户端的 `scopeKey` 变更后，不再复用该客户端的首页。锁定工作区时也排除独立会话。仅传入当前作用域的 `sessions` 和 `standaloneSessions` 作为权威侧栏快照。快照可能仅覆盖前几页，缺席不代表删除。

返回 `entries`、`loading` 和 `partial`。按每项的 `session` 和 `workspaceCwd` 跳转；归属缺省代表独立会话，不能使用其私有工作目录。按归属和会话 ID 标识会话。仅当视图已启用且两个标志都为假时，空列表才表示确定无结果。

## 读取与一致性

工作区各页均使用工作区限定路由，缓存首页和重试也不例外。不得将旧路由的游标带入限定路由的分页查询。启用时优先复用共享目录中兼容的新鲜（1,500 ms）或在途工作区首页，再通过 SDK 补齐未归档页（每页 100 行）。每个来源串行跟随不透明游标，含独立会话最多四个来源并发。不按父子关系、来源类型或可见性筛选。失败时保留已成功的页。异常、归属不符、截断、实时合并失败或游标循环均标记 `partial`。

清理时取消请求，渲染时隐藏其他代次结果。用当前侧栏摘要覆盖遍历结果；较新活动优先，同时间以当前输入为准，包括归档变更。新发起且完整读完的遍历仅用请求开始时的侧栏快照排除被权威列表排除且未变化的旧行；遍历期间新增或更新的会话仍保留，而截断、失败或复用缓存的读取保留未覆盖的行。这不是原子快照。限定工作区的首页更新会连同查询参数通知目录：兼容的首页直接增量应用，带过滤、分组或不同排序的首页只触发该工作区一次无过滤补扫。成员变更或重试时递增 `refreshKey`；没有定时器，也不为后续页单独建立实时通道。

## 验收

在 `packages/web-shell` 运行 `npm test -- components/sidebar/use-session-action-catalog.test.ts`。验证禁用零请求、作用域与锁定隔离、首页复用、子会话和独立会话分页、并发上限、部分结果、过期响应与并发更新。消费者接线与跳转验证由集成负责。
