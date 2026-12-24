# Inbox Agent Copilot：多协议模型传输与默认 Fast-Model 解析（切片 C1）

[English](inbox-agent-copilot-protocols.md) | [简体中文](inbox-agent-copilot-protocols.zh-CN.md)

**状态：** 已在切片 C1（`packages/cli/src/serve/inbox/conversation-model.ts`）实现。HTTP 路由接线、SDK 类型与 Web Shell 集成由后续切片负责。

## 问题陈述与现状

位于 `packages/cli/src/serve/inbox/conversation-model.ts` 的独立 Inbox Agent 模型层（最初在 [Inbox Agent S2](inbox-agent-s2.zh-CN.md) 中引入）目前仅枚举 `AuthType.USE_OPENAI` 模型，并仅支持 OpenAI `/chat/completions` 线协议；同时也缺少从已配置 `fastModel` 偏好推导默认模型的辅助函数。

因此，当 daemon 的主模型或快速模型使用 Anthropic Messages（`AuthType.USE_ANTHROPIC`）或 Gemini（`AuthType.USE_GEMINI`）时，Inbox Agent 的可用模型列表为空或不完整，也无法在受限收件箱会话引擎中调用这些模型。

## 目标与范围边界

### 目标

- 向后兼容地为 `InboxModelConfig` 增加可选字段 `fastModel?: string`。
- 扩展 `inboxRoutes(config)`，跨 `AuthType.USE_OPENAI`、`AuthType.USE_ANTHROPIC` 与 `AuthType.USE_GEMINI` 发现已注册文本聊天模型，返回携带 `protocol: InboxModelProtocol` 的强类型 `InboxModelRoute` 列表。
- 在 `complete(route, messages, signal)` 中支持 OpenAI、Anthropic 与 Gemini 三种线协议，同时对未提供 `protocol` 的旧调用方路由对象默认按 `'openai'` 处理。
- 导出 `resolveDefaultInboxModelId(routes, fastModel)`，以确定性优先级将配置的 `fastModel` 解析为已发现的 `InboxModelRoute['id']`。
- 在全部三种协议上完整保留现有的每一条安全与隔离门禁。

### 非目标（切片 C1 范围之外）

- 修改 `conversation.ts`、`triage.ts`、`events.ts`、`routes/inbox-agent.ts`、`server.ts`、`@qwen-code/sdk` 或 `packages/web-shell`。
- 支持 `AuthType.QWEN_OAUTH`、`AuthType.QWEN_SUBSCRIPTION`、`AuthType.USE_VERTEX_AI` 或 `AuthType.USE_OPENAI_RESPONSES`（`wireApi: 'responses'`）。
- 引入工具调用、系统提示词、SSE 流式响应、提供方扩展参数或后台自动推理。

## 方案设计

### 1. 公共类型与配置

`packages/cli/src/serve/inbox/conversation-model.ts` 导出：

- `InboxModelProtocol = 'openai' | 'anthropic' | 'gemini'`
- `InboxModelConfig`：`{ modelProviders?: ModelProvidersConfig; providerProtocol?: ProviderProtocolConfig; env: NodeJS.ProcessEnv; fastModel?: string }`
- `InboxModelRoute`：`{ id: string; label: string; model: string; protocol: InboxModelProtocol; endpoint: string; apiKey: string }`

### 2. 多协议模型发现与端点构造

`inboxRoutes(config)` 构造 `new ModelRegistry(modelProviders, providerProtocol)`，依次收集 `AuthType.USE_OPENAI`、`AuthType.USE_ANTHROPIC` 和 `AuthType.USE_GEMINI` 的模型，并将合并后的列表交给 `buildAcpModelOptions(models)`。

