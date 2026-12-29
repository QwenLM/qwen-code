# 在 Kubernetes 部署 Managed Agent

[English](README.md) | [简体中文](README.zh-CN.md)

这个实验性 Helm chart 将签名认证的 Managed Agent API Deployment（`server.replicas`，
默认 `1`）与独立的纯 Pull 模式 Hosted Harness Deployment（`harness.replicas`，默认
`2`）通过内部 ClusterIP HTTPS Service 连接部署，并为 MySQL 8.4 配置持久卷。提供
镜像和模型配置后，一条 Helm 命令即可安装整套服务。默认支持文本 Session 以及 API 与
Harness Pod 的独立水平扩缩；可选配置增加可信单节点 Workspace 文件、前台 Shell
（保持服务端单副本加 `Recreate`）和 Managed WebShell 网关 sidecar。K2 CSI
provisioning 仍是独立部署。

## 前置条件

- Kubernetes 1.28 或更新版本、Helm 3.18 或更新版本、kubectl，以及可创建 workload、
  Service、ConfigMap、Secret 和 PVC 的 namespace。
- 支持 ReadWriteOnce 的默认 StorageClass，或显式指定
  `mysql.storage.className`。数据库卷默认申请 10 GiB。
- 容器构建工具和集群可访问的镜像仓库。两个应用镜像必须来自同一经过评审的源码
  revision，并匹配节点 CPU 架构。不假设已有公开发布的 Managed Agent 镜像。
- OpenAI 兼容模型 endpoint、模型 ID 和 API key。

每个服务端 Pod 申请 250m CPU 和 512 MiB 内存（启用 WebShell 时额外增加 100m CPU
和 128 MiB），每个 Harness Pod 申请 250m CPU 和 512 MiB 内存，MySQL 申请 250m
CPU 和 512 MiB 内存（默认 1 个 server + 2 个 Harness + 1 个 MySQL 合计 1000m CPU
和 2 GiB 内存）。资源 requests 和 limits 可在 [values.yaml](chart/values.yaml)
配置。各工作负载无需 Kubernetes API 权限，不挂载 service-account token。

## 构建镜像

在仓库根目录执行。替换镜像仓库并选择集群平台；示例构建 Linux amd64 镜像：

```bash
QWEN_K8S_REV=$(git rev-parse HEAD)
QWEN_K8S_REGISTRY=registry.example.com/team
docker buildx build --platform linux/amd64 --push \
  -f packages/managed-agent-server/Dockerfile \
  -t "$QWEN_K8S_REGISTRY/managed-agent:$QWEN_K8S_REV" .
docker buildx build --platform linux/amd64 --push \
  -f Dockerfile \
  -t "$QWEN_K8S_REGISTRY/qwen-cli:$QWEN_K8S_REV" .
```

在 checkout 外准备部署 values 文件。使用上面的真实镜像地址，优先采用不可变镜像
摘要：

```yaml
server:
  image: registry.example.com/team/managed-agent@sha256:<server-digest>
  replicas: 1
harness:
  image: registry.example.com/team/qwen-cli@sha256:<cli-digest>
  replicas: 2
model:
  id: <provider-model-id>
  baseUrl: https://provider.example/v1
```

私有仓库增加 `imagePullSecrets: [{name: registry-credentials}]`，并在安装前在部署
namespace 创建对应仓库 Secret。每次升级的两个镜像都应来自同一源码 revision。

启用 LOCAL Workspace 工具时，从上述精确的两个镜像构建第三个镜像。它将 Java
JAR/JRE 与 CLI 镜像中的 Node.js、bundled worker 和 Linux 文件系统工具组合。
三个镜像的 CPU 架构必须相同：

```bash
docker buildx build --platform linux/amd64 --push \
  -f deploy/kubernetes/runtime.Dockerfile \
  --build-arg SERVER_IMAGE="$QWEN_K8S_REGISTRY/managed-agent:$QWEN_K8S_REV" \
  --build-arg HARNESS_IMAGE="$QWEN_K8S_REGISTRY/qwen-cli:$QWEN_K8S_REV" \
  -t "$QWEN_K8S_REGISTRY/managed-agent-runtime:$QWEN_K8S_REV" .
```

Runtime 镜像在构建时检查 `java`、`node`、bundled CLI 入口和原生 `stat`。
启用工具时，将 `server.image` 指向此组合镜像。默认文本模式继续使用较小的 Java
镜像。WebShell 使用匹配的 CLI 镜像，其中需包含构建后的静态资源和
`qwen serve --managed-web-config` 命令。

## 安装

将模型 API key 写入私有文件，不包含 shell 引号，权限限制为 0600。然后在仓库根目录
执行：

```bash
helm upgrade --install managed-agent deploy/kubernetes/chart \
  --namespace qwen-managed-agent --create-namespace \
  --values /private/managed-agent-values.yaml \
  --set-file model.apiKey=/private/model-api-key \
  --wait --timeout 15m
```

