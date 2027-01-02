# Auto 模式长会话用户意图保持

[English](auto-mode-long-session-intent.md) | [简体中文](auto-mode-long-session-intent.zh-CN.md)

## 问题与范围

Auto 模式的权限分类器目前仅从 `LlmClient.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false)` 读取最近 `MAX_TRANSCRIPT_MESSAGES`（40）条历史消息。在长周期多步骤任务中，单次用户请求经常触发超过 40 轮 `model` 工具调用与 `user` 工具结果消息；当最初的用户任务目标与早期约束被挤出最近 40 条窗口后，分类器只能看到近期工具调用而丢失用户的真实任务意图，导致对用户明确要求的操作产生误拦截。

简单将 `MAX_TRANSCRIPT_MESSAGES` 从 40 扩大到 200 会放大分类器延迟、token 成本和提示注入暴露面，而且在更长任务中依然会被挤出。本方案在保持现有 40 条近期窗口不变的前提下，在近期窗口之前附加一份严格有界、经过脱敏的**窗口外真实用户原始输入快照**，不改动模型路由解析、拒绝文案、分类器系统提示词，也不破坏现有 `MAX_TRANSCRIPT_MESSAGES` 截断语义。

## 目标与非目标

### 目标

- 在严格的条数与字符预算内，保留窗口外最早的初始任务用户消息以及少量最近的窗口外用户跟进/约束/撤销消息。
- 严格确保只有真实用户原始输入进入窗口外快照；绝不将 assistant 文本、压缩摘要、工具结果（`functionResponse`）、auto-memory 快照、未脱敏的 `<ask_user_reply>`、系统提醒、hook 上下文、后台任务通知、多 Agent 信封或跨会话消息提升为用户授权。
- 以严格的时间顺序与清晰的序号、省略及覆盖标注呈现窗口外用户消息，使分类器明确区分最早的任务目标与后续收紧/撤销授权的用户约束（包括窗口外较新消息与近期 40 条窗口内消息）。
- 通过共享的 `prepareAutoModeEvaluation` / `evaluateAutoMode` 链路同时覆盖 `CoreToolScheduler` 与 ACP `Session`，并对缺少新方法的测试替身保持完全向后兼容。
- 当未传入 `earlierUserIntent` 或窗口外无真实用户消息时，完全保持 `MAX_TRANSCRIPT_MESSAGES = 40` 及现有 `classifier-transcript.test.ts` 全量行为不变。

### 非目标

- 修改分类器模型解析、主模型兜底路由、超时设置、拒绝文案或 `system-prompt.ts`。
- 在窗口外保留 assistant 回复、工具输出或脱离窗口内配对调用的 `ask_user_question` 确认答复。
- 跨会话压缩保留原始用户任务原文，或改变下述路径之外的分类器行为。

## 设计方案

### 1. 窗口外切片与压缩前缀边界

给定长度为 `L` 的完整会话历史 `history` 和 `recentWindowSize = MAX_TRANSCRIPT_MESSAGES`（40）：

- 有效窗口被夹紧为 `Math.min(floor(recentWindowSize), MAX_TRANSCRIPT_MESSAGES)`，调用方传入更大值时不会在提取前缀与固定 40 条 transcript 切片之间产生空隙。
- 当 `L <= windowSize` 或 `recentWindowSize <= 0`（或非有限值）时，不存在窗口外消息，提取返回空快照（`EMPTY_EARLIER_USER_INTENT`）。
- 否则，`windowStart = L - recentWindowSize` 与 `getHistoryTail(recentWindowSize, false)`（`[windowStart, L)`）精确互补：既无重叠，也无空隙。
- 在**完整 `history`**（而非截断后的前缀切片）上计算 `startIndex = getStartupContextLength(history, { includeCompressed: true })`。这样即便出现压缩摘要位于索引 1（在 `windowStart` 之前）而配对的模型确认回复跨入近期窗口（例如 `L = 42`）的边界场景，依然能完整识别整个压缩前缀并排除模型生成的 `<state_snapshot>` 摘要。
- 快照携带 `earliestOrigin` 来源标注（`'session-start' | 'compacted-prefix' | 'truncated-history'`）：比较 `getStartupContextLength(history)`（仅启动提醒）与包含压缩前缀的起始长度，可区分真实会话起点与被跳过的压缩前缀；托管 `qwen serve` 等有界调用方在映射遗漏更早已接受输入时传入 `{ historyTruncated: true }`，在投影头部为 `chat_compression` 记录（其摘要已从消息数组丢弃）时传入 `{ historyStartsAtCompaction: true }`。压缩来源优先于历史截断。仅真实 `session-start` 可将序号 1 标注为初始用户请求；压缩或截断历史会将其渲染为「earliest available out-of-window user message」并标明原因。
- 仅从 `history[startIndex .. windowStart - 1]` 提取文本。对窗口外的 `ask_user_question` 调用，按名称和 ID 查找对应回复，必要时查到近期窗口内。若回复成功，但提问已离开窗口，分类器无法成对展示问答。此时丢弃回复之前的候选消息，避免早期授权在用户拒绝后重新生效。取消或报错的回复不触发丢弃。后续用户消息保留原序号。

