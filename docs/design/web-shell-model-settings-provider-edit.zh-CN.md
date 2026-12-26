# Web Shell「设置 → 模型」：供应商模型就地编辑、按需连接测试与供应商配置告警

[English](web-shell-model-settings-provider-edit.md) | [简体中文](web-shell-model-settings-provider-edit.zh-CN.md)

## 问题背景

在切片 S4 之前，Web Shell「设置 → 模型」管理已保存的供应商模型存在三项体验与可观测性缺口：

1. **供应商元数据只读**：在**供应商配置**弹窗中，除 `contextWindowSize`（`PATCH /workspace/models` 与 `PATCH /workspaces/:workspace/models`）外其余字段均不可编辑。修正 `baseUrl` 拼写错误、修改 `envKey`、重命名显示名称 `name`、切换 OpenAI `wireApi`（`chat-completions` 与 `responses`）或调整用途 `purpose` 都必须删除后重新添加模型，从而顺带清空 `modelFallbacks` 和辅助模型引用。
2. **缺少按需连通性与鉴权测试**：用户在启动会话真正触发请求报错前，无法确认已保存模型的端点地址和环境变量密钥是否可用。
3. **供应商告警未透出**：`GET /workspace/providers` 与 `GET /workspaces/:workspace/providers` 已返回 `errors`（`status: 'warning' | 'error'`）报告重复或非法配置项，但 `buildSettingsModelManagementProps` 将其丢弃，未传入 `ModelManagementSection`。

## 设计决策

### 1. 供应商模型配置就地编辑（`PATCH /workspace/models` 与 `PATCH /workspaces/:workspace/models`）

编辑校验与变更规划抽离至 `packages/serve/src/model-configuration-edit.ts`，接入 `packages/serve/src/routes/workspace-models.ts` 的主工作区与多工作区 PATCH 路由，并对既有 `{ key, contextWindowSize }` 调用保持 100% 向后兼容：

- **可编辑字段**（至少提交一项）：
  - `modelId?: string`：去首尾空白的非空上游模型标识（`1..256` 字符，拒绝 ASCII 控制字符）；不可清空为 `''`/`null`，对 `qwen-subscription` 服务端目录条目拒绝修改（HTTP `400` `invalid_model_id`）。
  - `name?: string | null`：去首尾空白的显示名称（`<= 256` 字符，拒绝 ASCII 控制字符）；`null` 或 `''` 清空自定义名称。
  - `baseUrl?: string | null`：复用 `workspace-auth.ts` 的 `http(s)` 与 `allowPrivateAuthBaseUrl` 策略，并严格拒绝 userinfo、query 与 fragment；统一剥离末尾斜杠；`null` 或 `''` 清空自定义端点。
  - `envKey?: string | null`：按 `/^[A-Za-z_][A-Za-z0-9_]*$/`（`<= 128` 字符）校验合法环境变量名；`null` 或 `''` 清空。
  - `wireApi?: 'chat-completions' | 'responses' | null`：仅允许 OpenAI 兼容协议条目（`openai` / `openai-responses`），其余协议返回 HTTP `400`（`invalid_wire_api`）。将 `purpose: 'voice'` 与 `wireApi: 'responses'` 组合时返回 HTTP `400`（`invalid_voice_model`）。
  - `purpose?: 'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice'`：精确映射至 `ProviderModelConfig` 的互斥标记（`fastOnly`、`visionOnly`、`imageOnly` + `supportsImageGeneration`、`videoOnly` + `videoProtocol`、`voiceOnly`，或 `'chat'` 清除全部专属标记）。从 `imageOnly` 切走时保留既有 `supportsImageGeneration` 能力标记，仅清除原 image-only 条目本就不具备该能力时的残值。未传 `purpose` 时保留既有 `realtimeOnly` 标记。
  - `videoProtocol?: 'dashscope-video' | 'openai-videos'`：可与已有或本次修改的 `video` 用途搭配提交；非法取值返回 HTTP `400`（`invalid_video_protocol`）；提交到非视频条目，或令 `video` 条目缺少合法视频协议、HTTPS 端点与凭证环境变量时，返回 HTTP `400`（`invalid_video_model`）。
  - `contextWindowSize?: number | null`：保持既有 `[1, 10_000_000]` 整数范围校验。
