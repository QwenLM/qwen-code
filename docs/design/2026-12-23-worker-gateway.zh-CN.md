# 独立进程外 NAT Worker 网关（`@qwen-code/worker-gateway`）

[English](2026-12-23-worker-gateway.md) | [简体中文](2026-12-23-worker-gateway.zh-CN.md)

状态：已实现（进程外外部工作区架构 Step 2A）
日期：2026-12-23

## 问题陈述

处于 NAT 或企业防火墙之后的个人开发机无法接受来自 `packages/managed-agent-server` 的直接入站 HTTP/WebSocket 连接。另一方面，如果把公网设备配对流程、出站 WebSocket 多路复用、本地 SQLite 状态或虚拟路径到宿主路径的转换直接塞进 Java 控制面，会让 `managed-agent-server` 承担大量公网传输职责与数据库表结构迁移负担。

Step 1 定案了伴生 `external-workspace` SPI（`ExternalRuntimeClient`、`privateOwnerActorId` / `ownerSelfRecovery` 存储注册、严格 origin 租约路由、`publication:stop-drained` 以及交互式外部 Web 终端中继）。Step 2A 交付独立进程外 Node.js 网关包 `packages/worker-gateway`（`@qwen-code/worker-gateway`），在不改动 `managed-agent-server`、`packages/cli`、`packages/serve` 或 `packages/web-shell` 的前提下，将上述契约桥接到 Personal NAT Worker。

## 目标与范围边界

### 目标

- 提供零原生编译依赖、基于内置 `node:sqlite`（WAL 模式）与 `ws` 的自包含 Node.js（`>=22.13`）网关包，支持独立构建、测试与部署。
- 实现三个严格隔离的 HTTP/WS 监听面：
  1. **公网 Worker 与管理面**（`publicHost:publicPort`）：OAuth2 风格 Device Flow 配对、一次性注册令牌（enrollment token）、个人设备管理（`/v1/personal-workers/**`）、Worker 出站 WSS 通道（`/v1/worker/v1/stream`）及 HTTPS 长轮询回退（`/v1/worker/v1/poll`、`/v1/worker/v1/reply`）。
  2. **Java External Provider 面**（`providerHost:providerPort`）：通过共享 Bearer `providerToken` 鉴权的 `POST /provision`、`POST /observe`、`POST /reattach`，严格对齐 `ExternalHttpRuntimeClient` 与 `ExternalWorkspaceProvisioner`。
  3. **单端口 HTTP + WS 租约代理面**（`proxyHost:proxyPort`）：对外宣告严格 HTTP(S) origin（`proxyPublicOrigin`，不含路径前缀、查询串、片段、凭据或尾斜杠），并将带租约凭据的 HTTP 调用与 `/internal/managed-runtime/v3/terminal` WebSocket 升级路由至归属 Worker。
- 落实多租户/单 Actor 隔离、虚拟路径与宿主机路径双向映射（含路径穿越与宿主路径防泄露）、保留前缀 `terminal-attach:` 命名空间隔离、禁止重定向、载荷/背压上限及 SQLite 原子事务。

### 非目标（范围之外）

- 个人 Worker 客户端 CLI 运行时实现与 Web Shell 配对界面（由后续步骤交付）。
- 对 `packages/managed-agent-server`、`packages/cli`、`packages/serve` 或 `packages/web-shell` 的任何修改。

## 方案与设计决策

### 1. 三平面网络隔离与管理面鉴权姿态

- 将公网 Worker/管理端口、内部 Java External Provider 端口与单端口租约代理端口分离，使运维人员可将 Provider 与 Proxy 端口绑定在私网 VPC/回环接口上，仅通过 TLS 终端暴露公网 Worker 平面。
- **管理面非回环 Fail-Closed 保护**：管理端点（`/v1/personal-workers/**`）通过 `X-Qwen-Tenant-Id` 与 `X-Qwen-Actor-Id` 接收由受信任控制面代理传入的租户/Actor 身份，并使用 `X-Qwen-Management-Token`（`WORKER_GATEWAY_MANAGEMENT_TOKEN`）鉴权。仅当 `publicHost` 为回环地址（`127.x.y.z`、`::1`、`localhost`）时允许省略 `managementToken` 以便本地开发与测试；任何非回环 `publicHost` 未配置 `managementToken` 将在启动期直接 fail-closed 拒绝（`400 invalid_config`）。
- 三个 `http.Server` 实例统一配置 `headersTimeout = 30_000` ms 与 `keepAliveTimeout = 65_000` ms，对畸形请求 URL 返回 HTTP `400` 而不致升级处理器崩溃，并在 JSON 响应中统一附带 `Cache-Control: no-store`。

