# 动态宿主模型目录与会话上下文同步

[English](2026-12-28-managed-dynamic-model-catalog.md) | [简体中文](2026-12-28-managed-dynamic-model-catalog.zh-CN.md)

## 问题与现状

Managed Agent 当前为 Hosted 执行提供两条模型配置路径：创建会话时传入不可变的单会话连接配置（`model_config` / `modelConfig`），以及面向绑定工作区会话的服务端静态模型目录（`qwen.managed-agent.model-catalog`）。在可信宿主通过统一部署模型网关转发请求并动态管理模型权限的 Hosted 平台集成场景中，存在四个核心缺口，阻碍了运行时目录更新与准确的会话上下文同步：

1. **目录仅在启动期静态快照且缺少上下文窗口元数据**：`ManagedAgentProperties.ModelOption` 与 `WebShellModelOption` 仅包含 `{modelId, label, reasoningEfforts}`，缺少 `contextWindowSize`。`ManagedStoreAssembly` 在 Spring 启动时一次性计算 `ManagedSessionModelConfigs.catalog(properties)` 并把不可变列表注入 `AgentSessionQueries`、`AgentSessionPolicies` 与 `AgentSessionAdmissions`。此外，`POST /api/agent/web-shell/v1/session-options/query`（`WebShellSessionOptions`）仅返回布尔值 `modelSelectionSupported` 而不返回 `models`，导致新建会话前缺少实时目录发现出口。
2. **Hosted Harness 强依赖本地重复配置模型列表**：`packages/serve/src/hosted-harness-model.ts` 中的 `applyHostedModelPin` 要求所选 `modelId` 必须在 Hosted Harness 本地的 `modelProviders` 配置中唯一存在。当宿主改为仅在下游模型网关按会话切换路由、而未在 Java 服务端与 Harness 配置中双写模型列表时，Harness 仍按部署默认模型 ID 和默认窗口准备请求，导致切换后 `sessions/get.modelContext.modelId` 与 `session-context-usage/query.context.model` 依然上报部署默认值而非该轮实际使用的模型。
3. **自动压缩沿用过期的上下文窗口上限**：`SubmitHarnessTurn.modelSelection` 与 `managed-admission` 仅携带 `{modelId, revision, reasoningEffort?}`。切换到更小窗口的模型（例如从 128K 切到 32K）时，`ContentGeneratorConfig.contextWindowSize` 仍停留在旧值或默认值，导致自动压缩推迟直至请求超限报错；切回更大窗口时则可能触发不必要的压缩。
4. **未注册动态模型的思考强度被启发式规则误拒**：当运行时新发布的模型不在 Harness 本地 `modelProviders` 中时，`isHostedReasoningEffortSupported` 回退至基于模型名的启发式判断，可能误拒宿主目录已显式声明支持的思考强度档位。

## 目标与范围边界

- 允许可信宿主通过内部监听面在运行时按租户发布、查询、刷新和重置模型目录，声明每个模型的 `modelId`、`label`、可选 `contextWindowSize`、可选 `reasoningEfforts` 及可选 `allowedActorIds`，无需重启 `managed-agent-server` 或 Hosted Harness。
- 当租户未发布动态模型目录时，完整保留既有静态 `qwen.managed-agent.model-catalog` 部署行为不变。
- 在新建会话（`session-options/query`、`sessions/create`）与已有会话后续轮次切换（`session-models/query`、`session-models/change`、ACP `configOptions`）中向授权用户暴露实时目录模型，并显式拒绝未授权、已下线或非法的模型选择。
- 在每个新准入 Turn 上冻结所选模型的 ID、修订号、思考强度、上下文窗口、目录声明的思考档位及宿主目录来源标记，确保后续会话切换或目录刷新绝不改变已准入的 Turn。
- 在 Hosted Harness 中，当本地静态 `modelProviders` 未匹配该宿主目录模型时，直接复用部署配置的默认网关连接执行请求，并在准备下一轮 Turn 或压缩操作前应用所选模型的有效上下文窗口（尊重显式运维上限与已配置压缩阈值）。
- 严格区分 `modelSelection`（下一轮选择）与 `modelContext` 及 `session-context-usage/query`（最近一次实际观测到的主模型用量）：在尚无新用量观测前绝不把模型 A 的 token 计数重标为模型 B；主模型请求成功提交后，使两个上下文视图在观测模型、窗口与 Turn 上完全一致。
- 不在本次范围内：创建后修改显式单会话 `model_config` 凭据、在模型目录中传输供应商 API Key 或上游 URL，或重写 `packages/core` 的压缩算法状态机。

