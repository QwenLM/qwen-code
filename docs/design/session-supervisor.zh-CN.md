# Session Supervisor：后端、协议与 SDK 设计

[English](session-supervisor.md) | [简体中文](session-supervisor.zh-CN.md)

## 问题与范围

事件流和状态筛选无法发现那些没有触发显式事件、却已经提前停工或等待用户拍板的空闲会话。Inbox 历史属于另一段运营方对话，不能与工作区会话分诊混用。

本设计覆盖按需手动触发的 Session Supervisor 后端、HTTP 协议与 TypeScript SDK 能力：

- 有界只读任务快照与只读摘录（`packages/cli/src/serve/supervisor/snapshot.ts`、`excerpt.ts`）
- 无工具语义分诊（`packages/cli/src/serve/supervisor/triage.ts`）
- 运行时与模型路由作用域绑定（`packages/cli/src/serve/supervisor/scope.ts`）
- OpenAI 兼容与 Anthropic 协议模型传输层（`packages/cli/src/serve/inbox/conversation-model.ts`）
- 选定运行时 HTTP 路由、有界分诊轮次、局部失败重试与确认式跟进准入（`packages/cli/src/serve/routes/session-supervisor.ts`、`packages/cli/src/serve/supervisor/admit-follow-up.ts`、`packages/cli/src/serve/server.ts`）
- TypeScript daemon SDK 契约与客户端方法（`packages/sdk-typescript/src/daemon/session-supervisor.ts`、`DaemonClient.ts`、`index.ts`）
- 协议文档（`docs/developers/qwen-serve-protocol.md`）

不在本设计范围内：后台轮询、定时推理、自动追派、持久化缓存、Web Shell 界面展示（另文设计），以及外部真实模型在真实用户会话上的准确率评测。

## 任务快照与只读摘录

### 采集与倒序扫描

- 保留导出的 `createSupervisorSnapshotCollector` 作为由 `snapshot.test.ts` 覆盖的分页目录收集接缝；V1 请求路径通过 `readSelectedSnapshot` 读取显式选定的 ID。每个收集器调用方授权单个活跃可信 runtime 并管理其生命周期。不加载或刷新会话，不替换其他 runtime，拒绝不可信或已关闭的代次。
- 目录分页复用未归档合并目录（每页最多 100 条，关闭提示及活跃时间回写）。由于目录补全会跟随侧文件软链，每页前检查最多 50,000 个目录项，遇到超限或非普通 JSON/JSONL 文件即拒绝采集。此设计假设 runtime 目录可信，不防并发替换文件系统对象。
- V1 显式选取绕过目录分页：读取前校验 1–24 个互异规范 ID 与可信代次，在该 runtime 核验在线归属与未归档转录的引用元数据，排除隐藏及退役会话，仅读取已选会话的侧文件与有界对话尾部。归属缺失或不唯一则整批拒绝。
- 按 64 KiB 分块倒读 JSONL 转录至最近一条普通用户边界或清空/回退记录（取代固定 64 KiB 尾读），投影前核验会话与工作区/worktree 身份、JSONL 分帧和 UTF-8。每次查找上限 16 MiB，单条记录上限 4 MiB，绝不跨越无法解析的记录猜测。短历史仍校验全文。
- 优先采用目录目标，否则取最近一条普通用户请求。最多投影 10 条 PR，不带 URL 或自由文本。证据缺失、损坏或未完成时标记 `incomplete`；空闲不代表完成。人工输入优先于活跃请求、错误、后台或调度等待以及空闲。工具结果、隐藏上下文与模型思考均不作为证据。

### 脱敏、摘录与 `analysisOnly`

