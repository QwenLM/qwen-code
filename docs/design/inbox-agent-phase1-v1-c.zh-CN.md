# Inbox Agent 第一阶段：PR 证据（V1-C）

[English](inbox-agent-phase1-v1-c.md) | [简体中文](inbox-agent-phase1-v1-c.zh-CN.md)

## 缺口与范围

[S6](inbox-agent-phase1-s6.zh-CN.md) 需要同步证据，而非摘要或回执。V1-C 提供本地 daemon 适配器，不注册路由、不调度、不接纳。支持 GitHub.com 开发者 PR 归属，包括可合并及已合并通知。仅开放非草稿 PR 的 `pr_attention` 可提供执行证据。可合并及已合并通知仅作为人工复核关联，不触发规划，也不标记完成。证据缺失、歧义或淘汰时等待，绝不算成功。

## 接线与有效性

`events.ts` 和 `collector.ts` 在内存绑定真实观测、运行时和事件版本，持久化及 HTTP 均不增加 URL。重启后等待重新观测。`serve/inbox/pr-evidence.ts` 的 `createInboxPrEvidence({registry,inbox,store,service})` 提供本地 S3 归属 `source(event)` 与预览 `fact(event)`。匹配准确 URL 哈希、编号、来源及全部观测信号，不解析摘要。预览不授予会话权限。

决策、执行和轮次对账前等待 `refresh(c)`。向 S6 传入 `snapshot`、`result`、`targetCurrent`。回执恢复及归档审计不依赖 GitHub。移除、暂停或停机时调用 `invalidate(workspaceId?)`。无自主轮询。不可用时 `refresh` 返回 false。使用 `resolvePr: evidence.source`、`preview: evidence.fact`，并返回 `evidence.refresh(c)` 的布尔结果（回执来自存储）。规划防抖 5 秒后，仅当当前任务及配置修订的刷新返回 true 且 `snapshot(c)` 可用时才扣预算。返回 false、异常或修订过期时即使残留快照也只等待重试。配置修订已过期的待执行决策清除旧批准，回到待规划状态。完整观测允许零线程。每阶段缓存 30 秒，每实例最多 4 个并发刷新，5 分钟内最多 60 次读取；每 PR 各阶段（规划、接纳、按轮次验收）请求间隔 5 分钟，失败也计入。最多 1024 个 worktree、1024 个旁路文件、1 MiB 提示账本。同步检查成本随本地文件数量增加。校验 S4 归属，防范实时会话、旁路文件、克隆看守、cron、配置及运行时代际变化。文件戳是本地失效依据，不是分布式锁。来源未知或扫描超限则阻止。

## 远端证据与验收

仅在受限执行器提供可信同步 `completedTurn(workspaceId, key)`，证明工作区、意图键、回执 ID、会话、实际已完成轮次与对应提示 ID 的绑定，且会话账本独立确认该提示的最后记录为显式匹配 `turnId` 和 `promptId` 的唯一 `completed` 终态后，才允许新的请求提供结果。消费时复查绑定，绝不从字符串相等推断。V1-B 只支持创建，故此依赖留空：running/verifying 无证据且不请求 GitHub。要求全部当前引用、匹配的 head 和末次提交、明确检查、可合并性、评审决定及完整线程 ID。拒绝 GraphQL 分页不全（超过 100 个检查上下文或线程）、错误及未知值。限制并合并读取，接纳前再次刷新。采样后仍可能发生远端变化。用临时仓库、受控 `gh`、真实账本和任务存储验证，覆盖失效竞态及预览零网络。daemon 联调与受限执行验证由 V1-A/B 负责。