- **ACP ID 兼容性：** `buildAcpModelOptions` 将唯一路由格式化为 `${modelId}(${authType})`（例如 `demo(openai)`、`claude-haiku(anthropic)`、`gemini-flash(gemini)`），当同一 `(modelId, authType)` 存在多条路由时分配互不相同的 `qwen-route:v1:<hash>` 不透明 ID；跨 authType 同名的模型天然区分。
- **安全门禁（三种协议完全一致）：**
  - 跳过非文本对话模态模型（上游 `buildAcpModelOptions` 过滤的 `voiceOnly`/`imageOnly`、`model.visionOnly`，以及与 `isGenerationModelId` 对齐的非对话生成/音频/服务类模型 ID：`dall-e`、`gpt-image`、`imagen`、`flux`、`sdxl`、`stable-diffusion`、`midjourney`、`cogview`、`cogvideo`、`seedream`、`seedance`、`kolors`、`sora`、`veo`、`kling`、`hailuo`、`pika`、`runway`、`image`、`video`、`audio`、`voice`、`realtime`、`tts`、`asr`、`ocr`、`speech`、`transcribe`、`embedding`、`embeddings`、`rerank`、`reranker`、`moderation`、`whisper`、`sambert`、`gummy`、`t2v`/`i2v`/`t2i`/`i2i` 独立分隔段，以及 `sensevoice`/`cosyvoice`/`paraformer` 前缀与 `realtime` 后缀——因收件箱分诊仅交换纯文本 JSON，此规则有意 fail-closed 排除 `gpt-4o-audio-preview` 等带 `audio`/`image`/`video` 词元的多模态变体）、缺失 `registryBaseUrl`（不使用隐式默认 `baseUrl` 回退）、缺失 `envKey`、`!Object.hasOwn(env, envKey)`、无法解析的 `baseUrl` 以及去空白后为空的 `apiKey`。
  - 仅传入 `{ [envKey]: env[envKey] }` 调用 `resolveModelConfig` 解析 `apiKey`，避免在模型未声明对应 `envKey` 时静默回退到环境中的 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`。
  - 拒绝任何包含 `username`、`password`、`search` 或 `hash` 的 URL。
  - 仅允许 `url.protocol === 'https:'` 或（`url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)`）；拒绝外部明文 `http://` 与 `http://localhost`。
- **协议专属端点构造**（先剥除 `url.pathname` 末尾 `/` 避免重复前缀）：
  - `'openai'`：`${base}/chat/completions`
  - `'anthropic'`：若 `base.endsWith('/v1')` 则为 `${base}/messages`，否则为 `${base}/v1/messages`
  - `'gemini'`：若 `base.endsWith('/v1beta')` 则为 `${base}/models/${encodeURIComponent(id)}:generateContent`，否则为 `${base}/v1beta/models/${encodeURIComponent(id)}:generateContent`

### 3. 多协议 `complete(route, messages, signal)`

三种协议共享的传输不变量：

- 构造和发送请求前检查 `signal.throwIfAborted()`，原样透传 `AbortSignal` 取消异常。
- 固定使用 `method: 'POST'` 与 `redirect: 'error'`。
- 对原始响应体实施 `256 * 1024` 字节（`256 KiB`）上限（`Oversized inbox response`）。
- 对最终文本回复执行导出的 `text` Zod 校验器（`.trim()` 后非空且 `Buffer.byteLength(value) <= 32 * 1024`）。
- 对传入的规划提示词执行导出的 `promptText` Zod 校验器（`.trim()` 后非空且 `Buffer.byteLength(value) <= 96 * 1024`）；32 KiB 的 `text` 上限仍适用于回复与持久化的助手轮次。
- 当旧调用方传入不含 `protocol` 的路由对象时，默认按 `'openai'` 处理。
- 仅抛出通用错误消息（`Invalid inbox messages`、`Inbox model failed`、`Oversized inbox response`、`Invalid inbox response`），绝不回显提供方响应体、重定向目标、Zod 详情或 API 密钥。

各协议线契约：

