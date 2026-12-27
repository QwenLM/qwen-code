# 外部临时 Workspace 的 Shell 会话准入（#17678）

## 背景

Data Agent 在外部服务提供的临时工作区（Workspace）创建会话时传入了 `toolProfile=shell`。这个参数表示会话需要 Shell 工具，以便 Agent 在工作区里运行命令，例如执行项目测试。接口返回 HTTP 409（冲突）和错误码 `workspace_unavailable`，表示服务判定当前工作区不能满足这次请求，会话创建失败。维护者指出，报告中的接口和判断逻辑来自下游 SDK。[问题报告](https://github.com/QwenLM/qwen-code/issues/17678) · [维护者说明](https://github.com/QwenLM/qwen-code/issues/17678#issuecomment-6967911132)

本 RFC 修复上游工作区查询中的 `canCreateSession` 字段。它表示当前用户能否在这个工作区创建至少一种会话。即使用户有创建权限，也要看服务已经启用了哪些工具，以及这些工具支持哪种存储。

| 工具档案                                           | 会话可以做什么                                                         | 支持的外部存储 |
| -------------------------------------------------- | ---------------------------------------------------------------------- | -------------- |
| 文件工具 `hosted-workspace-external-files/1`       | 读取、写入和查找文件                                                   | 临时、持久     |
| 专用前台 Shell `hosted-workspace-external-shell/1` | 使用文件工具，运行前台命令并取得输出                                   | 仅持久         |
| 完整 Shell `hosted-workspace-shell/1`              | 运行命令，也可执行获准的扩展脚本、调用 MCP 工具、触发自动脚本（hooks） | 临时、持久     |

### 为什么两种 Shell 对存储的要求不同？

例如，让 Agent 运行 `pwd` 查看当前目录，两种 Shell 都能做。“前台”表示 Agent 等命令运行结束，再拿到结果。存储限制来自两种档案各自确认工作区身份的方式。

- **专用前台 Shell 要认出原来的持久存储。** 外部执行进程（Worker）收集命令输出，由 Broker 取回。准备工作区时，Broker 要核对已登记的存储标识和挂载目录，并确认能从这个 Worker 读取输出。这个档案只接受持久存储的证明，代码遇到临时存储就拒绝。[存储和输出通道的检查](../../../packages/managed-agent-server/runtime-external/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/external/ExternalWorkspaceProvisioner.java#L328)
- **完整 Shell 支持在原运行实例上继续使用临时目录。** 部署方须明确启用外部扩展执行，Worker 使用本次会话的授权直接发布输出。恢复临时工作区时，服务核对创建实例时的请求编号、实例身份和挂载目录。只有确认还是原实例，才能继续使用它的目录。即使新 Worker 有同名目录，也不能接替丢失的原实例。[原实例恢复检查](../../../packages/managed-agent-server/runtime-external/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/external/ExternalWorkspaceProvisioner.java#L148)

## 修复设计

以登记有效且用户有创建权限的临时工作区为例，修复前的查询会给出两种错误答案。

- **只有完整 Shell 可用时，应该返回 `true`。** 查询漏查了这一档，返回 `false`。当创建请求省略扩展包列表（`extensionPins`）、系统尝试为选定的工作区加载默认 Skill 时，创建流程会读到这个值，提前返回 403 `workspace_forbidden`。此时用户实际有权创建完整 Shell 会话。
- **只有专用前台 Shell 可用时，应该返回 `false`。** 查询看到前台 Shell 可用就返回了 `true`，漏掉了“仅持久存储”这个条件。用户看到可以创建，提交请求时却会被拒绝。

修改列表、单项和批量查询共用的 `JdbcManagedWorkspaceRegistry.externalEligibility`。“就绪”表示部署已启用该档案，而且 Harness 和 Broker 已确认支持它的生命周期和关闭流程。每次查询批量读取登记，每个档案的就绪状态最多检查一次。对每个工作区按下图计算 `canCreateSession`，其中一条登记无效只影响该工作区。

```mermaid
flowchart TD
    A{"工作区有效、登记匹配且用户有创建权限？"}
    A -->|否| N["canCreateSession = false"]
    A -->|是| B{"文件工具或完整 Shell 已就绪？"}
    B -->|是| Y["canCreateSession = true"]
    B -->|否| C{"使用持久存储且专用前台 Shell 已就绪？"}
    C -->|是| Y
    C -->|否| N
```

用户真正提交创建请求时，服务仍在事务里复核所选档案、工作区绑定和用户权限。例如，临时工作区可以因为文件工具就绪而返回 `true`，用户在这里请求专用前台 Shell 仍会被拒绝。

**SDK 装配与请求。** 下游先绑定部署配置，再用 Spring 生产构造器装配 Store。Registry 的 `configureExternalFiles` 通过方法注入取得登记存储，按请求读取 Harness 与 Broker 的 `RuntimeWarmer` 能力。Service 与 Store 须注入同一 `ExtensionPackages`，七参数 Store 构造器会漏掉它。部署开关在构造期固定，Broker 稍后就绪由新请求感知，无需改写 final 字段。

宿主明确授权完整 Shell 时，将下游 `shell` 映射为 `POST /v1/agents/sessions` 的 `tool_profile: "hosted-workspace-shell/1"`，携带 `agent_id: "qwen-code"`、`workspace.workspace_id` 及 `Idempotency-Key`。单开通用 Shell 不满足外部执行配置。省略 `extensionPins` 允许发现默认包。显式 `[]` 选择零包，仍需通过扩展管理授权。仅当最终的 `extensionPins != null` 时才校验 `extensionLifecycleProfiles`，所有完整 Shell 请求均须独立协商 Shell 生命周期及关闭能力，失败时拒绝创建。

**关闭会话。** 完整 Shell 关闭时要核实命令输出和运行资源的处理结果。若 Worker 由该会话独占（`session` 隔离），须由原 Worker 确认进程已收尾，服务才能释放绑定。多个会话共用 Worker（`workspace` 隔离）时，关闭一个会话只移除它的成员关系，其他会话继续使用该 Worker。

## 验收用例

| 场景                                                                                              | 预期结果                                                                                                                                 |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 仅完整 Shell 就绪，临时 Workspace，owner，有 Skill 目录但无预装项                                 | 列表、单项、批量均可创建。公共 API 显式请求完整 Shell 并省略 pins，经过默认发现，返回 202，落库为 `hosted-workspace-shell/1`，无默认包。 |
| 有一个预装包，调用者已获扩展安装授权，分别省略 pins 和传 `[]`                                     | 两个新键分别选中该包、选中零包。同键同请求重放原 Session，同键切换两种形态报 `idempotency_conflict`。                                    |
| 扩展服务与归档可用，Workspace operator 无部署级扩展授权                                           | 新请求省略 pins 可创建且跳过默认导入，显式 `[]` 返回 403 `extension_management_forbidden`。                                              |
| 仅专用前台 Shell 就绪，再协商 files 档                                                            | 前者持久存储可创建、临时不可创建。后者临时可创建 files，显式请求专用前台 Shell 仍被拒。                                                  |
| 配置完整，分别撤掉 Shell 生命周期、扩展协议、Broker close，另测只读角色、损坏或错 provider 的登记 | 省略和显式空 pins 都不能授予完整 Shell，无新 Session。只读角色不能创建，错误登记只禁用其所属 Workspace。                                 |
| 外部 provisioner 只开通用 Shell，另以完整配置启动，令 Broker close 能力从不可用恢复               | 前者在启动校验时失败。后者在同一 Spring 上下文用两个新键请求，先拒绝后成功。                                                             |
| 真实 Harness、外部 Worker、MySQL 8.4，临时 Workspace、`session` 隔离，两轮后关闭                  | 获批命令的输出可读，第二轮仍使用固定档。原 Worker 的 drain 回执落盘后释放绑定。替换 Worker，或移除关闭所需的输出证明，均不能宣告成功。   |
| 两个 Session 共享 `workspace` 隔离的执行绑定，关闭其中一个                                        | 另一 Session 可继续使用原 Worker，本次关闭不触发共享绑定退役。                                                                           |

登记、角色及能力组合复用现有测试夹具。HTTP 状态与幂等错误经公共控制器断言，关闭与故障场景走真实执行链路。
