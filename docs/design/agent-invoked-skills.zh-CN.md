# Agent 调用的技能

[English](agent-invoked-skills.md) | [简体中文](agent-invoked-skills.zh-CN.md)

## 问题与范围

`SubAgentTracker` 将 Agent 调用 ID 作为 `parentToolCallId` 写入实时子调用。工作区使用摘要模式：桥接层移除子帧和 `toolCalls`，持久化会剥离嵌套参数。仅凭工具名不能区分发现与调用。Session Workflow 的 `skills` 没有调用 ID。这些信号都不能证明技能启动了任务。

## 设计

在 core 的 `agent.ts` 中，仅从真实 `TOOL_CALL` 事件将 `{ callId, skill }` 记入所属 `AgentResultDisplay.skillCalls`。排除查询、无效或疑似凭据的名称和缺失 ID。最多保留 32 对，名称最长 128 字符，ID 最长 256 字符；超长时忽略而非截断身份。列表不存参数或结果。`chatRecordingService.ts` 清空 `toolCalls`，但在父级 `task_execution` 结果上保留此列表。ACP、`DaemonSessionProvider.tsx` 投影和 SDK 的 `transcript.ts` 摘要白名单保留此列表，不保留子帧。

Web 的 `agentSkillCalls(parent)` 每次只读一个 Agent（`agent` 或旧名 `task`）。合并其记录列表和父 ID 精确匹配、具有自动 Skill 调用元数据的直接 `subTools`。即使提供方复用子调用 ID，SDK 归并和 Web 合并也区分并行 Agent。在该父调用内按子 ID 去重，可见证据中名称冲突时忽略。不按名称、提示、时间或 Agent 路径关联。调用方按会话隔离父对象。空列表表示未知，不代表执行次数为零。

## 限制与验收

验证交错父调用、同名重复调用、重复帧、独立会话复用 ID、发现、异常及旧数据、完整实时更新与摘要回放。摘要证据随父结果到达，不新增实时流。不重建快照之后的分离执行活动。请求不证明激活成功。不改模型、工具 schema、计时、展示、导出和 Harness。无待定协议决策。
