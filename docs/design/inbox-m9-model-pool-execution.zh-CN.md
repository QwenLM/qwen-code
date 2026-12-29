# Inbox M9：模型池接入真实维护执行、Model+Effort 路由与同池限额回退

[English](inbox-m9-model-pool-execution.md) | [简体中文](inbox-m9-model-pool-execution.zh-CN.md)

## 问题背景

M1–M5 已完成 `modelPools` 设置契约、确定性同池回退解析器（`packages/serve/src/inbox/model-pool.ts`）、已确认维护偏好推荐以及限额/限流健康键隔离规则。但主干中 Event Inbox 的真实维护执行仍停留在单一 `executionModelServiceId` 或旧版 autofix 路由：

1. 已配置的 `settings.modelPools` 与实时 `ModelRouteHealthTracker` 状态尚未接入真实维护派发。
2. 选中的 `reasoningEffort` 档位尚未透传到复用的开发会话或受限维护 turn。
3. 复用已有开发会话时，直接调用 `unstable_setSessionModel` / `setSessionConfigOption` 会修改会话内存中的模型与推理档位，并写入 transcript `session_model` 记录，覆盖开发者的手动选模。
4. 运行时出现 `quota`、`rate-limit`、`service-unavailable` 失败时，尚未在同池内确定性自动切换或耗尽暂停，也没有结构化的路由审计记录。

## 目标

- 将 `settings.modelPools`、实时 `ModelRouteHealthTracker` 快照与已确认维护偏好接入两条真实维护执行链路：
  - Action Executor 派发链路（`executor.ts` + `runtime-adapter.ts`），复用已有开发会话。
  - 自主 Case Execution 链路（`case-execution.ts` + `session-lifecycle.ts` + `restricted-runtime.ts` / `restricted-thread.ts` / `restricted-turn.ts`）。
- 通过单轮临时覆盖透传 `modelServiceId` + `reasoningEffort`，保证复用开发会话时绝不篡改用户手动模型、手动推理档位、transcript `session_model` 记录及用户/工作区 `settings.json` 默认配置。
- 在派发前/未产生副作用的 `quota`、`rate-limit`、`service-unavailable`、`context-incompatible` 失败上，仅当 `allowFallback: true` 时执行确定性同池回退；遇到 `config-invalid` 立刻停止；同池耗尽或 `allowFallback: false` 时明确暂停。
- 绝不静默跨池升级（例如从 Flash 维护池升级到高能力池或 `pr_creation` 池）。
- 在执行审计记录（`executor.ts`）与 case 意图记录（`case-store.ts`）中写入脱敏的结构化路由信息（`poolId`、`modelServiceId`、`reasoningEffort`、`fallbackReason`、`pauseReason`、`skipped`）。
- 未配置 `settings.modelPools` 或无匹配任务类别的池时，100% 保持既有行为不变。

## 非目标

- 修改 Web Shell 模型池编辑器界面。
- 新增跨池回退或从 `flash` 自动升级至 `high`。
- 重试已产生模型输出或工具调用的 turn（严格防止重复派发）。
- 修改学习、优化器或观测存储相关模块。

## 设计方案

### 1. 受控单轮 Model+Effort 覆盖通道

为避免复用开发会话时修改用户的手动选模或推理档位（内存状态、transcript `session_model` 记录或 `settings.json`），引入受控单轮覆盖通道：

- **ACP 协议层（`packages/acp-protocol`）**：
  - 新增 `DAEMON_TURN_MODEL_OVERRIDE_META_KEY = 'qwen.daemon.turnModelOverride'`，承载 `{ modelServiceId: string; reasoningEffort?: ReasoningEffort }`。
  - 在 `RestrictedTurnParams` 增加可选 `modelOverride` 与可选 `modelRoute`（通过私有 worker IPC 传递的已授权 provider 路由），在 `RestrictedTurnResult` 增加可选脱敏 `failureCode`（`'config_invalid' | 'quota' | 'rate_limit' | 'service_unavailable' | 'context_incompatible'`）与 `sideEffectFree?: boolean`。
- **ACP 桥接与派发准入层（`packages/acp-bridge`、`packages/serve`）**：
  - 在 HTTP 准入与桥接层无条件剥离外部传入的 `DAEMON_TURN_MODEL_OVERRIDE_META_KEY`，仅允许可信 Daemon 经由 `SendPromptContext.turnModelOverride` 重新注入。
