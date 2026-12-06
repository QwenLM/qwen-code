# 无人值守子会话权限超时设计

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## 背景

父会话通过 `create_sub_session` 委派子任务时，子会话通常在没有交互式客户端挂载（`attachCount === 0`）的情况下运行。由于守护进程全局 `permissionResponseTimeoutMs` 默认为 `0`（无限期等待），子会话一旦发起工具权限确认，`requestPermission` RPC 会一直挂起，导致子会话长期卡死。

## 设计方案

- **Bridge 级无人值守权限超时**：新增 `BridgeOptions.unattachedPermissionTimeoutMs`（默认 `5000` 毫秒，`0` 表示关闭），并通过 `ServeOptions` 与 `runQwenServe` 透传到全部工作区 bridge。
- **适用范围**：仅作用于模型发起的带父会话链接的子会话（`parentSessionId !== undefined` 且 `personInitiated !== true`），且当前 `attachCount === 0`。
  - 人工 `/send` 发起的创建传入 `personInitiated: true`，避免在用户打开会话前被误拒。
  - 模型跟进复用已有子会话时在 `resumeSession` 传入 `interactiveAttach: false`，不增加 `attachCount`，确保跟进轮次依然受超时保护。
- **挂载撤防与断开重装**：会话内记录尚未决断的权限请求；交互式客户端挂载（`attachCount > 0`）时撤防定时器；若最后一个交互式客户端在权限仍未决断时断开（`attachCount` 归零），则为剩余未决权限重新装载完整的超时窗口。
- **跨策略安全超时**：新增 `PermissionMediator.expireUnattended`，直接通过 `resolveEntry` 结算（优先选择 `reject_once` 选项，否则回退为 `{ kind: 'cancelled', reason: 'timeout' }`），绕过投票者权限校验，在 `designated` 与 `consensus` 策略下不会产生误报的 `permission_forbidden` 事件。
- **只拒权限、不取消轮次**：超时仅拒绝阻塞的权限请求，让子会话感知拒绝并继续或正常结束，不会误杀健康的长时间执行轮次。