### 2. 设备配对、一次性注册与原子 SQLite 持久化（`SqliteGatewayStore` + `WorkerService`）

- **Device Flow 与注册令牌**：支持 `POST /v1/worker/v1/pairing/start`（8 位无偏 `userCode` 与高熵 `deviceCode`）、归属者通过 `POST /v1/personal-workers/pairings/{approve,deny}`（同时兼容别名 `POST /v1/personal-workers/device-codes/{approve,deny}`）审批/拒绝、设备通过 `POST /v1/worker/v1/pairing/poll` 认领凭据，以及通过 `POST /v1/personal-workers/enrollment-tokens` + `POST /v1/worker/v1/enroll` 直接签发一次性注册令牌。所有敏感凭据（`deviceCode`、`userCode`、`enrollmentToken`、`deviceToken`、`leaseToken`）仅以 SHA-256 哈希落盘，并采用常量时间比较校验。
- **配额与一次性消费原子事务**：`SqliteGatewayStore.runInTransaction` 使用 `BEGIN IMMEDIATE` 事务包裹 `startPairing` 待审批配额检查以及 `pollPairing` / `enrollWithToken`（`enforceQuotas` + `consumeApprovedPairing` + `insertNode`）。若 Actor 或租户配额超限，消费操作完整回滚，既不误烧令牌也不残留半完成节点。
- **单连接挤占、活性边界与吊销围栏**：`WorkerStreamRegistry` 保证每个 `(tenantId, nodeId)` 最多仅有一条活跃 WSS 连接，旧连接以 `4409`（`CONNECTION_REPLACED_CLOSE_CODE`）关闭；令牌轮换或设备吊销时立即以 `4401`（`TOKEN_REVOKED_CLOSE_CODE`）驱逐现存连接并中止在途请求与终端通道。`WorkerStreamRegistry`（`hasActiveStream`、请求下发与终端准入）和 `WorkerService.isNodeOnline` 统一以最近一次被接受的心跳在 `offlineGraceMs`（默认 `45_000` ms，并与 `markStaleNodesOffline` 的 `< staleBefore` 边界对齐）内为活性前提，防止半开 WSS 套接字在超期后仍上报在线或抢占派发。WSS 流使用 `WorkerService.recordHeartbeat` 已持久化的心跳时间戳，使节点在线状态、流过期、终端准入与 HTTP 长轮询接管共用同一个过期时刻。在途请求归属与终端通道同时绑定单流所有权令牌而不只依赖 `connectionId`，使同一 Worker 重连或回退 HTTPS 长轮询（无论在超期后还是提前以相同 `connectionId` 回退）时可安全驱逐已被取代的旧流，旧连接既不能抢占、回复或误杀新请求；只要未被取代，原连接即使已经超期，仍可凭新鲜心跳干净恢复。携带不同 `connectionId` 的 HTTPS 长轮询不会关闭心跳仍新鲜的 WSS 流（避免陈旧轮询者拆掉健康流），而是暂停该流的请求下发与新终端准入，不关闭套接字及其已有终端通道，直到该流下一次被接受的 WSS 心跳使其恢复；已超期的流则在轮询或替换时被驱逐。派发前的在线检查仍会拒绝超期后的新工作，但已经认领的工作区 Git 请求在超期后仍可由同一条未被替换的连接完成，前提是回复通过工作区绑定、节点归属与状态、令牌代次及连接归属校验（离线扫描清除活跃连接 ID 不会丢弃该已认领结果）。

### 3. 外部存储注册与确定性恢复（`HttpJavaWorkspaceClient`）

- 注册个人工作区（`POST /v1/personal-workers/workspaces`）先在归属 Worker 上探测并验证宿主机目录，计算确定性 `physicalKey`（`pwk_<48 hex>`），由此派生确定性 `workspaceId`（`pw_<16 hex>`）及规范虚拟挂载根 `mountRoot`（`/personal/<workspaceId>`，满足 Java `/[A-Za-z0-9._-]+` 分段约束），并依次调用：
  - `POST /internal/managed-workspaces/v1/storage:register-external`（携带 `privateOwnerActorId: actorId` 与 `ownerSelfRecovery: true`）
  - `POST /internal/managed-workspaces/v1/workspace:materialize-external`（携带 `registeredAliasId: workspaceId` 与 `ownerActorId: actorId`）