- **ACP 子进程层（`packages/cli/src/acp-integration`）**：
  - 新增 `session/turn-model-override.ts`（`parseTurnModelOverride`、`withSessionTurnModelOverride`）。
  - 仅可信父进程（`privateParentState === 'trusted'` 或 `runRestrictedTurn`）可传入单轮覆盖。
  - turn 启动前：快照会话当前模型路由与内存推理配置；仅在内存中切换 `config` 模型，绝不调用 `recordDaemonSessionModel`、`settings.setValue` 或 `notifyDaemon`；校验并应用 `reasoningEffort`（若未指定，则按目标模型默认推理配置重置内存态，防止用户的高推理档位泄露给 Flash 成员）。
  - 若目标模型非法/未注册/被认证策略拒绝，抛出 `RequestError.invalidParams({ errorKind: 'model_config_invalid' })`。
  - 若目标模型不支持指定的 `reasoningEffort`，立刻恢复原状态并抛出 `RequestError.invalidParams({ errorKind: 'model_context_incompatible' })`，绝不静默假装设置成功。
  - 在 `finally` 中无条件精确恢复用户原有模型与推理状态，transcript `session_model` 与持久化设置保持零改动。仅在原模型重新生效后才恢复原模型的推理配置（若切回模型失败，绝不把原模型推理参数覆写到仍在生效的覆盖模型上），并将恢复失败作为不可重试的 `TurnModelOverrideRestoreError`（包含会话 ID）显式暴露。
  - 单轮覆盖会收到首次短于两秒的 HTTP 退避事件，普通会话沿用原有通知阈值。在输出或调用工具前，`createTurnModelFailFastGuard` 收到首个携带可重试/配置类失败（`quota`、`rate_limit`、`service_unavailable`、`config_invalid`、`context_incompatible`）的 `LlmEventType.Retry` 时立即停止本轮退避，保留父会话信号，并在 HTTP 429 的 `RequestError.data` 中保留 `{ errorKind }` 以区分限额耗尽与普通限流。

### 2. 模型池运行时、健康映射与失败分类

新增 `packages/serve/src/inbox/model-pool-runtime.ts`：

- **健康状态映射（`buildInboxModelPoolModelStates`）**：
  - 严格遵循 M5 契约：按每条授权路由的 `registryRouteKey` 从 `ModelRouteHealthTracker.snapshot()` 提取状态，并映射到以完整授权 `modelServiceId` 为键的 `modelStates`（排除 `inbox-http:` 路由，绝不使用裸模型名或模型+Effort 组合键）。
  - 同时解析 `unhealthy` 路由顶层的 `lastError`（当 provider 结果权威时绝不使用陈旧的 local bucket 错误）：硬性鉴权/权限/模型不存在故障（`401`/`403`/`404`、`authentication_failed`、`permission_denied`、`not_found`）映射为 `config-invalid` 立即停机，欠费/限额故障（`402`、`quota_exceeded`、`payment_required`）映射为 `quota`，`429`/`rate_limited` 映射为 `rate-limit`。
  - 合并本次尝试链中的显式失败（`quota`、`rate-limit`、`service-unavailable`、`config-invalid`、`context-incompatible`）及按服务记录的 `incompatibleReasoningEfforts`，使服务级限额/限流跳过该服务的全部 Effort 组合，而仅某个 Effort 不兼容时可尝试同服务的兼容 Effort。
- **目标池选择（`selectAuthorizedInboxModelPool`）**：
  - 未配置 `modelPools` 或没有匹配 `taskCategory` 的池时返回 `{ mode: 'legacy' }`（100% 沿用既有行为，绝不跨用途选用 `pr_creation` 池）。
  - 校验已确认维护偏好（区分无偏好、命中档位、偏好冲突）。偏好冲突时 fail-closed 返回 `pause(config-invalid)`。
  - 已确认偏好为 `flash` / `low_cost` 时，仅允许唯一的 `costTier: 'flash'` 维护池；若不存在则 fail-closed（`pause(config-invalid)`），绝不升级至 `high`。
  - 无偏好且 `taskCategory === 'maintenance'` 时，优先锁定唯一的 `costTier: 'flash'` 维护池（即使同时配置了 `high` 维护池也只锁定该 `flash` 池）；仅当未配置任何 `flash` 维护池时才使用唯一的 `costTier: 'high'` 维护池。同档位多池歧义一律 fail-closed（`pause(config-invalid)`）。
  - 选池阶段的暂停在审计中携带受限 `pauseCause` 枚举（`conflicting-preferences`、`missing-preferred-tier-pool`、`multiple-preferred-tier-pools`、`multiple-flash-pools`、`multiple-high-pools`、`multiple-purpose-pools`），使运维者可在 `modelRouting` 中区分不同配置错误。
  - 一旦选定目标池，后续解析永远只向 `resolveInboxModelPoolCandidate` 传入 `[selectedPool]`，从结构上杜绝跨池升级。
