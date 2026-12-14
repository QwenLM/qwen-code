# 无人值守子会话权限超时设计

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## 背景

父会话通过 `create_sub_session` 委派子任务时，子会话通常在没有交互式客户端挂载的情况下启动。在 Web Shell 等交互式界面中，等待人工确认的子会话会通过 composer chip 提示用户，且观察预算会自动暂停以等待用户打开确认，因此默认开启短超时会破坏人工审批流程。但在没有人工介入的 SDK 或自动化宿主场景下，无限期等待（`permissionResponseTimeoutMs = 0`）会导致子会话永久挂起。

## 设计方案

- **显式按需开启（默认 `0`）**：`BridgeOptions.unattachedPermissionTimeoutMs` 默认值为 `0`（关闭，继续等待人工确认，与 `permissionResponseTimeoutMs` 保持一致并保护 Web Shell 等待状态）。无人工介入的 SDK / 自动化宿主可通过 `ServeOptions.unattachedPermissionTimeoutMs` 或 `--unattached-permission-timeout-ms <ms>` 显式开启，并在主工作区与副工作区 bridge 中统一校验与透传。
- **适用范围**。主工作区和副工作区都会对模型发起的子会话应用此设置，覆盖工具审批和提问。人工通过 `/send` 发起常规或 standalone 子会话时，`personInitiated: true` 会写入父会话记录，冷恢复后仍享有豁免。
- **客户端挂载**。启动器最初登记的引用（`modelSpawnClientId`）和守护进程内部注册的客户端（`backgroundClient: true`）不计入挂载。普通客户端挂载后暂停计时，无需判断投票策略。最后一个普通客户端断开后重新计时，到期时再次检查挂载状态。
- **冷恢复边界**。桥接层只在创建子会话时记录 `modelSpawnClientId`。重启后，普通客户端恢复会话仍可正常等待交互。守护进程为追问或投递完成通知而直接调用桥接层恢复会话时，会设置 `backgroundClient: true`。向项目或 standalone 子会话发送 Live 任务消息时也会设置该标记。standalone 完成通知走顶层会话恢复接口，该接口会拒绝子会话记录。无人值守子会话的超时规则不适用于此处的顶层父会话。
- **取消原因**。无人值守超时在 ACP 响应元数据中使用 `unattended_timeout`，子会话可以继续本轮。现有的 `permissionResponseTimeoutMs` 仍从请求发起时独立计时，保持 `timeout` 和原有的停止行为。

## 验证与验收

- 已通过 `@qwen-code/acp-bridge`（`src/bridge.unattached-permission.test.ts`、`src/permissionMediator.test.ts`）与 `@qwen-code/qwen-code`（`src/commands/serve.test.ts`、`src/serve/run-qwen-serve.test.ts`、`src/serve/run-qwen-serve.unattached-permission.test.ts`、`src/serve/server-default-bridge-wiring.test.ts`、`src/serve/fast-path.test.ts`、`src/serve/create-sub-session.unattached-permission.test.ts`）的单元与集成测试验证。
- 覆盖默认值 `0`、显式开启后的超时行为、人工发起豁免的持久化、恢复后暂停计时、断开后重新计时，以及普通超时和无人值守超时的区别。
- 注：当前验证基于 Vitest 自动化单测与 mock/stub 集成测试，尚未单独执行实时 Web Shell 或真实模型的端到端手工回归。
