# 重试 External Workspace 的首次 Worker 校验

[English](managed-external-workspace-first-lease-retry.md) | [简体中文](managed-external-workspace-first-lease-retry.zh-CN.md)

## 背景与根因

在 [#17383](https://github.com/QwenLM/qwen-code/issues/17383) 中，provider 先为 generation 1 记录 sandbox，随后在启动观测中判定 `GONE / worker_identity_rejected`。同一 Worker 后续通过身份校验时，Session 仍显示 `BLOCKED`。报告者撤回了 binding 从未落库的判断。另一次复现发现 HTTP 431 可触发错误的永久拒绝，原事故探针没有记录 HTTP 状态。[事故证据](https://github.com/QwenLM/qwen-code/issues/17383#issuecomment-7647281931)

基线 `f10b39106252f8eaf9cf03449325a3aa587d2f2b` 上，首次观测失败可留下有 seed 和 handle、没有 lease 的 `RECOVERY_BLOCKED` binding。`RuntimeBrokerService.findBindingForHarnessSession` 只读取持久状态。版本化 `recoverExternalWorkspaceBinding` 的 `externalRecoveryEligible` 要求已有 lease，启动阶段从未建立已校验的 endpoint 时会拒绝。仓库的 Public/WebShell Session recovery recheck 针对既有 Turn 或 Harness 清理，要求 `turnId`。有权限的宿主可直接 warm，可受理的新 Turn 也会进入 `HarnessCoordinator.prepareRuntime` 并 warm。[#20245](https://github.com/QwenLM/qwen-code/pull/20245) 覆盖宿主侧原 Worker 校验。[#19246](https://github.com/QwenLM/qwen-code/pull/19246) 覆盖 deadline 后仍在 `PROVISIONING` 的分支。[#16520](https://github.com/QwenLM/qwen-code/issues/16520) 跟踪共享 Worker 的退役入口。

## 方案

为持有 Workspace `OPERATOR` 权限的用户提供无需发送 prompt 的恢复动作。宿主产品以已认证的用户身份调用 `POST /v1/agents/sessions/{sessionId}/runtime/retry`，请求只包含路径中的 Session ID。每次请求固定当次查到的 binding；后续请求可解析到另一 binding。Public API 使用已有签名、actor 和 Session 可见性校验，并要求 Workspace `OPERATOR`。只受理 ACTIVE 且绑定 Workspace 的会话，运行 Runtime admission 解析和共享 binding 的 Session-head 校验。已授权的共享 Worker 校验可以在单个成员会话关闭后结束，调用方仍需通过普通准入才能使用该 Worker。宿主产品可以把动作接入其状态页，仓库内的 Turn 恢复协议保持现有语义。

Broker 按 Session 解析出的可信请求读取当前 binding。候选采用共享的 external-workspace profile，要求保留 seed、受支持的 handle、处于 `RECOVERY_BLOCKED`、没有 lease 且 `attestationGeneration == 0`。正在 drain/retirement 或有未结执行时拒绝。复用恢复路径的进程内占用、SQL operation claim、版本化 CAS、provider 观测与 Worker attestation。claim 后重新验证候选，attestation 完成并续约后，在返回的 CAS 快照上重新检查 seed、handle、首次 lease 和 drain。SQL CAS 在原有租户 placement 锁下检查 storage fence，保证已开始的迁移或退役能够阻止写入。`GONE`、`UNKNOWN`、错位身份或已失效的 claim 均不能发布 lease。该路径只观测既有 handle，lease 为空时 provider 的 reattach 入口不可达。每次请求最多一次 provider 观测和一次 attestation，使用已有分步 deadline 与占用清理。HTTP 异步等待最多 25 秒，超时的请求返回 `503`，已准入的 Broker 操作仍受其原有 deadline 和 claim 围栏约束。

同一路径返回 `204` 表示已有可用的持久化 readiness，或本次已在原 binding 写入首个 lease。读到已 `READY` 的有效同 scope binding 时直接成功，表示持久化快照，无额外网络校验。已知不满足条件或身份校验失败时返回可处理的 `409`，短时冲突、存储维护和超时以 `503` 表示。并发请求先写入同一 binding 的首个 lease 时，本次请求可以根据该持久化就绪记录返回 `204`。响应不携带 Broker lease、token、seed、handle 或 endpoint。运行时恢复不会创建 Turn、binding 或新 generation。老的版本化已获 lease 的恢复路径继续服务原有消费者。

## 前后对比

```mermaid
flowchart TD
    A[首次 warm 观测 GONE 并保留原 binding] --> B[RECOVERY_BLOCKED 且没有 lease]
    B --> C[原 Worker 后续可通过校验]
    C --> D[基线状态读取仍是 RECOVERY_BLOCKED]
    C --> E[预期由已授权用户请求 runtime retry]
    E --> F[声明原 binding 并重新校验 Worker]
    F -->|身份匹配、claim 有效且存储允许写入| G[原 generation READY]
    F -->|无有效证据或占用失效| H[拒绝本次请求]
```

## 测试与验收

| 场景              | 执行入口与验收                                                                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原 Worker 恢复    | 通过真实 Broker、external-workspace provisioner 和 JDBC 仓库脚本化 `GONE → RUNNING`。匹配 attestation 后，同一 ID、generation、seed、handle 获取首个 lease，provider 总 provision 次数为 1 且无 reattach。H2 和 MySQL 8.4。 |
| 失败可重试        | `GONE` 或 `UNKNOWN`、Worker incarnation 不匹配时，保留 blocked 行且无 lease。后续匹配仍可成功。                                                                                                                             |
| 并发及边界        | 同一 binding 并发请求只保留一个有效 claim。暂停 attestation，先提交 storage fence，再恢复 attestation，验收无 lease 写入。已 draining、没有 binding 或缺少身份信息时拒绝，且没有替代资源分配。                              |
| Public API 和授权 | 用 API 合约测试覆盖 `204`、入参、未知或跨租户 Session、低于 `OPERATOR`、有权限但不可重试。跑 route registry 合约；重新生成 WebShell 类型核实 Public-only 操作不会被导出，并在 CLI 的 capability parity 检查中登记该能力。   |
| 产品验收          | 在部署的宿主产品以原会话发动作并回读状态。脚本化 provider 的结果与真实 Worker、MySQL 和预发验收分别记录。                                                                                                                   |

## 独立审查

第一轮补齐了 Runtime admission、共享 Session-head 与 Workspace 角色校验，明确区分存量已获 lease 的快照恢复和首次校验，并把 storage fence 移入 CAS。补充了异步耗时、并发用例和共享会话关闭语义。选用已准入的共享 Worker 校验可完成的语义，因为单个成员关闭并不退役整个 Workspace Worker。第二轮确认了事务围栏和 member 关闭语义，并要求用 `attestationGeneration == 0` 排除历史上已取得过 lease 的 binding。部署集成须验证预发 UI 和 provider 启动判定的修复。
