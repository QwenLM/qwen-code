# 带后台 Shell 的 Hosted 会话如何断开并重新加载（#16579）

[English](2026-12-12-hosted-v1-detach-drain.md) | [简体中文](2026-12-12-hosted-v1-detach-drain.zh-CN.md)

## 背景

v1 `POST /session/:id/detach` 用于暂时卸载会话，归还工作区挂载，供其他会话使用。以用户要求在后台启动开发服务器为例，Shell 工具和扩展 Hook 共用同一个 Tool Runtime 会话。它的逻辑标识 `runtimeSessionId`（下称 owner）由会话标识和扩展配置版本决定。重新加载同一会话和配置时，Hook 会用这个 ID 再次领取挂载。

在未启用 MCP 的会话中，无 Hook 时，Harness 按 `promptId` 分配 `runtimeSessionId`，同一回合的多次 Shell 调用共用一个 ID。有扩展 Hook 时，同一会话和配置下的多个 Shell 回合复用 Hook 的 ID。这个 ID 标识逻辑执行会话，Broker 可以把多个 ID 绑定到同一个符合工作区和隔离要求的 Tool Runtime Worker，因此新 ID 可以沿用已有进程。[回合 ID 选择](../../../packages/cli/src/serve/hosted-workspace-tool-turn.ts) · [Worker 绑定分配](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeBindingProvisioning.java)

```mermaid
flowchart TD
    A["用户通过 /prompt 要求在后台启动开发服务器"] --> B["Shell 工具在 Hook 的 Runtime 上启动服务器进程"]
    B --> C["工具回合结束，服务器进程仍在运行"]
    C --> D["调用方请求暂时卸载会话<br/>POST /session/:id/detach"]

    D -->|修复前| E["回合结束时漏记了后台占用<br/>detach 跳过停止进程，直接归还挂载"]
    E --> F["Broker 检查到进程仍在运行，拒绝归还<br/>409 runtime_session_busy"]
    F --> G["调用方收到 503 hosted_hook_recovery_required<br/>进程仍在运行，会话卸载失败"]

    D -->|修复预期| H["找到 Hook 的 Runtime<br/>停止后台进程，确认它已退出"]
    H --> I["归还工作区挂载，保留可复用的 Runtime ID<br/>返回 204，卸载成功"]
    I --> J["下次加载同一会话和配置时<br/>Hook 用同一 ID 重新取得挂载并继续执行"]
```

在 `f403908a76` 和 `dev/managed-agent@4de198cec5` 上，用本地 Shell 子进程和 Broker 替身复现了上述 503。即使重载恢复了登记，修复前的 detach 也会跳过可复用的 owner，因此只要进程仍在运行，重试仍会返回 503。[回合结束逻辑](../../../packages/cli/src/serve/hosted-harness-session/turn.ts) · [分离与关闭路径](../../../packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts)

11 月 8 日的讨论确定由 Broker 按 owner 排空。普通 `:cancel` 拒绝后台进程记录，完整 `:release` 会把 owner 写成不可复用的 `RELEASED`。前置 PR #16116 已合并。11 月 12 日更正后的目标是 **v1 detach**，v2 close/delete 已按终态释放资源。[维护者决议](https://github.com/QwenLM/qwen-code/issues/16579#issuecomment-6716595051) · [前置 PR](https://github.com/QwenLM/qwen-code/pull/16116) · [范围更正](https://github.com/QwenLM/qwen-code/issues/16579)

## 修复思路

Harness 收到后台 Shell 成功启动的回执后，标记对应的 Hook Runtime。执行 v1 `detach` 时，Broker 查询该 Runtime 的后台进程，停止仍在运行的进程，再次查询以确认它们全部退出。确认退出后才归还工作区挂载。Runtime ID 仍须可用，因为以相同配置重新加载同一会话时，Hook 会用原 ID 重新领取挂载。

```mermaid
flowchart TD
    A["Hook 回合收到后台 Shell 已启动的凭据"] --> B["在实际持有 Runtime 的 Hook 上标记待排空"]
    B --> C["Broker 核对原 worker 的身份和挂载凭据<br/>取得限时的独占清理权限"]
    C --> D["查询后台进程，停止仍在运行的进程，再核实退出"]
    D --> E{"所有进程均有退出证据？"}
    E -->|否| F["返回 503，保留会话和登记，可重试"]
    E -->|是| G["owner 保持 READY，用排空时的凭据归还挂载"]
    G -->|归还成功| H["返回 204，下一次加载可复用同一 owner 执行 Hook"]
    G -->|归还被拒| F
```

