# Managed Agent Helm Chart 接入外部 RocketMQ EventTransport

[English](2026-12-12-managed-agent-event-transport-helm.md) | [简体中文](2026-12-12-managed-agent-event-transport-helm.zh-CN.md)

状态：已实现（基于 [EventTransport 软降级启动](2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md) 与 [多副本 Helm Chart](2026-12-03-managed-agent-helm-multi-replica.zh-CN.md) 叠栈），2026-12-12。

## 1. 问题背景与现状

[多副本 Helm Chart](2026-12-03-managed-agent-helm-multi-replica.zh-CN.md) 已经将签名认证的 Managed Agent API Deployment（`<release>`，可通过 `server.replicas` 水平扩缩）与纯 Pull 模式的 Hosted Harness Deployment（`<release>-harness`）拆分；[EventTransport 软降级启动](2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md)（`#14249`）也保证了在 RocketMQ 不可达时控制面 Pod 能够正常启动并在后台自动恢复。

但在生产 Kubernetes 环境中真正启用 RocketMQ LiteTopic EventTransport，仍存在两处缺口：

1. **Java 服务端缺少生产级 RocketMQ 客户端连接配置。** `RocketMqEventClients.clientConfiguration` 此前只设置了 `endpoints`，RocketMQ 客户端默认的 `sslEnabled=true` 无法配置（导致集群内明文 proxy 没有开关），也缺少面向云上托管 RocketMQ 5.x 实例的 `namespace` 配置以及 ACL 认证所需的 `access-key` / `secret-key`（`StaticSessionCredentialsProvider`）。同时，`application.yml` 尚未为 `event-transport` 显式绑定 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` 环境变量。
2. **Helm Chart 缺少 `eventTransport` 配置入口。** 运维人员无法通过受支持的 chart values 将外部 RocketMQ 5.5+ 的端点、主题、消费组、TLS 开关、可选 namespace 和基于 Kubernetes `Secret` 的 ACL 凭据注入服务端 Pod，同时保持 `harness` / `web` 容器隔离以及就绪探针与 RocketMQ 可用性解耦。

## 2. 目标与非目标

### 目标

- 在 `qwen.managed-agent.event-transport` 下新增四个生产连接属性：
  - `namespace`（可选 RocketMQ 5.x namespace，默认 `""`），
  - `ssl-enabled`（布尔型 gRPC TLS 开关，默认 `true`，与 RocketMQ Java 客户端默认值一致），
  - `access-key` 与 `secret-key`（可选成对 RocketMQ ACL 凭据，默认 `""`）。
- 在 `application.yml` 中为全部 12 个 `qwen.managed-agent.event-transport.*` 属性绑定显式 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` 环境变量。
- 当 `endpoints`/`topic` 为空或 ACL 仅配置了一半（`access-key` XOR `secret-key`）时在启动阶段快速失败，且绝不在日志、`toString()` 或 Actuator 健康检查详情中暴露 ACL 凭据。
- 在 `deploy/kubernetes/chart/values.yaml` 中新增默认关闭（`enabled: false`）的 `eventTransport` 配置段，将服务端 Pod 接入外部 RocketMQ 5.5+ broker。
- 仅向 `<release>` Deployment 的 `server` 容器注入 EventTransport 环境变量与可选 ACL `secretKeyRef`，绝不注入 `web` sidecar 或 `<release>-harness`。
- 保持 `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE` 为 `readinessState,db,harnessContract`（不包含 `eventTransport`），确保 `#14249` 的软降级启动与后台重连在 Kubernetes 中按设计生效。
- 在 Helm 渲染阶段对必填项执行 fail-closed 校验，并在连接集群渲染时通过 `lookup` 校验 `eventTransport.existingSecret` 中的 `access-key` 与 `secret-key`。

### 非目标

- 不在 `deploy/kubernetes/chart/` 中内置部署 RocketMQ 5.5+ StatefulSet 或 NameServer/Proxy；外部 broker 生命周期继续由运维独立管理。
- 不支持通过 `values.yaml` 或 Helm 管理的 `ConfigMap`/`Secret` 传递明文 ACL 凭据。
- 不替代基于 SQL 的 `EventTailPoller` 跨副本 SSE 推送，也不弱化 MySQL 作为持久化真相源的地位。
- 不在本变更中实现 producer 重试缓冲（`#14250`）或 wake-bootstrap LiteTopic 分片（`#14251`）。

## 3. 设计决策与依据