- **路由冲突与并发安全**：
  - 陈旧或存在歧义的 `key` 返回 HTTP `409`（`stale_or_ambiguous`）且不落盘。
  - 修改 `modelId`、`baseUrl` 或 `wireApi` 后若与其它条目的 `(authType, modelId, 注册表 baseUrl)` 路由冲突（声明地址或注册表默认值），返回 HTTP `409`（`duplicate_model_route`）。
  - 乐观并发在任何写入前及每个作用域提交前，都按计划快照重新比对该作用域的 `originalSettings`；发现并发改动返回 HTTP `409`。
- **原子迁移与非破坏性约束**：
  - 未修改字段完整保留原始 `${VAR}` 占位符及其它属性（`apiKey`、`customHeaders`、`samplingParams` 等）。
  - 共享的 `modelId` 校验拒绝无法作为裸选择器原样往返的值（`fast`、`inherit`、任何 `<AuthType>:` 限定串）、原型链名称（`__proto__`、`constructor`、`prototype`）以及 `modelFallbacks` 的分隔符 `,`；非 AuthType 前缀的冒号/斜杠（`gpt-4o:online`、`openrouter/qwen3-coder:free`）仍合法。客户端直接调用同一校验器，不再复制校验原语。
  - 当 `modelId`、`baseUrl` 或 `authType` 变化时，将匹配的 `model.preferences` 键（由 `getModelPreferenceKey` 计算）迁移至新键（若目标键已存在，或该作用域**自身** provider 列表中仍有同路由条目则不覆盖；按作用域自身判断而非跨作用域去重后的目录，避免工作区遮蔽误删用户偏好）。偏好键使用运行时真正解析出的端点（声明地址、环境变量/鉴权覆盖，最后才是注册表默认值——仅 `openai` 具备）；旧版本按连接探测默认值写入的键仍会被识别并迁移。
  - 修改选中模型时，在同一次 `setValues` 中更新 `model.name` 和 `model.baseUrl`。选中项会匹配 picker 可能为旧路由保存过的任意端点：声明地址、环境变量/鉴权覆盖，或注册表默认值。工作区只固定端点且继承用户模型名时，若该端点对应另一条同名路由，则在工作区保留旧 ID。只声明名称的工作区继续继承用户端点。工作区模型的编辑不会改动用户级选中项、辅助模型、回退列表或会话策略；同一路由的 `model.preferences` 键仍会跨作用域迁移。
  - 迁移辅助模型和 `modelFallbacks` 时，逐项匹配协议、ID 和注册表端点（声明地址，或注册表默认值——仅 `openai` 具备；环境变量/鉴权覆盖作用于当前选中项，但不是合法的辅助模型 pin）。对于未声明端点的模型，识别 daemon 保存的空后缀和 CLI 保存的默认 URL。Advisor 始终用空后缀表示未声明的端点。未固定端点的引用仅在没有其他路由匹配旧选择器时迁移（不同协议的同名兄弟不会阻断带协议限定的选择器）。切换协议时同步更新协议前缀，按原顺序去重回退项。作用域内的剩余路由判断使用有效合并协议映射解析 provider 协议，使引用归属与实际路由一致。
  - 按展开环境变量后的地址判断偏好归属，写回时保留原始占位符。已有的工作区辅助模型/选择器 pin 与 `batch.baseUrl` pin 绝不会被改写为新的用户声明端点；此类编辑返回 HTTP `409`（`workspace_endpoint_required`）。空后缀（原先未固定端点）的工作区选择器保持空后缀，不会采纳新端点（若存在新 ID 兄弟需要显式 pin，则返回 HTTP `409`）。遇到重名时，若启动解析器无法用声明的地址唯一定位选中模型，或必须将用户端点新增到共享工作区才能消除歧义，则在写入前返回 HTTP `409`。仅修改 `purpose` 而不修改 `modelId` 的请求保留既有行为，不重写辅助模型及选择器引用；需先完成路由变更，或在同一次请求中携带重命名。
  - `batch.model` 和 `batch.baseUrl` 一起迁移，必要时补充端点。若编辑会移除 Batch 依赖的 Chat Completions 端点，返回 HTTP `409`。Live Voice 仅跟随用户配置中的 `realtimeOnly` 路由，按 `provider:modelId` 识别自定义供应商。
  - 按相同协议/ID/端点规则迁移 `tools.webSearch.model`、`agents.builtin.exploreModel`、`agents.modelGrades` 的值、`omni.memory.recall.sideQuery.model` 及 prompt hook 的 `model`；关键字选择器（`fast`、`inherit`）与非 prompt hook 保持不变。会剥离端点 pin 的消费端（`tools.webSearch.model`、`agents.builtin.exploreModel`、`agents.modelGrades`）无法区分已占用新 ID 的同协议兄弟，因此此类迁移返回 HTTP `409`（`ambiguous_model_route`），而不是写入被忽略的 pin。仅当旧 ID 不再使用且新键不存在时，整体替换 `agents.maxParallelAgentsByModel` 和 `modelPricing` 中的相应键；这些映射与 `hooks` 均按整条记录替换，避免遗留旧条目。
  - `serve.newSessionModel` 与 `serve.subSessionModel` 在模型仍可作为会话聊天模型选用时，基于有效合并设置快照同步迁移匹配的通道哈希（`computeSessionModelPolicyChannel`，测试将其与各协议族及端点解析分支下真实 `policyOptions` 目录哈希钉死；订阅条目另行验证会归一化到固定订阅端点/envKey）；image/video/voice/vision/fast/realtime 专属路由不做迁移。
  - 就地编辑**绝不**清空 `modelFallbacks` 或任何辅助模型配置。
