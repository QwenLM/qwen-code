# Managed Agent 跨会话模型健康度读模型与选择器接入设计

**状态**：已提议（S1 已实现）
**日期**：2026-12-19
**语言**：[English](./2026-12-19-managed-agent-model-health.md) | 中文

## 1. 背景与问题

本地 Daemon 模式已经提供跨会话模型路由健康度快照（`GET /daemon/model-health`），用于在 Web Shell 模型选择器中展示实时吞吐、首字延迟（TTFT）、错误信号与活跃会话负载。

而在 Managed Agent 模式下，服务端此前仅提供单会话模型统计接口（`GET /v1/agents/sessions/{sessionId}/stats` 与 `POST /api/agent/web-shell/v1/session-stats/query`），其底层持久数据是 MySQL 中的 `hosted_session_statistics` 领域记录。用户在 Managed Web Shell 切换模型时，缺少跨会话维度的模型性能与故障观测视角。

## 2. 目标与非目标

### 目标

- 在 `managed-agent-server` 上提供零 Flyway 迁移、零单节点内存权威的被动无状态跨会话模型健康度读模型。
- 严格执行与 `AgentSessionQueries.listSessions` 一致的租户、Actor、Workspace 角色授权（`READER` / `OPERATOR` / `OWNER`）与 `owner_only` 可见性隔离。
- 对齐与 Daemon 模型健康度同源的 camelCase 返回契约（`v: 1`、`generatedAt`、`windowMs`、`activeSessionWindowMs`、`routes[]`，含 `status`、有效/纯生成吞吐、TTFT P50/P95、`errorRate`、`retryRate`、`cacheReadRate`、`activeSessions`、展示安全的 `lastError` 与历史 `baseline`）。
- 同时暴露 Public（`GET /v1/agents/model-health`）与 WebShell（`POST /api/agent/web-shell/v1/model-health/query`）只读路由，统一返回 `Cache-Control: no-store, private`。
- 在 Managed Web Shell（`ManagedSessionsPage` 与 `WorkspaceBindingCreator`）接入按需拉取模型健康度，严格受 `ModelHealthEnabledContext` 门控（默认关闭，关闭时零网络请求），并保持 `managed-host` 零 Daemon 运行时依赖边界。

### 非目标

- 不新增数据库表、不改写 `V1__managed_schema.sql` 或新增 Flyway 迁移、不引入后台写路径聚合器。
- 不修改本地 Daemon、`core`、`cli`、`acp-bridge` 或共享的 `ModelHealthBadge` / `ChatEditor` 组件（由并行切片 S2 与父会话集成阶段处理）。
- 不默认开启模型健康指示器，不给模型下拉列表增加常驻占屏空间。
- 当显式传入的 `workspaceId` 无权访问或不存在时，绝不回退到其他工作区或全局范围。

## 3. 架构与核心决策

### 3.1 零迁移持久读路径

所有 Managed 服务副本直接读取既有持久表，天然保持多副本一致：

- `ma_session_record`（`record_kind = 'DOMAIN'`、`domain = 'hosted_session_statistics'`、`record_id = 'latest'`）
- `ma_session`（`session_kind = 'PUBLIC'`、`deleted_at IS NULL`、`status <> 'DELETED'`）
- `ma_resource`（`state = 'REFERENCED'`、`storage_kind = 'MYSQL_INLINE'`，并校验摘要与 schema）

SQL 查询封装在 `persistence` 模块新增的独立类 `ManagedModelHealthQueries implements ManagedModelHealthStore` 中，严守模块边界（`contracts` 无 Spring/SQL，`control-plane` 无 SQL），且不向已钉住类大小棘轮的 `JdbcManagedExtensionRecordStore`、`ManagedAgentStore` 增加行数。

### 3.2 严格可见性隔离与有界扫描

- 所有请求强制校验已认证 Actor（`tenant.requireActorId()`），匿名调用返回 `401`。
- 当传入 `workspaceId` / `workspace_id` 时：
  - 空白、含控制字符或超长（>512 字符）的输入 fail-closed 返回 `400 invalid_request`。
  - 通过 `ManagedWorkspaceRegistry.findReadable` 校验可读权限；不存在或无权限 fail-closed 返回 `404 workspace_not_found`，绝不回退到其他工作区或全局。