- **`'openai'`**：
  - 发送前校验输入：非空 `messages` 数组，每项严格为 `{ role: 'user' | 'assistant', content: string }`（拒绝空数组及 `system` / `tool` / 未知角色，剥离额外字段）。
  - 请求头：`Content-Type: application/json`、`Authorization: Bearer ${route.apiKey}`。
  - 请求体：`{ model: route.model, messages, max_tokens: 4096 }`。
  - 响应校验：单元素 `choices` 元组；可选 `finish_reason: 'stop'`；`message.role === 'assistant'`；`message.content` 通过 `text` 校验；`tool_calls` 与 `function_call` 必须为 `null` 或 `undefined`。
- **`'anthropic'`**：
  - 发送前校验输入：非空 `messages` 数组，每项严格为 `{ role: 'user' | 'assistant', content: string }`（拒绝空数组及 `system` / `tool` / 未知角色，剥离额外字段）。
  - 请求头：`Content-Type: application/json`、`anthropic-version: 2023-06-01`，认证方式和客户端标识与主对话一致。原生 Anthropic 域名（`api.anthropic.com` 或 `*.anthropic.com`）使用 `x-api-key: ${route.apiKey}` 和 `QwenCode` `User-Agent`。其他域名使用 `Authorization: Bearer ${route.apiKey}`、`x-app: cli` 和 `claude-cli/<version> (external, cli)` `User-Agent`。
  - 请求体：`{ model: route.model, max_tokens: 4096, messages }`。
  - 响应校验：`type: 'message'`（代理省略时可选，若存在但非 `'message'` 则拒绝），`role: 'assistant'`，`stop_reason` 可为空/省略字符串且不得为 `'tool_use'`，非空 `content` 数组中每个块都必须满足 `type: 'text'` 且 `text: string`（拒绝 `tool_use`、`thinking` 或任何非文本块），拼接文本须满足 `text` 校验。
- **`'gemini'`**：
  - 发送前校验输入：非空 `messages` 数组，每项严格为 `{ role: 'user' | 'assistant', content: string }`（拒绝空数组及非 user/assistant 角色，避免静默折算为 `user`）。
  - 请求头：`Content-Type: application/json`、`x-goog-api-key: ${route.apiKey}`。
  - 请求体：`{ contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: 4096 } }`。
  - 响应校验：单元素 `candidates` 元组；`content.role` 可选为 `'model'`；非空 `content.parts` 数组使用 `z.looseObject({ text: z.string() })` 解析，确保每个 part 都具有 `text: string` 且不包含自身键 `functionCall` 或 `functionResponse`（即便同时带 `text` 或值为 `null` 也会拒绝）；拼接文本须满足 `text` 校验。

### 4. 默认模型解析（`resolveDefaultInboxModelId`）

`resolveDefaultInboxModelId(routes, fastModel)` 先对 `fastModel` 执行 `.trim()`，为空或未提供时返回 `undefined`；否则按严格确定性顺序匹配：

1. **精确路由 ID：** `route.id === target`（覆盖标准 `model(protocol)` ID 以及 `qwen-route:v1:...` 不透明 ID）。
2. **协议前缀选择器（`<protocol>:<model>`）：** 当首个 `:` 之前的子串属于 `'openai' | 'anthropic' | 'gemini'` 时，仅在 `route.protocol === protocol && route.model === model` 唯一命中时返回对应 `route.id`（支持模型名本身含冒号，如 `openai:qwen3:32b`）；若模型段为空、未命中或存在多条歧义，返回 `undefined`。
3. **唯一裸模型名：** 仅当跨所有协议恰好存在一条路由满足 `route.model === target` 时返回其 `route.id`（兼容前缀非协议名的裸冒号模型名，如 `qwen3:32b`）；未命中或存在歧义时返回 `undefined`。

## 设计决策与理由