首次安装时，chart 在 `<release>-keys` 中生成相互独立的签名、Session Store、
Harness 和数据库随机凭据。卸载时保留该 Secret，后续安装和升级复用它。开启可选组件
时仅补齐其缺失的键，关闭组件仍保留已有全部键。升级时缺少受管凭据 Secret 会失败，
保留数据库 PVC 却缺少 Secret 时重新安装也会拒绝；请恢复原 Secret，不要重新生成
数据库密码或 journal 密钥。已有部署忽略 `model.apiKey`：更新模型凭据需显式轮换
Secret 的 `model-api-key`，然后重启 Harness Deployment
（`kubectl -n qwen-managed-agent rollout restart deployment/managed-agent-harness`）。

Helm 会将受管 Secret 内容保存到 release 元数据。若要独立管理凭据，设置
`credentials.existingSecret` 并省略 `model.apiKey`。该 Secret 必须已存在于 release
namespace，包含以下全部键：

| 键                          | 值                                                                               |
| --------------------------- | -------------------------------------------------------------------------------- |
| `auth-signing-key`          | 至少 32 个 UTF-8 字节                                                            |
| `session-store-binding-key` | 独立密钥，至少 32 个 UTF-8 字节                                                  |
| `harness-token`             | Java 与 Harness 共享的私有 bearer token                                          |
| `capability-digest`         | `sha256:` 后跟 64 位小写十六进制字符                                             |
| `mysql-password`            | 应用数据库密码                                                                   |
| `mysql-root-password`       | MySQL 初始化 root 密码                                                           |
| `model-api-key`             | Provider API key                                                                 |
| `runtime-broker-token`      | `runtime.enabled` 时必需；私有 Broker bearer token                               |
| `runtime-credential-key`    | `runtime.enabled` 时必需；32 个随机字节的 base64 编码                            |
| `web-token`                 | `web.enabled` 时必需；非空的独立浏览器 bearer token，不能等于 `auth-signing-key` |

Runtime credential key ID 固定为 `kubernetes-v1`；存在保留的 binding 时必须保留此
密钥。连接集群时，Helm 会检查已有自管 Secret 的必需键；离线 `helm template` 无法
读取它，Kubernetes 仍会在容器启动前要求所有引用的键存在。已有部署缺少凭据时，
不能用新随机值替换。保留 Runtime PVC 却缺少 Runtime 密钥时，开启受管 Runtime 也会
拒绝生成新值，要求恢复原 Secret。

仅更改数据库 Secret 不会更改已有卷中的 MySQL 账号，数据库密码轮换需单独协调。
MySQL 初始化时授予应用用户数据库权限，以及 Flyway 启动探针所需的
`performance_schema.user_variables_by_thread` SELECT 权限。

### 内部 HTTPS（默认）与可选明文 HTTP 拓扑

默认（`internalTls.enabled: true`）在首次安装（或首次在线从拆分前的单 Pod 版本
升级）时，chart 会创建并保留内部 TLS Secret `<release>-internal-tls`
（`type: kubernetes.io/tls`，`helm.sh/resource-policy: keep`），内含自签 10 年
内部 CA（`ca.crt`）和 365 天服务端叶证书（`tls.crt`、`tls.key`），SAN 覆盖
`<release>-internal`、`<release>-internal.<namespace>`、
`<release>-internal.<namespace>.svc` 和
`<release>-internal.<namespace>.svc.cluster.local`。后续升级会原样保留该
Secret；若在已拆分的部署或离线 GitOps 渲染中无法读取 `<release>-internal-tls`，
升级将 fail-closed 拒绝继续，防止意外轮换 CA。生产部署与离线 GitOps 流水线建议
设置 `internalTls.existingSecret` 指向由外部（例如 cert-manager）管理的同
namespace Secret，包含匹配上述 DNS SAN 的 `ca.crt`、`tls.crt` 和 `tls.key`。
服务端 Pod 仅挂载 `tls.crt` 与 `tls.key` 并通过 Spring Boot PEM SSL bundle 加载
（开启 `reload-on-update=true`）；Harness Pod 仅通过 `NODE_EXTRA_CA_CERTS`
挂载 `ca.crt`，在连集群升级时通过 `checksum/internal-tls-ca` Pod 注解随 `ca.crt`
变化自动触发滚动，且不会接触 TLS 私钥或服务端数据库/签名密钥。

如果集群已通过 Service Mesh 提供传输加密，或在受信私有内网中仅使用纯文本模式
（未启用 LOCAL Runtime 工具），可设置 `internalTls.enabled: false` 显式启用内部
明文 HTTP。关闭后 chart 不会创建或挂载任何内部 TLS Secret，将内部地址切为
`http://<release>-internal:8081`，并在服务端 Pod 注入
`QWEN_MANAGED_AGENT_SESSION_STORE_ALLOW_INSECURE_HTTP=true`、在 Harness Pod 注入
`QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP=true`。若将
`internalTls.enabled: false` 与 `internalTls.existingSecret` 或
`runtime.enabled: true` 同时配置，chart 会 fail-closed 拒绝渲染（Managed Runtime
Broker 客户端在非回环地址上要求 HTTPS）。

