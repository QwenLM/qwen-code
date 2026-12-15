# Web Shell 上下文请求检查器（P2）

[English](context-inspector-requests.md) | [简体中文](context-inspector-requests.zh-CN.md)

## 问题

上下文使用情况面板已能展示窗口占用与各分类估算，但仍无法基于真实模型请求回答三个关键追问：

1. 某次实际发往模型的请求中，可安全展示的各部分是按什么顺序组织并送入 provider 适配器的？
2. 两次实际模型请求之间发生了什么变化——具体新增、移除或修改了哪些内容，它们位于请求中的什么位置？
3. 触发上下文压缩后，压缩前的最后一次实际请求与压缩后的第一次实际请求之间，究竟发生了哪些可验证的真实变化？

直接用会话历史转录去拼凑“请求视图”会产生误导：转录不包含真实发送顺序、保留压缩前历史，且与实时发给模型的 `GenerateContentParameters` 存在差异。与此同时，原始模型请求包含内部系统/开发者指令、隐藏推理、凭证、请求头以及任意工具原始负载，绝对不能默认记录，也不能用黑名单过滤后放行原文。

## 目标与非目标

### 目标

- 在 `packages/core` 中提供默认关闭、显式开启、限长限量内存、按会话严格隔离的实际请求检查器，仅对主会话实际模型请求做严格白名单投影。
- 通过独立的 `ContextRequestInspector` 组件（仅在 `ContextUsagePanel.tsx` 做极少量入口接线）提供：可安全展示部分的顺序视图、两次请求变化对比、新增/移除内容定位，以及有真实证据支撑的压缩前后对比。
- 守住最高安全底线：默认不采集、不写盘、不自动启用原始日志、预览不额外调用模型；关闭采集、清空、`/clear` 或关闭会话时立即清空内存；严格遵守会话与工作区归属隔离。
- 在无可靠实时来源或缺少前后请求证据时明确标示不可用或待补齐，绝不把历史转录包装成实际请求。

### 非目标

- 不改动 `ContextUsageMessage.tsx`、P0 的 Skills/工具/记忆通用预览，以及 P1 的组成/搜索逻辑。
- 不展示系统/开发者内部指令原文、隐藏推理（`thought` 内容或签名）、HTTP 请求头、secret/凭证，以及原始工具调用参数值与返回负载。
- 不抓取原始 HTTP 报文，不把子代理（subagent）、分叉会话（fork）或内部辅助调用（标题生成、压缩摘要生成等）混入主会话请求序列。
- 不新增后台轮询，不修改 Managed Agent 服务端接口（Managed 后端明确展示不可用）。

## 架构与安全模型

### 1. 采集点与真实 Provider 边界

`packages/core` 中所有 provider 实现（`OpenAIContentGenerator`、`OpenAIResponsesContentGenerator`、`AnthropicContentGenerator`、Qwen Subscription/OAuth、Google GenAI / Vertex AI `LlmContentGenerator`）都统一由 `LoggingContentGenerator`（`packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`）包装。

`SessionRequestInspector`（`packages/core/src/core/request-inspector.ts`）挂载在 `LoggingContentGenerator.generateContent` 与 `generateContentStream`：

- **真实采集边界**：记录请求进入具体 provider 适配器之前的标准 `GenerateContentParameters` 投影；响应结束后回填 provider 实际返回的 `usageMetadata`（`promptTokenCount`、`cachedContentTokenCount`、`candidatesTokenCount`、`thoughtsTokenCount`）与最终结果（`success` / `error` / `cancelled`）。
- **边界如实告知**：界面明确提示当前视图反映的是进入 provider 适配器前的有序请求结构，而非网络抓包的原始 HTTP 报文；各适配器在发送 wire 请求前仍会执行协议序列化（如附加认证头、工具 schema 转换、按图片上限淘汰旧图），且不会在此暴露任何请求头或凭证。
- **范围过滤**：排除内部 prompt（`isInternalPromptId`）、全部通过 `BaseLlmClient` / `runSideQuery` 发起的辅助调用（通过 `runWithRequestInspectorSuppressed` AsyncLocalStorage 隔离，覆盖冷路径与缓存共享压缩摘要生成、next-speaker、标题生成与建议提示，即使复用当前轮次 `promptId` 也不会混入）、子代理上下文（`subagentIdentityContext` / `subagentNameContext`）与被抑制/分叉记录（`isChatRecordingSuppressed`），保证时间线只反映当前主会话的真实对话请求。