- **沿用原生 `fetch` + 严格 Zod 校验而非引入重型 SDK 客户端：** 维持 S2 的最小可信面（`redirect: 'error'`、严格字节上限、零工具/hooks/中间件继承、零环境默认密钥回退）。
- **Gemini `Part` 校验采用 `z.looseObject`：** 普通 `z.object` 会在 `.refine(...)` 前剥除未知键，导致 `{ text: "ok", functionCall: { ... } }` 绕过校验；使用 `z.looseObject` 可确保 `Object.hasOwn(part, 'functionCall')` 与 `Object.hasOwn(part, 'functionResponse')` 检查原始线对象。
- **在 `complete()` 内部统一脱敏 JSON 解析与 Zod 校验错误：** 原先仅依赖 `conversation.ts` 外层 `catch` 兜底，直接调用 `complete()` 时 `SyntaxError` / `ZodError` 可能回显响应体片段；统一转为 `Invalid inbox response` 后，独立调用方同样安全。
- **对存在歧义的 `fastModel` 坚持 fail-closed：** 当多个端点暴露同名模型时猜测第一条路由可能把收件箱上下文发往错误的提供方或计费账户；返回 `undefined` 让调用方或 UI 明确选择。

## 约束与风险

- **`fastOnly` 模型：** `buildAcpModelOptions` 会按既有规则过滤 `fastOnly: true` 项，以保证 ACP 模型选项 ID 与 `qwen serve` 其他入口一致；若 `fastModel` 仅指向标记为 `fastOnly: true` 的条目，它不会出现在 `inboxRoutes` 中，`resolveDefaultInboxModelId` 返回 `undefined`。
- **`settings.json` 中的 `\0<baseUrl>` 锚定选择器：** Web Shell 设置选择器通过 `resolveAcpFastModelSelector` 持久化 `fastModel` 时，格式为 `${authType}:${id}\0${registryBaseUrl}`（例如 `openai:deepseek-v4.1-flash-1214\0https://api.example.com/v1`）。`resolveDefaultInboxModelId` 刻意不剥离 `\0<baseUrl>`，以免已移除锚定端点的选择器被静默改道到另一条路由；后续 HTTP 路由接线在传入 `loadLiveSettings().fastModel` 时应按需显式处理锚定端点匹配或归一化。
- **提供方响应变体：** 严格纯文本校验会按设计拒绝 Anthropic 的 `thinking` 块或 Gemini 的非文本 part；若 Anthropic 渠道强制返回扩展思考块，需在上游关闭或过滤思考块后再用于该纯文本入口。

## 验证计划与验收标准

- 运行 `cd packages/cli && npx vitest run src/serve/inbox/conversation-model.test.ts src/serve/inbox/conversation.test.ts src/serve/routes/inbox-agent.test.ts`。
- 确认 `conversation.test.ts` 与 `routes/inbox-agent.test.ts` 中所有既有断言不作改动即可全部通过。
- 在 `conversation-model.test.ts` 中使用真实本地回环 HTTP 服务器验证：
  - 三协议发现、ACP ID 格式与重名消歧、端点前缀归一化以及所有 URL/env/visionOnly/authType 安全门禁。
  - `resolveDefaultInboxModelId` 的全部三个优先级及各类歧义/边界输入。
  - OpenAI、Anthropic 与 Gemini 的精确请求头/请求体与严格对抗响应拒绝（工具调用、非文本块、多候选、重定向、超大响应、无密钥泄露错误消息、取消传播）。
- 对修改与新增文件执行 Prettier 格式检查与 TypeScript 类型检查。

## 集成说明与后续工作

- `packages/cli/src/serve/server.ts` 当前向 `registerInboxAgentRoutes` 传入 `{ modelProviders, providerProtocol, env }`；后续接线可从 `loadLiveSettings()` 补充传入 `fastModel` 至 `InboxModelConfig`。
- `packages/cli/src/serve/routes/inbox-agent.ts` 可在 `GET /daemon/inbox/agent` 中暴露 `defaultModelId: resolveDefaultInboxModelId(routes, config.fastModel)`，并按 SDK/UI 契约需要决定是否暴露 `protocol` 元数据。
- 由于 `conversation.ts` 已将 `[key, id, route.model, route.endpoint, route.apiKey]` 纳入绑定摘要并将 `route` 原样传给 `complete(route, messages, combined)`，`createInboxConversation` 无需修改即可自动兼容 Anthropic 与 Gemini 路由。
