# Hosted Session 中被截断工具结果的 Session 级引用

[English](2026-12-27-hosted-tool-result-reference.md) | [简体中文](2026-12-27-hosted-tool-result-reference.zh-CN.md)

状态：已实现（Implemented）。对应 issue #22647。基于 `main` `9c03fe6acbf0` 实现并通过本地单测验证（未在真实多进程 Hosted 环境中端到端验证）。

## 1. 问题与现状

### 现象

在 Harness 与 Worker 使用不同文件系统的 Hosted Workspace Session 中，工具成功返回，但结果超过了发送给模型的预算。模型收到的是 `Tool output truncated. Persisted tool-output artifact: /<harness 绝对路径>/send-boundary-….txt`。按这个引用读取会失败两次：

- Hosted `read_file` 在派发到 Worker 之前就拒绝了它：`Hosted file tools require file_path relative to the saved Session working directory.`
- 在 Worker 的 Shell 里打开同一路径返回 `FileNotFoundError`，因为 Worker 上没有 Harness 的存储目录。

模型只能缩小分页后重跑原查询。这既增加调用次数，在数据变化时还会得到不同的结果。

### 链路

1. `runHostedHarnessTextTurn`（`packages/serve/src/hosted-harness-model.ts`）用 `loadCliConfig` 加载 core 配置，设置 `localToolsDisabled: true`。模型看不到任何能读 Harness 文件系统的工具。
2. `HostedWorkspaceToolTurn.execute` 把工具结果作为 `tool_result` 提交到 Session Store journal，并把同一批 Part 作为下一轮请求返回。
3. core 的 send guard（`packages/core/src/core/llm-chat.ts`）发现总量超过 `toolOutputBatchBudget` 或压力预算，调用 `finalizeToolResponses(..., 'send_guard')`。
4. `finalizeToolResponses`（`packages/core/src/tools/tool-response-finalizer.ts`）调用 `persistAndTruncateToolResult`，把完整文本写入 `config.storage.getToolResultsDir()`（Harness 本地），并在预览头部写入这个绝对路径。
5. Hosted `read_file` 用 `normalizeWorkspaceRelativePath` 拒绝绝对路径。**这个拒绝是正确的安全边界**，问题在于生产方发出了消费方不可能使用的引用。

### 为什么 Harness 本地路径在 Hosted 里永远不可用

- Harness 和 Worker 的文件系统是分开的，模型的文件工具只到达 Worker。
- Harness 每轮结束都会 `config.shutdown`，下一轮可能在另一个进程或另一台主机上执行。
- 发给模型的请求会以快照形式持久化（`hosted-harness-session/turn.ts` 中的 `prepareModel` → `publishHostedModelRequest`）。接管的 Harness 会原样重放这个快照，于是一个已失效的路径被固化进了持久化数据。

### 已有的事实

- 被截断的原文已经以 `tool_result` 消息记录的形式持久化在 Session Store 中（受 `maxInlineResourceBytes` 64 KiB 内联上限约束，在 Java 侧 `JournalResourceWrites` 中直接内联保存在数据库的 `inline_bytes` 列，不写 OSS）。
- 方案二不新增任何存储（既不写 Harness 本地盘，也不写 OSS），直接复用 Session Store 已有记录，避免重复存储和孤儿资源回收风险。
- 消息记录由 `message.committed` 事件加上 `contentRef` 正文组成，可以通过 `ManagedSessionMessageProjection.project()` 重建，不依赖 Harness 本地状态。
- journal 淘汰只丢弃已结束 Turn 的 `message.delta` 事件和较旧的 transaction 收据，不删除消息记录；`project()` 也不会在压缩点跳过记录。
- Hosted `read_file` 的校验已经为 `extension://` 开过 scheme 特例，有先例可循。

## 2. 目标与非目标

### 目标

- 模型能够用一个**对当前 Session 有效**的引用，按块读取被截断结果中省略的部分，读到的是**原始结果**。
- 继续拒绝绝对路径、`..` 穿越和跨 Session 访问。
- Hosted 不再发出 Harness 本地路径。原文无法取回时，预览只给出截断提示，不带不可用的引用。
- Harness 轮换、Turn 中途被接管、请求快照重放之后，引用依然可用。