- 由于同一 `(tenantId, actorId, nodeId, canonicalRoot)` 的 `workspaceId`、`virtualMountRoot`、`physicalKey` 及默认 `idempotencyKey` 均确定性派生，若第一步成功、第二步瞬态失败后重试，请求将原样命中第一步幂等重放，不会在 `ma_storage_owner` 上触发永久 `409 alias_conflict`。
- `HttpJavaWorkspaceClient` 在构造时严格校验 `baseUrl`（仅 HTTP/HTTPS、不含凭据/查询串/片段），请求显式设置 `redirect: 'manual'` 并以 `502 java_redirect_refused` 拒绝任何 `3xx` 重定向（杜绝 Operator Bearer Token 泄露），限制响应体上限为 1 MiB，并原样透传上游 `409` 冲突码（含 `external_workspace_conflict`）。

### 4. 虚拟路径与宿主机路径双向映射及 Attestation 翻译（`path-mapping.ts`）

- Java 侧始终只看到规范虚拟挂载根（`/personal/<workspaceId>`），真实宿主机路径（`canonicalRoot`，支持含空格与非 ASCII 字符的 POSIX/Windows 路径）严格收口在网关与 Worker 边界以内。
- `translateBootForWorker` 校验 `boot.storage.mountRoot`、`boot.mountRoot` 与 `boot.storage.physicalKey`，在向 Worker 下发 `PROVISION` 前将 `mountRoot` 改写为 `canonicalRoot`。
- `translateAttestRequestBody` / `translateAttestResponseBody` 在 `/internal/managed-runtime/v2/attest` 与 `/v3/attest` 上完成 `mountRoot` 与 `workspaceCwd` 的双向翻译（兼容 Windows 路径大小写与斜杠差异）。
- `mapVirtualPathToHost`、`mapHostPathToVirtual` 与 `isValidCanonicalHostPath` 拒绝空字节、控制字符、全部 UNC 形式（`\\`、`//` 与 `/\`）、盘符相对路径、`..` 路径穿越（含 Windows 尾部点/空格分段如 `.. `）及同前缀兄弟目录越界（如 `/personal/pw_1_other`）。

### 5. External Provider SPI 与租约代理契约（`ExternalProviderService` + `gateway-server.ts`）

- **对象句柄与字符串句柄兼容**：同时接受 Java 侧对象句柄（`{"requestId":"..."}`）与历史字符串句柄，使用 `Object.create(null)` 规范化对象键（消除 `__proto__` 碰撞）并区分 `str:`/`json:` 命名空间，在 `/provision`、`/observe`、`/reattach` 中原样回传句柄结构。
- **Provision 完整性校验**：核验 `tenantId`、`workspaceId`、`storage.physicalKey`、`storage.providerId`、`storage.registrationRevision`、`scope.workspaceCwd`、跨句柄 `leaseId` 唯一性（`409 lease_conflict`），以及 Worker 返回的 `ready` 信封（`runtimeInstanceId`、`runtimeIncarnation`、`leaseId` 与 `epoch`）。
- **Observe / Reattach 状态语义**：当个人 Worker 离线时返回 `UNKNOWN` 且不携带 `storage`（保持所有权可接管）；仅当 Worker 明确回传且精确匹配 `runtimeInstanceId` 与 `runtimeIncarnation` 时才返回 `RUNNING`、`storage.continuity = "confirms"` 及严格 `endpoint` origin；已停止、进程不存在、运行标识缺失/不匹配或设备吊销时均返回 `GONE`。
- **租约鉴权与围栏头**：HTTP 代理与 `/internal/managed-runtime/v3/terminal` WebSocket 升级均强制校验 `Authorization: Bearer <leaseToken>`、`X-Qwen-Managed-Lease-Id` 与 `X-Qwen-Managed-Lease-Epoch`；当请求携带 `X-Qwen-Managed-Runtime-Incarnation` 或 `X-Qwen-Managed-Storage-Revision`（如 `publication:*` 调用）时，网关额外校验其与活跃租约严格一致（否则返回 `403`）。
- **`publication:stop-drained` 精确判停**：仅当 `POST /internal/managed-runtime/v2/publication:stop-drained` 返回 HTTP `200` 且 JSON 体明确为 `state === "drained"` 时，才将租约标记为 `STOPPED`。返回 `state === "undrained"` 或 `state === "unknown"` 时保持租约活跃，确保 Java Broker 可完成排空并重试。
- **保留前缀 `terminal-attach:` 命名空间隔离**：普通工具执行提交路由（`/internal/managed-runtime/v2/execute`、`/v3/execute`、`/v3/executions`、`/v3/shells`、`/v3/user-shell`、`/v3/monitors`，经百分号解码、斜杠折叠与点段规范化后匹配）通过显式迭代栈在任意嵌套深度拒绝请求体中以 `terminal-attach:` 开头的 `executionCallId`、`callId`、`operationId`、`executionId` 或 `processOf`（命中即返回 `400 reserved_execution_call_id` 拦截）；同时不影响 `/v3/terminals`、`/v3/terminal` 与观测/控制路由。
- **禁止代理重定向与 Cookie 注入**：Worker 返回 `3xx` 状态码一律以 `502 personal_worker_redirect_refused` 拒绝；代理响应头过滤中剔除 `location` 与 `set-cookie`。

### 6. Web 终端 WSS 多路复用与资源上限（`WorkerStreamRegistry`）

- `/internal/managed-runtime/v3/terminal` 升级要求 `GET`、严格租约头鉴权（浏览器侧 bearer-ticket/origin 鉴权由 Java `TerminalRelayHandshakeInterceptor` 负责；网关侧的严格 origin 校验通过 `requireStrictOrigin` 约束 `proxyPublicOrigin` 配置，而非检查服务端到网关跳上的 HTTP `Origin` 头）、合法 `terminalId` / `sessionId`（`^[A-Za-z0-9._:-]{1,128}$`）、可选 `replay` 属于 `{0,1,true,false}` 及严格 `cwd` 校验：以 `/` 开头的路径走 `mapVirtualPathToHost` 映射；不以 `/` 开头的 `cwd` 仅在 `sessionId` 未指定且自身为不含 `..` 的合法标识符时作为 Java `TerminalRelayHandler` 传入的 `sessionId` 处理（拦截 `cwd=../../etc/passwd` 等走私）。
- 强制单节点并发终端通道上限（`maxTerminalChannelsPerNode`，默认 `32`，超限返回 `429`）、握手超时（`terminalOpenTimeoutMs`，默认 `15_000` ms，超时以 `4003 terminal_open_timeout` 关闭）、打开前缓冲上限（`64` 帧 / `1 MiB`）、严格 `utf8`/`base64` 编码与 `1 MiB` 单帧上限，以及 `4 MiB` WebSocket 发送缓冲背压限制。

## 约束、风险与权衡

- **SQLite 单写者模型**：WAL 模式下的 `node:sqlite` 适合低运维成本的单实例网关部署；若未来需要水平多副本部署，可在现有 `GatewayStore` 接口下替换为共享关系型数据库实现。
- **Node.js `>=22.13` 要求**：依赖无需实验标志即可导入的内置 `node:sqlite`（与 `packages/qwen-live` 及 CI Node 22.x 保持一致）。
- **在途转发挥发性**：在途 HTTP 中继与活跃终端通道保存在内存中；Worker 或网关重启时，`RelayCoordinator` 会快速失败在途请求（`503`），`observe`/`reattach` 汇报 `UNKNOWN`/`GONE`，交由 Java Broker 状态机执行租约与恢复决策。

## 验证计划与验收标准

- **包级与 Monorepo 检查**：
  - `npm --workspace=@qwen-code/worker-gateway run build` 与 `typecheck` 零错误通过。
  - `packages/worker-gateway` 全部单元/集成套件（`path-mapping`、`store`、`e2e`、`terminal-security`、`contract-hardening`）在 `vitest run` 下通过（`test:ci` 已登记至 `scripts/tests/unit-vitest-configs.test.ts`，`@qwen-code/worker-gateway` 已登记至 `.pnpmfile.mjs`）。
  - `oxlint`、`eslint`、`prettier --check`、`scripts/check-lockfile.js` 及仓库根 workspace/脚本门禁测试全部通过。
- **真实进程端到端验证**：
  - 在独立子进程中拉起编译产物 `dist/cli.js`（真实磁盘 SQLite 文件、真实 HTTP + WSS 传输与本地 Java 控制面桩），完整验证：Device Flow 配对、多租/跨 Actor 隔离（非归属者 `404` 拒绝）、虚拟路径与宿主路径双向映射（含空格、非 ASCII、路径穿越拒绝）、`terminal-attach:` 普通工具执行拦截、Web 终端 WSS 中继与非法 `cwd`/重定向拒绝、以及 Worker 断连重连与 `publication:stop-drained`（`undrained` -> `drained` -> `GONE`）。