### 2. 真实用户输入过滤与脱敏

对 `[startIndex, windowStart)` 中的条目，满足以下任一条件直接整条跳过：

- `entry.role !== 'user'` 或 `entry.parts` 为空；
- `isSystemReminderContent(entry)`（启动上下文、纯提醒条目、记忆目录条目）；
- `isApiHistoryDirectoryContext(entry)`（工作目录变更通知与目录结构）；
- `isApiHistoryDeliveredNotificationTurn(entry)` 或 `isDeliveredNotificationTurn(entry)`（后台任务/子代理交付通知）；
- `isAgentEnvelopeContent(entry)`（多 Agent 会话的 `<agent_message>` / `<agent_mention>` 信封）。

对剩余 `user` 条目逐 part 扫描（遇到标识尾部易变图片重附着区的 `REATTACH_BOUNDARY_METADATA` 即停止扫描该条后续 parts），跳过以下 part：

- `part.thought === true` 或 `typeof part.text !== 'string'`（自然丢弃 `functionResponse`、`functionCall`、`inlineData`、`fileData` 等；不向快照复制工具载荷）；
- 带有系统/合成 `partMetadata`：`AUTO_MEMORY_SNAPSHOT_METADATA`、`AUTO_MEMORY_RECALL_METADATA`、`PERMISSION_CONTEXT_METADATA`、`DATE_REMINDER_METADATA`、`TEXT_ATTACHMENT_METADATA` 或实时语音上下文（`isLiveContext`）；
- 位于多段 `@` 引用中。文件引用跳过至最后一个文件结束标记，MCP 资源跳过至标签和随机标识均匹配的结束行，包括截断提示。保留引用前后的用户输入。
- 文本属于非用户信封：`<system-reminder>`（`isWrappedSystemReminderPart`）、`<qwen:user-prompt-submit-context>`、`<qwen:async-hook-context>`、`<task-notification>`、`<agent_message>` / `<agent_mention>`、`<cross_session_message>`（含 peer 与 controller 信封）、`<qwen:session-references>`、微压缩清理后的媒体占位符（`isClearedMediaPlaceholder`）、附件文件引用载荷（`File: <uri>\n...`、`--- Content from referenced files ---`、`Content from <file>:\n`），以及丢失 metadata 的 auto-memory 目录快照（`Current memory catalog (full snapshot; ...)`）。附件文本资源与无标记嵌入上下文 part 绝不会成为用户授权。

对保留的文本 part 执行清洗：

1. 调用 `stripClosedSystemReminderBlocks(text)` 仅剥离成对闭合的 IDE 前置 `<system-reminder>...</system-reminder>` 块，不误截断包含未闭合 `<system-reminder>` 字面量的真实用户正文；随后对 `trim` 后的正文（含去除可选 `[User message received during tool execution]:` 前缀后的文本）再次执行非用户信封校验，防止前置系统提醒或 mid-turn 投递标签绕过信封排除。净化器直接导入生产者持有的标签/前缀与谓词（`SYSTEM_REMINDER_OPEN/CLOSE`、`isSessionReferencesPartText`、`CLARIFICATION_OMITTED_PLACEHOLDER`、`EARLIER_USER_INTENT_TAIL_PREFIX`、`AUTO_MEMORY_SNAPSHOT_PREFIX`、`TEXT_ATTACHMENT_METADATA`），不再维护本地字面量副本。
2. 调用 `redactAsyncUserReplies(text)` 将 `<ask_user_reply>` 替换为共享的 `CLARIFICATION_OMITTED_PLACEHOLDER`。若该 part 含 `<ask_user_reply>` 且去掉脱敏占位符及可选的 `[User message received during tool execution]:` 前缀后无实质用户文本，则丢弃该 part，避免占用早期意图名额。

