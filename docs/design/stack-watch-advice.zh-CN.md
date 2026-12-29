# Stack 的 Watch and Fix 建议（A7）

[English](stack-watch-advice.md) | [简体中文](stack-watch-advice.zh-CN.md)

## 问题与范围

Session Overview 统计上游阻塞，PR 看守检测单个合并冲突。两者都不能证明下游冲突来自根节点。A7 只提供 Web Shell 独立策略，不改变看守执行或界面。

## 决策

`packages/web-shell/client/components/autofixPr/stack-watch-advice.ts` 接收单个活跃成员的归一化事实。A4 负责聚合。调用方须确认受影响链根节点的当前冲突，并基于同一快照判定成员冲突。只有 `confirmed-inherited` 表示冲突全部来自该根节点。混合、过期或不确定的归因均不满足条件。`DIRTY`、同时冲突、路径重叠都不是证明。

- 根节点确认冲突时先核查根节点。只有证实继承的下游成员才可收到针对该冲突的等待建议。否则，如有自身冲突，仍须核查。
- 确认上游更新时，另行建议由原维护会话复核。仅与创建时的 SHA 不同不足以判定更新。不查找或调度会话。
- 两类提示均不限制 CI、Review 或看守调度。不操作 Git、不合并、不转移维护权、不持久化。

## 验收与后续

同目录 Vitest 覆盖根优先、证据不完整、独立冲突和并发更新，仅用数据验证。传入 A5 使用的当前 A4 汇总 `dependencies`，并将与已证实上游冲突精确对应的 `StackDependencySummary.edges` 条目作为 `conflictEdge` 传入。要求汇总为阻塞且边对象属于此汇总：会话 ID 可重复，复制或过期的边不能证明归属。刷新汇总后须重新绑定证据。只有 `blocked` / `open` 且两项证明齐全时才可建议等待。已关闭、未知、缺失或已满足的边均不足以建议等待。满足依赖只表示已交付，不代表可合并。根冲突核查与已证实的更新保持独立。使用混合 A4 边验证。证据采集和展示不属于本策略。
