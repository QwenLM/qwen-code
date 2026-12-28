# Web Shell 事件收件箱编号（S2）

[English](inbox-number-s2.md) | [简体中文](inbox-number-s2.zh-CN.md)

## 问题与范围

本地卡片复用会话槽位，使用浏览器指纹而非 daemon 版本。即使工作区、会话和类型唯一，也可能对应上一次事件。S2 只改 Web Shell；编号、持久化与 SDK 查询归 S1。

## 设计

- `EventInboxPanel` 通过 `requestRest` 调用 `GET /daemon/inbox`，提供可折叠的只读列表。展开或手动刷新时整批读取，不逐卡请求。直接在 daemon 记录和 `InboxAgent`、`InboxAskDrawer` 的分析来源上展示编号。不按近似身份关联本地卡片、已解决快照或操作。
- `InboxNumber` 只接受正安全整数。完整的 `E123` 搜索（不区分大小写）绕过本地筛选，短暂防抖后调用 `getInboxEvent(123)`，要求响应编号一致。按客户端、作用域和查询隔离响应。当前与历史结果只提供复制，不提供变更操作或连接会话。复制复用共享的剪贴板回退以支持非安全 HTTP。
- 分享当前挂载路径下的 `/event-inbox?inboxEvent=E123`，排除其他参数和片段。在页面 URL 保留当前编号，使刷新与浏览历史都能恢复；退出精确搜索时只移除该参数，且不跨 daemon 目标携带编号。指定 daemon 覆盖参数时不生成链接。深链接优先于自动打开决策页。保留 `#123` 普通搜索。在 `event-inbox-messages` 本地化控件和错误。

## 验收与风险

测试移动端和桌面可达性、复制成功与失败、缺失 SDK 或编号、过期响应、错号、安全整数边界和历史链接。旧 daemon 保留本地搜索。编号仅在单个 daemon 内有效；分享要求访问同一 daemon。在堆叠分支核验 S1 响应结构和历史保留，不自行重建。