默认启用的内部路由均校验 token 或 HMAC；若手动开启可选的渠道适配内部路由
（`/internal/managed-channels/v1/**`，默认关闭且未暴露在 chart values 中），
由于 `<release>-internal:8081` 集群内可达，启用前须先配置 Kubernetes
`NetworkPolicy` 隔离或内部 mTLS。

- 公开 ClusterIP Service `<release>` 仅在 `8080` 暴露签名认证的公开 API（启用
  `web.enabled` 时额外暴露 `4171`），且仅路由到就绪的服务端 Pod。
- 内部 ClusterIP Service `<release>-internal` 在 `8081` 暴露服务端认证 HTTPS，并开启
  `publishNotReadyAddresses: true`，指向 `<release>` 服务端 Deployment。暴露未就绪
  端点用于打破空库冷启动环：Harness Pod 可在服务端 `harnessContract` 就绪指示器转
  `UP` 之前发送首次 work-poll 并协商共享 SQL Hosted Harness 契约。
- 服务端 Pod 监听 `0.0.0.0:8081`，配置
  `QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=https://<release>-internal:8081`。
- Harness Pod 运行在独立的 `<release>-harness` Deployment 中，不开启任何本地
  HTTP 监听端口，通过 Downward API 将自身 Kubernetes Pod 名（`metadata.name`）作为
  `QWEN_HOSTED_HARNESS_INSTANCE_ID`，轮询
  `QWEN_MANAGED_HARNESS_WORK_URL=https://<release>-internal:8081`，经由
  `$QWEN_RUNTIME_DIR/hosted-harness-health.json` 上报 startup/liveness/readiness
  健康状态，并在收到 `SIGTERM` 时优雅排空已持有的会话。当 `runtime.enabled` 为 true
  时，Harness Pod 额外获得
  `QWEN_MANAGED_RUNTIME_BROKER_URL=https://<release>-internal:8081` 和
  `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`；为 false 时均不注入，保持纯文本模式。

Harness 池没有静态成员。work pull、first placement 和 event ingest 均已开启，
SQL wake dispatch 使会话在干净挂起后释放 placement。由于服务端与 Harness 位于独立
Deployment，Harness Pod 重启不会从公开 Service 摘除 API 端点。没有 Harness 认领的
Turn 会在 120 秒认领截止时间后以 `hosted_harness_capacity_unavailable` 失败。此模式
下打包准备不可用。不启用无认证公开监听、LoadBalancer 或 Ingress。远程客户端使用独立
配置的 TLS ingress 或可信网关，并保留 API 签名；tenant 和 actor header 本身不能认证
调用者。

### 扩缩容与运维边界

在默认纯文本模式下，`<release>` 与 `<release>-harness` 均使用 `RollingUpdate`
（`maxSurge: 1`、`maxUnavailable: 0`），可通过 `server.replicas` 和
`harness.replicas` 独立扩缩。

- **空库首次启动**：首次面向全新数据库安装时建议保持 `server.replicas: 1`，由单个
  服务端 Pod 干净完成 Flyway V1 初始化后再扩为多副本，避免并发建表触发重试重启。
- **内置 MySQL 连接上限**：内置 MySQL 8.4 StatefulSet 默认 `max_connections=151`，
  而每个服务端 Pod 的 Druid 连接池默认 `max-active=20`（使用内置 MySQL 时大约支持
  6 个服务端副本；更大规模请调高 `max_connections` 或改用独立外部 MySQL）。
- **Harness 常驻 Session 上限**：`harness.maxSessions`（默认为空）会为 Harness Pod
  设置 `QWEN_HOSTED_HARNESS_MAX_SESSIONS`。持有或正在打开的 Session 达到该数量的
  Pod 不再认领新的 Session，但会继续服务已持有的 Session。留空时只有"最多同时 8 个
  冷启动"的限制，繁忙的 Pod 可能持续认领直到内存耗尽。空闲 Session 约 10 分钟后会被
  挂起，所以该上限主要限制突发负载。Session 的内存随其历史增长，每个 Pod 的消息正文
  缓存最多可占用 256 MiB，因此请在 `harness.resources.limits.memory` 内为两者预留
  空间。所有 Pod 都达到上限时，需要认领的 Turn 会在 120 秒认领截止时间后以
  `hosted_harness_capacity_unavailable` 失败。
