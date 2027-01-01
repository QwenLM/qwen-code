# Inbox M7：观察模式建议

[English](inbox-m7-observation.md) | [简体中文](inbox-m7-observation.zh-CN.md)

## 边界

`case-plan.ts` 仅在 `observe` 模式下调用 `completeInboxDecisionWithUsage` 并在模拟计划返回中可选附带脱敏的 M6 `usage`；非 observe（`assist` / `automatic`）模式继续调用 `completeInboxDecision`，返回与执行契约完全不变。`case-execution.ts` 对模拟计划执行 hold，不提交提案。模拟既不是真实结果，也不是人工反馈。仅在原 hold 前，通过 `daemon-agent.ts` 接入的独立同步回调传递当前案例和设置版本对应的有效 observe 建议（含可选脱敏 `usage`）。记录失败不得影响 hold。episode、回放、晋级、执行、outcome、SDK 和 HTTP 读取路径均不消费此日志。

## 生命周期与作用域

> 已由 [M8](inbox-m8-observation-visibility.zh-CN.md) 演进：M8 在保持 M7 采集边界、非执行与数据最小化不变量的基础上，增加了有界 `0600` 持久化存储（`*.observations.json`）、离线撤权清理、只读 `GET /daemon/inbox/agent/learning/observations` 路由、TypeScript SDK 与 Web Shell 可视化面板。

`daemon-agent-learning.ts` 按实例维护内存日志。第二份审计文件可能在学习删除中途崩溃或离线撤权后残留，因此重启即丢弃观察。仅保留工作区 ID、案例 UUID 和版本、本地时间戳、动作、可选派发剧本、枚举化 PR 信号及可选脱敏 M6 `usage`（`configuredModel`、`responseModel`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`）。畸形用量会被丢弃但不影响有效观察入账。绝不复制模型文本、`reason`、`expectedOutcome`、思考内容、价格猜测、外部证据、会话 ID 或凭证。

在写入、按作用域读取及复核时，按当前本地信任、授权范围、学习开关、retentionDays 和全局 maxEpisodes 清理。有效模式为 `off` 时清空日志，包括因模型撤权而临时停用的情况。过期按需处理，无法感知两次检查之间的瞬时变更。读取返回独立副本。仅在 episode 删除成功后清理对应观察，即使删除的 episode 数量为零也要清理。删除失败时保留观察记录。`deletedCount` 仅统计 episode。删除之后才完成的计划若仍获授权，视为新观察。

## 验收

使用临时设置、模型替身和协议 fetch 桩。检查 observe 模式脱敏用量透传、非 observe 契约不变、畸形用量剥离、非法回复、关闭学习、撤权、作用域隔离、容量、过期、删除和重启。验证回调先于 hold，即使回调抛错也不留下可执行计划，且 episode 历史为空。
