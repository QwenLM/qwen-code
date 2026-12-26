# Inbox M5：限额与临时限流后的恢复

[English](inbox-m5-quota.md) | [简体中文](inbox-m5-quota.zh-CN.md)

## 决策

保留 `packages/serve/src/inbox/model-pool.ts` 现有实现。与 Autofix 一样，Inbox 区分额度耗尽（`quota`）与临时限流（`rate-limit`），两者都只允许在授权范围内按顺序回退。缺少的回归覆盖是同渠道多个 effort 和跨快照恢复。

停用成员在评估前被跳过，不会出现在 `skipped` 中；`skipped` 只报告因授权、兼容性或可用性失败而被跳过的启用候选。Inbox 通过 `registryRouteKey` 提供路由健康键（认证类型、模型和端点）。选择器的 `modelStates` 则以完整的已授权 Inbox 服务 ID（`inboxRoutes()` 每条路由的 `id`）为键，不使用裸模型名或模型与 effort 的组合。调用方须在选择前将健康状态对应到当前路由。M5 不新增映射服务、时钟、网络请求或执行器，不改 M1 schema。

## 验收

在 `packages/serve` 运行 `npx vitest run src/inbox/model-pool.test.ts`。

- 两类显式故障均不能被 `healthy` 抵消。跳过该服务的两个 effort，保留原因，选择另一端点上已授权的同名模型。
- 清除故障后仍为 `unhealthy` 时不恢复。重新可用后再次选中配置顺序中的首个 effort。调用方通过提供新快照决定冷却何时结束。
- 禁止回退、候选耗尽或备选未获授权时，以 `no-available-candidate` 暂停。不得搜索其他池。