- SQL 过滤复用会话列表同源的可见性谓词：
  - `r.tenant_id = ?`
  - `s.workspace_id IS NULL OR EXISTS (SELECT 1 FROM ma_workspace_access wa WHERE wa.tenant_id = s.tenant_id AND wa.workspace_id = s.workspace_id AND wa.actor_id = ? AND wa.role IN ('READER', 'OPERATOR', 'OWNER'))`
  - `s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?`
- 按 `COALESCE(r.settled_at, r.gmt_create) DESC, s.session_id DESC` 排序并严格施加 `LIMIT 64` 上限，防止全表扫描与内存放大。
- 摘要损坏、JSON 非法或未通过 `ManagedModelDiagnostics.requireBody` 校验的单条投影记录告警后跳过，不拖垮整个请求。

### 3.3 聚合与健康度分级语义

`ManagedModelHealthAggregator` 在 `control-plane` 内纯无状态计算：

- **模型标识映射**：基于各会话 `models[].key -> models[].name` 映射，忽略 `name` 为 `null` 或空白的条目。
- **样本过滤与去重**：仅聚合 `recent[]` 中 `source == "main"` 且 `outcome != "cancelled"`（`"success"` 对比 `"error"` / `"interrupted"`）的样本，按 `executionId` 全局去重；容忍有界跨副本时钟偏斜（≤ 60s），忽略远未来时间戳（`at > nowMs + 60_000`）。
- **时间窗口**：
  - 实时窗口：`windowMs = 900_000`（15 分钟）。
  - 活跃会话窗口：`activeSessionWindowMs = 300_000`（5 分钟）；统计最近 5 分钟内最新 `main` 样本落在该 `modelId` 上的去重 `sessionId` 数。
  - 历史基线窗口：`24h`（`86_400_000 ms`），由 24h 内样本与/或 24h 内活跃可见会话的 `models[]` 累计桶合成。
- **核心指标**：
  - `outputTokensPerSec`（1 位小数）：成功且 `outputTokens > 0` 样本上的 `sum(outputTokens) / (sum(effectiveDurationMs) / 1000)`；有 `ttftMs` 与 `generationMs` 且和 > 0 时取 `ttftMs + generationMs`，否则回退 `durationMs > 0`。
  - `generationTokensPerSec`（1 位小数）：成功且 `outputTokens > 0 && generationMs > 0` 样本上的 `sum(outputTokens) / (sum(generationMs) / 1000)`。
  - `ttftP50Ms`（四舍五入整数 ms）：成功样本非空 `ttftMs` 的精确中位数。
  - `ttftP95Ms`（四舍五入整数 ms）：nearest-rank 分位（`ceil(0.95 * n) - 1`）。
  - `errorRate`（3 位小数，0..1）：`errors / requests`。
  - `retryRate`（3 位小数，0..1）：`retries / requests`（`backoffRetryOrdinal > 0` 计为重试）。
  - `cacheReadRate`（3 位小数，0..1）：实时窗口内贡献样本的会话在 `models[].metrics.tokens` 上累计的 `cached / prompt`（仅 `prompt > 0`）。
  - `lastError`：按 `statusCode` / `failureKind` 映射到闭集展示安全原因（`authentication_failed`、`payment_required`、`permission_denied`、`not_found`、`rate_limited`、`timeout`、`service_unavailable`、`server_error`、`invalid_request`、`network_error`、`unknown`），绝不泄露原始错误正文。
- **状态分级**（严格按优先级）：
  1. `unknown`：`requests === 0`（即便存在 `baseline` 也保持顶层 `unknown`，绝不用历史基线伪造实时绿灯）。
  2. `unhealthy`：`consecutiveErrors >= 2`，或晚于最近一次成功的最新错误带有硬故障 `statusCode`（`401`/`402`/`403`），或 `requests >= 3 && errorRate >= 0.5`。
  3. `degraded`：`errors >= 1`，或 `ttftP50Ms >= 6000`，或 `outputTokensPerSec < 12`。
  4. `healthy`：其余具备实时样本的路由。

### 3.4 HTTP 表面与 OpenAPI 对齐

两条只读路由挂载在 `ManagedDiagnosticsController`，同步登记于 `managed-agent-public-api.openapi.json` 与 `SurfaceRegistry`（`RuleClass.WORKSPACE_DISCOVERY` / `Capability.MODEL_HEALTH`）：

