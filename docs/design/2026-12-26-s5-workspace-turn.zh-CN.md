# S5：多租户工作区轮次准入

[English](2026-12-26-s5-workspace-turn.md) | [简体中文](2026-12-26-s5-workspace-turn.zh-CN.md)

## 范围

`ManagedWorkspaceAdmissionTest` 已覆盖操作员提交和读者重放。本次回归验证两个合成租户中的同名用户持有不同授权时首次调用 `submitTurn` 的结果。复用 H2 绑定会话和空操作协调器，不修改过滤器、协议、生产代码或 CI。

## 验收

两个租户都有 `ws-a`。`actor-b` 在 A 是 OPERATOR，在 B 是 READER。以 A 的身份向 B 的会话提交返回 `session_not_found`；以 B 的读者身份提交返回 `session_operation_forbidden`。拒绝后两个租户都没有持久化轮次或调度目标。

随后 A 的 `actor-b` 和 B 的 `actor-a` 分别向本租户会话提交。两次准入都不是重放，每个租户恰有一个持久化轮次，且 `findDispatchable` 中的租户、会话和轮次均与准入匹配。通过 Surefire 运行 `ManagedWorkspaceAdmissionTest`，核对 full 档 unit/H2 分片选择结果，而非 fast 档。这里只验证可调度性，不验证真实 Provider 执行或隔离。
