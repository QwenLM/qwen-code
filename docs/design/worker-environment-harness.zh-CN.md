# Hosted Harness 的 Worker 环境信息

[English](worker-environment-harness.md) | [简体中文](worker-environment-harness.zh-CN.md)

## 范围与设计

Hosted 启动时有意排除 Harness 主机信息。在 `packages/serve` 的 `hosted-workspace-broker.ts` 将 `runtimes:warm` 可选的 `workerEnvironment` 与选中的绑定和代次关联，每次预热清空。在 `hosted-workspace-tool-turn.ts` 中，每个回合只对已发起的推测性预热等待一次，最多五秒。后续模型请求直接读取当前快照，包括超时后才到达的信息。在 `hosted-harness-model.ts` 用经过校验的标签和实际下发给模型的 Shell 声明重建指令。不推断权限，不回退到宿主机。快照只描述 Worker，与人工 Terminal 权限无关。

## 验收

验证首轮上下文、预热延迟后的刷新、取消、换绑、缺失或非法标签和无 Shell 情况。独立只读工具必须保留正常的工具历史持久化与恢复。真实联调依赖 Java 预热响应。