由于过滤按 part 级别执行而非整条丢弃含 `functionResponse` 的条目，工具执行期间合并到工具结果条目中的真实用户插话约束（例如 `"stop, do not push"`）会被保留，同时 `functionResponse` 载荷会被彻底丢弃。

### 3. 选择策略、预算控制与时间顺序

在 `classifier-transcript.ts` 中通过导出常量实施严格预算：

- `MAX_EARLIER_USER_INTENT_MESSAGES = 4`：选择最早的 1 条仍符合条件的窗口外用户消息+ 最多最近 `3` 条窗口外真实用户消息（最新约束/撤销）。这只限制候选集合，不保证最终保留条数：下方总字符预算在最新优先分配后可能舍弃低优先级候选，渲染区块中会显式标出由此产生的缺口。
- `MAX_EARLIER_USER_INTENT_ENTRY_CHARS = 1_200`：单条按不拆分 UTF-16 代理对的方式保留首段与尾段，并在上限内以 `…[truncated N chars]` 标记衔接，既保留开头指令也保留结尾约束，同时严格保证 `entry.text.length <= 1_200`。
- `MAX_EARLIER_USER_INTENT_TOTAL_CHARS = 3_600`：所有保留条目的正文字符总和严格不超过 3,600。需要按总预算裁剪时，分配优先级为：**最新一条窗口外消息** → **最早的初始任务请求** → **其余中间跟进消息从新到旧**，选定后再按 `ordinal` 升序重排。由于 `3 * 1_200 = 3_600`，即便单条都达上限，初始任务与最近 2 条窗口外约束也必然能同时完整保留。

### 4. 时间顺序标注与 Transcript 投影

`buildClassifierContents` 增加可选第 5 参数 `earlierUserIntent?: EarlierUserIntentSnapshot`：

- 未传或为空时，输出与既有逻辑字节级一致。
- 非空时，`formatEarlierUserIntentContent` 先执行纵深防御清洗与预算复核（再次脱敏 `<ask_user_reply>`、过滤空/纯占位符条目、按 `ordinal` 升序排序并规范化重复序号、强制单条与总字符预算），再在近期 40 条窗口之前插入单条 `role: 'user'` 消息：
  - 头部明确说明：本区块包含近期窗口之前按时间顺序排列的早期用户消息；较晚的用户消息（包括本区块内靠后的条目或下方近期窗口中的用户消息）在收紧、更新或撤销范围时优先于较早消息。
  - 每条消息带清晰序号与角色标注（`[1 of N — initial user request (earliest)]`、`[k of N — later out-of-window user message]`、`[N of N — most recent out-of-window user message (supersedes earlier out-of-window messages if conflicting)]`）。仅当 `earliestOrigin === 'session-start'` 时序号 1 才使用初始请求措辞；压缩或截断历史会渲染 `[1 of N — earliest available out-of-window user message (earlier history was compacted|truncated)]`。每条渲染出的用户行都加 `> ` 引用前缀，使不可信内容不可能出现在标记位置；标签/省略/引用/尾部/截断常量与构造器由 `classifier-transcript.ts` 统一导出供评测 oracle 使用。
  - 保留条目发生跳号时（首条之前、条目之间或末条之后）都会输出明确省略提示（`[... M earlier user message(s) omitted between #a and #b; do not assume earlier permissions remained unchanged ...]`）。条目中部的截断标记（`…[truncated N chars]`）或嵌入的尾部哨兵都会被解析器视为 fail-closed gap。
  - 尾部关闭早期意图区块，并声明下方为近期对话窗口，下方任何用户消息均比上方所有消息更新。

### 5. 运行时接线（`LlmChat`、`LlmClient`、`autoMode`、`classifier`）与兼容性