- **失败分类（`classifyInboxModelPoolFailure`）**：
  - 取消、队列满、会话忙、工作区代际关闭等返回 `undefined`（绝不重试）。
  - 结构化信号优先于 provider 文案：`402`、`insufficient_quota`、`quota_exceeded`、`billing_hard_limit_reached`、`Throttling.AllocationQuota` 归类为 `'quota'`；quota 文案（如 `insufficient quota`/`quota exceeded`，但不包含提示句 `quota limitations`）仍在通用 `429`/限流判断之前归类为 `'quota'`。
  - 鉴权失败/未注册/配置无效（`401`、非 quota 的 `403`、`404` 模型或路由不存在、`model_config_invalid`、`model_not_found`、`invalid_api_key`、`incorrect api key`、`forbidden`、`permission denied`，包括跨 ACP 序列化到 `data.details` 或以前导 HTTP 状态码表示的错误）归类为 `'config-invalid'`，立即停止不回退。
  - 不支持的 `reasoningEffort` 或上下文长度超限归类为 `'context-incompatible'`。
  - 常规 `429`/限流归类为 `'rate-limit'`；`500`/`502`/`503`/`504`/`529` 及网络不可达归类为 `'service-unavailable'`。
- **同池回退循环（`executeWithInboxModelPool`）**：
  - 每轮尝试均重新读取当前授权模型列表与健康快照，确保运行中被撤权的成员立刻被跳过。
  - 每个池可通过可选布尔字段 `allowFallback` 控制回退，默认开启。手动派发与自主 case 执行均会在每次入队前按当前实时设置复查已锁定的池快照，若池发生变更或成员被禁用则以 `config-invalid` 暂停。
  - 仅在 `sideEffectFree === true`、`pool.allowFallback !== false` 且失败原因不为 `'config-invalid'` 时切同池下一成员。
  - 一旦已产生任何输出或工具调用（`sideEffectFree === false`），立刻停止绝不重发，严格杜绝重复派发。被取消的终态（`stopReason: 'cancelled'`）不可重试、不视为投递成功，也不会把该成员记为 `selected`。
  - 跳过成员的审计数组最多保留最新 16 条，确保触发暂停的决定性失败不会丢失。

### 3. 执行接线与脱敏审计记录

