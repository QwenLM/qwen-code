# 在 Qwen 会话内流式展示 Codex

[English](codex-session-streaming.md) | [简体中文](codex-session-streaming.zh-CN.md)

## 问题和范围

会话适配器等到消息完成才展示，并将原始推理混入摘要。一次性执行器只报告轮次结果。保留两条传输路径、权限、临时线程策略和现有面板；不新增会话、设置或续聊。

## 设计

`codex-app-server.ts` 和 `codex-subagent-executor.ts` 共享每轮独立的条目处理逻辑。分发前匹配线程与轮次，包括早于启动应答的通知。按条目和摘要序号跟踪进度。只流式转发 `item/agentMessage/delta` 与 `item/reasoning/summaryTextDelta`，不透传原始推理或完整工具载荷。完成时补缺失后缀，旧版则补整段。追加式预览无法撤回改写；以完成的 `final_answer`（否则用未标阶段的答案）为准，不把预览或旁白当答案。

命令、文件和 MCP 生命周期映射到会话步骤或成对的 Agent 工具事件。最终工具响应带有可选的 `success`，明确失败时记录错误，避免回放误报成功；未提供时保留原有行为。`SubAgentTracker` 将 `STREAM_TEXT` 和工具归入父调用。`SubAgentPanel` 优先展示结构化结果而非混合实时内容。默认主会话过滤子事件。`SubagentDetail` 订阅由 JSONL 记录和流式旁路文件支持的虚拟会话。实时订阅会跳过已流式展示的轮次记录，因此在 Codex 结束时仅重连一次详情，即便错过最后的流式写入也能恢复权威答案。`session-agent-live-runs` 展示 Codex 摘要，不展示其他程序的思考内容。

## 验收

中途暂停 fixture：完成前即可观察到预览和运行中的工具。检查交错 ID、摘要隐私、仅完成时展示的对端、失败和取消。迟到帧不能改变结果或留下运行中的工具。验证两个 Web Shell 消费方和既有审批测试。无待定协议变更。
