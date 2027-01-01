# 通过 Hosted Harness 支持按会话配置思考强度

[English](2026-12-22-managed-session-reasoning-effort.md) | [简体中文](2026-12-22-managed-session-reasoning-effort.zh-CN.md)

## 问题与现状

Managed Agent 客户端当前有两种模型配置方式：在创建会话时传入不可变的显式模型配置（`model_config` / `modelConfig`），或为绑定工作区的会话从 `qwen.managed-agent.model-catalog` 选择已发布模型 ID。两条路径目前都不支持按会话设置思考强度（reasoning effort）：

- `SessionModelConfig` 与 `parseHostedModelConfig` 仅在 `generation_config` 中接收 7 个数值型采样参数（`temperature`、`top_p`、`top_k`、`max_tokens`、`presence_penalty`、`frequency_penalty`、`seed`），传入 `reasoning_effort` 会触发 `400 invalid_model_config`。
- 模型目录选型接口（`POST /api/agent/web-shell/v1/sessions/create`、`session-models/query` 和 `session-models/change`）当前仅传递 `modelId` 与 `revision`。
- 与此同时，`packages/core` 已经定义了统一的 `ReasoningEffort` 档位（`low`、`medium`、`high`、`xhigh`、`max`）以及面向 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini 的供应商请求映射。

## 目标与范围边界

- 在显式会话 `model_config` 与模型目录选型两条路径上支持可选的标准思考强度档位（`low`、`medium`、`high`、`xhigh`、`max`）。
- 两条路径省略思考强度时保持现有默认行为不变。
- 显式 `model_config` 创建后继续保持不可变，且所有公开查询、事件、回执和日志资源均不返回凭据。
- 使用模型目录的会话支持查询各模型允许的思考强度档位、在创建时随 `modelId` 指定初始强度、为后续 Turn 调整强度（包括保持 `modelId` 不变只改强度），以及在后续切换中省略 `reasoningEffort` 以清除覆盖并恢复默认。
- 复用 Core 的供应商请求映射，对非法值、不支持的模型或档位以及旧版 Harness 采取明确失败关闭（fail-closed）策略。
- 不在本次范围内：修改全局运行默认值、开放任意供应商透传字段（`extra_body`、原始 `thinking_budget`）、新增 `"none"` 关闭思考档位，或在同步 WebShell 托管类型客户端之外新增新的浏览器设置界面。

## 方案设计

### 1. 显式会话模型配置（`model_config` / `modelConfig`）

- 在 `SessionModelConfig.generation_config` 中增加可选字段 `reasoning_effort`，仅接受精确小写标准值（`low`、`medium`、`high`、`xhigh`、`max`）；其他类型或字符串一律返回 `400 invalid_model_config`。
- 仅在传入 `reasoning_effort` 时将其写入 `SessionModelConfig.wireValue()`，使其纳入规范化 SHA-256 摘要和创建幂等校验；省略该字段时规范 JSON 与摘要与既有调用保持逐字节一致。
- 在 `ma_session` 中随密文额外持久化非敏感布尔能力位 `is_model_config_reasoning`，使 Harness 路由与 claim 资格校验无需解密凭据即可执行 `reasoning-effort/1` 门禁。子会话继承时完整复制并重加密配置及该能力位。
- 在 `parseHostedModelConfig` 中将 `generation_config.reasoning_effort` 映射至 `HostedModelConfig.reasoning = { effort }`（而非 `samplingParams`），从而由 `loadCliConfig` 与 Core 供应商适配器翻译为各协议原生字段（`reasoning_effort` / `reasoning`、`reasoning.effort` + `summary: 'auto'`、`output_config.effort` + adaptive/manual thinking 或 `thinkingConfig.thinkingLevel`）。省略 `reasoning_effort` 时不设置 `HostedModelConfig.reasoning`，保留既有默认行为。

### 2. 模型目录选型路径