- **Executor 与 Runtime Adapter（`executor.ts`、`runtime-adapter.ts`）**：
  - 将 `modelRouteHealthTracker`、`readInboxAgentSettings`、`readConfirmedPreferences` 与 `listModelRoutes` 接入 `createInboxRuntimeExecutorDeps`。
  - 仅按规划时实际观测到的 PR 信号匹配偏好，包含合并事件对应的版本。所有尝试共用操作幂等键，回执保留成功成员的路由供重放使用。
  - 在 `dispatchPlaybookWithModelPool` 中订阅会话实时事件流并按 `promptId` 精确关联：
    - 收到首个非空 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update` 或非取消的 `turn_complete` 立即标记 `delivered = true` 并返回成功，不阻塞等待长 turn 完成。合成载体帧——`_meta.executionLifecycle`、携带离散消息标记（`qwenDiscreteMessage`/`discreteMessage`）的压缩诊断等，以及 `source` 以 `background_` 开头的后台通知——即使带展示文本也一律忽略；被取消的 `turn_complete` 绝不视为投递成功，防止发请求前的载体误判已送达而掩盖 429/quota 失败或取消。
    - 在 `delivered === false` 前收到明确错误时，排空事件流至 `endEventId` 以证明零副作用，随后调用 `releaseIdempotencyKey` 释放共享幂等键（避免耗尽暂停后重试命中幽灵去重），再交由同池回退循环处理（同池回退 `attemptIndex > 0` 时放行本次内部失败产生的 `hasTurnError`，`attemptIndex === 0` 仍严格拦阻会话既有错误）。
    - 若超过 15 秒仍无首包也无错误，视为已送达/不确定状态，绝不重复派发。
  - 在 `InboxAuditEntry` 与 `InboxExecutionResult` 中写入脱敏 `modelRouting`（`outcome`、`poolId`、`modelServiceId`、`reasoningEffort`、`fallbackReason`、`pauseReason`、`pauseCause`、`skipped`）。后续若某次尝试走无模型池的 legacy 分支，必须清除此前池化尝试遗留的 `modelRouting`。
- **自主 Case Execution（`case-execution.ts`、`case-store.ts`、`session-lifecycle.ts`、`restricted-runtime.ts`、`restricted-thread.ts`、`restricted-turn.ts`、`daemon-agent.ts`）**：
  - 当 `settings.modelPools` 存在匹配的维护池时，在预留/准入维护动作（`dispatch_playbook`、`resume_session`、`create_session`）前解析目标池与候选。
  - 若选池或选成员暂停（偏好冲突、`config-invalid`、`allowFallback: false` 或池耗尽），经 `store.hold` 将 case 置为 `awaiting_user`，写入脱敏 `model_pool_paused:*` 原因与结构化 `modelRouting` 记录。
  - 受限 turn 透传 `modelOverride`；若返回明确 `sideEffectFree` 的可回退错误，在同池内切换下一可用成员；遇 `config-invalid` 或耗尽则暂停等待，绝不跨池升级。
  - 守护进程根据受限设置核对注册表键、凭据与显式上下文窗口，仅通过私有 IPC 将当前轮次获授权的 OpenAI 兼容路由交给 worker。创建线程时不做推理。在开启轮次前，若所选 provider 配置的 reasoning 能力（`capabilities.reasoning.efforts` 或未声明能力时被禁用的 `generationConfig.reasoning`）不支持所请求的档位，守护进程亦以 `context_incompatible` fail-closed 拒绝。worker 在单轮生成器中应用选定档位，每次请求只尝试一次，收到首个响应便禁止回退，随后才允许调用工具或写入历史。
  - 每次派发都用同一份最新设置核对池成员与授权。设置读取失败时以 `model_pool_paused:settings-unreadable` 暂停，并把持久化路由的 `pauseReason` 设为 `settings-unreadable`；偏好读取失败或学习偏好来源不可用时以 `model_pool_paused:preferences-unreadable` 暂停，路由 `pauseReason` 为 `'preferences-unreadable'`。日志只记录异常类型。
  - 单轮模型覆盖期间，worker 通过私有 IPC 上报模型请求的健康事件。守护进程仅接收与当前会话、模型、协议和注册表路由键一致的样本。
  - 确认发生于首个响应前的错误或取消会写入不含 turn ID 的 `inbox_not_delivered` 账本标记。冷恢复核对对话记录时跳过这些条目。未知错误与取消仍保留执行凭据以阻止重放，只有提示 ID 和终态均与标记一致才能通过恢复检查。
  - 在 case 意图记录中保存脱敏 `modelRouting`，SDK 的审计记录、列表、详情和决策响应均支持相同的可选结构。

## 约束与安全边界

- 所有 `modelRouting` 审计字段与 case 备注仅允许结构化 ID 与枚举，绝不记录 API 密钥、端点 URL、请求头或提示词原文。
- 外部 HTTP/ACP 调用方无法伪造 `DAEMON_TURN_MODEL_OVERRIDE_META_KEY`：准入层与桥接层双重剥离，`acpAgent` 仅对可信父进程放行。
- `inbox-http:` 路由始终被排除在模型池路由之外。
- 受限 turn 的 `modelOverride` 通过 `RestrictedTurnParams` 与 capture 传递，保持 `validateToolCeiling` 单 `_meta` 键不变量不受影响。

## 验证计划与验收标准

1. 在独立 sibling 测试文件中补齐单测（单文件均 `<1000` 行）：
   - `packages/acp-protocol/src/child/meta-keys.test.ts`
   - `packages/acp-bridge/src/session/turn-model-override.test.ts`
   - `packages/cli/src/acp-integration/session/turn-model-override.test.ts`
   - `packages/serve/src/inbox/model-pool-execution.test.ts`
   - `packages/serve/src/inbox/model-pool-execution.regressions.test.ts`
   - `packages/serve/src/inbox/restricted-runtime.model-override.test.ts`
   - `packages/serve/src/inbox/case-execution.model-pool.test.ts`
2. 运行全仓 `npm run build && npm run typecheck`，以及变更文件的 Prettier、Oxlint、ESLint、`node scripts/ts-file-size-ratchet.mjs --base "$(git merge-base HEAD origin/main)" --head HEAD` 与 `node .github/scripts/check-test-file-size.mjs --base "$(git merge-base HEAD origin/main)" --head HEAD`（离线模式必须传 `--base`；仅设置 `BASE_SHA`/`HEAD_SHA` 仍要求 `GITHUB_TOKEN`）。
3. 本地隔离真实环境验证（临时目录同时设置 `HOME`、`QWEN_HOME`、`QWEN_RUNTIME_DIR` + 本地回环模拟 OpenAI HTTP provider 对成员 1 返回 HTTP 429 / `insufficient_quota`、对成员 2 返回 200）：
   - 重放一次成功回退，验证成功回退后不重复派发；两次尝试之间撤销成员权限，并验证回退成功后守护进程重启不重发、显式恢复 worker 能读取历史。
   - 验证成员 1 限额失败后自动在同池切换至成员 2，实际透传选中 `reasoningEffort`，并在审计日志中完整记录脱敏路由与跳过原因。
   - 验证复用会话的原手动模型与 Effort（含 transcript `session_model` 记录）在维护派发结束后保持零篡改。
   - 验证同池全员 429/quota 耗尽时明确暂停，绝不跨池升级至已配置的 `high` 池。
