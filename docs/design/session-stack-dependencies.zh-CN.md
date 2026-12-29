# Stack 依赖满足度（A4）

[English](session-stack-dependencies.md) | [简体中文](session-stack-dependencies.zh-CN.md)

## 问题与范围

`session-stack-lifecycle.ts` 为同步选择一个上游，不能据此判断所有直接前置依赖是否已合并。本独立 Web Shell 切片不增加 UI、Daemon 字段或协议，不做分支匹配或绑定选择。结果不代表当前 PR 可合并、基线新鲜或需要改目标分支。

## 决策

`packages/web-shell/client/components/sidebar/session-stack-dependencies.ts` 的 `evaluateStackDependencies` 按直接依赖边逐条接收输入，包括未解析的边。A1 负责解析，A2 负责精确绑定。调用方提供限定范围的候选 PR，而非整个会话目录。丢弃未解析边会误报满足。

按输入顺序保留每条边及原因，即使会话 ID 重复。排除仅评审的 PR。没有交付候选时为未知（`missing-pr`）；多个候选时也为未知（`ambiguous-pr`），即使全部合并。唯一候选缺少状态时仍为未知（`missing-state`）。唯一候选已合并才满足；仍开放或关闭未合并均阻塞。已知阻塞优先于未知，但保留未知明细。仅非空且全部满足时汇总为满足；无边返回 `undefined`。

## 组装声明

`assembleStackDependencyEdges(sessions, target)` 读取原始摘要，不依赖会丢弃未解析边的关系图。调用方传入单一运行时的完整目录，只在已知且相同的工作区匹配。每条 create/worktree 交付按 HTTPS 主机、仓库及编号解析单条 A2 引用。两端都排除 review 来源及 review/verify 角色。按 PR 身份去重；两个不同前置 PR 可以属于同一会话。归属缺失或歧义时保留 `upstreamPrRef`，`upstreamSessionId` 为空串（不可导航），不猜测会话。

目标会话内另一条交付可以满足 PR 引用，但不构成会话自环。保留 `upstreamPrRef`，`upstreamSessionId` 留空。若还有其他归属，即使其快照显示已合并，引用也存在歧义。

精确解析成功只替代所属会话的粗粒度 ID。追加其余去重、非自身的 `dependsOnSessionIds`，包括缺失的行。与 A1 一致，先统计交付再比较仓库；唯一但仓库不符的绑定不提供证据。不从同步分支推断额外前置依赖。A5 可直接展示评估结果，A7 仍需独立的冲突与更新证据。

## 验证与后续

在 `packages/web-shell` 执行 `npm test -- client/components/sidebar/session-stack-dependencies.test.ts`。验收双父均合并、阻塞与未知混合、汇总不受顺序影响、歧义时不任取绑定。另跑 `npm test -- client/components/sidebar/session-stack-dependency-edges.test.ts` 验证混合声明、多 PR 归属、分叉和工作区隔离。不计划改动传输协议。