### 非目标

- 超过 64 KiB 内联上限的 Shell 结果。这类结果在 journal 中只有 `outputOmitted` 和 `manifestRef`，完整输出在 capture 中，另开 issue 处理。
- Worker 侧 core 工具（如 `web_fetch` 的 `Full extracted text saved to:`、MCP 截断）在 Worker 临时目录落盘后给出的绝对路径。
- 父子 Session、团队成员之间共享结果：每个 Session 只能读自己的结果。
- workflow `agent()` 在 Harness 上运行本地工具时产生的路径。

## 3. 方案比较

| 方案                                                                              | 结论       | 原因                                                                                                                                                     |
| --------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. 仅在 Hosted 中关闭本地落盘并去掉路径                                           | 不单独采用 | 只能止血，原文仍然取不回。其“绝不发本地路径”的保证已经包含在 B 的 fail-closed 行为中                                                                     |
| **B. core 引用解析器 + Hosted `read_file` 识别 `tool-result://`**                 | **采用**   | 读的是原文；不新增工具名，不需要升级 Session profile 或 Java contract；天然按 Session 隔离；不经过路径处理；不受 Harness 更换影响                        |
| C. 新增独立工具 `read_tool_result`                                                | 不采用     | 要升级所有 Hosted Session profile 的工具声明修订号，影响面大                                                                                             |
| D. 写到 Workspace 相对路径                                                        | 不采用     | send guard 没有写 Worker 的通道；会污染用户 Workspace，并影响 file-history、deliverables、快照和撤销                                                     |
| E. tool turn 在返回的 Part 上通过 `setToolOutputRecovery` 预先写入引用，core 不改 | 不采用     | 这个 symbol 是不可枚举的旁路，spread 或 structuredClone 都会丢失；恢复路径从记录重建的 Part 上没有它；任何漏写的路径都会悄悄回退到本地落盘，是 fail-open |
| F. send guard 把原文另存为一个 Session resource                                   | 不采用     | 内容重复写入；需要另建引用索引；未被事件引用的 resource 有被回收的风险                                                                                   |

## 4. 设计

### 4.1 总览

```mermaid
sequenceDiagram
    participant T as HostedWorkspaceToolTurn
    participant S as Session Store
    participant C as core send guard
    participant M as Model
    T->>S: commit tool_result (full output)
    T->>C: request parts
    C->>C: over budget
    C->>T: toolOutputReferenceResolver(callId, content)
    T->>T: find committed tool_result with same callId and digest
    T-->>C: tool-result://<callId>/<digest32> or undefined
    C->>M: preview + "Persisted tool-output artifact: tool-result://..."
    M->>T: read_file(file_path="tool-result://...", offset, limit)
    T->>S: project() and match
    T-->>M: bounded chunk of the original output
```

### 4.2 core：引用解析器

`ConfigParameters` 新增一个由宿主提供的可选参数：

```ts
toolOutputReferenceResolver?: (input: {
  functionCallId: string | undefined;
  toolName: string;
  content: string;
}) => Promise<string | undefined>;
```

`Config` 提供 `getToolOutputReferenceResolver()`。`finalizeToolResponses` 在处理 `entriesToPersist` 时的行为：

- **配置了解析器**：调用解析器，**完全不调用** `persistAndTruncateToolResult`。返回字符串时设置 `persistedOutputFiles: [ref]`；返回 `undefined` 或抛出异常时设置 `persistedOutputFiles: []`。`[]` 复用现有的“已决定为空”语义，头部退化为 `Tool output truncated.`。这是 fail-closed：Hosted 永远不会落本地盘，也永远不会发本地路径。
- **未配置解析器**：行为不变。

`functionCallId` 取自该条目中第一个 `functionResponse.id`。send guard 的条目 callId 是合成的 `send-boundary-<uuid>`，不能用。`content` 就是现在传给 `persistAndTruncateToolResult` 的文本，即同一条目所有文本槽用 `\n\n` 拼接的结果。