- **Harness 停止时限**：`harness.drainTimeoutSeconds`（默认为空）会为 Harness Pod
  设置 `QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`。正在停止的 Pod 不再认领新的
  Session，并交出持有的 Session，完成后立即退出。运行中的 Turn 会先完成当前一步
  （一条模型回复和它要求执行的工具），再到其他 Pod 上继续。有后台工作的 Turn 会留到
  自己结束；等待用户的 Turn 也是如此，除非打开 `server.actionParking`。该配置是这一
  过程的最长时间；留空时使用 Harness 默认的 45 秒。chart 会把 Pod 的
  `terminationGracePeriodSeconds` 设为比它多 15 秒。到时限仍在输出的模型回复会被切断：60 秒租约到期后，其他 Pod 会重新请求该回复。但如果 Session 带有 Hook 或
  MCP server，Turn 的第一条回复不会重新请求。只带 MCP server 时，该 Turn 会以不完整的
  回复结束，停止原因为 `harness_interruption`。带 Hook 时，该 Turn 会停在
  `recovery_blocked`，取消该 Turn 之前，Session 不再接收新消息。如果单独一步
  经常超过 45 秒，请调大该值。调大后，正在停止的 Pod 会更久地占用内存；节点排空或
  自动扩缩容组件也可能有自己更短的时限。