| 决策项                             | 选择                                                                                                                                                                                                                                                                        | 依据                                                                                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java `ssl-enabled` 默认值          | 在 `ManagedAgentProperties.EventTransport`、`application.yml` 与 `values.yaml` 中均默认 `true`。                                                                                                                                                                            | 与 RocketMQ Java 客户端 5.1 `ClientConfigurationBuilder` 的默认 TLS 行为保持一致，确保默认传输安全；仅在受信内网连接明文 proxy 时由运维显式设为 `false`。                                 |
| ACL 凭据校验与脱敏                 | 要求 `access-key` 与 `secret-key` 要么同时设置、要么同时留空（否则启动时抛出 `IllegalStateException`）；仅在两者均非空时注入 `StaticSessionCredentialsProvider`；在 `EndpointConfig.toString()` 中脱敏，且不放入 `StatusSnapshot` / Actuator 健康详情。                     | 避免只配了一半或 Secret 缺键时静默回退为匿名连接，同时防止密钥泄露到日志或健康检查接口。                                                                                                  |
| Helm 仅接受外部已有 Secret         | 提供 `eventTransport.existingSecret` 引用 release 所在 namespace 中已创建的 Secret（含 `access-key` 与 `secret-key`）；当 `eventTransport.enabled` 为 `false` 时拒绝设置 `existingSecret`。                                                                                 | 避免把第三方 broker 凭据写入 Helm release 历史或 `values.yaml`，并与 chart 已有的 `credentials.existingSecret`、`internalTls.existingSecret` 模式保持一致。                               |
| 连集群 `lookup` 校验               | 在 `_helpers.tpl` 中，当设置了 `eventTransport.existingSecret` 且 `lookup "v1" "Secret"` 返回对象时，强制校验 `access-key` 与 `secret-key` 非空；若 `lookup` 返回空（离线 `helm template` 或受 RBAC 限制的 dry-run），仍正常渲染 `secretKeyRef` 并在 `NOTES.txt` 打印提示。 | 与 `secret.yaml`、`secret-internal-tls.yaml` 对齐：在线安装/升级时尽早发现缺键，同时不破坏离线 GitOps 渲染流程。                                                                          |
| 仅限 `server` 容器注入             | 仅在 `deployment.yaml` 的 `server` 容器内渲染 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*`；`enabled: false` 时不渲染任何 `eventTransport` 环境变量。                                                                                                                             | `harness` Pod 与 `web` sidecar 均不直接访问 RocketMQ；最小权限缩小凭据暴露面，且默认关闭时对现有渲染结果零影响。                                                                          |
| 就绪探针与 EventTransport 解耦     | 开启 `eventTransport.enabled: true` 时，`MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE` 保持 `readinessState,db,harnessContract` 不变。                                                                                                                                | 确保 RocketMQ 故障时不会把健康 API Pod 摘除出 `<release>` Service，也不会阻塞滚动重启；降级状态仍可通过服务端日志和可选 `eventTransport` Actuator 健康组件（`DEGRADED` / HTTP 200）观测。 |
| `application.yml` 显式环境变量绑定 | 在 `application.yml` 中为全部 12 个 `qwen.managed-agent.event-transport.*` 属性绑定 `${QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*:...}`。                                                                                                                                         | 保持自动生成的配置参考文档（`docs/users/managed-agent-configuration-reference{,.zh-CN}.md`）与 `managed-agent-server` 其他模块风格一致，为运维明确展示每个属性的环境变量名。              |

## 4. 下游消费方与安全边界

- **`packages/managed-agent-server/contracts`**：`ManagedAgentSettings.EventTransport` 新增 `getNamespace()`、`isSslEnabled()`、`getAccessKey()` 与 `getSecretKey()`（纯接口，不引入框架或 RocketMQ 依赖）。
- **`packages/managed-agent-server/server`**：`ManagedAgentProperties.EventTransport` 实现上述 4 个属性（默认值分别为 `""`、`true`、`""`、`""`）；`application.yml` 将全部 12 个属性绑定到 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*`。`ModuleArchitectureTest` 保持通过（`server` 仍不导入 `org.apache.rocketmq.*`）。
- **`packages/managed-agent-server/adapters`**：`RocketMqEventClients` 在 `EndpointConfig` 中保存这 4 个字段，在首次启动与 `#14249` 后台重连时统一通过 `clientConfiguration(...)` 应用，并对空端点/主题或半配置 ACL 快速失败。
- **`deploy/kubernetes/chart/`**：
  - `values.yaml`：新增 `eventTransport` 配置块（默认 `enabled: false`）。
  - `templates/_helpers.tpl`：新增 `managed-agent.eventTransportEnabled` fail-closed 校验 helper。
  - `templates/deployment.yaml`：仅向 `server` 容器注入 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*`（及可选 `secretKeyRef`）。
  - `templates/NOTES.txt`：启用时输出端点/主题/TLS 摘要、`mqadmin` 预创建提醒、就绪探针隔离说明，以及离线渲染无法检查外部 Secret 的提醒。
- **文档与配置参考**：
  - `packages/managed-agent-server/configuration-descriptions.json` 及重新生成的 `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`。
  - `deploy/kubernetes/README.{md,zh-CN.md}`。

## 5. 约束、风险与运维说明

- **RocketMQ 元数据预创建**：外部 broker 必须是 RocketMQ 5.5.0+ 且开启 `enableLmq=true`、`enableMultiDispatch=true` 和 RocksDB 存储，运维需在启用前预先创建 LITE 父主题与三个 LITE 消费组（`capability-probe`、`wake-bootstrap`、`owner`）。若可达的 broker 缺少这些资源，服务端 Pod 启动仍会快速失败。
- **ACL 密钥轮换**：修改 `eventTransport.existingSecret` 中的 `access-key` 或 `secret-key` 后，需要滚动重启 `deployment/<release>`（`kubectl rollout restart`），因为通过 `secretKeyRef` 注入的环境变量只在容器启动时读取。
- **纯 Pull 模式下的 `OwnerSubscriptions` 范围**：在纯 Pull 多副本拓扑中，每个服务端 Pod 仅订阅本地 `HarnessPoolConnector.attachedSessions()` 中跟踪的 Session。服务端 Pod 重启后，尚未附着到该 Pod 的 Session 会安全回退到 SQL 物化路径，直至后续请求触发附着。
- **测试不内置 RocketMQ**：本地 Helm 测试校验渲染清单、容器/密钥隔离、fail-closed 报错以及针对受控 Kubernetes API peer 的 `--dry-run=server` Secret `lookup`；真实多副本集群 + 真实 RocketMQ 5.5+ 实测仍是独立集群验收门槛（操作步骤见 `deploy/kubernetes/README.zh-CN.md`）。

## 6. 验证计划与验收标准

### 验证计划

- **Java 单元测试与静态检查**（`packages/managed-agent-server`）：
  - `RocketMqEventClientsTest`（`namespace`、`sslEnabled` 开关、`StaticSessionCredentialsProvider` ACL 传递、空 `endpoints`/`topic` 与半配置 ACL 快速失败，以及既有 `#14249` 重连/降级用例），
  - `EventTransportConfigurationTest`（Spring 属性绑定 `namespace`/TLS/ACL、Actuator 健康检查凭据脱敏、半配置 ACL 启动失败，以及既有开关关闭和降级启动用例），
  - `LiteTopicEventTransportTest`、`LiteTopicPublicEventTransportTest`、`EventTransportTraceTest`、`ManagedAgentPropertiesTest`、`ModuleArchitectureTest`，
  - `checkstyle:check` 与 `spotbugs:check`。