- `LlmChat.getEarlierUserIntent(recentWindowSize = MAX_TRANSCRIPT_MESSAGES)` 原地只读扫描 `this.history` 并调用 `extractEarlierUserIntent(this.history, recentWindowSize)`，零克隆工具结果或模型大载荷。
- `LlmClient.getEarlierUserIntent(recentWindowSize)` 在 `!this.isInitialized()` 时直接返回 `EMPTY_EARLIER_USER_INTENT`，已初始化时再通过可选链 `this.getChat().getEarlierUserIntent?.(recentWindowSize) ?? EMPTY_EARLIER_USER_INTENT` 转发，保证未初始化客户端或缺少该方法的 mock chat 均不抛错。
- `prepareAutoModeEvaluation` 在同一同步执行点连续读取 `messages = llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? []` 与 `earlierUserIntent = llmClient?.getEarlierUserIntent?.(MAX_TRANSCRIPT_MESSAGES)`，并在非空时随结果返回；对缺少 `getEarlierUserIntent` 的 `llmClient` 测试替身完全向后兼容。
- **同时覆盖 `CoreToolScheduler` 与 ACP `Session`**：`tool-call-permission.ts` 将 `prepareAutoModeEvaluation` 的剩余字段通过 `...classifierCtx` 直接透传给 `evaluateAutoMode`；ACP 会话的 Auto 审批辅助函数（`session-auto-approval.ts`）同样解构 `{ actionFingerprint, fallback, ...classifierCtx }` 并将 `...classifierCtx` 展开传入 `evaluateAutoMode`，两条生产路径都显式透传 `earlierUserIntent`，不存在隐藏侧信道。若未来调用方仅凭 `messages` 手工构造 `evaluateAutoMode` 入参，必须自行透传 `earlierUserIntent`。
- `EvaluateAutoModeInput` 与 `ClassifierInput` 均新增可选字段 `earlierUserIntent?: EarlierUserIntentSnapshot`，`classifyAction` 将其原样透传为 `buildClassifierContents` 的第 5 参数。
- 托管 `qwen serve` 权限分类路径（`hosted-harness-model.ts`）对传给 `classifyAction` 的同一消息数组计算 `extractEarlierUserIntent(classifierMessages, MAX_TRANSCRIPT_MESSAGES, { historyTruncated, historyStartsAtCompaction })`，为托管会话闭合同样的长会话缺口。当投影头部为从 `classifierMessages` 丢弃的 `chat_compression` 记录时 `historyStartsAtCompaction` 为真，并优先于 `historyTruncated`，使从中段压缩开始的托管会话不会把最老保留消息标为初始请求。其 transcript 投影保留 `ask_user_question` 的 `functionResponse` 用于未闭合提问清空旧授权，同时在结果位置渲染有界的 `Host-confirmed user answer` 片段（由 assistant 提问调用与无 error 回复构造，保留最新 `MAX_TRUSTED_USER_ANSWER_CALLS` 且不超过 `MAX_TRUSTED_USER_ANSWERS_TOTAL_CHARS`），使窗口内及跨窗口回答都能经 `buildClassifierContents` 保留而无需放宽 40 条窗口；`extractEarlierUserIntent` 收集普通用户文本时会跳过预渲染的 trusted-answer 片段。同时从分类器 transcript 过滤历史 `loop:` 用户记录（当前 tick 的提示保留用于其自身检查与尾部上下文），防止模型生成的 loop 提示进入窗口外意图。`readHostedClassifierUserText` 在最新 `MAX_TRANSCRIPT_MESSAGES + MAX_EARLIER_USER_INTENT_MESSAGES` 条已接受输入之外保留会话首条已接受输入（以及首条真实 hosted 用户输入），并在更早映射条目被省略时暴露不可枚举的 `historyTruncated` 标记。

## 涉及文件

