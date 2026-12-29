# Inbox 案例规划检索已确认偏好（#22553）

[English](inbox-confirmed-preference.md) | [简体中文](inbox-confirmed-preference.zh-CN.md)

## 缺口与范围

管理端能保存和撤销已确认偏好，但案例规划只读取项目知识和经验。Serve 仅为已授权、可处理的 `pr_attention` 维护场景提供建议。不新增存储或 API，不改变路由、权限、候选动作或预算。

## 设计与限制

`daemon-agent-learning` 经 `daemon-agent`、`case-execution` 共享管理存储的工作区读取函数。`case-plan` 在加载项目知识和检查信任后同步读取，不缓存。规划和实时存储访问均要求开启学习。仅接受经检查的快照仍覆盖的创建者事件。排除开发、其他工作区及其他事件。命中信号的专用条目覆盖通用维护条目；同级命中值不一致时不提供建议，也不回退到通用条目。

在已按预算裁剪的提示中只追加不可信、无授权效力的模型偏好枚举和固定元数据。不传原文、令牌或证据 ID。读取失败、作用域失效或剩余字节不足时保留原提示。撤销影响后续读取，不能收回已发送的请求。

## 验收

在 `packages/serve` 运行 `npx vitest run src/inbox/case-plan.experience-budget.test.ts`，使用临时存储与模拟传输。比较确认前、保存后、撤销后的实际模型消息。验证工作区与用途隔离、信号优先级、冲突、关闭学习、失去权限、无效快照和预算回退。
