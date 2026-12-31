# AUTO 审批快照

[English](auto-approval.md) | [简体中文](auto-approval.zh-CN.md)

## 问题与范围

调度器和 ACP Session 分别应用 AUTO 决策。执行状态无法区分策略、本地守卫、分类器升级和人工回退。S1 覆盖 AUTO 直接策略决策及 AUTO 评估，不包含之后的人工答复、健康状态、界面、持久化或统计聚合。

## 设计

- core 的 `autoMode.ts` 报告实际应用的结果，不根据分类器预测。`classifier.ts` 包围现有 fast、thinking 和 main 查询。`sideQuery.ts` 和 `baseLlmClient.ts` 在校验结构前传递解析后的模型和可得响应计数。不增加请求、重试或改变权限。不将输入、思维链、说明文本或异常复制进快照。
- `coreToolScheduler.ts` 在对外工具快照上投影 `autoApproval`，不替换 pending 身份检查依赖的内部对象。`tool-call-permission.ts` 为替换输入传递同一审批记录。每次评估有独立 ID，中止或被替代时结束活动阶段。消费者按会话、调用和审批 ID 覆盖快照，不累加重复帧。
- `acp-tool-batch.ts` 对调度器快照去重；它与独立的 `Session.ts` 路径跳过仅展示为计划的 TodoWrite，通过 ACP 工具更新发送可选 `_meta.autoApproval`，不改变工具状态。仅携带 `_meta.autoApproval` 且无状态/内容/标题/类型的帧属于纯元数据帧：ACP 桥接与 IDE/TUI 适配器跳过它，SDK 协议 UI 类型、归一化和 transcript 将它附加到匹配工具块的有界字段上，不创建卡片或拆分文本，并在块尚不存在时暂存快照。旧端可省略或忽略。回退不等于拒绝，批准不等于执行成功。用量缺失表示未知，不是零。

## 验收与后续

用定向测试及回环 ACP 冒烟验证快速允许、升级、超时回退、部分用量、取消、pending 重评、调用隔离与元数据归并。传输丢失可能漏掉中间快照。历史补录及展示不在范围内。