- 为 `qwen.managed-agent.model-catalog` 配置项（`ModelOption` 和 `WebShellModelOption`）新增可选字段 `reasoningEfforts`（去重后的标准档位列表，为空时 JSON 省略）。在 `managed-local-models.ts` 中依据 Core/CLI 模型推理能力自动填充该字段。
- 在 `WebShellModelSelection` 中增加可选 `reasoningEffort`（为 null/默认时 JSON 省略），在 `WebShellSessionModels` 与 `WebShellSessionOptions` 中增加 `reasoningEffortSupported`，在 `WebShellChangeModelRequest` 中增加可选 `reasoningEffort`，并在 `WebShellCreateRequest` 中增加可选 `reasoningEffort`（要求同时提供 `modelId`，且与 `modelConfig` 互斥）。
- 准入与变更规则：
  - 语法非法值返回 `400 invalid_reasoning_effort`。
  - 创建时仅传 `reasoningEffort` 未传 `modelId` 返回 `400 invalid_reasoning_effort`；与 `modelConfig` 同时传入返回 `400 invalid_model_config`。
  - 当 `reasoningEffort` 非空时，要求 Harness 声明 `reasoning-effort/1`（否则返回 `409 unsupported_feature`），并要求目标模型目录项的 `reasoningEfforts` 包含该档位（否则返回 `400 unsupported_reasoning_effort`）。
  - 保持 `modelId` 不变仅修改 `reasoningEffort` 时同样递增 `model_revision`、执行 `expectedRevision` 并发校验、更新 `ma_session`、写入回执和 `session.model.changed` 事件，并保持不同会话间完全隔离。
  - 在 `session-models/change` 中省略 `reasoningEffort` 会将覆盖清空（`reasoning_effort = NULL`），从而在从支持思考的模型切换到不支持的模型或重置为默认时不会残留旧强度。
  - 仅在 `reasoningEffort` 非空时将其纳入幂等请求摘要，既保持既有省略场景摘要完全兼容，又保证同幂等键不同强度的重试触发 `409 idempotency_conflict`。

### 3. 持久化、Turn 快照与恢复

- 新增增量 Flyway 迁移 `V10__session_reasoning_effort.sql`（不修改已发布的 `V1`–`V9` 迁移）：
  - `ma_session.reasoning_effort VARCHAR(16)`，带检查约束要求非空标准档位必须满足 `model_id IS NOT NULL AND model_revision >= 1`。
  - `ma_session.is_model_config_reasoning TINYINT UNSIGNED NOT NULL DEFAULT 0`，带检查约束要求值为 `1` 时 `model_config_digest IS NOT NULL`。
  - `ma_turn.reasoning_effort VARCHAR(16)`，带检查约束要求非空标准档位必须满足 `model_id IS NOT NULL AND model_revision IS NOT NULL`。
- 同步更新 `ManagedSchemaProjection`（`SESSION`、`TURN`）、`AgentSessionCommands`（`insertTurn` 原子将 `ma_session.reasoning_effort` 快照到 `ma_turn.reasoning_effort`）、`AgentSessionQueries`（`findModelSelections`、`findTurnModelSelection`）以及 `AgentExecutionOperations`（`beginContextCompression` 在 `modelSelection` 中快照 `reasoningEffort`）。
- 已接收的 Turn 在重试、恢复以及后续会话切换模型/强度时始终保留自身不可变的 `ma_turn.reasoning_effort` 快照。

### 4. 私有 Harness 协议与旧版 Harness 兼容

