# Stack 依赖满足度（A4）

[English](session-stack-dependencies.md) | [简体中文](session-stack-dependencies.zh-CN.md)

## 问题与范围

`session-stack-lifecycle.ts` 为同步选择一个上游，不能据此判断所有直接前置依赖是否已合并。本独立 Web Shell 切片不增加 UI、Daemon 字段或协议，不做分支匹配或绑定选择。结果不代表当前 PR 可合并、基线新鲜或需要改目标分支。

## 决策

`packages/web-shell/client/components/sidebar/session-stack-dependencies.ts` 的 `evaluateStackDependencies` 按直接依赖边逐条接收输入，包括未解析的边。A1 负责解析，A2 负责精确绑定。调用方提供限定范围的候选 PR，而非整个会话目录。丢弃未解析边会误报满足。

按输入顺序保留每条边及原因，即使会话 ID 重复。排除仅评审的 PR。没有交付候选时为未知（`missing-pr`）；多个候选时也为未知（`ambiguous-pr`），即使全部合并。唯一候选缺少状态时仍为未知（`missing-state`）。唯一候选已合并才满足；仍开放或关闭未合并均阻塞。已知阻塞优先于未知，但保留未知明细。仅非空且全部满足时汇总为满足；无边返回 `undefined`。

## 验证与后续

在 `packages/web-shell` 执行 `npm test -- client/components/sidebar/session-stack-dependencies.test.ts`。验收双父均合并、阻塞与未知混合、汇总不受顺序影响、歧义时不任取绑定。待稳定上游输入后再接入 A5/A7，不计划改动传输协议。
