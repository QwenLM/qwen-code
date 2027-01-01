# S5.2：单次投递重试的副作用

[English](managed-delivery-retry-s5-2.md) | [简体中文](managed-delivery-retry-s5-2.zh-CN.md)

## 范围

扩展 `ManagedStatusApiTest.channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency`，不改变请求或产品行为。仅看 HTTP 响应无法确认重试是否入队。复用 MockMvc、H2 和现有存储层 spy，同时观察入队调用，避免唯一键掩盖重复调用。不验证 MySQL、Harness 执行或外部投递。

## 验收

每次请求前后检查夹具中的两个租户。同一工作区的 `READER`、另一租户、针对他人私有会话的 `OPERATOR` 以及已投递目标被拒后，`ma_delivery` 中的 `planned` 记录和入队调用均为零。`OPERATOR` 重试共享会话投递后，入队一次，唯一记录匹配租户 A、其渠道、共享会话及 `resentDeliveryId`。该记录必须为 `CHANNEL` 投递且保留原始 `segment_id`。重放和幂等键冲突后，记录身份和累计调用次数不变。

两个租户均不保留前四个被拒绝请求所用键的回执。对已投递目标，使用新键返回 `delivery_not_retryable`，复用成功请求的键返回 `idempotency_conflict`（均为 HTTP 409）。