- 在 `hosted-harness-contract.ts` 中声明 `'reasoning-effort/1'`，并在服务端注册 `HarnessFeature.REASONING_EFFORT("reasoning-effort/1", null)`。
- 扩展 `SubmitHarnessTurn.Builder.modelSelection(modelId, revision, reasoningEffort)` 与 `HostedHarnessClient.submitTurn`，仅在非空时序列化 `reasoningEffort`，且当目标 Harness 未声明 `reasoning-effort/1` 时由 SDK 拒绝发送。
- 在 `QwenHostedHarnessConnector.serves(...)`、`modelConfigDigest(...)`、`requireAttachable(...)`、`doSubmit(...)`、`prepareContextCompression(...)` 及 side-query 准入路径中，对需要思考强度的会话或活跃 Turn 强制校验 `supportsReasoningEffort()`，确保混合池仅调度到兼容 Harness，旧版 Harness 明确失败关闭。
- 扩展 `parseHostedModelSelection` 校验可选 `reasoningEffort` 并随 Turn 持久化到 `managed-admission` 资源，使唤醒接管、审批恢复和重启恢复均还原该 Turn 精确的 `reasoningEffort`，并对强度不一致的重复提交返回 `409 hosted_prompt_conflict`。

### 5. Hosted Harness 执行与不支持模型反馈

- 在 `loadCliConfig`、模型固定、`initialize()` 与 `refreshAuth()` 之后，在常规 Turn、上下文压缩、Workflow Turn 和模型 Hook 调用中统一执行共享的 `applyHostedReasoningEffort(config, requestedEffort)`（省略时直接无操作）。其中，常规 Turn 与上下文压缩优先读取显式 `model_config` 的思考强度，未设置显式配置时回退读取目录选型 `modelSelection.reasoningEffort`；Workflow Turn 与模型 Hook 运行各自固定的模型而非会话的目录选型，因此仅校验并应用显式会话 `model_config` 中的思考强度。常规 Turn 与 Workflow Turn 会将所选思考强度发送至模型请求；冷路径上下文压缩与 Prompt Hook 在发请求前先对不支持的档位执行失败关闭校验，同时保留 Core 在单次请求上主动关闭思考（`thinkingConfig.includeThoughts = false`）的既有行为。
- 在发出任何外部模型请求前，对显式禁用思考（`reasoning: false`）、仅开关型（toggle-only）模型、已知不支持分档思考的 Qwen/coder 模型、声明或内置能力不匹配的档位（GPT-5/6、DeepSeek V4、Gemini 4、Kimi K3、分档 Qwen）、Anthropic 版本档位上限、Gemini `xhigh`/`max` 上限及通用 OpenAI 兼容端点 `max` 上限，统一抛出 `HostedReasoningEffortUnsupportedError`。
- 参照 `image_input_unsupported`，将 `HostedReasoningEffortUnsupportedError` 映射为 Turn 终止原因与错误码 `reasoning_effort_unsupported` 及明确提示信息。
- 校验通过后，清除单次 Turn 配置上冲突的静态请求覆盖，并通过 Core 的 `applyReasoningEffort` 生效，不影响全局配置和其他会话。

## 设计决策与依据

- **复用 `ContentGeneratorConfig.reasoning.effort` 而非 `samplingParams`**：Core 中 OpenAI、OpenAI Responses、Anthropic 和 Gemini 适配器均以 `reasoning.effort` 作为跨协议统一抽象；若放入 `samplingParams` 将绕过 Anthropic、Gemini 和 Responses 的协议映射。
- **目录显式声明 `reasoningEfforts` + Harness 执行前预检**：在 `qwen.managed-agent.model-catalog` 声明 `reasoningEfforts` 可让控制面在 `session-models/query` 明确暴露可选档位，并在 `session-models/change` 同步以 `400 unsupported_reasoning_effort` 拒绝不支持的选择；同时保留 Hosted Harness 执行前校验，覆盖无目录项的显式 `model_config` 以及配置漂移场景。
- **统一使用单个 `reasoning-effort/1` 能力标识**：显式 `model_config.generation_config.reasoning_effort` 与目录 `modelSelection.reasoningEffort` 在 Hosted Harness 中同步上线，单一能力标识即可同时隔离旧版 Harness，且省略该参数时完全向后兼容。
- **增量 `V10` 迁移与 `is_model_config_reasoning` 标志位**：严格遵守已发布 `V1`–`V9` 迁移不可变约束，同时让 `serves()` 在不解密 `model_config_ciphertext` 的情况下 O(1) 过滤旧版 Harness。