### 2. 默认关闭、主动开启、限长限量内存与关闭清理

- 每个 ACP `Session` 在构造时绑定独立的 `SessionRequestInspector(config, sessionId)`，存储在以 `Config` 为键的 `WeakMap<object, SessionRequestInspector>` 中并强制校验 `sessionId`（绝不向派生子代理 Config 继承）。
- 默认 `enabled = false`。关闭状态下 `LoggingContentGenerator` 只做一次 O(1) 布尔判断，零投影、零分配。
- 必须由用户主动触发开启（`POST /session/:id/context-requests/capture`，`{ action: 'enable' }`）。
- 单会话内存硬上限：
  - `MAX_CAPTURED_REQUESTS = 12`（环形缓冲，超限驱逐最旧并标记 `truncated: true`）
  - `MAX_ENTRIES_PER_REQUEST = 80`（超限尾段聚合为省略计数）
  - `MAX_PREVIEW_CHARS = 240`（单条安全摘录上限字符数）
  - `MAX_TOOL_NAMES = 20`、`MAX_TOOL_ARG_KEYS = 8`
  - `MAX_SESSION_BYTES = 256 KiB`（序列化估算硬预算，超限时优先驱逐最旧请求并在必要时收紧摘录长度）
  - `MAX_COMPRESSION_EVENTS = 8`
- **关闭即清理**：
  - `action: 'disable'` 立即置 `enabled = false`、清空全部已捕获请求与压缩记录，并轮换会话级 HMAC 盐值。
  - `action: 'clear'` 立即清空已捕获数据，保留当前开关状态。
  - 会话 `/clear`（`rebindGoalRuntimeForNewSession`）与 `Session.dispose()` 调用 `inspector.dispose()` 彻底清空并永久关闭该实例。

### 3. 严格白名单投影（绝不通过黑名单放行原文）

投影器从零构造全新的安全对象，绝不保留或克隆原始请求引用：

| 请求来源                                                                                                       | 投影 `kind`                                | `visibility`                                          | 允许暴露的字段                                                                             | 绝不暴露的内容                                         |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `config.systemInstruction`                                                                                     | `system_instruction`                       | `omitted`（`internal_instruction`）                   | 顺序、估算 token、加盐指纹                                                                 | 指令正文                                               |
| `config.tools`                                                                                                 | `tool_declarations`                        | `metadata_only`                                       | 顺序、工具数量、清洗后工具名（≤20）、估算 token、加盐指纹                                  | 参数 schema、描述、MCP 配置                            |
| 启动上下文 / `<system-reminder>` / `<task-notification>` / `<qwen:session-start-context>` / 日期与记忆目录快照 | `system_context`                           | `omitted`（`internal_instruction`）                   | 顺序、估算 token、加盐指纹                                                                 | 内部提示或提醒正文                                     |
| 压缩后摘要前缀与桥接提示                                                                                       | `compaction_summary` / `compaction_bridge` | `metadata_only` / `omitted`（`internal_instruction`） | 顺序、估算 token、加盐指纹                                                                 | 内部恢复模板、压缩后嵌入的文件原文                     |
| `role === 'user'` 用户可见文本                                                                                 | `user_message`                             | `safe_excerpt`                                        | 顺序、剥离内部标签并脱敏后的摘录（≤240 字）、原字符数、截断/脱敏标记、估算 token、加盐指纹 | 嵌入的 `<system-reminder>` 块、凭证/secret、完整长文本 |
| `role === 'model'` 可见回复文本（`!part.thought`）                                                             | `assistant_message`                        | `safe_excerpt`                                        | 顺序、脱敏后摘录（≤240 字）、原字符数、截断/脱敏标记、估算 token、加盐指纹                 | 凭证/secret、完整长文本                                |
| `part.thought` 或 `thoughtSignature`                                                                           | `hidden_reasoning`                         | `omitted`（`hidden_reasoning`）                       | 顺序、估算 token、加盐指纹                                                                 | 推理文本、签名                                         |
| `part.functionCall`                                                                                            | `tool_call`                                | `metadata_only`（`raw_tool_payload`）                 | 顺序、清洗后工具名、顶层参数键名（≤8）、估算 token、加盐指纹                               | 所有参数值                                             |
| `part.functionResponse`                                                                                        | `tool_result`                              | `metadata_only`（`raw_tool_payload`）                 | 顺序、清洗后工具名、粗粒度状态（`ok` / `error` / `unknown`）、估算 token、加盐指纹         | 工具原始输出、错误详情、文件内容                       |
| `part.inlineData` / `part.fileData`                                                                            | `media_attachment`                         | `metadata_only`（`binary_media`）                     | 顺序、白名单 MIME 类型、估算 token、加盐指纹                                               | Base64 字节、原始文件 URI                              |
| 任意未识别 Part 结构                                                                                           | `other_omitted`                            | `omitted`（`unclassified_part`）                      | 顺序、估算 token、加盐指纹                                                                 | 所有原始字段（fail-closed）                            |