- `GET /v1/agents/model-health`（可选查询参数 `workspace_id`）
- `POST /api/agent/web-shell/v1/model-health/query`（可选 JSON 请求体 `{ workspaceId?: string | null }`，拒绝未知字段并返回 `400`）

两条路由均返回 `Cache-Control: no-store, private`，均为被动持久读，绝不启动 Runtime、Harness 或模型调用。

### 3.5 Web Shell Managed 接入与零 Daemon 边界

- 通过 `npm run generate:managed-agent-api --workspace=packages/web-shell` 从 OpenAPI 自动刷新 `generated/managed-agent-api.ts`（不手改生成文件）。
- `ManagedAgentProvider` 新增可选 `modelHealth?: { query(request?, options?) }` 能力，由 `JavaManagedAgentClient.queryModelHealth` 实现。
- 新建独立 hook `useManagedModelHealth`，消费 `ModelHealthEnabledContext`（并支持可选 `enabled` 与 `workspaceId` 覆盖）：
  - 默认关闭（`false`）：不发起任何网络请求，直接返回空 `Map`。
  - 开启时：挂载阶段保持被动，仅在模型选择器展开触发 `refreshModelHealth`（`onRefreshModelHealth`）时按需拉取；支持并发去重、关闭/卸载/切换工作区时 `AbortController` 中止与清状态，且捕获传输异常以绝不打断模型切换。
  - 将 `routes` 按规范化 `modelId` 映射到既有 `WebShellModelRouteHealth` 字段（S1 不修改 `../model-health.ts`；S1+S2 合流扩展共享类型后，可在该映射函数顺手透传 `ttftP95Ms`、`retryRate`、`cacheReadRate` 与 `baseline`）。
  - 零 daemon 模块导入，严格维持 `dist-managed-host` 零 daemon 依赖不变量。
- `ManagedSessionsPage` 以极低净增行数将 `useManagedModelHealth` 同时接入活跃会话 `ChatSurface`（`editorProps`）与新建会话 `WorkspaceBindingCreator` 的 `ChatEditor`。

## 4. 约束与风险

- **能力对齐集成点**：向 `managed-surface.txt` 新增 `Capability.MODEL_HEALTH` 后，S1+S2 合流阶段需在 `packages/cli/src/serve/capability-parity.ts` 同步登记该能力（S1 切片边界内不修改 `packages/cli/**`）。
- **缓存命中率口径**：`hosted_session_statistics` 将 `prompt`/`cached` 记录在会话级 `models[]` 桶中而非单条 `recent[]` 样本，因此 `cacheReadRate` 反映实时窗口内有样本的会话累计缓存命中率（无实时样本时省略）。
- **扫描上限取舍**：SQL 限制扫描最近结算的 64 个可见会话，可稳定控制查询延迟与内存，但超出前 64 个的更早闲置会话不会计入 24h 历史基线。

## 5. 验收标准

1. `ManagedModelHealthAggregatorTest` 覆盖跨会话聚合、`executionId` 去重、非 `main`/已取消/空名称过滤、吞吐/TTFT/重试/缓存指标计算、全量状态分级（`healthy`/`degraded`/`unhealthy`/`unknown` 含基线）与 5 分钟 `activeSessions` 统计。
2. `ManagedModelHealthServiceTest` 覆盖非法 `workspaceId` 返回 `400`、不可见 workspace 返回 `404 workspace_not_found` 不回退全局、以及 `LIMIT 64` 透传。
3. `ManagedModelHealthIntegrationTest`（H2）覆盖租户隔离、无权 workspace 隔离、`owner_only` 隔离、已删会话过滤、损坏载荷容错、`Cache-Control: no-store, private`、匿名 `401` 拒绝与 `LIMIT 64` 排序截断。
4. `ModuleArchitectureTest`、`ClassSizeRatchetTest`、`SurfaceRegistryGateTest`、`ManagedSurfaceCaptureTest`、`ManagedAgentApiContractTest`、`SurfaceAdmissionAcceptanceTest` 与两条 Checkstyle 门禁全部通过。
5. `use-managed-model-health.test.tsx`、`java-managed-agent-client.test.ts`、`ManagedSessionsPage.model-health.test.tsx`、`ManagedSessionsPage.test.tsx`、`managed-host` 零 daemon 边界守卫（`chat-core/boundary.test.ts`、`build:managed-host`）、`packages/web-shell` typecheck 与 `scripts/ts-file-size-ratchet.mjs` 全部通过。