- **等待中的 Turn**：`server.actionParking`（默认 `false`）让等待审批或等待回答的
  Turn 可以离开它所在的 Harness Pod。它会设置
  `QWEN_MANAGED_AGENT_ACTION_PARKING_ENABLED` 和
  `QWEN_MANAGED_AGENT_MCP_PARKING_ENABLED`。这类 Turn 在 Pod 停止时立即离开，平时则在
  60 秒后离开；答复到达后可在任意 Pod 上继续。不打开时，一个未处理的审批就会让正在
  停止的 Pod 等满整个停止时限。默认打开所需的测量见
  [#20037](https://github.com/QwenLM/qwen-code/issues/20037)。
- **Turn 时限**：`server.approvalTimeoutSeconds`（1 到 86400）设置
  `QWEN_MANAGED_AGENT_APPROVAL_TIMEOUT`，即审批或问题等待用户多久后过期。
  `server.turnDeadlineSeconds`（1 到 2147483）设置
  `QWEN_MANAGED_AGENT_HARNESS_TURN_DEADLINE`，即一个 Turn 总共可以运行多久。两者默认
  为空，此时使用服务端默认的 10 分钟和 30 分钟。Turn 等待用户的时间计入其时限，因此
  Turn 时限应明显大于审批时限。调大 Turn 时限也意味着：如果模型流卡住且无人取消，该
  Turn 可能运行更久。Session 沿用创建时的审批时限；Turn 时限对每个新 Turn 生效。
- **内部 CA 轮换**：服务端 Pod 通过 Spring Boot SSL bundle 文件监听（`reload-on-update=true`）
  原地热加载 `tls.crt`/`tls.key`。由于 Node.js 仅在进程启动时读取
  `NODE_EXTRA_CA_CERTS`，轮换内部 CA 需采用两步滚动：先将新旧 CA 同时写入 `ca.crt`
  并滚动重启 `<release>-harness`，再切换 `tls.crt`/`tls.key` 为新 CA 签发的叶证书，
  最后从 `ca.crt` 移除旧 CA 并再次滚动 `<release>-harness`。

## 启用可信单节点 Workspace 工具

此选项在一个显式信任的节点上运行现有 LOCAL 进程 Runtime。节点必须提供真实且非空
的 `/etc/machine-id`、Linux 进程和 namespace 身份，以及支持可靠目录 birth time
的持久存储。chart 将节点 machine ID 只读挂入服务端，不伪造主机身份，不申请
privileged 容器，也不委派 cgroup。集群策略拒绝此 hostPath 时，请保持关闭。

增加以下 values，使用上述组合镜像，并填写已批准执行主机的精确 Kubernetes Node
名称：

```yaml
server:
  image: registry.example.com/team/managed-agent-runtime@sha256:<runtime-digest>
  replicas: 1
runtime:
  enabled: true
  nodeName: <trusted-node-name>
  storage:
    workspaceSize: 10Gi
    stateSize: 1Gi
    className: <qualified-storage-class>
```

由于 LOCAL Runtime 固定在单节点和 ReadWriteOnce PVC 上，`runtime.enabled: true`
强制要求 `server.replicas: 1`（设置其他值时 chart fail-closed 拒绝渲染），并将
服务端 Deployment 策略切回 `Recreate`。独立的 `<release>-harness` Deployment 仍保持
`RollingUpdate`，不带节点亲和或 Runtime PVC 挂载，可独立扩缩并通过
`https://<release>-internal:8081` 访问单副本服务端的 Runtime Broker。

Node affinity 将服务端调度固定到该节点，同时保留 scheduler 绑定
WaitForFirstConsumer 卷的流程。chart 保留两个 PVC：`/workspaces` 保存创建的
Workspace，`/runtime-data` 保存私有 state 和 Runtime home；旧式 cwd 仍为
`/workspace`。启动器创建 owner 私有的 state/home 子目录，将目录和文件分别恢复为
0700/0600，拒绝符号链接、非普通条目和不同 owner。Kubelet 使用
`fsGroupChangePolicy: OnRootMismatch`，避免每次挂载都扩宽已有记录权限。SQL、
两个 PVC、凭据 Secret、节点身份和原文件身份共同构成一个部署；复制 PVC 内容到
其他主机不能授权接管。

安装后，以签名请求调用 `POST /api/agent/web-shell/v1/workspaces/create`，body 为
`{"displayName":"Project","idempotencyKey":"<unique-key>"}`。现有 API 创建目录、
验证并注册物理存储，再授予已认证 tenant/actor OWNER 权限。将返回的 `workspaceId`
用于 Session 创建请求的 `workspace.workspace_id`，不要手工写入注册或权限数据行。
下方 WebShell 选项提供同一流程。

该模式启用文件、前台 Shell、持久 Session 隔离和 verified Workspace recovery，
使用 `default` 询问式审批。在该策略下，Shell 命令需要审批响应；child agents 和
tool publication 保持关闭。后台 Shell、Monitor、command Hooks 和任意逃逸进程不在
该模式的验收范围。工具使用服务端账号的文件系统权限，可访问 Workspace 之外的路径，
请用于可信工作负载。前台 Shell receipt 路径不需要对象存储账号。

计划替换 Pod 或 Helm 升级前，必须关闭所有工具 Session，确认物理 close、journal
sealed，以及 storage/Runtime holder 已清空。请保留这一显式运维门槛；chart 不自动
drain Session。新 Pod 的 PID/time namespace 已改变，不能因节点和 PVC 不变就接管旧
LOCAL worker。干净升级后，应对保留的 Workspace 创建新 Session。意外 worker/Pod
丢失必须保留原来的不确定 effect 和准入 fence；重试或删除 SQL 行都不能授权重放或
伪造清理结果。

## 启用 Managed WebShell

可选网关只提供 Managed UI，并以一个固定可信 tenant/actor 对 Java 请求签名，不构成
多用户认证系统。可以独立开启（同样支持 `server.replicas > 1`），也可以与 LOCAL
工具一起开启：

```yaml
web:
  enabled: true
  tenantId: <trusted-tenant-id>
  actorId: <trusted-actor-id>
```

`web.image` 留空时复用 `harness.image`。网关作为无状态 sidecar 运行在 `<release>`
服务端 Deployment 中（terminal ticket 保存在 SQL 中），使用独立 home 和临时目录，
仅接收浏览器 token 和只读签名密钥文件，不读取模型 API key、内部 TLS 私钥或
Runtime/Workspace 卷。其配置只包含 loopback Java URL（`http://127.0.0.1:8080`）、
固定 tenant/actor 和签名密钥文件路径；浏览器身份 header 不决定调用者。普通 daemon
Session、文件系统、Shell、设置、MCP、ACP 和 WebSocket 路由均关闭。

转发浏览器端口：

```bash
kubectl -n qwen-managed-agent port-forward service/managed-agent 4171:4171
```

打开[本地 WebShell](http://127.0.0.1:4171/)，使用 Secret 中独立的 `web-token` 完成
认证。签名密钥留在服务端。启用 LOCAL 工具后，可通过 Managed UI 创建/选择
Workspace 和完成审批。使用外部 TLS ingress 时，在 `web.allowOrigins` 配置精确的
浏览器 origin，例如 `[https://agent.example.com]`；chart 本身不创建 ingress。

## 启用外部 RocketMQ EventTransport（可选）

在多副本控制面部署（`server.replicas > 1`）中，可以按需将服务端 Pod 接入外部
RocketMQ 5.5.0+（开启 `enableLmq=true`、`enableMultiDispatch=true` 且使用
RocksDB 消息存储）以启用 LiteTopic
EventTransport。EventTransport 用于加速跨副本的冷 Session 唤醒（`wake.requested`）
与消息物化通知（`public_event`）；MySQL 仍是每次提交的持久化真相源，跨副本 SSE
流式推送仍由共享 SQL 尾部轮询（`EventTailPoller`）提供。chart 仅连接外部 broker，
不内置部署 RocketMQ。

启用 `eventTransport.enabled: true` 之前，请先在 RocketMQ 集群上预先创建 LITE
父主题与三个 LITE 消费组（若在 [values.yaml](chart/values.yaml) 中覆盖了默认名，
请同步替换下列名称）：

```bash
mqadmin updateTopic -c <cluster> -t qwen-managed-events -a +message.type=LITE
mqadmin updateSubGroup -c <cluster> -g qwen-managed-journal-capability-probe -o true --attributes +lite.bind.topic=qwen-managed-events
mqadmin updateSubGroup -c <cluster> -g qwen-managed-wake-bootstrap -o true --attributes +lite.bind.topic=qwen-managed-events
mqadmin updateSubGroup -c <cluster> -g qwen-managed-session-owner -o true --attributes +lite.bind.topic=qwen-managed-events
```

如果 RocketMQ proxy 启用了 ACL 认证（例如云上托管 RocketMQ 实例），请在 release
所在 namespace 中创建独立 Secret 保存 `access-key` 和 `secret-key`，不要把凭据
写入 `values.yaml`：

```bash
kubectl -n qwen-managed-agent create secret generic rocketmq-acl \
  --from-literal=access-key=<rocketmq-access-key> \
  --from-literal=secret-key=<rocketmq-secret-key>
```

轮换 `eventTransport.existingSecret` 中的 `access-key` 或 `secret-key` 后，需要
重启服务端 Deployment（`kubectl -n qwen-managed-agent rollout restart deployment/managed-agent`）
才会生效，因为 Kubernetes 仅在容器启动时读取 `secretKeyRef` 环境变量。

在部署 values 文件中启用 EventTransport（空库首次安装保持 `server.replicas: 1`
以完成 Flyway V1 初始化，就绪后再扩为 `2` 及以上多副本）：

```yaml
server:
  # 空库首次安装保持 1（完成 Flyway V1 初始化），就绪后扩至 2 及以上。
  replicas: 1
harness:
  replicas: 2
eventTransport:
  enabled: true
  endpoints: rocketmq-proxy.messaging.svc.cluster.local:8081
  topic: qwen-managed-events
  # 可选 RocketMQ 5.x namespace（例如阿里云 RocketMQ 实例 namespace）。
  namespace: ''
  # 默认启用 TLS；仅在受信内网连接明文 proxy 时设为 false。
  sslEnabled: true
  # 可选的已有 Secret，需包含 access-key 与 secret-key（仅在创建 Secret 后取消注释）。
  # existingSecret: rocketmq-acl
  # 可选的分片数与生产者有界重试缓冲默认值：
  wakeBootstrapShards: 16
  producerRetryBufferCapacity: 1024
```

仅在已创建该 Secret 后设置 `eventTransport.existingSecret`，代理无需 ACL 时请省略，
后续若将 `eventTransport.enabled` 改回 `false` 时请同时移除。连接集群渲染时，Helm 会校验 `eventTransport.existingSecret` 中同时包含 `access-key`
与 `secret-key`；离线 `helm template` 无法检查外部 Secret，Kubernetes 仍会在启动
`server` 容器前要求这两个键均存在。

- **容器与密钥隔离**：`QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` 环境变量与 ACL
  `secretKeyRef` 仅注入 `server` 容器，绝不暴露给 `web` sidecar 或
  `<release>-harness` Pod。
- **唤醒引导分片与 broker 死客户端过期**：`eventTransport.wakeBootstrapShards`
  （范围 `1..256`，默认 `16`）按 Session id 将 `wake.requested` 通知分散到
  `<wakeBootstrapLiteTopic>-0` .. `-(N-1)`（`1` 时直接使用基础名称）。Helm 渲染与
  服务端启动均会拦截最长派生分片名超过 RocketMQ 64 字符上限的配置。当某个服务端 Pod
  持有未确认唤醒期间崩溃时，仅该分片等待 broker 死客户端过期（`channelExpiredTimeout`，
  默认 2 分钟；自建 broker 如需更短单分片重投窗口可下调该参数，同时 SQL `WakeRecovery`
  仍每 2 秒独立兜底待处理唤醒）。
- **生产者有界重试缓冲**：`eventTransport.producerRetryBufferCapacity`
  （范围 `0..65536`，默认 `1024`；`0` 表示关闭缓冲）在 broker 降级或瞬态发送失败期间
  保留待发发送（每条分片 `wake.requested` 占用 2 个条目：Session LiteTopic 与引导分片），
  恢复后按单条探测指数退避（1 秒 → 15 秒）异步排空。Actuator 可选的 `eventTransport`
  健康详情暴露 `bufferedEnvelopes` 与 `droppedEnvelopes`（统计所有未送达即放弃的信封：
  缓冲溢出、永久 4xx 拒绝/构造失败、`capacity = 0` 丢弃及停机释放）。
- **软降级启动与就绪探针隔离**：`eventTransport` 刻意不加入
  `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE`
  （保持为 `readinessState,db,harnessContract`）。当服务端 Pod 启动或滚动升级期间
  RocketMQ proxy 不可达时，Pod 仍会以软降级模式干净启动（服务端日志记录
  `event-transport broker unreachable at ...`，可选的 `eventTransport` Actuator
  健康组件报告 `DEGRADED` 且 `/actuator/health` 保持 HTTP 200），继续通过 SQL 回退
  路径正常服务 Turn，并在 broker 恢复后自动在后台重跑能力探针并重连。对于可达但拒绝
  LiteTopic、非 LITE 主题或缺少必需 LITE 消费组的 broker，Pod 仍会在启动时快速失败。

在真实集群中验证多副本 EventTransport 的推荐步骤：

1. 使用 `server.replicas: 2`、`harness.replicas: 2` 且 `eventTransport.enabled: true`
   部署，执行 `smoke.mjs` 验证跨副本正常完成 Turn，并确认服务端日志无 EventTransport
   告警（开启健康详情时也可通过 `port-forward` 查看 `/actuator/health`）。
2. 验证 broker 不可达韧性与缓冲排空：使用临时 `NetworkPolicy` 阻断服务端 Pod 访问
   RocketMQ proxy，执行
   `kubectl -n qwen-managed-agent rollout restart deployment/managed-agent`，确认新服务端
   Pod 正常进入 `Ready`、日志出现 `event-transport broker unreachable`、`smoke.mjs` 仍可
   完成 Turn 并进入重试缓冲（`bufferedEnvelopes > 0`）；随后解除阻断，确认无需重启 Pod
   即可在日志中看到 `event-transport connected to broker` 且 `bufferedEnvelopes` 排空归零。
3. 验证唤醒引导分片隔离：强杀单个服务端 Pod 同时发起新 Session，确认路由到其他分片的
   Session 可立即在存活 Pod 上激活，无需等待 RocketMQ 死客户端过期。

## 验证 Session

在一个终端转发 API：

```bash
kubectl -n qwen-managed-agent port-forward service/managed-agent 8080:8080
```

在另一个终端将签名密钥导出到私有临时文件，然后运行签名 smoke 客户端。使用自管
Secret 时替换下方 Secret 名：

```bash
umask 077
QWEN_K8S_KEY_FILE=$(mktemp)
kubectl -n qwen-managed-agent get secret managed-agent-keys \
  -o jsonpath='{.data.auth-signing-key}' | openssl base64 -d -A > "$QWEN_K8S_KEY_FILE"
node deploy/kubernetes/smoke.mjs --key-file "$QWEN_K8S_KEY_FILE"
```

smoke 需要 Node.js 22 或更新版本。它验证无签名请求被拒绝、创建 Session、提交唯一
文本标记、等待模型 Turn 完成、核对 assistant 历史并关闭 Session。成功时以 JSON
输出 Session 和 Turn ID。它会使用已配置账号真实调用 provider。失败时报告 Session
ID，保留 Session 供检查，不重放结果不确定的输入。可使用
`kubectl -n qwen-managed-agent logs deployment/managed-agent -c server` 查看
API 服务端日志，使用
`kubectl -n qwen-managed-agent logs deployment/managed-agent-harness -c harness`
查看 Harness Pod 日志。默认超时 120 秒，可用 `--timeout-ms` 调整。

验证空闲持久化时，第一次为 smoke 增加 `--keep-session`。记录输出的 Session ID，
重启服务端和/或 Harness Deployment，再使用该 ID 继续 smoke：

```bash
kubectl -n qwen-managed-agent rollout restart deployment/managed-agent deployment/managed-agent-harness
kubectl -n qwen-managed-agent rollout status deployment/managed-agent --timeout=10m
kubectl -n qwen-managed-agent rollout status deployment/managed-agent-harness --timeout=10m
node deploy/kubernetes/smoke.mjs --key-file "$QWEN_K8S_KEY_FILE" --session-id <session-id>
```

Harness 重启后的新 Turn 可能需要等待旧的 60 秒 writer lease 和自动重试后才能执行；
模型响应也较慢时，请增加 `--timeout-ms`。此流程验证空闲重启后保留历史并完成新
Turn，不代表任意在途 Turn 恢复、多副本 HA 或 CSI ownership 恢复已验收。最后一次
smoke 结束后，使用 `rm "$QWEN_K8S_KEY_FILE"` 删除临时密钥。

## 升级与卸载

升级前停止新准入、结算活动工作，并备份 MySQL 和完整凭据 Secret。启用 LOCAL 工具
时，先按上述流程关闭全部工具 Session，确认所有物理 holder 已清空。保持 namespace、
release 名、MySQL 和可选 Runtime/Workspace PVC，以及凭据不变。使用匹配的新镜像
重复安装命令，恢复流量前执行 Session smoke。默认纯文本模式下，`<release>` 与
`<release>-harness` 均采用 `RollingUpdate`（`maxSurge: 1`、`maxUnavailable: 0`）。
启用 `runtime.enabled` 时，服务端 Deployment 保持单副本和 `Recreate`，服务端升级
仍有停机时间。

从拆分前的单 Pod 回环版本升级时，请同时升级 chart 与配套的服务端和 Harness 镜像
（服务端镜像需包含内部 TLS 与共享 SQL Hosted Harness 契约）。`<release>` 服务端
Deployment 保留原有名称和不可变选择器 `app.kubernetes.io/component: application`，
因此 Helm 可原地更新，同时创建 `<release>-harness`、`<release>-internal` 和
`<release>-internal-tls`（原样保留 `<release>-keys`）。一次性切换过程中，旧单 Pod
内的 Harness 容器随新服务端与 Harness Deployment 启动而停止，其 writer lease 在
60 秒内过期，随后新 Harness Pod 通过 `https://<release>-internal:8081` 认领活动
Session。

从 Harness 仍使用独立 Broker URL `http://127.0.0.1:4182` 的版本升级时，必须同时
升级 chart 以及匹配的服务端和 Harness 镜像。新模板会把该值替换为共享的内部 HTTPS
origin `https://<release>-internal:8081`。回滚到使用独立监听器的版本时，也必须同时
恢复旧 chart 与配套镜像，包括旧的 4182 URL；不要把共享监听器的 Harness 配置与旧的
独立监听器服务端混用。

从配置了静态池成员的版本升级会切换到纯 Pull 模式。writer lease 在 60 秒内过期；
旧成员持有的 Session 会在下一次调用时记录认领需求，lease 过期后由新的 Harness
认领。之后的升级走同样的路径：认领预留在 30 秒内过期，已记录的需求在重启后保留。
Harness 认领 Session 后，其 writer 凭据绑定该 Harness 的实例 ID 和 placement
epoch。纯 Pull 版本的缺陷通过向前修复解决。若回退到配置静态成员或使用非池连接器
的版本，在接受写入前一并恢复配套的升级前数据库和应用备份。

不要使用 `--atomic`，也不要自动回滚改变 schema 的升级。Flyway 在 readiness 前执行
migration，旧 binary 不保证接受新 schema。请向前修复，或在接受写入前恢复匹配的
数据库和应用备份。当前预发布开发版本可能原地更新 canonical V1 baseline；不兼容的
catalog 需要新数据库，不能直接 Helm 升级。需要历史数据时，保留与其匹配的应用版本。

```bash
helm uninstall managed-agent --namespace qwen-managed-agent
```

卸载保留受管凭据 Secret、受管内部 TLS Secret、StatefulSet PVC 和可选
Runtime/Workspace PVC。需要历史时不能删除；永久清理数据是独立的显式操作。修改
namespace 或 release 名会创建另一个部署。

## 验证边界

在仓库根目录使用部署输入执行 `helm lint`，并执行
`node --test deploy/kubernetes/*.test.mjs`。可通过
`HELM_BIN=/absolute/path/to/helm` 指定 PATH 外的 Helm。测试渲染 chart、校验证书
与 SAN、通过受控 Kubernetes API peer 验证凭据和 TLS Secret 复用，并通过受控
HTTP peer 验证签名 smoke 协议。这些测试不等于真实集群验收。

每个目标集群应独立记录镜像构建、安装、真实 MySQL、provider 调用、多副本滚动和重启
结果。ACK、节点故障、CSI、物理退役、多副本 HA 与生产验收仍是独立门槛。可选可信
LOCAL 模式与原
[K2 常驻部署](../../packages/sdk-java/managed-kubernetes-archive/deploy/k2-resident/README.zh-CN.md)
（已从 `managed-agent-server` 移除并归档）独立；后者需要经过资格验证的 CSI 身份，
且不支持 Shell。chart 不开启 K2。设计：
[English](../../docs/design/2026-10-24-managed-agent-kubernetes.md) |
[简体中文](../../docs/design/2026-10-24-managed-agent-kubernetes.zh-CN.md)；工具与 WebShell：
[English](../../docs/design/2026-10-25-managed-agent-kubernetes-tools.md) |
[简体中文](../../docs/design/2026-10-25-managed-agent-kubernetes-tools.zh-CN.md)。
Harness 池设计见
[English](../../docs/design/2026-11-26-managed-agent-helm-harness-pool.md) |
[简体中文](../../docs/design/2026-11-26-managed-agent-helm-harness-pool.zh-CN.md)；
纯 Pull 模式见
[English](../../docs/design/2026-11-30-managed-harness-pull-zero-push-launch.md) |
[简体中文](../../docs/design/2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)；
统一 Pull（P6）见
[English](../../docs/design/2026-12-02-managed-harness-pull-remove-push.md) |
[简体中文](../../docs/design/2026-12-02-managed-harness-pull-remove-push.zh-CN.md)；
多副本 Helm Chart 见
[English](../../docs/design/2026-12-03-managed-agent-helm-multi-replica.md) |
[简体中文](../../docs/design/2026-12-03-managed-agent-helm-multi-replica.zh-CN.md)；
EventTransport 软降级启动见
[English](../../docs/design/2026-12-12-managed-agent-event-transport-soft-degrade.md) |
[简体中文](../../docs/design/2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md)；
Helm EventTransport 接入见
[English](../../docs/design/2026-12-12-managed-agent-event-transport-helm.md) |
[简体中文](../../docs/design/2026-12-12-managed-agent-event-transport-helm.zh-CN.md)。
