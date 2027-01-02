# AUTO 审批快照

[English](auto-approval.md) | [简体中文](auto-approval.zh-CN.md)

## 问题与范围

调度器和 ACP Session 分别应用 AUTO 决策。执行状态无法区分策略、本地守卫、分类器升级和人工回退。S1 覆盖 AUTO 直接策略决策及 AUTO 评估，不包含之后的人工答复、健康状态、界面、持久化或统计聚合。

## 设计

- core 的 `autoMode.ts` 报告实际应用的结果，不根据分类器预测。`classifier.ts` 包围现有 fast、thinking 和 main 查询。`sideQuery.ts` 和 `baseLlmClient.ts` 在校验结构前传递解析后的模型和可得响应计数。阶段中的模型标签省略固定端点，最多保留 256 个字符。OpenAI 用量保留明确返回的零值，省略缺失字段。不增加请求、重试或改变权限。不将输入、思维链、说明文本或异常复制进快照。
- `coreToolScheduler.ts` 在对外工具快照上投影 `autoApproval`，不替换 pending 身份检查依赖的内部对象。`tool-call-permission.ts` 为替换输入传递同一审批记录。每次评估有独立 ID，中止或被替代时结束活动阶段。只有当前审批可以应用等待项的决策或在钩子返回后改变调用状态。直接放行使用该次调用的实际审批模式，包括 Plan 下的 AUTO。消费者按会话、调用和审批 ID 覆盖快照，不累加重复帧。
- `acp-tool-batch.ts` 对调度器快照去重；它与独立的 `Session.ts` 路径跳过仅展示为计划的 TodoWrite，通过 ACP 工具更新发送可选 `_meta.autoApproval`，不改变工具状态。仅携带 `_meta.autoApproval` 和/或 `_meta.toolLifecycle` 且无状态/内容/标题/类型/rawInput/rawOutput 的帧属于纯元数据帧：ACP 桥接与 VS Code companion 跳过它；SDK 协议 UI 类型、归一化和 transcript 将它附加到匹配工具块的有界字段上，不创建卡片或拆分文本，并在块尚不存在时暂存快照；daemon TUI 适配器仅把快照注解到已有卡片，绝不新建卡片。普通帧和纯元数据帧使用相同的子代理身份解析规则。旧端可省略或忽略。回退不等于拒绝，批准不等于执行成功。用量缺失表示未知，不是零。

## 风险与范围

- `serve` 的 hosted harness 在工具调用和循环唤醒时调用 `classifyAction`，但不传入 `review`。这些决策不产生 `autoApproval` 快照，因此 Web Shell 无法展示，也不计入会话级 AUTO 统计。
- `packages/qwen` ACP 子进程尚未发送 `_meta.autoApproval` 快照或会话级 AUTO 统计。由于快照是可选字段，daemon 会忽略其缺失并正常降级。
- VS Code companion 在触发工具回调前跳过仅携带 `_meta.autoApproval` 元数据的更新。其工具卡不展示 AUTO 审批进度或决策。
- 对仅含 `totalTokenCount`、缺少 `promptTokenCount` 的占位用量，恢复种子计数（core 与 hosted）及 hosted 最终 token 计数按缺失拆分处理；既有的 ACP `usage_update` 与上下文占用回退到 `totalTokenCount` 的行为保持不变。

## 验收与后续

用定向测试及回环 ACP 冒烟验证快速允许、升级、超时回退、部分用量、取消、并发重评的两种返回顺序、子代理调用 ID 冲突时的隔离与元数据归并。传输丢失可能漏掉中间快照。历史补录及展示不在范围内。