同时导出 `toolResponseRecoveryText(part: Part): string`，复用 `collectTextSlots(..., false)` 计算一个 Part 会被持久化的文本。Hosted 的生产端校验和读取端都用它推导文本，从结构上保证两边一致。

`recoveryHeader`、`fitText`、预算检查都不改。引用过长放不下时，沿用现有逻辑丢弃 pointer、只保留完整的截断提示。

下游消费者：`llm-chat` send guard、`coreToolScheduler`、`agent-loop`、`followup/speculation`。只有 Hosted 配置解析器，其余调用方行为不变。

### 4.3 引用格式

`tool-result://<encodeURIComponent(callId)>/<sha256(content) 的前 32 位十六进制>`

- callId 只在一个 Session 内去重，而且可能从 `call_qwen_1` 重新开始，所以加上 128 位 digest 才能唯一定位，同时能证明“读到的就是被截断的那一份”。
- 解析严格：对 callId 使用 RFC 3986 规范百分号编码（额外编码 `! ' ( ) *`），并拒绝 `.`、`..`、控制字符和超过 256 字符的 callId；匹配 `^tool-result://([A-Za-z0-9\-._~%]+)/([0-9a-f]{32})$`；解码后重新编码必须与原文完全一致（规范形式）。大小写变体（如 `TOOL-RESULT://`）也会在候选阶段被拦截并拒绝，不会回退给路径规范化。
- 同一 Session 中 callId 和内容都相同的两份结果，读到的字节完全相同，可以视为同一份。

### 4.4 Hosted 生产端

`runHostedHarnessTextTurn` 通过 `loadCliConfig` 的 host policy 传入 `toolOutputReferenceResolver`（`support/config/config.ts` 透传，模式与 `localToolsDisabled` 相同）。解析器委托给 `HostedWorkspaceToolTurn.toolResultReference(input)`；没有 tool turn 时返回 `undefined`。

`toolResultReference` 只在能证明原文可取回且当前 Turn 确实暴露了 `read_file`（非 `confined`、非 `memoryOnly`、`advertised` 包含 `read_file` 且未被 `allowedToolNames` 排除）时才返回引用：

1. 计算 `digest = sha256(content)`。
2. 按 callId 查找已提交的 `tool_result` Part，满足 `sha256(toolResponseRecoveryText(part)) === digest` 才算命中：
   - 先查本 Turn 在 `commit('tool_result', ...)` 时记下的内存表（callId → Part[]）。这是常见路径，没有 I/O，也不会强制发送 `batchWithNext` 暂存的提交。
   - 未命中时再查 `this.session.sink.project()`，覆盖 `resumeFromToolResults` 等从记录重建请求的路径。
3. 命中返回 `tool-result://…`，否则返回 `undefined`。

查找逻辑放在一个共享函数里（新文件 `packages/serve/src/hosted-tool-result-reference.ts`），读取端也调用它。

### 4.5 Hosted 读取端：`read_file`

**校验**（`hosted-workspace-tool-turn.ts` 现有的 file_path 校验处）：

- 只有当 `call.name === 'read_file'`、`file_path`（不区分大小写）以 `tool-result://` 开头时，才进入引用校验分支，按 4.3 严格解析，并拒绝 `extension_source`、未知参数、非 `null` 的 `pages`、非法 `offset`/`limit`。
- 解析失败时返回明确的校验错误。不会退回到 `normalizeWorkspaceRelativePath`，也不会派发到 Worker。
- `write_file` 和 `edit` 传入 `tool-result://`（含大小写变体）时显式拒绝，避免 `normalizeWorkspaceRelativePath` 将其规整为 `tool-result:/...` 并在 Workspace 中创建同名目录。

**分类与路由**：

