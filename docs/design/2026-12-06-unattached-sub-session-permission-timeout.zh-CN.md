# 无人值守子会话权限超时设计

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## 背景

父会话通过 `create_sub_session` 委派子任务时，子会话通常在没有交互式客户端挂载的情况下启动。在 Web Shell 等交互式界面中，等待人工确认的子会话会通过 composer chip 提示用户，且观察预算会自动暂停以等待用户打开确认，因此默认开启短超时会破坏人工审批流程。但在没有人工介入的 SDK 或自动化宿主场景下，无限期等待（`permissionResponseTimeoutMs = 0`）会导致子会话永久挂起。

## 设计方案

- **显式按需开启（默认 `0`）**：`BridgeOptions.unattachedPermissionTimeoutMs` 默认值为 `0`（关闭，继续等待人工确认，与 `permissionResponseTimeoutMs` 保持一致并保护 Web Shell 等待状态）。无人工介入的 SDK / 自动化宿主可通过 `ServeOptions.unattachedPermissionTimeoutMs` 或 `--unattached-permission-timeout-ms <ms>` 显式开启，并在主工作区与副工作区 bridge 中统一校验与透传。
- **适用范围**：仅作用于模型发起的带父会话链接的子会话（`parentSessionId !== undefined` 且 `personInitiated !== true`）。人工 `/send` 发起的常规与 standalone 子会话均传入 `personInitiated: true`，避免在用户打开会话前被误拒。
- **独立追踪交互客户端，不修改 `attachCount`**：`SessionEntry` 通过 `interactiveClientIds` 在热挂载、冷恢复（`resumeSession`）与合并挂载路径上追踪交互式客户端，不改变原有 `attachCount` 计数语义，确保用户打开冷恢复子会话时不会在查看期间被误拒。
- **策略感知的撤防与重装**：`PermissionMediator.canSettleWithClients` 按当前策略（`first-responder`、`local-only`、`designated`、`consensus` 的 `votersAtIssue` 票数）判断已挂载交互客户端是否真正具备决断能力；仅当存在合格投票者时撤防，断开或无合格投票者时立即装载/重装（包含“挂载期间发起权限随后断开”的场景）。
- **跨策略安全超时**：`PermissionMediator.expireUnattended` 直接通过 `resolveEntry` 结算（优先选择 `reject_once`，否则回退为 `{ kind: 'cancelled', reason: 'timeout' }`），绕过投票者权限校验，在 `designated` 与 `consensus` 策略下不产生误报的 `permission_forbidden` 事件。
- **只拒权限、不取消轮次**：超时仅拒绝阻塞的权限请求，让子会话感知拒绝并继续或正常结束，不会误杀健康的长时间执行轮次。