## 约束与风险

- **类行数棘轮限制**：`AgentSessionPolicies`、`AgentSessionCommands`、`AgentSessionAdmissions` 与 `AgentExecutionOperations` 已接近或触达行数上限；将共享的选型校验与线缆映射辅助逻辑收敛至 `ManagedSessionModelConfigs`，避免任何受控类超限。
- **未知自定义模型的远端拒绝**：对于 `model_config` 中无内置能力定义的任意第三方模型 ID，Core 会按协议映射发送字段，若远端接口返回 HTTP 400 仍会清晰上报为 `model_request_rejected`。
- **升级与回滚顺序**：应在客户端启用思考强度配置前先升级 Hosted Harness；已持久化 `reasoning_effort` 或 `is_model_config_reasoning = 1` 的会话会拒绝附着到旧版 Harness，避免静默丢弃配置。

## 验证计划与验收标准

- **TypeScript 单元与端点捕获测试**：
  - `hosted-model-config.test.ts`：标准档位、省略默认、非法值及与 `samplingParams` 的隔离。
  - `hosted-model-selection.test.ts`：可选 `reasoningEffort` 解析及非法形态拒绝。
  - `hosted-harness-model.reasoning-effort.test.ts`：覆盖 `openai`、`openai-responses`、`anthropic`、`gemini` 协议下同一模型两个受支持档位及省略默认时的真实 HTTP 请求字段、不支持模型/档位在发请求前的明确拒绝（`HostedReasoningEffortUnsupportedError`）、跨会话隔离、上下文压缩的目录选型思考强度传播，以及 Workflow Turn 与 Prompt Hook 的显式 `model_config` 思考强度传播。
  - `hosted-harness-session.model-and-memory.test.ts`：Turn 准入、`reasoning_effort_unsupported` 上报、恢复/接管保留快照以及 `reasoningEffort` 冲突重放。
  - `managed-local-models.test.ts` 与 `java-managed-agent-provider.reasoning-effort.test.ts`：本地模型目录 `reasoningEfforts` 推导与 WebShell 托管客户端解析。
- **Java SDK 与 Managed Agent Server 测试**：
  - `HostedHarnessClientTest`：`reasoning-effort/1` 能力校验与请求序列化。
  - `ManagedSessionModelConfigTest`、`ManagedModelSelectionTest` 与 `QwenHostedHarnessReasoningEffortTest`：`generation_config.reasoning_effort` 校验、幂等、不可变性、脱敏与无凭据回读、子会话继承、目录 `reasoningEfforts` 校验与回读、创建时 `modelId` + `reasoningEffort`、同模型改强度、切换模型清除强度、版本冲突、活跃 Turn 快照保留、不支持模型/档位拒绝、旧版 Harness 拒绝以及会话隔离。
  - `ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ManagedStoreDecompositionTest`、`ClassSizeRatchetTest`、`ModuleArchitectureTest`、`ManagedSchemaIncrementalDdlTest`、`ManagedLocalH2MigrationTest` 以及 Checkstyle / SpotBugs。
  - `HostedReasoningEffortProcessIT`：真实进程跨语言测试，通过 Java Server 驱动真实 Hosted Harness（`dist/cli.js`）在本地测试模型端捕获真实请求，覆盖显式 `model_config` 与目录选型 `session-models/change` 以及 Harness 重启恢复场景。
- **OpenAPI、配置文档与 WebShell**：
  - 使用 `npm run generate:managed-agent-api --workspace=packages/web-shell` 重新生成 WebShell API 类型。
  - 使用 `node scripts/generate-managed-agent-configuration-reference.mjs` 重新生成托管配置参考文档并通过 `--check` 校验。
  - 运行 `npm run build && npm run typecheck`、受影响的 TS 测试和 `npm run test:scripts:unit`。

## 待确认问题

无。