- `HostedPreparedRequest` 新增 `toolResult?: boolean`，`resumeSavedNativeBatch` 从已保存的输入中同样恢复该标记。
- 加入 `skipsRuntimeBroker`，从 `isHostedReadOnlyBrokerRequest` 中排除，并跳过不必要的 Runtime 预热/获取和诊断上下文读取，确保永远不经过 Runtime broker 或 Worker。
- 分类基于最终输入；如果 PreToolUse Hook 把 `file_path` 改写为 `tool-result://`，重新分类后走 Harness 内读取；如果把它从 `tool-result://` 改写为普通 Workspace 路径且尚未获取 Runtime，则在 `decideHookInputs` 之后获取 Runtime 再派发。
- Harness 内读取分支在响应中写入 `executionStatus`（`success` 或 `error`），`completeHookResults` 据此识别已执行调用并触发 `PostToolUse` / `PostToolUseFailure`。

**执行**（`executeNativeToolCall` 中的 Harness 内分支，参照 memory 分支）：

1. 用 4.4 的共享函数查找原文。
2. 按行切分。超过 2,000 字符的行按每 2,000 字符拆成虚拟行，这样单行 JSON 也能分页。
3. 从 `offset`（从 0 开始的行号，默认 0）读取最多 `limit` 行（默认读到字符上限为止）。字符上限是 `min(8000, max(256, floor(toolOutputBudget / 2)))`，并且至少返回 1 行。8,000 字符在 JSON 最坏转义（每字符 6 字节）下约 48 KB，一定能放进 64 KiB 内联上限，因此不需要缩小重试的循环；取预算的一半是为了避免读取结果自己再被 send guard 截断。
4. 输出格式为 `Lines <a>-<b> of <N> from tool-result://…[; next offset: <b>]` 加正文。
5. 找不到时返回工具错误：`This tool-result reference is not available in this Session. Rerun the original tool with narrower output if needed.`，不泄露任何其他信息。
6. 用 `convertToFunctionResponse` 包装结果，经 `messageFitsInline` 检查后执行 `commit('tool_result', ...)`。

**恢复**：批次被重新驱动时，按 memory 分支的方式先在 journal 中找已提交的同 callId、同工具名的结果，找到就直接复用。读取是纯函数，即使重算结果也相同。

**提示词**：更新 `hosted-workspace-file-tools.ts` 中 `file_path` 的描述，补充说明：可以原样传入被截断工具结果给出的 `tool-result://` 引用，用 `offset` 和 `limit` 按行分页。

**审批与规则**：`read_file` 在所有审批模式下都是预批准的，行为不变。权限规则仍然按调用输入评估：工具级的 `Read` 拒绝规则仍然生效；路径类规则（如 `Read(src/**)`）不会匹配 `tool-result://`。这些内容本来就是模型之前看到过的本 Session 工具结果，不会扩大信息暴露。

### 4.6 安全与隔离

- 只查找本 Session 的 projection 和本 Turn 的内存表，所以跨 Session 访问在结构上就不可能。另一个 Session 拿到同一个引用，结果就是“不可用”。
- 引用不是路径，不经过任何文件系统 API，不存在穿越问题。
- 绝对路径、`..`、Windows 盘符的拒绝规则没有放宽。
- 返回的内容按 digest 校验，不会读到被篡改或者不对应的结果。

### 4.7 Harness 更换与恢复

| 场景                          | 行为                                                                        |
| ----------------------------- | --------------------------------------------------------------------------- |
| 下一轮在另一个 Harness 上执行 | 读取端从 Session Store 的 projection 获取原文                               |
| Turn 中途被接管，重放请求快照 | 快照中的引用只依赖 Session 数据；接管方重新截断时，会算出同一个确定性的引用 |
| journal 淘汰或上下文压缩      | 消息记录不会被淘汰，`project()` 也不会在压缩点跳过记录，原文仍可读          |
| Session 被删除                | 结果随 Session 一起消失，符合预期                                           |

## 5. 兼容与发布

- 本次变更在单个 PR 中同时交付读取端和生产端。
- 在新旧版本 Harness 混跑的滚动升级窗口中，如果新 Harness 发出的 `tool-result://` 引用被路由到尚未升级的旧 Harness，旧 Harness 会将其按非法路径拒绝，退化为“取不回”，不会越权访问。若部署方要求滚动升级期间完全零退化，可以先单独上线 serve 读取端，全量后再启用 core 解析器接线。
- 不需要改 Java、Session profile 修订号、Session Store schema 或 `read_file` 的参数 schema。