- `snapshot.ts` 先对可见对话脱敏再采样。脱敏依赖启发式规则，所有摘录仍是不可信数据。
- 当末轮对话任一字段序列化超过 1,024 字节的授权限制时，仅恢复只读分析资格而不扩大执行权限：JSON UTF-8（含引号与转义）目标限 2,048 字节、答复限 4,096 字节。保留首尾，并尽可能保留有界的中段阻塞、失败或待确认片段，不连续处显式以 `[omitted]` 分隔。
- 长历史与可见投影保留 `analysisOnly: true`，超过 1,024 字节授权限制即使采样后装得下也设此标记。缺失、损坏或未完成对话对仍判 `incomplete`。签发凭证与发送准入两处均拒绝 `analysisOnly` 证据。
- `scope.ts` 每个 runtime 最多保留 100 条脱敏缓存。每次安全重开，比对文件身份、大小与纳秒变更时间，`version` 绑定此修订及当前状态。追加时优先扫描新记录，依赖旧证据前重新校验。每次复核来源授权、实时状态与 PR 信号；对未变化的失败扫描按身份与修订摘要做负缓存，撤权即丢弃缓存。

## 语义分诊与校验

### 本地判定下限与模型调用

- 每个 daemon 创建一个 `createSupervisorTriage()`，仅在用户主动请求时传入 `trustedWorkspaceId`、`sessions`、`config`、`modelServiceId` 与 `signal`。
- 本地复制 `workspaceId`、`sessionId` 与 `version` 并保持输入顺序。人工输入始终映射为 `decision`；忙碌、等待与错误在本地分别映射为 `running`、`waiting` 与 `followup`。混合工作区禁止推理。
- 对具备已核实目标和答复的 idle 会话（含 `excerpted: true` 只读摘录）执行语义判断，不要求存在 PR 信号。仅将选定字段作为不可信 JSON 交给 `conversation-model.ts` 的 supervisor 补全路径，不携带 Inbox 对话历史，也不携带 `tools`。
- `excerpt.ts` 与 `triage.ts` 将角色冒号注入检测收紧为仅匹配行首（`^[\t >]*(?:system|assistant|developer)\s*:`，允许前导制表符、空格或 markdown 引用 `>`），并在 `triage.ts` 中对原始多行字段（`goal`、`lastReply`、`prSignals`）与 `snapshot.ts` 中对原始脱敏文本调用 `suspect`。由此消除对行内技术文本（如 `` `system:` ``、`filesystem:` 或 JSON 片段）的误杀，同时以线性复杂度继续拦截多行角色伪造。
- 仅针对 `followup` 条目请求可选的 `followUpIntent`（`clarify_blocker` | `check_delivery`）。

### 分批、单批独立超时与并发控制

- 将 `batchSize` 设为 `6`，使单次路由上限 24 条会话均匀拆分为 4 批（`6/6/6/6`），在并发 `active < 2` 下恰好两轮完成（`batchSize * 4 === 24`）。
- 每批使用独立的 `AbortController` 定时器，默认 `25_000` ms（支持经 `createSupervisorTriage({ batchTimeoutMs })` 注入便于单测），并通过 `AbortSignal.any([signal, batchTimeout.signal])` 与外层请求 `signal` 组合。每批落定后立即清理定时器并解绑中止监听。
- 单批超时仅将该批标为 `timeout`，绝不连坐并行中的健康批次，也不触发全局限流标志。
- 外层 `signal` 中止（客户端断连）时立即取消在飞批次，且不再启动排队中的后续批次。工作区失去信任或 runtime 代际关闭时，同样不再启动排队中的后续批次：每批启动前都重新检查这两项。`active` 在调用真正落定前不释放，防止忽略 abort 的悬挂请求突破并发 2。
- 遇到 HTTP 429（`rateLimited`）后停止调度剩余子批，保留已完成结果。不自动重试，也不自动切换渠道。

### 按条校验、诊断码与缓存