**纵深防御脱敏**应用于所有 `safe_excerpt` 文本：移除 C0/C1 控制字符与双向文本控制符；脱敏 PEM 私钥、Bearer/Basic/Authorization 令牌、JWT、API Key（`sk-...`、GitHub/GitLab/Slack 令牌、AWS `AKIA`/`ASIA`）、敏感键值与 JSON 赋值、URL 凭据（含空格容错解析）以及当前运行时已知 `apiKey` 原值。指纹使用每会话随机 256-bit 盐值的 HMAC-SHA256（截断 12 位 hex），使隐藏项能在对比视图中准确感知“是否变更”而不泄露明文或跨会话关联。

### 4. 有真实证据的压缩前后比较

当 `recordChatCompressionFanout`（`packages/core/src/core/chat-compression-record.ts`）或快速压缩（`packages/core/src/core/llm-chat.ts`）确认 `CompressionStatus.COMPRESSED` 时，Core 调用 `requestInspector(config)?.recordCompression(...)`（仅在采集已开启时记录）：

- 记录 `id`、`timestamp`、`triggerReason`（`token_limit` / `image_overflow` / `payload_overflow` / `manual`）、`originalTokenCount`、`newTokenCount`、估算标记以及 `beforeRequestSeq`（压缩发生前最近一次已捕获主请求，未捕获过则为 `null`）。
- 当压缩后的下一次实际主会话模型请求进入捕获器时，自动为待关联的压缩事件绑定 `afterRequestSeq = nextRequest.seq`。
- 读取时如实计算每条压缩记录的证据状态：
  - `ready`：`beforeRequestSeq` 与 `afterRequestSeq` 均仍在当前内存缓冲中，可直接对比两次真实请求。
  - `awaiting_after_request`：已记录压缩事件与压缩前请求，等待下一次实际模型请求发出。
  - `missing_before_request`：压缩前尚未捕获任何请求（缺少压缩前样本）。
  - `before_evicted`：压缩前请求已因环形缓冲/内存上限被驱逐。

### 5. 传输协议、路由归属与隔离