## 6. 验证计划

- **core 单测**（`tool-response-finalizer`）：
  - 配置解析器时不调用持久化，头部使用返回的引用。
  - 解析器返回 `undefined` 或抛出异常时，头部是 `Tool output truncated.`，不包含任何路径。
  - 解析器收到的是真实的 `functionResponse.id`，不是合成的 callId。
  - `toolResponseRecoveryText` 与实际持久化的 content 一致，覆盖计划模式保护前缀和 `error` 字段。
  - 未配置解析器时行为不变（回归）。
- **serve 单测**：新建专题测试文件（如 `hosted-workspace-tool-turn.tool-result-reference.test.ts`），不往已有的大文件里追加：
  - 绝对路径和 `..` 仍然被拒绝；`write_file` 和 `edit` 不接受 `tool-result://`。
  - 合法引用能读出第 600 行，内容与原始输出逐字节一致；`next offset` 正确；超长单行能分页。
  - 第二个 Session 用同一引用会失败。
  - callId 从 `call_qwen_1` 重新开始时，digest 能区分两份结果。
  - 不调用 Runtime broker。
  - 被重新驱动的批次复用已提交的读取结果。
  - 提交内容和发送内容不一致时，生产端返回 `undefined`。
  - 换一个新的 tool turn 实例重放请求快照后，引用仍能解析。
- **E2E**（`.qwen/e2e-tests/`）：按 issue 的复现步骤，在 Harness 和 Worker 文件系统分离的部署中执行：`toolOutputBatchBudget=8192`，输出 1200 行随机数据，询问第 `0600` 行，且不重跑命令；再用第二个 Session 验证隔离。

## 7. 影响文件

| 文件                                                         | 改动                                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `packages/core/src/config/config.ts`                         | `toolOutputReferenceResolver` 参数和 getter                                        |
| `packages/core/src/tools/tool-response-finalizer.ts`         | 调用解析器，并且不回退到本地落盘；导出 `toolResponseRecoveryText`                  |
| `packages/serve/src/support/config/config.ts`                | host policy 透传                                                                   |
| `packages/serve/src/hosted-harness-model.ts`                 | 接入解析器；`toolTurn` 的 Pick 类型增加 `toolResultReference`                      |
| `packages/serve/src/hosted-tool-result-reference.ts`（新增） | 引用格式化与解析、查找、分页                                                       |
| `packages/serve/src/hosted-workspace-tool-turn.ts`           | 校验、`toolResult` 分类、执行分支、恢复复用、提交时的内存表、`toolResultReference` |
| `packages/serve/src/hosted-workspace-tool-turn-parallel.ts`  | 从只读 broker 并发组中排除                                                         |
| `packages/serve/src/hosted-workspace-file-tools.ts`          | 更新 `file_path` 描述                                                              |

core 生产改动共约 77 行（含注释与类型声明），属于 AGENTS.md 的 Tier 2 范围，需要维护者审查。

## 8. 验收标准与开放问题

### 验收标准

- Hosted Session 中，被 send guard 截断的结果不再包含任何 Harness 本地路径。
- 模型能把预览中的引用原样传给 `read_file`，按块读出原始结果，内容与原始输出逐字节一致。
- 另一个 Session 无法读取这个结果；绝对路径、`..` 和 Workspace 外的路径仍然被拒绝。
- Harness 轮换或 Turn 被接管后，引用仍然可用。
- 原文无法取回时，预览只包含 `Tool output truncated.`。

### 开放问题

1. 对很长的 Session，读取时执行 `project()` 的开销是否需要一个按 callId 的索引？先测量，再决定。
2. 超过 64 KiB 内联上限的 Shell 结果是否扩展为可通过 capture 的 `readRange` 读取（见非目标）。
3. Worker 侧 core 工具产生的 Workspace 外绝对路径（见非目标），需要单独立项。