- 顶层 JSON 解析失败（`malformed_json`）或顶层非数组／超出长度上限（> `batchSize * 4` = 24，`invalid_schema`）时，整批判为 `invalid`。
- 顶层为合法数组时，对本批每个会话独立校验：
  - 返回数组中重复出现的字符串 `sessionId` 一律判为 `duplicate_id`，且不连坐同批其余合法条目。
  - 未出现在返回中的条目判为 `missing_item`。
  - 结构不合法（非法 category、缺失／空白／超长 `reason`、多余字段如 `action`/`prompt`/`excerpted`）判为 `invalid_schema`。
  - `workspaceId` 或 `version` 与输入不匹配判为 `mismatched_reference`。
  - `followUpIntent` 出现在非 `followup` 类别或不在允许枚举内判为 `invalid_intent`。
  - `reason` 必须是 `lastReply`（按 `[omitted]` 切分，禁止跨省略符）或 `prSignals` 的原样连续子串，否则判为 `ungrounded_reason`。
- 提供可选的脱敏回调 `onInvalid?: (event: { workspaceId: string; sessionId: string; reason: SupervisorInvalidReason }) => void`，仅传递 7 选 1 受控枚举原因（`malformed_json`、`invalid_schema`、`duplicate_id`、`missing_item`、`mismatched_reference`、`invalid_intent`、`ungrounded_reason`）。绝不向 HTTP 响应、SDK 类型或日志泄露模型原文与提供方错误详情。守护进程中，作用域构造将 `onInvalid` 接入 `daemonLog`，仅记录上述受控枚举字段；路由 catch 分支在返回 502/503 前只记录错误名。
- 对 `excerpted: true` 证据仅在摘录明确说明已交付且无遗留工作时允许保留 `completed`。仅在 `unknown` 类别附加可选 `diagnostic`：`insufficient` 与 `uncertain` 为终态；`rateLimited`、`timeout`、`unavailable` 与 `invalid` 为可重试。
- 内存按工作区、会话、版本、证据（含 `excerpted`）及含凭证指纹的实际模型路由缓存最多 256 个终态结论（含已校验的 `uncertain` 与 `followUpIntent`）。绝不缓存传输或校验失败，也不持久化提示词或凭证。

## 模型路由与 Anthropic 协议支持

- `scope.ts` 将选定会话绑定到单个可信普通 runtime 和一条显式 Inbox 模型路由，使用可信工作区提供方配置与选定 runtime 环境（与工作区选模器一致，不替换为同名运营方渠道）。拒绝 SSH、独立会话与托管临时工作区。对含凭证的实际模型路由取哈希作为内部修订号。
- `packages/cli/src/serve/inbox/conversation-model.ts` 中的 `inboxRoutes` 通过 `buildAcpModelOptions` 发现已注册的 OpenAI、Anthropic 与 Gemini 路由，保持与 `workspace-providers-status.ts` 完全一致的 `modelId` 与 `registryRouteKey` 映射。
- 两种协议复用同一套 URL 与凭据守卫：拒绝 `visionOnly`、缺失显式 `registryBaseUrl` 或 `envKey`、URL 含凭据／查询串／片段、重定向（`redirect: 'error'`），且仅允许 `https:` 或回环 `127.0.0.1` / `[::1]`。
- 复用共享 `buildEndpoint` 归一化：Anthropic 路径已以 `/v1` 结尾时追加 `/messages`，否则追加 `/v1/messages`。
- Anthropic 请求头与 `packages/core/src/core/anthropicContentGenerator/` 对齐：
  - 始终发送 `Content-Type: application/json` 与 `anthropic-version: 2023-06-01`。
  - 原生 Anthropic 域名（`api.anthropic.com` 或 `*.anthropic.com`）：发送 `x-api-key: <apiKey>` 与真实 `QwenCode` `User-Agent`，不发送 `Authorization` 与 `x-app`。
  - 非原生代理（如 IdeaLab、本地回环）：发送 `Authorization: Bearer <apiKey>`、`x-app: cli` 与 `claude-cli/<version> (external, cli)` `User-Agent`，不发送 `x-api-key`。
