# Inbox M3：回放维护选模建议（#22553）

[English](inbox-m3-recommend.md) | [简体中文](inbox-m3-recommend.zh-CN.md)

## 边界

`case-plan.ts` 能读取确认偏好，但没有可信的模型池授权和实时兼容快照。`recommendInboxMaintenanceModel` 是仅供观察模式回放的纯函数，不是规划器选项。调用方须提供已校验的 PR 维护作用域、当前确认记录（关闭学习或撤销后传空）、配置池和该作用域的独立授权。旧快照只能复现历史建议。待可信来源能一起刷新这些输入后再接线。

## 决策

复用信号专属偏好优先于工作区默认值的规则。命中记录冲突时不给建议。`flash` 和 `low_cost` 对应显式声明的 `flash` 档，`high_capability` 对应 `high` 档，不按名称猜价格。要求唯一授权池用途为 `maintenance`，并明确提供当前授权服务 ID、兼容且可用的服务 ID 和这些服务共同兼容的 effort；省略 effort 的成员会被跳过，因为建议要求显式兼容的 effort。已有解析器处理健康状态，仅在明确允许时池内回退。只返回池 ID、服务 ID 和 effort，或不给建议。渠道详情不进入提示词，动作、路由和预算不变。

## 验收

在 `packages/serve` 运行 `npx vitest run src/inbox/case-plan src/inbox/model-pool`。检查确定性回放、缺授权、冲突、撤销、档位或用途不符、池耗尽及原有规划行为。
