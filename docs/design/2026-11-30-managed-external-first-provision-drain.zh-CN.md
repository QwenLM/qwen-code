# 排空尚未完成首次 provision 的外部 Workspace

[English](2026-11-30-managed-external-first-provision-drain.md) | [简体中文](2026-11-30-managed-external-first-provision-drain.zh-CN.md)

## 问题

外部 Workspace provider 可能在 Broker 落盘已认证的 lease 之前接受 Worker
的 provision 请求。会话 DELETE 和已加围栏的存储退役随后反复返回
`workspace_close_identity_unverified`，因为 drain 需要原始 lease。

## 恢复流程

已注册的外部 Workspace 绑定处于 `PROVISIONING`，且已保存 seed、没有 lease、
从未完成 attestation 时，drain 可以继续首次 provision。会话 drain 围栏授权
恢复该会话的绑定。对于共享绑定，必须有匹配的存储退役围栏。Broker 认领现有
绑定，使用已保存的 `provisionRequestId` 和 handle 执行现有的有界 provision
流程。Provider 校验当前存储注册。若缺少 handle，Broker 在认领之下将其落盘，
之后才发送 provision 请求。

独立的 Worker attestation 必须匹配原始 scope、存储、provision 请求、
incarnation 和 lease。Broker 在认领之下直接将认证结果保存为 `DRAINING`。
常规 drain 校验保存的身份，提交 Worker 的停止回执，再释放绑定。Provision 或
attestation 失败时，绑定留在 `PROVISIONING` 供后续重试。若其他 Broker 仍持有
有效认领，则由它继续持有，直至主动释放或 lease 到期。临时存储和此前已进入
阻塞状态的绑定仍需走原有恢复流程。

## 验证

在 MySQL 上验证会话和存储退役路径。Warm 持有有效认领时，DELETE 等待且不发送
provider 请求。能够认领绑定后，只 provision 原始 seed，完成独立 attestation
并停止 Worker。停止回执与释放后的绑定匹配，同一 Workspace 的其他会话仍能获取
Runtime。会话 drain 不会 provision 或停止共享 Worker。存储退役中的 attestation
失败会保留相同的 handle 和 seed，无 lease 或回执，之后可以重试完成 drain。
