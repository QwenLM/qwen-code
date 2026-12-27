# Inbox M5：限额与临时限流后的恢复

[English](inbox-m5-quota.md) | [简体中文](inbox-m5-quota.zh-CN.md)

## 决策

保留现有回退算法，并补充跳过停用成员以及限额/限流回归覆盖。与 Autofix 一样，Inbox 区分额度耗尽（`quota`）与临时限流（`rate-limit`），两者都只允许在授权范围内按顺序回退。

停用成员在评估前被跳过，不会出现在 `skipped` 中；`skipped` 只报告因授权、兼容性或可用性失败而被跳过的启用候选。Inbox 通过 `registryRouteKey` 提供路由健康键（认证类型、模型和端点）。选择器的 `modelStates` 则以完整的已授权 Inbox 服务 ID（`inboxRoutes()` 每条路由的 `id`）为键，不使用裸模型名或模型与 effort 的组合。调用方须在选择前将健康状态对应到当前路由。M5 不新增映射服务、时钟、网络请求或执行器，不改 M1 schema。

对于已启用成员，即使模型或推理档位同时不兼容，显式的 `config-invalid` 也会终止选择。仅有兼容性问题时仍允许在授权范围内回退。

## 验收

在 `packages/serve` 运行 `npx vitest run src/inbox/model-pool.test.ts`。

- 两类显式故障均不能被 `healthy` 抵消。跳过该服务的两个 effort，保留原因，选择另一端点上已授权的同名模型。
- 清除故障后仍为 `unhealthy` 时不恢复。重新可用后再次选中配置顺序中的首个 effort。调用方通过提供新快照决定冷却何时结束。
- 禁止回退、候选耗尽或备选未获授权时，以 `no-available-candidate` 暂停。不得搜索其他池。
