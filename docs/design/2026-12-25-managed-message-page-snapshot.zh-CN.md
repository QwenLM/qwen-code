# Managed 历史分页快照

[English](2026-12-25-managed-message-page-snapshot.md) | [简体中文](2026-12-25-managed-message-page-snapshot.zh-CN.md)

## 故障与范围

H2 在 `REPEATABLE_READ` 下首次访问各表时建立快照。公开会话查询已读取 `ma_event_stream`。随后提交的投影可以更新已有消息而不改变其首次序号。一个候选仍然返回一行，但 `last_sequence=11` 超过读取方的 `covered_sequence=10`。仅凭共用异常无法区分这种情况与缺行。

## 决策

仅对 H2 历史分页，在首次会话查询中用条件恒假的左连接打开 `ma_message`、`ma_resource` 和 `ma_public_event`。即便历史为空也保留会话行，且不返回正文。等到进度查询才打开仍有竞态。保留公开会话的租户与会话过滤、映射器、404 优先级、游标、字节预算和一致性检查。不重试，不改写入方或 MySQL 隔离级别。

## 验收与风险

在会话查询后用第二个事务一起提交两项更新。要求本次读到旧消息与旧进度，新事务读到两个新值。持久化消息超前于进度时仍须失败。在 H2 和 MySQL 8.4 上运行分页测试。H2 快照行为依赖查询引擎，升级时须保留交错测试。