- `packages/core/src/permissions/classifier-transcript.ts`：预算常量、类型、夹紧窗口的 `extractEarlierUserIntent`、纵深防御 `formatEarlierUserIntentContent`、`buildClassifierContents` 可选第 5 参数、供离线分类器导出的净化函数与共享 `EARLIER_USER_INTENT_TAIL_PREFIX`。
- `packages/core/src/services/session-reference-context.ts`：导出生产者持有的 `isSessionReferencesPartText` 谓词。
- `packages/core/src/memory/request-context.ts`：导出 `AUTO_MEMORY_SNAPSHOT_PREFIX` 供共享消费者使用。
- `packages/core/src/permissions/trusted-user-answers.ts`：导出 `CLARIFICATION_OMITTED_PLACEHOLDER`。
- `packages/core/src/core/llm-chat.ts`：新增原地扫描的 `getEarlierUserIntent`。
- `packages/core/src/core/client.ts`：新增兼容 mock chat 的 `getEarlierUserIntent` 转发。
- `packages/core/src/permissions/classifier.ts`：`ClassifierInput` 增加可选 `earlierUserIntent` 并转发给 `buildClassifierContents`。
- `packages/core/src/permissions/autoMode.ts`：`EvaluateAutoModeInput` 增加可选 `earlierUserIntent`，`prepareAutoModeEvaluation` 采集并转发给 `classifyAction`。
- `packages/core/src/permissions/classifier-transcript.intent.test.ts`：独立测试文件，覆盖提取、窗口夹紧、超长条目首尾保留与代理对安全、零克隆/零修改读取、安全排除（含生产者渲染的会话引用）、脱敏、预算、时间顺序撤销、`LlmChat`/`LlmClient`、共享 `prepareAutoModeEvaluation -> evaluateAutoMode` 透传路径及缺方法测试替身。
- `packages/core/src/permissions/classifier-transcript.references.test.ts` 使用实际的文件与 MCP 资源生成逻辑验证快照和最终 transcript。
- `packages/core/src/core/tool-call-permission.test.ts`：驱动真实 `evaluateToolCallInAutoMode` 包装层，用超 40 条历史断言分类器请求以窗口外意图块开头；ACP `session-auto-approval.ts` 本 PR 未修改，依赖展开已准备分类器上下文（结构性覆盖）。
- `packages/serve/src/hosted-harness-model.ts` 与 `packages/serve/src/hosted-harness-model.long-session-intent.test.ts`：托管 `qwen serve` 权限分类器从同一分类消息数组提取并转发 `earlierUserIntent`，投影 `ask_user_question` 回答，为截断映射保留来源标注，过滤历史 loop 提示，并由 >40 消息、>44 输入首条保留与 loop 提示排除测试覆盖。
- `packages/serve/src/hosted-harness-session/wake-recovery.ts`：保留首条已接受/真实输入及最新 `MAX_TRANSCRIPT_MESSAGES + MAX_EARLIER_USER_INTENT_MESSAGES` 条输入，并标记被截断的映射。
- `packages/cli/src/acp-integration/session/session-auto-approval.test.ts`：钉住 ACP `classifySessionAutoMode` 通过 `...classifierCtx` 透传 `earlierUserIntent`。
- `docs/design/auto-mode-long-session-intent.md` 与 `docs/design/auto-mode-long-session-intent.zh-CN.md`：中英文双语设计文档。

## 风险与权衡

- **会话压缩会移除压缩前的原始用户消息**：压缩后早期历史被模型生成的摘要替换，原始用户输入已不在 `LlmChat.history` 中。本方案刻意**不**将模型摘要冒充为用户授权，宁可 fail-closed 也不引入模型自我授权通道。
- 窗口外已完成的提问可能与当前任务无关。丢弃更早的上下文可能需要用户再次授权。提取器不会从未配对的回复中推断同意。
- **中间窗口外条目可能因选择或预算被省略**：窗口外候选超过 4 条时只有初始消息与最近 3 条进入选择（因此当存在第 4–6 条时，第 2 条的收紧可能被省略）；即便只有 4 条候选，3,600 字符总预算也可能舍弃低优先级的中间条目。显式省略提示会提醒分类器不得假定早期授权未被修改，评测器在遇到省略标记或畸形/注入的尾哨兵时均 fail-closed。
- **托管映射有界省略中间输入**：`readHostedClassifierUserText` 保留首条已接受/真实输入与最新窗口；窗口外的中间输入不会读取，`historyTruncated` 会阻止快照宣称真实会话起点。当前 loop tick 提示仍可用于其自身权限检查，而历史 loop 记录不会进入分类器 transcript 投影。
- **显式透传约束**：`prepareAutoModeEvaluation` 会与 `messages` 一并返回 `earlierUserIntent`，调用方必须将其传给 `evaluateAutoMode`。当前两条生产路径都展开透传已准备上下文；若未来调用方手工选择字段，必须包含 `earlierUserIntent`。

