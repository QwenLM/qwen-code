# 无人值守子会话权限超时设计

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## 背景

父会话通过 `create_sub_session` 委派子任务时，子会话通常在没有交互式客户端挂载的情况下启动。在 Web Shell 等交互式界面中，等待人工确认的子会话会通过 composer chip 提示用户，且观察预算会自动暂停以等待用户打开确认，因此默认开启短超时会破坏人工审批流程。但在没有人工介入的 SDK 或自动化宿主场景下，无限期等待（`permissionResponseTimeoutMs = 0`）会导致子会话永久挂起。

## 设计方案

- **显式按需开启（默认 `0`）**：`BridgeOptions.unattachedPermissionTimeoutMs` 默认值为 `0`（关闭，继续等待人工确认，与 `permissionResponseTimeoutMs` 保持一致并保护 Web Shell 等待状态）。无人工介入的 SDK / 自动化宿主可通过 `ServeOptions.unattachedPermissionTimeoutMs` 或 `--unattached-permission-timeout-ms <ms>` 显式开启，并在主工作区与副工作区 bridge 中统一校验与透传。
- **守护进程级作用域与定时器交互**：`unattachedPermissionTimeoutMs` 作用于整个守护进程管理的所有会话（主工作区和副工作区 bridge）。在 Web Shell 与无头自动化混用的守护进程中，未挂载合格交互投票者且未标记 `personInitiated: true` 的模型发起子会话均适用该全局定时器。当 `permissionResponseTimeoutMs > 0` 与 `unattachedPermissionTimeoutMs > 0` 同时命中时，以先到期的截止时间为准（`min(permissionResponseTimeoutMs, unattachedPermissionTimeoutMs)`）。
- **适用范围与重启边界**：仅作用于模型发起的带父会话链接的子会话（`parentSessionId !== undefined` 且 `personInitiated !== true`）。人工 `/send` 发起的常规与 standalone 子会话均传入 `personInitiated: true`，避免在用户打开会话前被误拒。需要注意 `personInitiated` 仅保存在实时 `SessionEntry` 内存中，守护进程重启后不会从磁盘恢复；重启后仅当人工客户端以 `interactiveClient !== false` 冷恢复子会话时，才会持有一个交互式投票者引用。
- **基于引用计数的交互客户端追踪（不修改 `attachCount`）**：`UnattachedPermissionSessionState` 通过引用计数 `interactiveClientRefs` 在热挂载、冷恢复（`resumeSession`）与合并挂载路径上追踪交互式客户端，不改变原有 `attachCount` 计数语义。`create_sub_session` 模型跟进轮次调用 `resumeSession` 时传入 `interactiveClient: false`，确保不意外撤防；人工冷恢复默认保持交互属性，并在断开（`releaseAttachRef`）及客户端注销（`unregisterClient`）时正确递减与清理引用。
- **策略感知的撤防与重装**：`PermissionMediator.canSettleWithClients` 按当前策略（`first-responder`、`local-only`、`designated`、`consensus` 的 `votersAtIssue` 票数）判断已挂载交互客户端是否真正具备决断能力；仅当存在合格投票者时撤防，断开或无合格投票者时立即装载/重装（包含“挂载期间发起权限随后断开”的场景）。
- **跨策略超时的取消结算**：`PermissionMediator.expireUnattended` 直接通过 `resolveEntry` 以 `{ kind: 'cancelled', reason: 'timeout' }` 结算（返回 `{ outcome: { outcome: 'cancelled' }, _meta: { 'qwen.daemon.permissionCancelReason': 'timeout' } }`，与 `permissionResponseTimeoutMs` 保持一致）。该路径绕过投票者权限校验以避免在 `designated` / `consensus` 下产生误报的 `permission_forbidden` 事件，同时防止工具执行层将超时误判为人工取消。
- **只让权限超时、不取消轮次**：超时仅结束阻塞的权限请求，让子会话感知超时取消并继续或正常结束，不会误杀健康的长时间执行轮次。

## 验证与验收

- 已通过 `@qwen-code/acp-bridge`（`src/bridge.test.ts`）与 `@qwen-code/qwen-code`（`src/commands/serve.test.ts`、`src/serve/run-qwen-serve.test.ts`、`src/serve/server-default-bridge-wiring.test.ts`、`src/serve/fast-path.test.ts`、`src/serve/create-sub-session.test.ts`）的单元与集成测试验证。
- 覆盖范围包括：默认 `0` 不破坏 Web Shell 人工审批、正数超时的模型子会话结算行为、`personInitiated` 与非交互跟进（`interactiveClient: false`）、同客户端复用下的引用计数撤防/重装、`first-responder`/`local-only`/`designated`/`consensus` 四种策略，以及主/副工作区 bridge 参数透传。
- 注：当前验证基于 Vitest 自动化单测与 mock/stub 集成测试，尚未单独执行实时 Web Shell 或真实模型的端到端手工回归。
