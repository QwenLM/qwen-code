# 多副本分离式 Kubernetes Helm Chart 与跨 Pod 原生内部 TLS

[English](2026-12-03-managed-agent-helm-multi-replica.md) | [简体中文](2026-12-03-managed-agent-helm-multi-replica.zh-CN.md)

状态：已在 `feat/managed-agent-helm-multi-replica` 实现（基于 [#19022](https://github.com/QwenLM/qwen-code/pull/19022) 叠分支，承接 [#18948](https://github.com/QwenLM/qwen-code/pull/18948) 与 [#19009](https://github.com/QwenLM/qwen-code/pull/19009)），2026-12-03。完成 [#18945](https://github.com/QwenLM/qwen-code/issues/18945) 的路线 A，解除参考 Kubernetes Chart（`deploy/kubernetes/chart/`）的单 Pod 回环与 `Recreate` 限制。

## 1. 问题与现状

在 [#18948](https://github.com/QwenLM/qwen-code/pull/18948) 将 Hosted Harness 统一为纯 Pull 调度且始终开启 Event Ingest、[#19009](https://github.com/QwenLM/qwen-code/pull/19009) 为独立内部监听器（`qwen.managed-agent.internal-server`）提供原生 TLS/mTLS、以及 [#19022](https://github.com/QwenLM/qwen-code/pull/19022) 将协商后的 Harness 能力合约持久化到共享 SQL（`ma_harness_contract`）之后，参考 Helm Chart（`deploy/kubernetes/chart/`）仍将所有工作负载耦合在单个单副本 Pod 中：

1. **单 Deployment 锁死 `replicas: 1` 与 `Recreate`**：`server`、两个硬编码 Harness 容器（`harness`、`harness-b`）以及可选 `web` 共处同一 Pod。每次升级必然断服，`server` 与 `harness` 均无法独立扩缩容，且任一 Harness 容器重启都会暂时把对外 API 端点从 Service 摘除。
2. **内部通道锁死在 Pod 回环（`http://127.0.0.1:8081`）**：Session Store、work-poll、Event Ingest 与可选 Runtime Broker URL 全部硬编码指向回环地址；离开回环后，`BrokerSecurity`、`resolveHostedHarnessWorkUrl`、`resolveManagedRuntimeBrokerBaseUrl` 与 `HttpManagedSessionStore` 均强制要求使用 HTTPS。
3. **跨 Service 的冷启动 Readiness 死锁**：全新空库启动时，首个 `server` Pod 在有 poller 写入 `ma_harness_contract` 之前处于 `NotReady`。默认 ClusterIP Service（`publishNotReadyAddresses: false`）会阻止首个 work-poll 到达启动中的 `server` Pod。
4. **凭证边界耦合**：同 Pod 耦合难以把控制面敏感密钥与 Harness/模型凭证按最小权限彻底隔离。

## 2. 目标与非目标

### 目标

- 始终拆分为两个独立 Deployment：`<release>`（`server` + 可选无状态 `web` sidecar，保留既有 Deployment 名与 selector `component: application`）与 `<release>-harness`（新增独立 `harness` Deployment，selector `component: harness`），各自独立扩缩容与滚动升级。
- 当 `runtime.enabled` 为 `false` 时，支持 `server.replicas >= 1`（默认 `1`）与 `harness.replicas >= 1`（默认 `2`），并默认使用零中断 `RollingUpdate`（`maxSurge: 1, maxUnavailable: 0`）。
- 保留单节点 LOCAL Runtime 安全护栏：当 `runtime.enabled` 为 `true` 时，若 `server.replicas != 1` 则模板渲染直接失败，`<release>` 保持 `Recreate` 与节点亲和，同时 `<release>-harness` 仍独立运行并通过内部 HTTPS 访问 Broker。
- 新增内部 ClusterIP Service `<release>-internal:8081` 并开启 `publishNotReadyAddresses: true`（对外 API Service `<release>:8080` 保持默认 `false`），确保全新空库 0→1 冷启动时首个 work-poll 可顺利到达，同时对外流量始终只打到 `Ready` Pod。
- 通过 Spring Boot 3.5 PEM SSL bundle（`spring.ssl.bundle.pem.internal`、`reload-on-update=true`）在 `server`（`0.0.0.0:8081`）启用原生内部 HTTPS，并在 `harness` 通过 `NODE_EXTRA_CA_CERTS=/run/qwen-internal-tls/ca.crt` 校验证书；同时支持 Chart 自动生成并持久化保留 `<release>-internal-tls` 与运维/cert-manager 自备 Secret（`internalTls.existingSecret`）。
- 落实最小权限凭证隔离：`harness` 仅挂载 `ca.crt`（绝不接触 `tls.key`）且不注入 `mysql-password`、`auth-signing-key`、`session-store-binding-key` 或 `runtime-credential-key`；`server` 仅挂载 `tls.crt`/`tls.key` 且不注入 `model-api-key`。

### 非目标

- 不在 Chart 中启用内部双向 TLS（`client-auth=need`）：当前 `packages/cli` 的 Node.js `fetch` 尚未加载客户端证书；仍由服务端 TLS 叠加 Harness token、writer 绑定 HMAC 凭证与 Broker token 构成信任边界。
- 不修改 `packages/cli` 或 Java 生产代码：`managed-web-serve.ts` 强制 `apiUrl` 为回环 HTTP（`http://127.0.0.1:8080`）且本身完全无状态，因此将 `web` 作为可选 sidecar 留在 `<release>` Pod 内即可随 `server` 多副本原生水平扩展，零 CLI 改动。
- 不新增 HPA、PDB、Ingress、NetworkPolicy 或外部数据库拆分开关。

## 3. 设计决策

| 决策                       | 选择                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 理由                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment 拆分方式        | 始终渲染两个 Deployment：`<release>`（`server` + 可选 `web`，selector `component: application`）与 `<release>-harness`（`harness`，selector `component: harness`）                                                                                                                                                                                                                                                                                                                                                                     | 遵循 Simplicity First，避免维护两套拓扑模板与双倍测试矩阵，同时保留 `<release>` 不可变的 selector 以支持原地 `helm upgrade`。                                           |
| 副本数与升级策略           | `server.replicas: 1`、`harness.replicas: 2`。`harness` 始终使用 `RollingUpdate (maxSurge: 1, maxUnavailable: 0)`；`server` 在 `runtime.enabled=false` 时同样使用该 `RollingUpdate`，在 `runtime.enabled=true` 时强制校验 `server.replicas == 1` 并保持 `Recreate`                                                                                                                                                                                                                                                                      | 保持默认单机资源占用不变，同时开箱支持多副本与零中断滚动升级（即便 `replicas: 1` 也可无感替换），并在 LOCAL 模式下杜绝 RWO PVC 争抢与本地进程所有权损坏。               |
| Harness 实例标识           | 通过 Kubernetes Downward API `metadata.name` 注入 `QWEN_HOSTED_HARNESS_INSTANCE_ID`；每个 Harness Pod 统一监听自身回环 `127.0.0.1:4170`                                                                                                                                                                                                                                                                                                                                                                                                | Pod 名称在命名空间内天然唯一且满足 `BrokerValues.requireInstanceId`（`[A-Za-z0-9._:-]{1,128}`），消除同 Pod 内硬编码 `harness`/`harness-b` 与 `4170`/`4172` 端口错开。  |
| 内部 Service 端点发布      | `<release>-internal`（8081）设置 `publishNotReadyAddresses: true`；对外 `<release>`（8080/4171）保持默认 `false`                                                                                                                                                                                                                                                                                                                                                                                                                       | 精准打通空库 0→1 冷启动的首次合约协商，同时严守对外 API 绝不向 `NotReady` Pod 转发流量的边界。                                                                          |
| 内部 TLS 证书管理          | 新增 `internalTls.existingSecret`（默认空）。为空时生成并保留 `<release>-internal-tls`（`type: kubernetes.io/tls`、`helm.sh/resource-policy: keep`、3650 天内部 CA + 365 天覆盖全部 4 种 Service DNS SAN 的服务端叶证书），升级时通过 `lookup` 原样保留，仅在连集群且存在旧主 Service 但无内部 Service 的单 Pod 拆分升级时允许首次补建（已拆分或离线 GitOps 升级缺失则 fail-closed），并在可读到 `ca.crt` 时为 `<release>-harness` 写入 `checksum/internal-tls-ca`；非空时在连集群 `lookup` 期间校验 `ca.crt`/`tls.crt`/`tls.key` 齐全 | 零前置条件开箱即用，避免 10 年期叶证书，防止无权限或离线升级意外轮换 CA，CA 轮换时自动滚动 Harness Pod，并天然兼容 cert-manager 标准 `kubernetes.io/tls` Secret。       |
| Spring Boot PEM SSL Bundle | 配置 `QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS=0.0.0.0`、`QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT=8081`、`QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_BUNDLE=internal`、`SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_CERTIFICATE=file:/run/qwen-internal-tls/tls.crt`、`SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_PRIVATE_KEY=file:/run/qwen-internal-tls/tls.key` 与 `SPRING_SSL_BUNDLE_PEM_INTERNAL_RELOAD_ON_UPDATE=true`                                                                                                                    | 零 Java 生产代码改动；Spring Boot 3.5 `PemPrivateKeyParser` 原生支持 Helm `genSignedCert` 输出的 PKCS#1 RSA 私钥，且支持 Kubernetes Secret 轮换时热重载 Tomcat 连接器。 |
| WebShell 归属              | 保留可选 `web` sidecar 在 `<release>` Pod 内访问本 Pod `http://127.0.0.1:8080`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `managed-web-serve.ts` 强制回环 `apiUrl` 且自身无状态（Terminal Ticket 已存 SQL），随 `server` 多副本原生扩展。                                                         |

## 4. 下游消费者与边界

- `deploy/kubernetes/chart/values.yaml`、`templates/_helpers.tpl`、`templates/secret-internal-tls.yaml`、`templates/service.yaml`、`templates/deployment.yaml`、`templates/deployment-harness.yaml`、`templates/NOTES.txt`：落地双 Deployment、内部 HTTPS Service 与托管/外部 TLS Secret 配置。
- `deploy/kubernetes/chart.test.mjs`：覆盖默认与多副本渲染、`RollingUpdate` 与 LOCAL `Recreate` 护栏、X.509 CA/Leaf/SAN 链校验、服务端 `lookup` 升级保活与旧版首次补建、`internalTls.existingSecret` 校验及最小权限凭证隔离。
- `packages/managed-agent-server/verification/.../InternalServerPemTlsTest.java`：新增独立的服务端认证 `file:` PEM + PKCS#1 RSA 私钥用例，实证 Spring Boot 3.5 直接兼容 Helm `genSignedCert` 生成的 PEM 格式。
- `deploy/kubernetes/README.md` 与 `deploy/kubernetes/README.zh-CN.md`：更新分离拓扑、多副本扩缩容、内部 TLS / cert-manager 对接、内置 MySQL 连接数上限、空库多副本首次启动说明与升级指引。
- Java 生产代码、`V1__managed_schema.sql` 与 `packages/cli`：无需修改。

## 5. 风险与运维说明

- **空库直接以 `server.replicas > 1` 首次安装**：若全新空库上直接启动多个 `server` Pod，后进入 `ManagedSchemaConfiguration` 的副本可能在第一个副本尚未完成 Flyway V1 建表时看到半建表或仅含 `flyway_schema_history` 而失败重启一次，待首副本建表完成后自动恢复就绪；按默认 `server.replicas: 1` 安装后再扩容则不会触发。
- **内置 MySQL 连接数上限**：内置单副本 MySQL 8.4 默认 `max_connections=151`，每个 `server` 副本默认连接池上限 `QWEN_MANAGED_AGENT_DB_MAX_POOL_SIZE=20`，可稳妥支撑约 6 个以内副本；更大规模或生产高可用仍建议使用外部托管 MySQL。
- **从旧单 Pod 回环版本原地升级**：`<release>` Deployment 保留原名与 selector，移除内嵌 Harness sidecar，同时新建 `<release>-harness`、`<release>-internal` 与 `<release>-internal-tls`；需使用包含 #19009 与 #19022 的新 `server` 镜像与配套 `harness` 镜像一起升级。

## 6. 验证计划与验收标准

### 验证计划

- 对 `deploy/kubernetes/chart` 运行 `helm lint`，覆盖默认、多副本、`runtime.enabled=true`、`web.enabled=true` 与 `internalTls.existingSecret` 场景。
- 运行 `node --test deploy/kubernetes/*.test.mjs`，覆盖模板渲染、X.509 证书链与 SAN 校验、服务端 `lookup` 升级保活、非法配置 fail-closed 护栏以及最小权限凭证隔离。
- 运行 `InternalServerPemTlsTest`、Checkstyle 与 SpotBugs，验证 Spring Boot 3.5 通过 `file:` PEM bundle 加载 PKCS#1 RSA 私钥并正常提供内部 HTTPS。
- 对改动的 Markdown 与 JS 文件运行 Prettier 格式检查。

### 验收标准

- 默认与多副本渲染均输出独立的 `<release>` 与 `<release>-harness` Deployment，内部通信统一走 `https://<release>-internal:8081`，内部 Service 开启 `publishNotReadyAddresses: true` 而对外 Service 为 `false`。
- `runtime.enabled=true` 强拒绝 `server.replicas != 1` 并保持 `Recreate`；`runtime.enabled=false` 支持 `server.replicas >= 1` 与 `harness.replicas >= 1` 的零中断 `RollingUpdate`。
- `harness` Pod 绝不挂载 `tls.key` 或控制面数据库/签名/绑定/Runtime 密钥，`server` Pod 绝不注入 `model-api-key`。
- 本地全部 `helm lint`、`deploy/kubernetes/*.test.mjs`、Java `InternalServerPemTlsTest` / Checkstyle / SpotBugs 及 Prettier 检查全部通过。