- **返回体与列表元数据**：
  - PATCH 返回 `{ updated: true, key: nextKey, requiresRestart: true, runtimeSync? }`，便于前端在 `modelId`、`baseUrl` 或 `wireApi` 变更后追踪刷新后的路由 `key`。
  - `listModelConfigurations` 同步补充 `wireApi`（仅 OpenAI 兼容条目）、`scope`（`'user' | 'workspace'`）及完整 `purpose`（`'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice' | 'realtime'`）。

### 2. 按需连接测试（`POST /workspace/models/test` 与 `POST /workspaces/:workspace/models/test`）

探测逻辑实现于 `packages/serve/src/model-connection-probe.ts`，分别挂载在主工作区与工作区限定路由上：

| 路由                                      | 归属级别         | 失败语义与隔离边界                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /workspace/models/test`             | legacy-primary   | 受 `mutate({ strict: true })` 保护；使用主运行时 `deps.env` 读取快照，并通过 `captureGenerationAssertion` 守卫代际。                                                                                                                                                                                                                      |
| `POST /workspaces/:workspace/models/test` | selected-runtime | 受 `mutate({ strict: true })` 保护；经 `resolveWorkspaceRuntimeFromParam` 与 `requireTrustedWorkspaceRuntime` 解析目标运行时；探测前后均校验 `runtime.generationGuard.assertOpen()`；仅从目标 `runtime.env.effectiveEnv` 解析凭证。对未知（`400`）、不受信任（`403`）或已关闭/排空中（`503`）工作区严格 fail-closed，绝不回退到主运行时。 |

**探测安全与协议约定**：

- **严格按需触发**：仅在用户主动点击「测试连接」时发起，绝不在打开设置页或弹窗挂载时自动探测。
- **缺凭证短路**：若配置了 `envKey` 但在目标运行时环境中未设置（或公网地址未解析到任何 API Key），立即返回 `{ ok: false, code: 'missing_credential', envKey, message }`，不发起任何网络请求。仅在 `allowPrivateAuthBaseUrl` 放行且目标为本地/私网地址且未设 `envKey` 时允许无密钥探测（适配 Ollama/vLLM 等本地服务）。
- **SSRF 与重定向防护**：拒绝非法协议、内嵌凭据、query 或 fragment（`invalid_base_url`）。当 `allowPrivateAuthBaseUrl` 为 `false` 时，在发请求前同时拦截字面私网/环回/元数据主机与 DNS 解析命中私网 IP 的主机（`blocked_host`）。请求强制使用 `redirect: 'manual'` 与 8 秒 `AbortSignal.timeout`。
- **无副作用协议探测**：
  - OpenAI / OpenAI Responses：`GET <baseUrl>/models`（若无路径则 `/v1/models`），携带 `Authorization: Bearer <key>`。
  - Anthropic：`GET <baseUrl>/v1/models`（若路径以 `/v1` 结尾则 `/models`），携带 `x-api-key` 与 `anthropic-version: 2023-06-01`。
  - Gemini：`GET <baseUrl>/v1beta/models`（若路径以 `/v1` 或 `/v1beta` 结尾则 `/models`），通过 `x-goog-api-key` 请求头鉴权（绝不放入 query string）。
  - OAuth / 订阅协议直接返回结构化 `{ ok: false, code: 'unsupported_protocol', message }`。
- **脱敏结构化返回**：区分 2xx（`ok` + `latencyMs`）、401/403（`auth_failed`）、404（`not_found`）、429（`rate_limited`）、3xx/5xx（`http_error`）、超时（`timeout`）及网络/TLS 错误（`network_error`）；`endpoint` 仅保留 `origin + pathname`，错误文案基于安全错误码映射，绝不回显 API Key、含凭据 URL 或上游原始错误体。

### 3. 供应商配置告警与 Web Shell UI 集成

- **SDK（`@qwen-code/sdk/daemon`）**：新增类型位于 `model-configuration-types.ts`，请求构造位于 `model-configuration-requests.ts`，在 `DaemonClient` 与 `WorkspaceDaemonClient` 上暴露 `updateModelConfiguration(key, patch, opts?)` 和 `testModelConnection(key, opts?)`，同时保留 `updateModelContextWindow` 兼容封装。
- **抽离 `ModelProviderEditDialog.tsx`**：保持 `ModelManagementSection.tsx` 精简，并将弹窗状态提升至列表层之上，使修改 `modelId`、`baseUrl` 或 `wireApi` 导致 `rowKey` 变化时弹窗仍平滑锚定在刷新后的 `result.key`（及更新后的 `modelId`）上不意外关闭。支持内联校验（对 `qwen-subscription` 禁用 `modelId` 编辑）、最小差异 PATCH（保护未编辑的 `${VAR}` 占位符）、重开草稿保留及按需「测试连接」（连接字段含 `modelId` 存在未保存改动时禁用并提示先保存）。
- 仅校验发生变更的模型 ID。外部刷新后，只有唯一且新出现的同协议族、同作用域配置与原 ID 或已定义端点匹配时，才将草稿迁移到新键。弹窗锚点（`configKey`、`modelId`、`baseUrl`、协议、作用域）随已解析行同步更新。目标消失或匹配不唯一后不再重新锚定，避免兄弟行轮换继承草稿，同时保留草稿并暂停保存和连接测试。
- **供应商告警横幅**：`buildSettingsModelManagementProps` 透传 `providersState.data?.errors` 为 `providerWarnings`，`ModelManagementSection` 在存在告警或错误时以可访问的去重 `Alert` 横幅（`role="alert"`）展示。
- **多语言覆盖**：所有新增界面文案已补齐全部 6 种语言（`en`、`ja`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

## 约束与非目标

- 不触碰姊妹切片独占文件（`SettingsMessage.tsx`、`settings-search.ts`、`ModelDialog.tsx`、`ModelFallbacksDialog.tsx`）。
- 不在设置页打开时自动健康探测（被动健康统计由独立工作承载）。
- 严格将 `App.tsx`、`DaemonClient.ts`、`types.ts` 与 `server.ts` 净增量控制在仓库 TS 文件体积棘轮上限内（`<= +30` 净增行，`App.tsx <= +15`）。
- 新旧样式仅使用 `rem` 缩放单位，零裸 `px` `font-size` 声明。

## 验收标准

- 用户可在主工作区及受信任次工作区中就地编辑 `modelId`、`name`、`baseUrl`、`envKey`、`wireApi`（仅 OpenAI 兼容）、`purpose`、`videoProtocol` 与 `contextWindowSize`，不清空 `modelFallbacks` 或辅助模型，并在模型 ID、端点、协议或凭证变更时原子迁移 `model.preferences`、当前选中 `model.name`/`model.baseUrl`、辅助模型指针、`modelFallbacks`、`batch` 与 Live Voice 绑定、`tools.webSearch.model`、`agents.builtin.exploreModel`、`agents.modelGrades`、`omni.memory.recall.sideQuery.model`、prompt hook 模型、`agents.maxParallelAgentsByModel`/`modelPricing` 与 `serve.newSessionModel`/`serve.subSessionModel`。
- 点击「测试连接」严格按需触发 `POST /workspace/models/test`（次工作区走 `/workspaces/:workspace/models/test`），缺凭证零网络短路，遵守 SSRF/私网策略，不泄露密钥，并展示延迟或明确错误信息。
- `providers.errors` 非空时在 `ModelManagementSection` 顶部展示可访问告警横幅。
- 多工作区隔离对未知、不受信任或已关闭运行时严格 fail-closed，绝不回退至主运行时。