## 方案设计

### 1. 目录元数据、SQL 持久化与内部宿主接口

- **选项元数据扩展**：
  - 在 `ManagedAgentSettings.ModelOption`、`ManagedAgentProperties.ModelOption` 与 `ApiModels.WebShellModelOption` 中新增可选字段 `Long contextWindowSize`（取值 `1 .. 9_007_199_254_740_991`，为 `null` 时从 JSON 省略）。
  - 在 `ApiModels.WebShellSessionOptions`（`POST /api/agent/web-shell/v1/session-options/query`）中新增 `List<WebShellModelOption> models`（当 `modelSelectionSupported` 为 `true` 时返回按当前 Actor 过滤后的目录列表，否则为空列表），使新建会话无需依赖静态 boot 预设即可发现运行期发布的模型。
- **持久化 SQL 目录（`V16__dynamic_model_catalog.sql`）**：
  - 新增表 `ma_model_catalog`，按 `tenant_id`（`VARCHAR(36)`）唯一索引隔离，存储 `revision`（`BIGINT UNSIGNED`，`1 .. MAX_SAFE_INTEGER`）、`catalog_json`（`MEDIUMTEXT`）、`gmt_create` 与 `gmt_modified`。
  - 每条目录记录包含经校验的 `modelId`（`<= 128` UTF-16 单元，单目录内唯一）、`label`（`<= 512` UTF-16 单元，默认等于 `modelId`）、可选 `contextWindowSize`、可选 `reasoningEfforts`（标准档位 `low`、`medium`、`high`、`xhigh`、`max`）、可选 [`reasoning` 声明](2026-12-28-managed-model-thinking-off.zh-CN.md#1-目录声明)以及可选 `allowedActorIds`（`<= 256` 个非空 Actor ID；绝不序列化到前端 `WebShellModelOption`）。单租户目录最多 256 个模型，请求体上限 256 KiB。
  - **权威源与静态目录回退**：当租户在 `ma_model_catalog` 中无记录时，`ManagedModelCatalogStore` 回退返回服务端静态 `qwen.managed-agent.model-catalog`；一旦存在动态记录，即以该记录作为该租户唯一权威目录（发布 `models: []` 即撤回所有可选模型而不回退静态配置；删除该动态记录则恢复静态配置回退）。
- **内部宿主管理路由（`ManagedModelCatalogController` 与 `TenantContextFilter`）**：
  - 在 `/internal/managed-model-catalog/v1/catalog` 挂载 `GET`、`PUT` 与 `DELETE`，响应均带 `Cache-Control: no-store`，并纳入 `TenantContextFilter` 统一校验 `X-Qwen-Tenant-Id`。
  - 要求携带 `X-Qwen-Tenant-Id` 与回环运维凭据（`OperatorCredential.require`：常量时间比对 `Authorization: Bearer <runtime-broker.token>`，且请求必须来自回环 `qwen.managed-agent.internal-server.port` 或回环主监听端口）；非回环或未鉴权请求一律返回 `403 operator_credential_required`。
  - `PUT` 接收 `{ expectedRevision, models }`：首次创建动态版本 `1` 时 `expectedRevision` 为 `null`（或 `0`），后续更新需匹配当前 `revision` 并递增至 `revision + 1`（当前版本内容完全一致的重试按幂等重放返回；过期修订返回 `409 model_catalog_conflict`）。`DELETE` 接收可选 `expectedRevision` 并移除该租户的动态目录覆盖。

### 2. 准入校验与不可变每轮快照

- **授权过滤与下线拒绝**：
  - 在目录读取（`session-options/query`、`session-models/query`、ACP `configOptions` 及 `webShellSessions` 的 `modelChange` 能力位）与选型校验（`sessions/create`、`session-models/change`）中，叠加既有 Workspace RBAC（`READER` 可读，`OPERATOR`/`OWNER` 可选）、目录条目的 `allowedActorIds` 过滤以及 `harness.supportsHostModelCatalog()` 过滤（对旧版 Harness 隐藏需要 `host-model-catalog/1` 的选项）。
  - 创建会话与切换模型时，未发布、已下线或当前 Actor 未获授权的模型显式返回 `400 unsupported_model`。
  - 在已选定目录模型（`ma_session.model_id != null`）的会话上提交新 Turn（`AgentSessionCommands.insertTurnCommand`）或手动 `context_compression` 操作（`AgentExecutionOperations`）时，在会话行锁内结合当前提交 Actor 重新核对实时目录：
    - 若此前选定的模型已被宿主从目录移除或提交者无权使用，显式拒绝新准入并返回 `409 model_unavailable`，绝不静默回退到部署默认模型；
    - 校验通过时，将该目录项最新的 `contextWindowSize`、标准 `reasoningEfforts` 与 `is_host_catalog_model` 标志原子快照写入新 `ma_turn` 行（手动压缩 `context_compression` 同步写入 `ma_operation.request_json`）。
- **Turn 快照表结构（`V16__dynamic_model_catalog.sql`）**：
  - 为 `ma_session` 与 `ma_turn` 新增可空列 `model_context_window BIGINT UNSIGNED`、可空列 `model_reasoning_efforts VARCHAR(64)` 以及 `is_host_catalog_model TINYINT UNSIGNED NOT NULL DEFAULT 0`，并附带 `CHECK` 约束保证仅在 `model_id IS NOT NULL` 时非空/置位。
  - 已准入的 Turn 在执行、重试和故障恢复中严格读取冻结在 `ma_turn` 与 `managed-admission` 中的快照；后续 `session-models/change` 或宿主刷新目录均不会改变已准入 Turn。

### 3. 私有 Harness 能力协商与协议扩展

- 在 Java 侧注册 `HarnessFeature.HOST_MODEL_CATALOG("host-model-catalog/1", MODEL_SELECTION)`，并在 `packages/serve/src/hosted-harness-contract.ts` 中声明 `'host-model-catalog/1'`。
- 凡携带 `hostCatalog == true` 或 `contextWindowSize != null` 的会话、Turn 或上下文压缩请求，均在 `QwenHostedHarnessConnector`（含 `serves`、`doSubmit`、`prepareContextCompression`）、`HarnessPoolConnector` 与 `HostedHarnessClient` 中强制要求目标 Harness 声明 `host-model-catalog/1`，对旧版 Harness 失败关闭；无上述字段的纯静态目录请求省略新字段，保持 `model-selection/1` 线缆格式逐字节兼容。
- 扩展 `SubmitHarnessTurn.modelSelection`、`HostedCompressionIntent.modelSelection` 与 `managed-admission` 中的 `HostedModelSelection`，支持可选 `contextWindowSize`、`reasoningEfforts` 与 `hostCatalog`。在 `turn.ts` 与 `hosted-context-compression.ts` 重放时执行深度相等核对（不一致返回 `409 hosted_prompt_conflict`），并在接管恢复、审批续跑与 Harness 重附着时完整还原该快照。

### 4. Hosted Harness 执行、有效窗口上限与自动压缩重算

- **免双写配置的部署网关动态模型绑定**：
  - 在 `runHostedHarnessTextTurn`（`hosted-harness-model.ts`）与 `HostedContextCompression.createConfig`（`hosted-context-compression.ts`）中，若 `config.getAllConfiguredModels()` 存在唯一匹配项（`matches.length === 1`），继续走 `applyHostedModelPin` 切换静态路由（多条歧义匹配或失配的 `qwen-route:m1:*` 路由仍失败关闭抛出 `HostedModelUnavailableError`）。
  - 当 `modelSelection.hostCatalog === true` 且 `matches.length === 0`（Harness 本地 `settings.json` 未重复枚举该模型）时，从当前部署配置/环境变量解析默认网关连接（要求具备有效的基于密钥协议 `authType`、凭据及可选 `baseUrl` / 请求头），合成该 Turn 隔离的 `hostPolicy.modelConfiguration`（设置 `model: modelSelection.modelId`）传入 `loadCliConfig`。该路径既隔离全局配置与其他会话，又避免 `ModelsConfig.syncAfterAuthRefresh` 将未注册的动态模型静默重置回默认模型。
  - 同步扩展 `resolveHostedCatalogModelConfiguration`：当深度 1 公开子会话继承父会话同一 `(authType, endpointDigest)` 网关上的宿主目录模型路由时，按相同机制绑定父模型与部署网关连接，避免因未在静态注册表枚举而报错。
- **有效上下文窗口与自动压缩**：
  - 在 `LlmChat` 准备请求或执行发送前压缩门禁之前计算有效 `contextWindowSize`：
    - 若命中的本地静态供应商/偏好设置显式配置了正整数 `contextWindowSize`（`source.kind === 'modelProviders'` 或 `'settings'`），按 `Math.min(catalogWindow, configuredWindow)` 取严格上限；
    - 否则直接采用 `modelSelection.contextWindowSize`，并将 `sources['contextWindowSize']` 标记为 `{ kind: 'programmatic', detail: 'host model catalog' }`，使本地回环端点窗口探测（`applyLocalServerContextWindowProbe`）将其视为权威值而不覆盖。
  - `ChatCompressionService` 与 `LlmChat` 在准备出站请求前自动基于该有效窗口及已配置的 `autoCompactThreshold`、`autoCompactTokenLimit` 重新计算 `computeThresholds(...)` 与输出 token 钳制。
- **思考强度校验统一**：
  - 当宿主目录快照提供了 `reasoningEfforts`（或在 `hostCatalog` 选择上显式为空）时，`isHostedReasoningEffortSupported` 直接以宿主目录声明的档位集合校验所请求的 `reasoningEffort`，避免未注册新模型被名称启发式误拒，随后复用 `applyReasoningEffort` 映射为各协议字段。

### 5. 上下文归属隔离、过期标注与双视图同步

- 执行 `session-models/change` 时，`AgentSessionPolicies` 继续调用 `ManagedModelDiagnosticProjection.clearLegacyModelContext` 与 `invalidateModelContext`（将 `hosted_context_usage` 投影行的 `settled_at` 置为 `NULL`）：
  - `sessions/get` 中的 `modelSelection` 立即反映下一次将使用的模型，而 `modelContext` 置空（`null`），直至新模型上的主请求成功提交；
  - `session-context-usage/query` 返回 `stale: true`（`staleReasons: ["context_changed"]`），同时保留 `context.model`、`context.turnId`、`context.inputTokens` 与 `context.contextWindowSize` 明确归属于切换前模型的那一轮观测——绝不将模型 A 的 token 计数重标为模型 B。
- 在 `resolveHostedResumeTokenCounts`（`hosted-turn-token-counts.ts`）中，当 `llmPreparedProviderPin` 变化时丢弃驻留 token 锚点；若日志尾部为 `chat_compression` 记录且记录模型与当前模型不一致，将其计数标记为估算（`isEstimated: true`），确保切换模型后按历史内容重新估算并准确触发新窗口压缩门禁。
- 主模型请求成功提交（`output_committed`）后，`captureManagedContext` 与 `ManagedSessionDiagnostics` 写入实际的 `prepared.request.model` 与有效 `contextWindowSize`，推进 `hosted_context_usage`（`settled_at = occurredAt`），使 `sessions/get.modelContext` 与 `session-context-usage/query.context` 在观测模型、窗口大小、token 用量、压缩阈值与所属 Turn 上完全一致。

## 设计决策与依据

- **独立 `ManagedModelCatalogStore` 遵守类行数棘轮约束**：`AgentExecutionOperations`、`ManagedAgentStore` 与 `AgentSessionAdmissions` 当前均处于 `ClassSizeRatchetTest` 的精确行数上限。将 SQL 目录读写、Actor 过滤与准入解析封装在独立的 `persistence` 协作类中，可在不抬高任何棘轮上限的前提下完成接线。
- **非兼容 `V16` 迁移**：由于旧版 Java 写节点不会填充或转发 `ma_turn.model_context_window` 与 `is_host_catalog_model`，`V16__dynamic_model_catalog.sql` 不加 `compat_` 标记，阻止新旧 Java 写节点混跑同一升级后的数据库；滚动升级时先升级声明 `host-model-catalog/1` 的 Hosted Harness，再升级 Java 控制面。
- **对未在本地注册的宿主目录模型合成单 Turn `modelConfiguration`**：复用 `loadCliConfig` 现有的隔离选项 `hostPolicy.modelConfiguration`，无需改动 `packages/core` 的 `ModelsConfig` 状态机即可彻底规避 `syncAfterAuthRefresh` 将未知模型 ID 重置回默认模型的行为。

## 约束与风险

- **部署默认网关凭据前提**：执行未在本地 `modelProviders` 枚举的宿主目录模型时，要求 Hosted Harness 已配置有效的基于密钥的默认供应商连接（环境变量或默认 `modelProviders` 条目及其可用凭据）；缺失或存在歧义时按失败关闭抛出 `HostedModelUnavailableError`（`model_unavailable`）。
- **显式 `model_config` 不可变边界**：创建时携带显式单会话 `model_config` 的会话保持不可变（`409 model_config_immutable`），不参与宿主模型目录切换。
- **发布升级顺序**：在 `managed-agent-server` 中发布动态模型目录或配置 `contextWindowSize` 之前，应先将 Hosted Harness 实例升级至支持 `host-model-catalog/1` 的版本。

## 验证计划与验收标准

- **Java 单元、Schema 与契约测试**：
  - 运行时 `GET`/`PUT`/`DELETE` 目录生命周期、乐观锁版本冲突、幂等重放、多租户隔离、`allowedActorIds` 授权过滤、静态 `qwen.managed-agent.model-catalog` 回退以及内部监听面凭据校验。
  - 会话创建（`session-options/query`、`sessions/create`）、会话中途切换（`session-models/query`、`session-models/change`）、未授权/已移除/非法选型的显式拒绝，以及已准入 Turn 快照在后续切换或目录刷新下的不变性。
  - `ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、`ManagedLocalH2MigrationTest`、Checkstyle 与 SpotBugs。
- **TypeScript 单元测试（`packages/serve` 与 `packages/web-shell`）**：
  - 无需本地 `modelProviders` 双写的动态宿主目录模型执行、显式配置上限与目录 `contextWindowSize` 的取小逻辑、目录声明 `reasoningEfforts` 校验、深度 1 子会话路由继承，以及跨模型切换时 `resolveHostedResumeTokenCounts` 的计数隔离。
  - WebShell 生成的 OpenAPI 类型与 `WorkspaceBindingCreator` 对 `session-options/query` 实时 `models` 目录的消费。
- **跨语言真实进程端到端集成测试（`HostedDynamicModelCatalogProcessIT`）**：
  1. 以模型 A（128K 窗口）启动会话；运行时通过内部宿主目录接口发布模型 B（32K 窗口），验证授权用户立即可见且未授权用户被明确拒绝。
  2. 在模型 A 上完成 Turn 1，切换到模型 B，验证 Turn 2 完成前 `sessions/get.modelContext` 为 `null` 且 `session-context-usage/query` 将模型 A 的测量值标记为 `stale: true`；在 B 上完成 Turn 2 后再切回 A 完成 Turn 3，对比每轮完成后的出站请求 `model`、`modelSelection`、`modelContext` 与 `session-context-usage/query`。
  3. 构造介于模型 B（~27.2K）与模型 A（~95K）自动压缩阈值之间的受控历史（~40K 估算 tokens），验证模型 A 不触发压缩而切换到模型 B 在发送主请求前触发自动压缩，并在驻留 Harness 与重启重附着（reattach）Harness 两种场景下重复验证通过。

## 待确认问题

无。