1. **Broker 停止后台进程。** 内部 `POST /tool-sessions/{runtimeSessionId}:drain` 校验挂载归属，停止该 Runtime 下仍在运行的后台进程。确认全部退出后返回 `200` 和 `drained: true`，仍有未决项时返回 `409 runtime_session_busy`。[进程扫描](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeExecutionRecovery.java)
2. **Harness 登记后台启动。** 收到成功的后台 Shell 启动回执后，Harness 确认进程运行在 Hook 自持的配置级 Runtime 上，再设置 `detach` 专用标记。同一 Runtime 的多次启动共用这一标记。[回执处理](../../../packages/cli/src/serve/hosted-workspace-tool-turn.ts)
3. **Hook 排空后归还挂载。** v1 `detach` 时，Hook 根据启动标记或可用的恢复记录，用同一凭据先调用 `drain`，再调用 `releaseMount`。两步均确认成功才清除登记，`detach` 方可返回 `204`，Runtime ID 仍可复用。清理无法确认时返回 `503 hosted_hook_recovery_required`，保留登记供重试。[Hook 归还挂载](../../../packages/cli/src/serve/hosted-hook-session.ts)

## 多 Broker 换领与恢复

- **租约避免多个 Broker 同时操作。** 排空、归还或换领同一 Runtime 的挂载前，Broker 要在共享数据库里取得有时限的操作权。持有者崩溃或停顿太久时，租约到期，其他 Broker 就能接手。[数据库凭据和租约](../../../packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/runtimebroker/persistence/JdbcRuntimeMountOperations.java)
- **换领后旧 Broker 无法误停新进程。** Broker 只处理本次排空开始时记录的后台执行 ID，发出停止命令前还会复验租约。旧 Broker 恢复时，失效的租约会阻止它继续停进程。换领也会替换挂载凭据，旧凭据无法归还新挂载。[排空与挂载归还](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeSessionRelease.java)
- **确认不了就保留登记，等调用方重试。** 如果进程退出或挂载归还无法确认，Harness 返回 `503` 并保留登记。重试 `detach` 时，Broker 核对有效凭据和原 worker，再检查进程状态，跳过已退出的进程。Harness 重启后可以从 `active-holds` 恢复登记，只有 Runtime ID 时暂缓排空。[加载恢复](../../../packages/cli/src/serve/hosted-harness-session/session-open.ts)

## 验收用例

现有数据库通过 V11 增量迁移升级并保留原有数据。先将所有 Broker 副本升级至同一版本，再验证挂载租约协议。[V11 迁移](../../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V11__runtime_mount_leases.sql)

| 场景               | 预期结果                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 正常分离和重载     | 在支持归还挂载的工作区，使用真实 Java Broker、worker 和 Hook 工具回合启动后台 Shell。进程存活时首次 detach 返回 204，进程退出、挂载归还、owner 为 READY。重新加载同一配置，以同一 ID 成功执行 Hook。删除生产路径的登记代码，此用例应失败。 |
| 部分停止或回复丢失 | 同一 owner 启动两个进程，只有一个有退出证据，或丢弃排空或归还的响应。detach 返回 `503 hosted_hook_recovery_required`。补齐证据、恢复通信后重试返回 204，已结清的进程不再收到 stop。                                                        |
| 并发换领           | 在查询状态和发送 stop 之间尝试换领，须等待或被拒。若换领发生在排空成功后、归还前，旧凭据归还失败，新挂载和新进程均可用。改用其他 Harness 的身份，或让持久化绑定代次与请求所在的 Runtime 上下文不一致，发送 stop 次数应为零。               |
| 自然退出及重启恢复 | Shell 自然退出后，让空闲会话正常挂起，期间不发 `:drain`。重启后恢复到同一 owner 且持有有效凭据时可排空，仅有 ID 时继续延期。                                                                                                               |
| 其他入口           | 前台命令或启动失败不产生标记，配置切换不发 `:drain`。v2 close 仍按终态排空，成功返回 200，停止未证实返回 503。                                                                                                                             |

双副本回归覆盖 A 的状态查询停顿、B 在租约内尝试换领、租约到期后 B 换领并创建新任务、A 恢复后尝试停止进程和归还挂载。断言旧回调不发送 stop，后继任务与挂载仍由 B 控制。该用例在 H2 与 MySQL 两个配置下共用同一组断言。[双副本用例](../../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/persistence/RuntimeObservationPullerTest.java) · [Linux 全栈用例](../../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedPublicWorkspaceIT.java)