- **配置参考一致性校验**：`node scripts/generate-managed-agent-configuration-reference.mjs --check`。
- **Helm lint 与 chart 测试**：
  - `helm lint deploy/kubernetes/chart`（默认配置与 `eventTransport.enabled=true` 配置），
  - `node --test deploy/kubernetes/chart.event-transport.test.mjs deploy/kubernetes/chart.test.mjs deploy/kubernetes/smoke.test.mjs deploy/kubernetes/runtime.test.mjs`，覆盖默认省略、多副本渲染、仅 `server` 注入环境变量与 Secret、就绪探针隔离、`NOTES.txt`、fail-closed 参数校验，以及连集群 `--dry-run=server` 对 `eventTransport.existingSecret` 的 `lookup` 校验。
- **格式校验**：对 `values.yaml`、`chart.event-transport.test.mjs`、`configuration-descriptions.json`、生成的配置参考文档、README 与设计文档执行 Prettier 检查。
- **真实集群验收（独立门槛）**：在多副本 Kubernetes 环境（`server.replicas: 2`、`harness.replicas: 2`）对接真实 RocketMQ 5.5+ proxy，验证正常 smoke、阻断代理流量下的软降级滚动重启，以及恢复网络后免重启自动重连。

### 验收标准

- `eventTransport.enabled: false`（默认）时，渲染清单在 `server`、`web` 和 `harness` 容器中均不包含任何 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` 环境变量或 RocketMQ Secret 引用。
- `eventTransport.enabled: true` 时，仅 `server` 容器收到配置的端点、主题、可选 namespace、TLS 开关、消费组、对账间隔及可选 `access-key` / `secret-key` 的 `secretKeyRef`，`web` 与 `harness` 均不接收，且 `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE` 保持为 `readinessState,db,harnessContract`。
- 非法 chart 输入（非布尔 `enabled`/`sslEnabled`、关闭时传入 `existingSecret`、启用时缺失必填字段，或集群可见的 `existingSecret` 缺少 `access-key`/`secret-key`）均在 Helm 渲染阶段以明确错误信息 fail-closed。
- Java 侧在首次启动与 `#14249` 后台重连时一致应用 `namespace`、`ssl-enabled` 与成对 `access-key`/`secret-key`；半配置 ACL 在启动时快速失败；凭据绝不出现在 Actuator 健康详情或 `EndpointConfig.toString()` 中。