| 接口                                                                                                    | 归属作用域                                        | 行为约束                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /session/:id/context-requests`                                                                     | `live-session-owner`                              | 通过 `requireSessionRuntime(..., allowPersistedPrimaryFallback: false)` 与 `requireTrustedWorkspaceRuntime` 解析活跃会话归属：未知会话 404、未受信任工作区 403、多工作区归属歧义 500（`ambiguous_session_owner`）、不可用/排空中工作区 503，响应头固定 `Cache-Control: no-store`，绝不回退主工作区。 |
| `POST /session/:id/context-requests/capture`                                                            | `live-session-owner` + `mutate({ strict: true })` | 严格校验 `action`（仅 `'enable' \| 'disable' \| 'clear'`，其余 400），复用相同会话/工作区隔离、信任校验、`Cache-Control: no-store` 与 generation 守卫。                                                                                                                                              |
| ACP extMethod `qwen/status/session/context_requests` 与 `qwen/control/session/context_requests_capture` | 活跃 ACP `Session`                                | 刻意不加入 `HYDRATING_ACP_EXT_METHODS`，查看检查器不会唤醒已休眠会话。                                                                                                                                                                                                                               |
| ACP-HTTP `_qwen/session/context_requests` 与 `_qwen/session/context_requests_capture`                   | 连接归属会话（`requireOwned`）                    | 与 HTTP 路由保持行为一致。                                                                                                                                                                                                                                                                           |

### 6. Web Shell 界面与渐进披露

- `ContextUsagePanel.tsx` 直接读取现有 `sessionActions` 上的可选 `getContextRequests` / `setContextRequestsCapture` 方法，**零修改 `App.tsx`、`SessionAnalyticsTabPanel.tsx`、`useContextUsageControls.ts` 与 `ContextUsageMessage.tsx`**。
- `ContextRequestInspector` 挂在 `ContextUsagePanel` 底部，采用**默认收起**的渐进披露结构（收起态仅占单行，`pointer: coarse` 触屏热区 `≥ 44px`）。
- 仅在用户主动展开时按需拉取一次 `GET /session/:id/context-requests`（零轮询）。
- 捕获到请求后提供三种视图：
  1. **顺序视图**：选择任意已捕获请求，按真实顺序查看安全投影条目、安全/省略徽标、估算 token 与可展开的脱敏摘录。
  2. **变化对比**：对比任意两次已捕获请求（默认对比上一条 → 当前条），基于 `(kind, fingerprint)` 做 LCS 序列匹配，支持筛选胶囊（全部 / 仅变更 / 新增 / 移除）以及“上一处 / 下一处变更”定位高亮与滚动。
  3. **压缩对比**：列出有真实证据的压缩事件；`ready` 状态支持一键跳至精确的 `压缩前 → 压缩后` 实际请求对比，同时展示压缩自报数据与两次请求实测 prompt token 差值；证据未齐时明确说明缺失一侧。
- 全部文案使用独立前缀 `contextRequests.*`，集中在 `context-request-messages.ts` 覆盖五种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并通过 `vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 注册空桩，使导出 HTML 渲染器体积增量为 **0 字节**。

## 验证与验收标准

1. **默认关闭与主动开启**：新建活跃会话默认 `enabled: false`、`requests: []`；未开启时发送对话不采集；开启后仅采集后续实际请求，绝不回填历史转录。
2. **严格安全白名单**：系统指令、`<system-reminder>`、隐藏推理 `thought`、HTTP 请求头、API Key/令牌/URL 凭据以及 `functionCall.args` / `functionResponse.response` 原始负载均不得出现在响应 JSON 或页面 DOM 中。
3. **关闭清理与隔离**：关闭采集、清空、`/clear` 或关闭会话立即清空内存；跨会话、跨工作区访问严格隔离。
4. **变化对比与定位**：连续两次请求准确给出新增/移除/未变计数、实测 prompt token 变化、按类型筛选与上一处/下一处定位。
5. **压缩前后真实证据**：开启采集后触发压缩，压缩后尚未发新请求时显示 `awaiting_after_request`，发新请求后变为 `ready` 并展示真实前后请求对比（旧条目移除 + `compaction_summary` 新增）。
6. **不可用诚实提示**：Managed 后端或无实时连接时明确提示不可用，不以历史转录替代。
7. **三端与工程门禁**：在真实隔离 daemon + 本地桩服务下完成 Desktop（1440×960）、iPad（820×1180）、iPhone（390×844 WebKit）三端实测并保留脱敏前后截图与脚本；包内单测、build、bundle、typecheck、lint、TS 棘轮与导出体积门全绿。

## 已知限制

- 采集仅从用户主动开启后生效，无法追溯开启前已发送的历史模型请求。
- 采集位于进入 provider 适配器前的标准请求层（`LoggingContentGenerator`），不包含各 provider 最终发送的原始 HTTP 报文与协议头细节。
- Managed Agent 会话暂不提供此实时请求检查能力，界面会明确提示不可用。
- 内存受每会话硬上限约束（12 次请求 / 80 条目 / 256 KiB），长会话会自动驱逐最旧快照并标注已截断。