- 请求体将 `system` 消息提升到 Anthropic 顶层 `system` 字符串（Gemini 使用 `systemInstruction`），`messages`/`contents` 仅含 `user`/`assistant` 轮次，各协议路由统一使用 8192 输出上限（`max_tokens: 8192`，Gemini 为 `maxOutputTokens: 8192`，防止默认开启 thinking 的推理模型触发输出截断），且绝不携带 `tools`。
- 响应校验维持 256 KiB 流式字节上限，要求 `role: 'assistant'` 且 `stop_reason: 'end_turn'`（`max_tokens` 截断仍判 `invalid`）。放行 `type: 'thinking'` 与 `type: 'redacted_thinking'` 块并彻底忽略其内容，仅拼接 `type: 'text'` 块，且要求至少存在一个 `type: 'text'` 块、拼接结果非空且 ≤ 32 KiB；任何其他块类型（`tool_use`、`server_tool_use`、`mcp_tool_use` 或未知类型，即使与 `thinking` 和 `text` 混在一起）一律整条判废。Supervisor 的 Gemini 响应还会拒绝显式非 `STOP` 的 `finishReason`（接受省略或 `STOP`），Inbox 补全保持原有行为。
- 对传输与 HTTP 失败分类处理，不暴露响应原文。

## HTTP 路由、有界轮次与跟进准入

- `packages/cli/src/serve/server.ts` 注册 `packages/cli/src/serve/routes/session-supervisor.ts` 中的两条选定运行时路由：均要求严格变更鉴权（`strictGate`）与主监听器的主 daemon 凭证（或开放主模式），返回 `Cache-Control: no-store`，绝不回退到主运行时。另见 [qwen-serve-protocol.md](../developers/qwen-serve-protocol.md)。
- `POST /workspaces/:workspaceId/session-supervisor/triage`：
  - 仅接受 `{ modelServiceId, registryRouteKey, sessionIds, roundId? }`（1–24 个互异 `sessionIds`），绝不接受客户端证据；推理前拒绝端点已变化的路由。
  - 路由总超时为 `75_000` ms（覆盖两轮并发 25 秒批次及前后作用域复核，显著低于 SDK 的 `120_000` ms 超时），限制并发工作并在客户端断连时取消。
  - 交付前重算快照并复核授权、运行时、模型修订与证据。可选字段 `excerpted: true` 由复核后的快照派生，绝不采信模型输出。过期或不匹配时整批返回 409，避免混用版本。
  - 有界轮次：每个运行时最多保留一轮，有效期固定为 15 分钟且不续签，绑定模型、路由与修订。省略 `roundId` 保留旧版单次请求契约；多批首请求传 `roundId: 'new'` 获取服务端不透明 UUID，后续批次原样回传且不静默降级。每轮最多追踪 100 个互异 ID（含已消费凭证）。失败批不写入，仅可重试 ID（`rateLimited`、`timeout`、`unavailable`、`invalid`）可在授权和版本校验通过后重开。已签发或已消费的 ID 永不重开，新轮次会作废旧候选。
- 跟进凭证签发与 `POST /workspaces/:workspaceId/session-supervisor/follow-up`（`admit-follow-up.ts`）：
  - 仅证据完整、非 `analysisOnly`、空闲、唯一在线归属且确认无活跃看守的 `followup` 项获得 `canFollowUp: true` 与绑定本轮分析的一次性不透明 `version`。证据摘要与模型修订保留在服务端。
  - 接受 `{ sessionId, version, prompt, confirmed: true }`（去掉首尾空白后 1–4,000 个 UTF-16 码元）。在异步检查前先消费一次性候选、检查轮次有效期、拒绝不可读或损坏的提示账本，再重读选中模型与会话，并在归档守卫内核对在线归属、看守态、空闲态与归档状态。
  - 普通提示去重使用证据摘要而非一次性 `version`，绝不恢复已归档或缺失会话。
  - `{ status: 'sent' }` 表示按目标会话原有权限完成普通提示准入，不代表完成或只读执行。过期、重复或无资格请求返回 HTTP 409（`stale`）；准入不可用返回 503。

