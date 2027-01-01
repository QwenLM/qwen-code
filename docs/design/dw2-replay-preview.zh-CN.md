# Dynamic Workflow S5a：恢复预览

[English](dw2-replay-preview.md) | [简体中文](dw2-replay-preview.zh-CN.md)

## 问题与范围

历史和任务详情会直接发送控制请求。「重试失败路径」容易让人误以为只有失败的工作才会再次执行。在发送前解释所选操作，不改运行器、journal、run-saved、预算、提示词和运行后报告（S5b）。

## 契约与设计

- `workflow-run-registry.ts` 的 `resume` 需要暂停中的在线句柄：继续调度，不发起新的重放。历史快照不能在线继续。
- `acpAgent.ts` 的 `retry` 沿用原运行 ID，`rerun` 新建运行。两者使用原参数，优先使用当前可读路径中的脚本，再回退到保存的源码。两种确认框都提示不会沿用上次的单次资源上限和默认模型选择。重跑不复用。
- `workflow-journal.ts` 和 `workflow-orchestrator.ts` 将参数、前一个键、提示词和规范化调用选项串成链。只有从头连续匹配且有效的代理结果可复用。结果缺失、无效或调用变化时停止复用，即便后续曾成功。写入和外部请求可能重复。
- `TasksStatusMessage.tsx` 保留能力及参数门控。共用 `WorkflowRecoveryAction` 确认框标明运行和所选模式。只用公开身份和生命周期元数据；不执行脚本、查 journal、检查提示词或结果，也不发新请求。journal 可用性和未来命中数未知，不能用历史完成数代替。以服务端拒绝为准。通过 `transcript` 构建模式从静态导出排除交互代码。将快照会话 ID 传给本地 `controlWorkflowTask` 操作，即使 React 尚未渲染会话切换，`actions.ts` 也能在发送前拒绝错会话操作。

## 验收与开放问题

覆盖任务详情与运行页。取消或切换会话不发送；快速连点确认也只发送一次。保持刷新、拒绝、旧端和只读行为。用 Chromium 检查桌面和移动端。无待定协议问题：精确预测需要运行时信息，不在本次范围内。