## 验证与验收标准

- `classifier-transcript.test.ts`、`classifier.test.ts`、`autoMode.test.ts` 以及相关 `llm-chat` / `client` 定向测试全量通过。
- 新增 `classifier-transcript.intent.test.ts` 覆盖：
  1. 历史长度 `<= 40` 时窗口外意图为空且输出与既有完全一致。
  2. 长会话（`> 40` 条）保留最早仍符合条件的请求及最多 3 条最近窗口外约束/撤销，带清晰时间顺序与省略标注。
  3. 严格安全排除：assistant 文本、压缩 `<state_snapshot>` 摘要（含摘要与 ack 跨 `windowStart` 边界）、`functionResponse` 载荷、带 metadata 与丢失 metadata 的 auto-memory 快照、附件文本资源（`TEXT_ATTACHMENT_METADATA`）与无标记 `File:` 引用正文、空 MCP 资源诊断、未脱敏 `<ask_user_reply>`（纯回复与混合文本）、`<system-reminder>`、`<qwen:user-prompt-submit-context>`、`<qwen:async-hook-context>`、`<task-notification>`、`<agent_message>`/`<agent_mention>`、`<cross_session_message>`（peer 与 controller）、目录上下文和媒体清理占位符均绝不作为授权用户意图出现。仅因附件类内容被抑制的窗口外条目仍递增 `totalCount`，使渲染区块显式标出省略而非宣称完整。
  4. 工具执行期间合并在 `functionResponse` 条目中的用户插话约束被保留，而工具结果被彻底剥离。
  5. 条数上限、单条字符上限（含 UTF-16 代理对安全）和总字符上限严格生效，且优先保留最新约束与初始任务。
  6. 后续窗口外和窗口内撤销指令按清晰时间顺序排在早期授权之后。
  7. `LlmChat` / `LlmClient` / `prepareAutoModeEvaluation` / `evaluateAutoMode` / `classifyAction` 端到端接线通过共享展开路径与显式入参透传 `earlierUserIntent`，仅传 `messages` 时不存在隐藏侧信道，保持 `llmClient` / `chat` 测试替身缺少 `getEarlierUserIntent` 的向后兼容，并由 `tool-call-permission.test.ts` 与 ACP `classifySessionAutoMode` 测试分别钉住包装层。
  8. 提取会将过大的调用方窗口夹紧到 `MAX_TRANSCRIPT_MESSAGES`，超长截断保留首尾正文，渲染首条前省略标记，且不会克隆或修改历史条目/part 引用。
  9. 引用前缀防止注入标签/尾哨兵伪造较新授权，条目中部截断按 gap fail-closed，仅由提问回答或附件类内容抑制的轮次递增 `totalCount` 以显式披露省略。
  10. 来源标注区分仅含启动提醒的真实起点、压缩前缀与截断的托管映射：压缩/截断后的序号 1 不再宣称是初始用户请求，投影头部为 `chat_compression` 记录的托管历史携带 `compacted-prefix`，同时 >44 条托管输入仍保留会话首条已接受输入，历史模型生成的 loop 提示会被排除。
  11. 托管窗口内 `ask_user_question` 回答会在结果位置渲染为有界的 `Host-confirmed user answer` 片段（在 `buildClassifierContents` 中保留回答正文），而窗口外回复仍清空旧授权且不会作为普通用户文本出现。
- 提问和回复跨越窗口边界或都移出窗口时，拒绝仍然生效。用户随后可以重新明确授权。文件或 MCP 引用在用户输入之前或之后展开，均保留输入并排除资源正文。
- `npm run build`、`npm run typecheck`、Prettier、Oxlint 与 ESLint 对所有改动和新增文件全部通过。

## 未决问题

本范围内无未决问题。跨压缩持久化原始用户任务锚点可视后续需求独立评估。