## TypeScript SDK 契约

- `packages/sdk-typescript/src/daemon/session-supervisor.ts` 导出 `SESSION_SUPERVISOR_LIMIT`（24）、`SESSION_SUPERVISOR_CATEGORIES`、`SessionSupervisorRequest`、`SessionSupervisorFollowUpRequest`、`SessionSupervisorItem`、`validateSupervisorResult` 以及请求实现 `triageSessions` 与 `followUpSession`。
- `packages/sdk-typescript/src/daemon/DaemonClient.ts` 仅保留薄委托方法（`triageSessions` 与 `followUpSession`）转发至 `session-supervisor.ts`，使 `DaemonClient.ts` 净增长严格控制在生产文件行数棘轮内，同时 100% 保持既有公开方法签名与行为不变。
- 客户端校验拒绝非法工作区 ID（`.`、`..`、空白）、缺失路由键、空/重复/超限 `sessionIds`、不完整 `items`（无论是否携带 `roundId`，必须与请求会话一一对应）、非法 `roundId` 响应、畸形条目、非 `unknown` 上的 `diagnostic`、`excerpted: true` 与 `canFollowUp: true` 组合、非 `followup` 上的 `canFollowUp` 或 `followUpIntent`，以及未确认或长度非法的跟进文本。跟进请求的 HTTP 409 统一映射为 `'stale'`。

## 验证与验收标准

- 单元测试（`packages/cli` 与 `packages/sdk-typescript`）：
  - `snapshot.test.ts`：用隔离真实 JSONL 文件与仅列举桥接器验证 64 KiB 倒读、16 MiB / 4 MiB 上限、中文及转义字节边界、脱敏、`analysisOnly`、安静会话、等长编辑、状态变更与工作区隔离。
  - `triage.test.ts`：假时钟单批超时（`25_000` ms）、`6/6/6/6` 分批（`batchSize * 4 = 24`）、并行健康批隔离、客户端中止、单条坏数据不连坐其余缓存兄弟条目、重复 ID 拒绝、接受 5–10 个 PR 信号并跳过超过 10 个、全部 7 种 `SupervisorInvalidReason`、行首角色冒号注入检测、`excerpted: true` 的 `completed` 门控、`followUpIntent`、429 停调度、缓存隔离与零工具。
  - `scope.test.ts`：可信运行时作用域、OpenAI 与 Anthropic 路由解析、凭证轮换、SSH/独立/临时工作区拒绝、失败扫描负缓存与导出的尾块/重叠边界常量。
  - `conversation.test.ts`：Anthropic 原生与代理请求头、`max_tokens: 8192`、`thinking`/`redacted_thinking` 过滤与纯 `text` 拼接，以及纯 `thinking`/混入 `tool_use`/`server_tool_use`/`mcp_tool_use`/`max_tokens`/超限/重定向拒判和 Supervisor 补全中的 Gemini `finishReason` 守卫。
  - `session-supervisor.test.ts` 与 `admit-follow-up.test.ts`：真实 HTTP 监听器验证严格鉴权、75 秒路由超时、轮次（15 分钟过期、100 上限、可重试重开、新轮替换）、`analysisOnly` 签发与准入拒绝、过期 409、重放拒绝与归档守卫核查。
  - `DaemonClient.session-supervisor.test.ts`：作用域/确认守卫、`roundId` 续批、省略 `roundId` 时的完整响应校验、`excerpted` + `completed` 放行、`excerpted` + `canFollowUp` 拒绝、诊断码、`followUpIntent` 与 409 → `'stale'`。
- 端到端验证：独立打包 `dist/cli.js` daemon 配本地回环 OpenAI + Anthropic 桩与合成会话（不读取真实用户会话，不调用外部真实模型）。
- 遗留限制：外部真实模型在真实用户会话上的准确率与延迟评测不在本离线验证范围内。
