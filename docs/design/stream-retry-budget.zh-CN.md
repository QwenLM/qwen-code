# 可配置的流式中断重试预算

[English](stream-retry-budget.md) | [简体中文](stream-retry-budget.zh-CN.md)

## 问题与目标

请求在流建立之前失败时，会按七次尝试的指数阶梯重试（#7898）。流在读取过程中被切断——例如网关关闭长连接（#7832）——则由另一个循环恢复，其预算写死在代码里：重放两次、续写三次，等待时间为 1 秒乘以尝试序号。网关频繁切断长 agentic 轮次的运维者无法提高这一预算，而线性等待也不是建连路径采用的策略（#21400 的第 1、3 项）。目标是让这一预算及其延迟可以按模型配置，同时不改变未做任何配置的会话所得到的行为。

## 建议改动

在 `model.generationConfig` 以及 `modelProviders` 下各模型的 `generationConfig` 中，与 `retryInitialDelayMs`、`retryMaxDelayMs` 并列新增四个可选键：`streamReplayMaxRetries`、`streamContinuationMaxRetries`、`streamRetryInitialDelayMs` 和 `streamRetryMaxDelayMs`。它们声明在 `ContentGeneratorConfig` 上，列入 `MODEL_GENERATION_CONFIG_FIELDS`——正是这个列表让 provider 条目的值优先于会话级的值、记录其来源，并在切换 provider 时清除——并且被显式列出重试键的 Qwen Subscription 分支所采纳。设置 schema 与生成的编辑器 schema 对它们做了描述。

旁边的重试模块 `llm-chat-retry.ts` 本就按路由携带限流重试键，它保存路由未设置任何键时所得到的预算——即今天的数值，外加 30,000 ms 的上限，与建连路径一致——并解析当前使用路由的预算。`llm-chat.ts` 中的两个恢复分支改为读取它，而不是写死的对象：重放次数小于 `streamReplayMaxRetries` 时允许重放，续写次数小于 `streamContinuationMaxRetries` 时允许续写，每次等待 `streamRetryDelayMs(attempt)`：从初始延迟起按指数增长、有上限，并带有 `getRetryDelayMs` 已为建连路径应用的 ±30% 抖动。诊断日志记录解析后的预算。

使用默认值时，重放前的等待是 1 秒和 2 秒，与之前相同；续写前是 1 秒、2 秒和 4 秒，而线性等待原本是 1 秒、2 秒和 3 秒。issue 的第 2 项——重放落在 function-call 分块之后的切断——不属于本次改动：它要求消费方缓冲并撤回已交付的调用，目前只有 ACP 会话和托管 harness 做到。

## 范围与消费方

stall 重试预算保持固定：它是防止反复重试同一个卡住的工具调用的保护措施，而不是用来调整大小的预算。准入规则不变——什么可以重放、什么可以续写、哪些错误类别符合条件，都完全按原样判定；只有次数和等待时间可配置。值为 `0` 表示关闭对应路径。

这些键在切断发生时从当前使用的路由读取，因此 provider 条目的值作用于该 provider 的流，轮次中路由切换后采用新路由的值。两个恢复分支之外没有任何代码读取它们：限流阶梯继续使用 `maxRetries`、`retryInitialDelayMs` 和 `retryMaxDelayMs`，针对空输出或畸形输出的无效流预算也未改动。

## 验证与验收

不做任何配置的路由保持今天的行为：重放两次、续写三次，重放前的等待在带抖动的 1 秒和 2 秒之内。路由把 `streamReplayMaxRetries` 设为 `0`、`1` 或 `4` 时，恰好在切断传播前重放相应次数；把 `streamContinuationMaxRetries` 设为 `0` 或 `1` 时，恰好续写相应次数；"not taken" 诊断报告的是该路由的预算。初始延迟为 1,000 ms、上限为 2,000 ms 时，在 +15% 抖动下记录到的等待是 1,150 ms、2,000 ms，之后每一步都是 2,000 ms。解析函数采用路由设置的值，其余保持内置值；模型解析器从会话设置传递这四个键，并让 provider 条目优先。

针对性测试逐一覆盖以上各点：`llm-chat-retry.test.ts` 覆盖解析函数与延迟序列，`llm-chat.retry-backoff.test.ts` 通过 `LlmChat` 覆盖两个恢复分支，`modelConfigResolver.test.ts` 覆盖字段的传递。未针对会切断流的网关运行端到端会话；分支测试用 socket 切断错误驱动真实的恢复循环。

## 状态与开放问题

功能已实现并由上述测试覆盖；名称与默认值是否维持由该 PR 的评审决定。留待后续：#21400 的第 2 项，以及 stall 重试预算是否应当可配置。
