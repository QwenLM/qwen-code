# Web Shell 上下文内容只读检查（一期与二期统一设计）

[English](web-shell-context-content-inspection.md) | [简体中文](web-shell-context-content-inspection.zh-CN.md)

状态：一期与二期均已在本地实现（二期堆叠在一期之上）；验证进行中。

实现说明：共享采集函数位于 `contextCommand.ts`，`context-inspector.ts` 负责格式化请求的单项并将消息窗口投影/读取委托给 `context-messages.ts`。两个 ACP-HTTP 方法的线上名均使用 `_qwen/` 前缀（`_qwen/session/context_usage_item`、`_qwen/session/context_usage_messages`）。消息索引支持以数字 `itemKey` 和可选数字 `part` 读取 `messages` 单项；`ContextMessageKind` 增加 `unknown` 以覆盖无法识别的角色。Web Shell 在会话归属的 `context_messages` 标签（`ContextMessagesPanel`）中打开消息检查器，按需加载分页、筛选与排序，点击时再拉取消息/part 正文，且绝不持久化正文。只有受信任的会话可以读取正文。响应使用 `no-store`；预览标签不持久化，以纯文本展示格式化 JSON 和 Markdown 源文，不执行活动内容。没有键的旧指令文件行沿用原文件读取器。没有列表条目也没有正文的 Skill 不提供预览入口。
日期：2027-01-01
基线：`d31941359f294`

## 1. 问题与动机

Web Shell 的上下文面板（`ContextUsagePanel` / `ContextUsageMessage`）已经展示了会话上下文在 8 个分类（`systemPrompt`、`builtinTools`、`mcpTools`、`instructionFiles`、`memoryFiles`/`autoMemory`、`skills`、`startupContext`、`messages`）中的 token 构成，并列出了工具、指令文件、记忆与 Skill 的逐项估算值。但当用户想进一步了解**这些分类里到底装了什么具体内容**时，目前几乎看不到：

- 只有 `instructionFiles` 中携带本地磁盘 `absolutePath`（且位于会话 `workspaceRoot` 或全局 memory 目录内）的条目可以点击打开只读预览（`readContextInstructionFile`）。扩展自带的 context file 和父目录指令文件不带 `absolutePath`，只能显示为静态文字。
- `systemPrompt`、`builtinTools`、`mcpTools`、`memoryFiles`/`autoMemory`、`skills` 与 `startupContext` 只能看到名称或汇总 token 数。用户无法查看实际生效的系统提示词、工具 schema、自动记忆目录快照、已加载的 Skill 正文，或启动上下文提醒（环境目录树、MCP server instructions、agent roster、git snapshot、deferred tools）。
- `messages` 只有一个总 token 数。一旦经过自动压缩、手动 `/compress`、工具输出裁剪（slimming）或中途注入 `<system-reminder>` / `<task-notification>`，UI 对话流就不再等同于模型上下文窗口中当前实际驻留的历史内容。

用户在排查“模型为何按某种方式行动”、定位“上下文为何迅速膨胀”、审查高开销 MCP 工具或 Skill、以及确认“压缩后究竟保留了什么”时，都需要一种**按需、只读**的上下文内容检查能力，同时不能拖慢默认用量查询，也不能给主概览面板增加视觉噪音。

## 2. 现状

- **后端采集（`packages/cli/src/ui/commands/contextCommand.ts`）**：`collectContextData(config, showDetails)` 在估算 token 时，内存里已经拿到了几乎全部原始文本（`getMainSessionBaseSystemPrompt(config)`、`toolRegistry.getFunctionDeclarations()`、`config.getUserMemory()`、`config.getAutoMemoryPrompt()` 及历史/待注入的 `AUTO_MEMORY_SNAPSHOT_METADATA` 片段、非 skill 列表的 `prelude` 片段、`skillListing` 与 `loadedContentNames`、以及 `conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))`），只是算完 token 后直接丢弃，仅返回计数与名称。
- **`systemInstruction` 实际拼装层（`packages/core/src/core/client.ts`、`packages/core/src/core/llm-chat.ts`）**：运行时 `LlmClient` / `LlmChat` 实际发送的 `systemInstruction` 由 `getMainSessionBaseSystemPrompt(...)`、可选 `buildOmniMediaGuidanceSection(config)`、`config.getUserMemory()`、可选 `config.getAppendSystemPrompt()`、`config.getAutoMemoryPrompt()`，以及可选 `SessionStart` 附加块（`buildSessionStartContextBlock`）组合而成。当前 `collectContextData()` 仅对 `getMainSessionBaseSystemPrompt(config)` 估算 `systemPrompt`。
- **Daemon 与 ACP 传输面**：
  - ACP 扩展方法：`SERVE_STATUS_EXT_METHODS.sessionContextUsage`（`qwen/status/session/context_usage`），已列入 `HYDRATING_ACP_EXT_METHODS`（`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`）。
  - HTTP 路由：`packages/serve/src/routes/session.ts` 中的 `GET /session/:id/context-usage`（`withOwnerReadSession`，`live-session-owner` 作用域），同步接入 `packages/serve/src/acp-http/dispatch.ts`（`_qwen/session/context_usage`）和 `packages/serve/src/server/telemetry.ts`。
  - 能力标签：`packages/sdk-typescript/src/daemon/capabilities.ts` 的 `session_context_usage`，在 `packages/web-shell/client/daemon/chat-capabilities.ts` 映射为 `contextUsage`。
- **Web Shell 前端**：
  - `packages/web-shell/client/components/artifacts/contextUsageView.ts` 定义了后端中立的 `ContextUsageReading` / `ContextUsageView` 契约（零 daemon 值导入，由 `packages/web-shell/client/chat-core/boundary.test.ts` 守卫）。
  - `ContextUsagePanel` 与 `ContextUsageMessage` 由 Daemon 会话与 `ManagedContextUsagePanel` 共同复用。
  - `App.tsx`（`openMemoryFilePreview`）把可点击的 `instructionFiles` 条目打开到 `ArtifactPanel` 中作为 `kind: 'file'`、`previewOnly: true`、`previewContent` 的只读预览标签（经 `readContextInstructionFile`，上限 `256 * 1024` 字节）。
  - 早期设计文档（`docs/design/web-shell-context-tab.md`）曾显式将 raw prompt viewer 划在初版边界之外，以保持首期面板轻量。

## 3. 目标与非目标

### 目标

1. **为一期与二期建立统一的只读检查契约**，使两期复用同一套单项正文读取接口、截断/脱敏规则、能力门控与后端中立的前端回调契约。
2. **第一期（非对话类上下文只读预览）**：
   - 支持按需只读查看全部 7 类非对话上下文：`systemPrompt`、`instructionFiles`（含扩展与父目录指令文件）、`memoryFiles`/`autoMemory`、`builtinTools`、`mcpTools`、`skills`（listing 条目、已加载正文及 Skill 工具声明）、以及拆出命名子项后的 `startupContext`。
   - 直接复用 `ArtifactPanel` 的只读预览标签，不膨胀主 `ContextUsagePanel` 布局，也不往 `GET /session/:id/context-usage` 响应里塞正文。
3. **第二期（结构化 `messages` 上下文窗口检查器）**：
   - 提供分页、可筛选、可排序的只读视图，展示当前会话上下文窗口中实际有效的对话历史（`conversationHistory`），清晰标注压缩摘要、压缩后保留附件、`<system-reminder>`、`<task-notification>`、工具调用/返回与普通用户/模型消息。
   - 复用第一期的单项读取接口按需查看任意消息条目或单个 part 的完整内容。

### 非目标

- **不做原始 HTTP 抓包 / Provider 转换后报文查看器**：本能力检查的是会话内存中的有效上下文构成（与 `collectContextData` 同源），而非具体模型服务商适配器转换后的原始 HTTP 报文或请求头。
- **不支持原地编辑或修改上下文**：所有检查视图严格只读；编辑指令文件、启停工具/Skill 或删除历史仍由既有功能负责。
- **不改 Managed 后端协议或 Java 契约**：Managed 诊断快照仅保留有界 token 聚合统计，刻意不暴露本地文件与完整 prompt（见 `docs/design/2026-12-12-managed-context-usage-panel-parity.zh-CN.md`）。新能力在 parity 表中标记为 `NO_MANAGED_EQUIVALENT`，Managed 界面保持隐藏。
- **不引入后台自动轮询**：内容拉取仅由用户显式点击或手动刷新触发，与 `ContextUsagePanel` 保持一致。
- **不改变 `/context` 对话内快照持久化格式**：写入聊天记录的 `/context` 与 `/context detail` 卡片继续只保存统计元数据。

## 4. 统一架构与协议契约

### 4.1 设计原则

1. **渐进披露与按需拉取**：绝不把完整正文塞进 `GET /session/:id/context-usage`。统计元数据保持小体积低延迟；只有用户主动点击某一项或打开 `messages` 检查器时才发起正文请求。
2. **统计与内容单一数据源**：`collectContextData` 的 token 统计与内容读取器必须共享同一套解析与切片函数，保证面板上每一行数字都能准确对应到被计费的那段真实内容。
3. **从会话内存读取，不扩大磁盘访问面**：`instructionFiles` 直接返回会话已加载的 `userMemory` 切片，既保证“所见即模型当前所见”（不受后续磁盘修改漂移影响），又能安全预览扩展和父目录指令文件，且不放开任何工作区外磁盘读取路径。
4. **语义诚实与严格能力门控**：界面明确标注为「当前会话上下文只读预览」。所有下钻入口按 daemon 能力与可选前端回调门控，旧 daemon 与 Managed 后端不渲染不可点入口，也不发必然 404 的请求。
5. **有界负载与媒体安全占位**：服务端强制执行 UTF-8 安全字节上限（默认 `256 KiB`，钳制在 `[1 KiB, 256 KiB]`），并将 `inlineData` / `fileData` 等二进制媒体替换为可读占位摘要，绝不向浏览器倾倒原始 base64。

### 4.2 路由归属与传输面

新增 daemon HTTP 路由全部属于 **`live-session-owner`** 归属作用域，并在 `packages/serve/src/routes/session.ts` 中通过 `withOwnerReadSession` 挂载（与 `GET /session/:id/context-usage` 完全一致）。遇到 unknown、untrusted、ambiguous、bootstrapping、draining 或 removed 运行时状态时，严格遵循 `withOwnerReadSession` 既定失败语义，绝不回退到 primary runtime。

| 阶段   | ACP 扩展方法（`SERVE_STATUS_EXT_METHODS`）   | Daemon HTTP 路由                          | ACP-HTTP 方法（`dispatch.ts`）         | 归属作用域                                 | 休眠唤醒（`HYDRATING_ACP_EXT_METHODS`） | 能力标签                         |
| ------ | -------------------------------------------- | ----------------------------------------- | -------------------------------------- | ------------------------------------------ | --------------------------------------- | -------------------------------- |
| 已有   | `qwen/status/session/context_usage`          | `GET /session/:id/context-usage`          | `_qwen/session/context_usage`          | `live-session-owner`（`ownerReadHandler`） | 唤醒                                    | `session_context_usage`          |
| 第一期 | `qwen/status/session/context_usage_item`     | `GET /session/:id/context-usage/item`     | `_qwen/session/context_usage_item`     | `live-session-owner`（`ownerReadHandler`） | 唤醒                                    | `session_context_usage_content`  |
| 第二期 | `qwen/status/session/context_usage_messages` | `GET /session/:id/context-usage/messages` | `_qwen/session/context_usage_messages` | `live-session-owner`（`ownerReadHandler`） | 唤醒                                    | `session_context_usage_messages` |

补充约束：

- 两个新 ACP 扩展方法加入 `HYDRATING_ACP_EXT_METHODS`（`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`），因为读取实时上下文内容需要访问 `activeChat.getHistoryShallow()` 与会话配置；二者仅由用户显式点击触发，不参与轮询，因此不会破坏空闲休眠。
- 两个新 HTTP 路由均需登记到 `packages/serve/src/server/telemetry.ts`，并在 `packages/serve/src/routes/session-route-table.test.ts` 中钉住路由表契约。
- 次工作区隔离：`GET /session/:id/context-usage/item` 与 `GET /session/:id/context-usage/messages` 经由 `withOwnerReadSession` 解析所属运行时（与 `GET /session/:id/context-usage` 相同），次工作区会话的读取始终停留在其所属运行时内部。
- 虚拟子代理会话：若传入不支持实时上下文检查的虚拟子代理会话 ID，保持与 `GET /session/:id/context-usage` 一致的结构化错误语义，绝不回退到父会话或主运行时。

### 4.3 能力门控与兼容策略

1. **`packages/sdk-typescript/src/daemon/capabilities.ts`**：
   - 第一期新增 `session_context_usage_content: { since: 'v1' }`。
   - 第二期新增 `session_context_usage_messages: { since: 'v1' }`。
   - 0.x CLI 显式启用两种检查方法（`supportsContextUsageItem` 与 `supportsContextUsageMessages`）。新子进程实现这些方法前，其守护进程只公布用量摘要。启动阶段、运行时能力查询和 ACP 初始化均读取对应的宿主能力标记。
2. **`packages/serve/src/capability-parity.ts`**：
   - 两个标签均登记为 `NO_MANAGED_EQUIVALENT('Managed diagnostics snapshots carry bounded token aggregates only and do not expose raw session prompt or history payloads')`。
3. **`packages/web-shell/client/daemon/chat-capabilities.ts`**：
   - `session_context_usage_messages` 不映射共享聊天区域；Messages 入口由 `getContextUsageMessages` 动作门控。
4. **向后兼容**：
   - **未声明 `session_context_usage_content` 的 daemon**（旧版本、执行沙箱或尚未实现单项读取的 ACP 子进程）：Web Shell 不请求 `GET /session/:id/context-usage/item`，仍展示用量摘要。带 `absolutePath` 的工作区指令文件继续通过 `onOpenMemoryFile` → `readContextInstructionFile` 打开，其余条目保持静态展示。
   - **旧客户端访问新 daemon**：`ServeSessionContextUsage` 上新增的 `startupContextItems` 和 `skillToolDefinitionTokens` 为可选字段，旧客户端自动忽略，继续正常展示 `breakdown.startupContext`。
   - **Managed 会话**：`ManagedContextUsagePanel` 不传 `onInspectContextItem` 也不传 `onOpenContextMessages`，共享的 `ContextUsagePanel` / `ContextUsageMessage` 不渲染任何下钻按钮，租户隔离不变。

### 4.4 共享上下文收集器与各分类解析规则

`packages/cli/src/ui/commands/contextCommand.ts` 负责共享只读采集器（`resolveContextSnapshot`），每次读取从 `config` 与 `activeChat` 构造同一份内存快照，并负责 `startupContext` 归类；`packages/cli/src/ui/commands/context-inspector.ts` 导入该采集器以格式化请求的单项，并由 `packages/cli/src/acp-integration/context-usage-item.ts`（供 `acpAgent.ts` 使用）调用：

1. **`systemPrompt`**：
   - **来源**：解析 `LlmClient` / `LlmChat` 实际使用的非记忆系统提示词层：
     - 基础系统提示词（`getMainSessionBaseSystemPrompt(config)`）
     - 可选多模态媒体指引（`@qwen-code/qwen-code-core/omni/media-guidance.js` 的 `buildOmniMediaGuidanceSection(config)`，非空时）
     - 可选追加系统提示词（`config.getAppendSystemPrompt()`，非空时）
     - 可选 `SessionStart` 附加块（通过最小只读 getter `LlmChat.getSessionStartContext?.()` 读取，非空时）
   - **统计一致**：`collectContextData` 使用同一解析结果计算 `breakdown.systemPrompt`（当各可选层均为空时，结果与现有 `getMainSessionBaseSystemPrompt(config)` 逐字节一致）。
   - **预览（`category=systemPrompt`，`itemKey` 可省或 `'base'`）**：当存在多个分段时附清晰分节标题，并带 `note` 说明指令文件（`instructionFiles`）与自动记忆（`memoryFiles`）已在各自条目独立计费和展示。

2. **`instructionFiles`**：
   - **来源**：`parseMemoryFiles(config.getUserMemory(), ...)` 匹配出的每个分段在共享快照中保留其实际注入的 `content` 切片，以及 `path`、`tokens`、可选 `absolutePath` 和确定性 `key`（如 `<index>:<path>`，避免重名显示标签冲突）。当 `userMemory` 不含 `--- Context from: ... ---` 标记时，单条回退的 `memory` 条目同样分配确定性 `key`（`0:memory`）并保留原始 `userMemory` 切片。
   - **预览（`category=instructionFiles`，`itemKey=<key>`）**：直接返回该段实际注入内容（`format: 'markdown'` 或 `'text'`）。工作区文件、全局 memory 文件、父目录指令文件与扩展 context file 均可统一预览，且不扩大任何磁盘读权限。
   - **回退**：连接无 `session_context_usage_content` 能力的daemon 时，`ContextUsagePanel` 对带 `absolutePath` 的行继续回退到 `onOpenMemoryFile`。

3. **`memoryFiles`（`autoMemory`）**：
   - **来源**：自动记忆策略提示（`config.getAutoMemoryPrompt()`）、请求中保留的 `AUTO_MEMORY_SNAPSHOT_METADATA` 目录片段，以及 `getAutoMemorySnapshot` 生成的待注入片段。
   - **构成行兼容**：保持 `memoryFiles` 下现有的汇总行（`path: t('auto memory')`，附加稳定 `key: 'auto-memory'`），不破坏既有 `/context` 文本格式与单测。
   - **预览（`category=memoryFiles`，`itemKey='auto-memory'`）**：返回分节清晰的 Markdown 文档：
     - `## Auto-memory instructions`（`config.getAutoMemoryPrompt()`，非空时）
     - `## Memory catalog snapshot`（完整快照）
     - `## Memory catalog update`（增量更新，与所依赖的快照保持请求中的原有顺序和原文）
     - `## Pending catalog snapshot (next turn)` 或 `## Pending catalog update (next turn)`（仅在有待注入片段时展示）

4. **`builtinTools` 与 `mcpTools`**：
   - **来源**：`toolRegistry.getFunctionDeclarations()`（与 `collectContextData` 一致，包含 code-mode 生成的声明并排除隐藏工具）。
   - **键映射**：
     - `builtinTools`：`itemKey` = `declaration.name`。
     - `mcpTools`：`itemKey` = `${tool.serverName}__${tool.serverToolName || tool.name}`（与 `collectContextData` 输出的展示名一致，通过相同的 `DiscoveredMCPTool` 查找映射）。注意：`ContextUsageMessage.tsx` 的 `McpDetails` 在按服务器分组展示时会裁掉 `server__` 前缀，前端接线调用 `onInspectContextItem` 时必须保留完整的 `server__tool` 作为 `itemKey`。
   - **预览**：格式化 JSON（`JSON.stringify(declaration, null, 2)`，`format: 'json'`）。

5. **`skills`**：
   - **来源**：
     - 单项 listing 片段：从 `prelude.skillListing` + `tailSkillListings`（无 chat 时回退 `buildAvailableSkillsReminder(config)`）提取实际送给模型的 `<skill>...</skill>` XML 条目（含预算裁剪后的真实文本）。该范围同时覆盖 `<available_skills>` 中列出的模型可调用命令/工作流（后者仅包含 listing 条目，`part='body'` 返回 `404`）。
     - 已加载正文：从 `loadedContentNames` 提取对应 skill 名称的实际加载正文。
     - Skill 工具声明：`toolRegistry.getFunctionDeclarations()` 中的 `ToolNames.SKILL` 声明（`collectContextData` 将 `skillToolDefinitionTokens` 计入 `skills` 而非 `builtinTools`），通过 `itemKey='__skill_tool__'` 或专用可查子项暴露，使 `breakdown.skills` 每一部分都可追溯。
   - **预览（`category=skills`，`itemKey=<skillName>`，`part='all' | 'listing' | 'body'`）**：
     - `part='listing'`：返回送给模型的 `<skill>...</skill>` 条目。
     - `part='body'`：返回已加载的 skill 正文（未加载时返回 `404` / 未加载错误）。
     - `part='all'`（默认）：返回分节 Markdown，先展示 listing 条目，若已加载则附带已加载正文与对应估算 token。

6. **`startupContext`**：
   - **来源**：对 `withoutAutoMemorySnapshots(history.slice(0, preludeLength))` 中每个非 skill-listing 的文本 part 做确定性分类，产出 `startupContextItems: ServeContextStartupDetail[]`：
     - `mcp_instructions`：匹配 `buildMcpServerInstructionsReminder` 特征
     - `agent_roster`：`<system-reminder>` 内以 `Agent roster: available subagent_type values.` 开头
     - `environment`：匹配 `buildStartupContextReminder` / `getEnvironmentContext`（或旧版非 reminder 的环境文本与确认对）
     - `git_snapshot`：匹配 `getInitialChatHistory` 注入的 git 快照提醒
     - `deferred_tools`：匹配 `buildDeferredToolsReminder` 特征
     - `other`：兜底未识别的 startup prelude 文本（按序号命名 `other:0`、`other:1`……，绝不丢项）
   - **稳定键**：同类唯一时为 `<kind>`，同类多条时为 `<kind>:<ordinal>`（如 `environment`、`git_snapshot`、`other:0`）。
   - **统计负载增量**：在 `HistoryItemContextUsage`、`ServeSessionContextUsage`、`DaemonSessionContextUsage` 与 `ContextUsageView` 上增加可选 `startupContextItems?: ServeContextStartupDetail[]`（仅 `showDetails === true` 时填充，与 `builtinTools`/`mcpTools`/`instructionFiles`/`memoryFiles`/`skills` 对称）。`breakdown.startupContext` 等于各项 `tokens` 之和。
   - **预览（`category=startupContext`，`itemKey=<key>`）**：返回该 prelude part 的实际完整文本（`format: 'text'` 或 `'markdown'`）。

7. **`messages`（第二期）**：
   - **来源**：`conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))`，下标 `0 .. conversationHistory.length - 1`。
   - **索引投影（`GET /session/:id/context-usage/messages`）**：仅返回轻量结构化索引，不含完整大正文（分类与计费归属细节见 6.2 节）。
   - **单条 / 单 part 预览（`GET /session/:id/context-usage/item?category=messages&itemKey=<entryIndex>[&part=<partIndex>]`）**：
     - 省略 `part` 时：按顺序渲染该消息条目下的全部 parts（每段带 part 类型、工具名/callId 与估算 token 头）。
     - 指定 `part=<partIndex>` 时：仅返回该单个 part 的正文/JSON（例如某一条大 `functionResponse` 或单个 `<system-reminder>`），让单次 `256 KiB` 预算全部服务于该片段。

### 4.5 传输数据结构

#### 对现有 `ServeSessionContextUsage` / `DaemonSessionContextUsage` / `ContextUsageView` 的增量扩展

```ts
export type ContextStartupItemKind =
  | 'mcp_instructions'
  | 'agent_roster'
  | 'environment'
  | 'git_snapshot'
  | 'deferred_tools'
  | 'other';

export interface ContextStartupDetail {
  key: string;
  kind: ContextStartupItemKind;
  label: string;
  tokens: number;
}

// 现有明细项在展示标签可能重名时增加可选确定性 `key?: string`
// （例如 instructionFiles / memoryFiles）。
// ContextUsageView 新增可选字段：
//   startupContextItems?: ContextStartupDetail[];
//   skillToolDefinitionTokens?: number;
```

#### 第一期：单项正文读取（`GET /session/:id/context-usage/item`）

请求参数：

```ts
export type ContextUsageInspectCategory =
  | 'systemPrompt'
  | 'builtinTools'
  | 'mcpTools'
  | 'instructionFiles'
  | 'memoryFiles'
  | 'skills'
  | 'startupContext'
  | 'messages';

export interface DaemonSessionContextUsageItemOptions {
  category: ContextUsageInspectCategory;
  itemKey?: string;
  part?: string;
  maxBytes?: number;
  /** 消息窗口的内容摘要指纹（仅限 messages 分类）；不匹配按 404 拒绝。 */
  snapshotRevision?: string;
}
```

响应结构（`ServeSessionContextUsageItemStatus` / `DaemonSessionContextUsageItemStatus`）：

```ts
export interface DaemonSessionContextUsageItemStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  item: {
    category: ContextUsageInspectCategory;
    itemKey: string;
    part?: string;
    title: string;
    format: 'markdown' | 'json' | 'text';
    content: string;
    estimatedTokens: number;
    byteLength: number;
    /** `truncation: 'bytes'` 时提供；完整大小未知时省略。 */
    totalBytes?: number;
    truncated: boolean;
    /** `'bytes'` 表示 256 KiB 字节上限截断；`'elided'` 表示有界序列化器省略了部分内容。 */
    truncation?: 'bytes' | 'elided';
    /** 可选诚实性说明（如：下轮待注入、已单独计费等）。 */
    note?: string;
  };
}
```

当 `truncation === 'elided'` 时不会遍历或伪造原始完整字节数；客户端将 `byteLength` 视为下界并显示 `≥ <byteLength>`，而不是显示/总数比例。

`/item` 的 HTTP 参数校验与错误语义：

- `part` 参数规则：
  - `skills`：可省略，或为 `'all'`、`'listing'`、`'body'`。
  - `messages`（第二期）：可省略，或为十进制非负整数字符串（`'0'`、`'1'`……），对应 `partIndex`。
  - 其他分类：必须省略（传入 `part` 返回 `400`）。
- `400`：缺少或非法 `category`、当前阶段不支持的 `category`（例如仅落地一期的 daemon 收到 `messages`）、非法 `itemKey`/`part`/`maxBytes`。
- `404`：请求的 `itemKey` 在当前会话中已不存在（例如会话刚完成压缩、工具/Skill 已卸载或索引越界）。前端给出温和提示并引导刷新。
- 会话归属与运行时异常（`404`/`409`/`503` 等）：统一由 `withOwnerReadSession` 处理。

#### 第二期：消息窗口索引（`GET /session/:id/context-usage/messages`）

请求参数：

```ts
export type ContextMessageSort = 'order' | 'tokens_desc';
export type ContextMessageFilter =
  | 'all'
  | 'compressed'
  | 'reminder'
  | 'tool'
  | 'user_model';

export interface DaemonSessionContextUsageMessagesOptions {
  offset?: number;
  limit?: number;
  sort?: ContextMessageSort;
  filter?: ContextMessageFilter;
}
```

响应结构（`ServeSessionContextUsageMessagesStatus` / `DaemonSessionContextUsageMessagesStatus`）：

```ts
export type ContextMessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

export interface ContextMessagePartSummary {
  partIndex: number;
  kind:
    | 'text'
    | 'system_reminder'
    | 'memory_recall'
    | 'task_notification'
    | 'function_call'
    | 'function_response'
    | 'media'
    | 'thought';
  label: string;
  estimatedTokens: number;
  /** 当该 part 已被其他分类（如 `skills`）计费时标注。 */
  billedCategory?: 'skills';
  previewText: string;
  mimeType?: string;
}

export interface ContextMessageIndexEntry {
  /** 当前 `conversationHistory` 中的 0-based 序号。 */
  index: number;
  role: 'user' | 'model' | 'unknown';
  kind: ContextMessageKind;
  estimatedTokens: number;
  /** 实际计入 `breakdown.messages` 的估算 token（扣除了计入 `skills` 的 part）。 */
  messagesBilledTokens: number;
  previewText: string;
  partCount: number;
  parts: ContextMessagePartSummary[];
  hasMedia: boolean;
  /** 属于压缩前缀块时为 true。 */
  isCompressedPrefix?: boolean;
}

export interface DaemonSessionContextUsageMessagesStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  /** 有效消息窗口的内容摘要指纹，用于分页与下钻时感知窗口变化。 */
  snapshotRevision: string;
  totalEntries: number;
  filteredEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  totalEstimatedTokens: number;
  compressedPrefixCount: number;
  entries: ContextMessageIndexEntry[];
}
```

#### 后端中立前端契约（`packages/web-shell/client/components/artifacts/contextUsageView.ts`）

`contextUsageView.ts` 保持零 daemon 值导入（不导入 `@qwen-code/sdk` 或 `client/daemon/*`）：

```ts
export interface ContextInspectRequest {
  category:
    | 'systemPrompt'
    | 'builtinTools'
    | 'mcpTools'
    | 'instructionFiles'
    | 'memoryFiles'
    | 'skills'
    | 'startupContext'
    | 'messages';
  itemKey: string;
  part?: string;
  /** 异步读取完成前的兜底展示标题。 */
  label: string;
}
```

`ContextUsagePanel` 与 `ContextUsageMessage` 新增可选回调：

- `onInspectContextItem?: (request: ContextInspectRequest) => void`（第一期）
- `onOpenContextMessages?: () => void`（第二期）
- `onOpenMemoryFile?: (file: ContextUsageMemoryDetail) => void`（保留，在未传入 `onInspectContextItem` 时供旧 daemon 平滑回退）

### 4.6 体积上限、安全截断与媒体占位

- **字节上限**：默认 `MAX_CONTEXT_INSPECT_BYTES = 256 * 1024`（256 KiB），与 `readContextInstructionFile` 一致；请求可传更小的 `maxBytes`（服务端钳制在 `[1024, 262_144]`）。
- **UTF-8 安全截断**：按完整 UTF-8 / UTF-16 码点边界截断（绝不切开多字节字符或代理对），返回 `byteLength`、`totalBytes`、`truncated: true` 与 `truncation: 'bytes'`。有界序列化器的省略（节点/字符/深度上限）同样置 `truncated: true` 与 `truncation: 'elided'`，省略 `totalBytes` 并将 `byteLength` 视为下界（`≥ byteLength`），不再重新遍历未脱敏载荷。
- **媒体与二进制保护**：
  - 顶层 `part.inlineData` / `part.fileData` 以及嵌套在 `functionResponse.parts` 中的媒体项绝不以原始 base64 返回。
  - 统一投影为可读占位文本：`[media: ${mimeType || 'binary'}, ~${imageTokenEstimate} tokens (estimated)]`（`fileData` 仅在非 data URI 时附安全引用描述）。
- **非文本签名省略**：`part.thoughtSignature` 等不透明签名字段不原样输出，如有需要仅标注 `(signature omitted)`。
- **不扩大敏感信息暴露面**：检查器仅返回当前会话已经加载进模型上下文的文本与声明，不新增任何磁盘文件、环境变量或凭据读取能力。

## 5. 第一期：非对话类上下文只读预览

### 5.1 范围与涉及模块

- **`packages/core`**：
  - `packages/core/src/core/llm-chat.ts`：新增最小只读 getter `getSessionStartContext(): string | undefined`，供 `context-inspector.ts` 在不破坏封装的前提下读取生效的 `SessionStart` 钩子上下文。
- **`packages/cli`**：
  - `packages/cli/src/ui/commands/contextCommand.ts`：承载共享只读采集器（`resolveContextSnapshot`）与 `startupContext` 子项分类，在 `showDetails === true` 时填充 `startupContextItems`，为 `instructionFiles`/`memoryFiles` 附确定性 `key`，并与预览共享 `systemPrompt` 分层解析。
  - `packages/cli/src/ui/commands/context-inspector.ts`（符合 `kebab-case.ts` 规范）：导入 `resolveContextSnapshot`，实现 7 类非对话上下文的有界单项正文格式化读取。
  - `packages/cli/src/ui/types.ts`：新增 `ContextStartupDetail` 及 `HistoryItemContextUsage.startupContextItems`（以及 `ContextMemoryDetail.key?`）。
  - `packages/cli/src/acp-integration/acpAgent.ts`：处理 `SERVE_STATUS_EXT_METHODS.sessionContextUsageItem`。
  - `packages/cli/src/acp-integration/session/idle-session-hibernation.ts`：将 `SERVE_STATUS_EXT_METHODS.sessionContextUsageItem` 加入 `HYDRATING_ACP_EXT_METHODS`。
- **`packages/acp-protocol`** 定义子进程方法、`ServeContextStartupDetail`、`ServeSessionContextUsageItemOptions`、`ServeSessionContextUsageItemStatus`、`parseContextUsageItemOptions` 及 `ServeSessionContextUsage` 上可选的 `startupContextItems`/`skillToolDefinitionTokens`；`packages/acp-bridge/src/status.ts` 再导出这些类型并将 `sessionContextUsageItem` 加入 `SERVE_STATUS_EXT_METHODS`。
- **`packages/qwen`** 尚未实现单项读取。当前子进程保留用量摘要，省略可选的 `startupContextItems` 和 `skillToolDefinitionTokens`，也不声明预览能力。
- **`packages/serve`**
  - `packages/serve/src/routes/session.ts` 通过 `withOwnerReadSession` 绑定会话所有者。`routes/context-usage-item.ts` 校验查询参数并禁用响应缓存。
  - `packages/serve/src/acp-http/dispatch.ts`：新增 `_qwen/session/context_usage_item` 分发。
  - `packages/serve/src/server/telemetry.ts`、`packages/serve/src/capability-parity.ts`、`packages/serve/src/routes/session-route-table.test.ts` 与 `packages/serve/src/__tests__/server-test-fixture.ts`。
- **`packages/acp-bridge`**：
  - `packages/acp-bridge/src/status.ts`：再导出 `packages/acp-protocol` 的 context-status 类型（`ServeContextStartupDetail`、`ServeSessionContextUsageItemStatus` 及 `ServeSessionContextUsage.startupContextItems?`），并将 `sessionContextUsageItem` 加入 `SERVE_STATUS_EXT_METHODS`。
  - `packages/acp-bridge/src/bridgeTypes.ts` 与 `packages/acp-bridge/src/session/session-control-plane.ts`：新增 `getSessionContextUsageItem(sessionId, opts)`。
- **`packages/sdk-typescript`**：
  - `packages/sdk-typescript/src/daemon/capabilities.ts`：新增 `session_context_usage_content`。
  - `packages/sdk-typescript/src/daemon/types.ts`：新增 `DaemonContextStartupDetail`、`DaemonSessionContextUsageItemOptions`、`DaemonSessionContextUsageItemStatus` 与可选 `startupContextItems`。
  - `packages/sdk-typescript/src/daemon/DaemonClient.ts` 与 `DaemonSessionClient.ts`：新增 `sessionContextUsageItem(...)` / `contextUsageItem(...)`。
- **`packages/web-shell`**：
  - `client/daemon/chat-capabilities.ts`、`client/daemon/session/types.ts`、`client/daemon/session/actions.ts`、`client/daemon/index.ts`、`client/daemon-react-sdk.ts`：在 `DaemonSessionActions` 上接线 `getContextUsageItem`；由独立访问器作为唯一检查门控（不重复维护 chat capability 标记）。
  - `client/components/artifacts/contextUsageView.ts`：新增中立类型（`ContextStartupDetail`、`ContextInspectRequest`）。
  - `client/components/artifacts/context-inspector-messages.ts`：独立的 6 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）文案模块，避免拉大 `packages/web-templates` 文档导出渲染器打包进来的主 `i18n` 表体积。
  - `client/components/messages/ContextUsageMessage.tsx`：在 `Startup context` 下渲染 `startupContextItems`；当传入 `onInspectContextItem` 时，让所有非对话明细行变为可点击按钮，并在 `System prompt` 行（及 `Skills` 下的 `Skill tool` schema）提供轻量查看入口。
  - `client/components/artifacts/ContextUsagePanel.tsx`、`SessionAnalyticsTabPanel.tsx`、`ArtifactPanel.tsx`、`App.tsx`：接线 `onInspectContextItem`，调用 `getContextUsageItem` 并在 `ArtifactPanel` 中打开或聚焦只读预览标签。

### 5.2 前端交互与右侧预览复用

- **主视图零膨胀**：`ContextUsagePanel` 保持现有紧凑布局和默认折叠明细。
  - 展开 `Built-in tools`、`MCP tools`、`Instruction files`、`Auto memory`、`Skills`、`Startup context` 后，当存在 `onInspectContextItem` 时，每条明细名本身即交互按钮（复用 `detailNameButton` 样式）。
  - `Skills` 中点击 skill 名打开 `part='all'`（listing + 已加载正文）；若存在 `bodyLoaded` 子行，点击该子行可直接查看 `part='body'`。
  - `System prompt`（无子列表）在行尾展示克制的轻量按钮（`查看` / `Inspect`），避免与折叠交互冲突。
- **预览标签行为**：
  - 复用 `ArtifactPanel` 现有的 `previewOnly: true` 只读查看器（附轻量顶部只读横幅：标明“当前会话上下文只读预览”、分类、估算 token、截断提示（`truncated === true` 时）、手动刷新与复制按钮）。
  - 按 `context-item:${sessionId}:${category}:${itemKey}:${part ?? 'all'}` 去重：重复点击同一项聚焦已有标签，不堆叠重复标签。
  - 展示本地化的响应 `format` 标签（`json`、`markdown` 或 `text`）与格式化后的 token 数，以只读纯文本展示原文，不执行 HTML 或解析外部链接。
  - **过期/404 处理**：若在打开列表与点击之间该条目已失效（例如刚执行完压缩或卸载了工具），以非致命提示引导用户刷新/重试，不抛出原始 HTTP 错误。失败读取不缓存：刷新预览或再次点击「查看」会重试失败请求。成功的预览保持缓存，直到用户主动刷新或关闭标签。

### 5.3 多工作区、分屏与二次会话归属

- `App.tsx` 中分屏与恢复的二次会话 `context_usage` 标签会构造绑定到各自 `tab.sessionId` 的 `sessionActions`。
- 第一期必须将 `getContextUsageItem` 绑定到同一 `tab.sessionId` 与所属工作区客户端，绝不能错误读取主分屏的 `connection.sessionId`。
- 打开的上下文内容预览标签标记 `sourceSessionId: sessionId`，随会话切换与分屏关闭一同清理。

## 6. 第二期：结构化 `messages` 上下文窗口检查器

### 6.1 范围与入口

- 入口：当传入 `onOpenContextMessages`（由 `session_context_usage_messages` 与 `session_context_usage_content` 共同门控）时，在 `ContextUsagePanel` 的 `Messages` 分类行尾渲染与 `System prompt` 风格一致的轻量「查看 / Inspect」按钮。
- 点击后在 `ArtifactPanel` 打开或聚焦会话级专属只读标签：`kind: 'context_messages'`，id `context-messages:${sessionId}`（每会话唯一去重，生命周期与 `context_usage` 一致）。
- Managed 会话或未提供 `session_context_usage_messages` 的 daemon 不传 `onOpenContextMessages`，`Messages` 行维持静态展示。

### 6.2 消息分类与计费透明性

后端使用与 `contextCommand.ts`、`environmentContext.ts` 相同的逻辑投影 `conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))`：

1. **压缩前缀识别**：在已去除自动记忆快照的 `conversationHistory` 上计算 `getStartupContextLength(conversationHistory, { includeCompressed: true })`（当 `getStartupContextLength(conversationHistory) === 0` 时），以标识开头的压缩摘要、模型确认及压缩后保留附件/桥梁提醒（`isCompressedPrefix: true`，`kind` 为 `'compressed_summary'` 或 `'post_compact_attachment'`）。
2. **结构化提醒与后台通知**：
   - 满足 `isSystemReminderContent(entry)` 的用户条目 → `kind: 'system_reminder'`（模型回复中引用 `<system-reminder>` 保留 `kind: 'model'`）。
   - 只有由完整通知和可选提醒组成的用户条目才归为 `task_notification`。混合消息保留用户或工具分类，仍可通过通知片段筛选。仅引用开始标签不影响分类。
   - 带 `AUTO_MEMORY_RECALL_METADATA` 标记的 part → part `kind: 'memory_recall'`。
3. **工具调用与工具返回**：
   - 含 `functionCall` 的条目 → `kind: 'tool_call'`（part 标签为工具名）。
   - 含 `functionResponse` 的条目 → `kind: 'tool_response'`（part 标签为工具名）。
4. **跨分类计费透明（`skills`）**：
   - `collectContextData` 会将中途注入的 `<available_skills>` 列表提醒（`measureTailSkillListings`）和已追踪的 `skill` 工具正文返回（`consumeBilledSkillBody`）归入 `breakdown.skills` 而非 `breakdown.messages`。
   - 第二期在时间顺序列表中保留这些条目（还原模型真实看到的顺序），同时在对应 part 上标注 `billedCategory: 'skills'`，并同时返回 `estimatedTokens`（条目完整大小）与 `messagesBilledTokens`（计入 `breakdown.messages` 的贡献）。所有条目的 `messagesBilledTokens` 之和与 `breakdown.messages` 严格一致，消除“数字对不上”的困惑。
5. **筛选与排序**：
   - `filter`：`'all' | 'compressed' | 'reminder' | 'tool' | 'user_model'`。
   - `sort`：`'order'`（默认，按上下文窗口顺序）或 `'tokens_desc'`（按估算 token 降序，同值按 `index` 升序）。
   - 分页：`offset` + `limit`（默认 `50`，最大 `100`）。

### 6.3 界面布局、分页、排序与单条展开

- **顶部工具栏与诚实性提示**：
  - 展示当前上下文窗口总条目数、总估算 token、压缩前缀徽章（`compressedPrefixCount > 0` 时）与手动刷新按钮。
  - 醒目而克制的只读声明：“此处展示当前会话内存中的有效上下文窗口内容（已反映压缩、裁剪与系统提醒注入），不等同于具体模型服务商转换后的原始 HTTP 报文。”
- **控制条**：
  - 筛选切换（全部 / 压缩摘要 / 系统提醒 / 工具 / 对话消息）。
  - 排序切换（窗口顺序 / 占用从高到低）。
- **条目列表**：
  - 按页加载（每页 50 条 + 加载更多/分页控件），保障数百条消息在桌面和移动端都流畅渲染。
  - 每条卡片展示 `#index`、角色徽章、类型徽章、`estimatedTokens`（当 `messagesBilledTokens !== estimatedTokens` 时附“计入 Skills”小标记）、媒体占位标记（`hasMedia` 时）以及单行 `previewText`（≤ 240 字符）。
- **按需展开完整内容**：
  - 点击条目展开内联只读详情区（并可提供“在新标签页打开”次级操作），按需调用 `GET /session/:id/context-usage/item?category=messages&itemKey=<index>`。
  - 每次读取消息条目或单个 part 时都会携带已加载索引的 `snapshotRevision`；若内容摘要不再匹配，服务端按 404 拒绝读取，界面提示刷新而不是返回可能错位的消息。
  - 对于多 part 条目（如前置了 reminder 的用户轮次、或含多个 `functionResponse` 的条目），支持点击单个 part 以 `part=<partIndex>` 单独拉取，避免一个超大 part 挤占同条其他 part 的 `256 KiB` 限额。
  - 加载、失败和重试时保持片段按钮挂载，让键盘焦点停留在所选按钮。REST、ACP HTTP 和 ACP WebSocket 传递相同的快照版本。
  - 提供一键复制按钮，并在 `truncated === true` 时显示明确截断提示：`truncation: 'bytes'` 显示 `byteLength / totalBytes`，`truncation: 'elided'` 显示 `≥ byteLength`。

## 7. 关键设计决策与权衡

| 决策点                      | 选定方案                                                                                                                                    | 否决方案与理由                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 统计与正文传输分离          | 独立按需 `/context-usage/item`（及二期 `/context-usage/messages`）路由                                                                      | 给 `/context-usage` 加 `?includeContent=true` 会拖慢每次面板打开、刷新和压缩对账，还存在把数 MB 文本误写入 `/context` 对话快照的风险。 |
| 一二期共用单项正文接口      | 统一 `GET /session/:id/context-usage/item` 覆盖全部 8 类（一期实现前 7 类，二期开放 `category=messages`）                                   | 给二期另做一套正文接口会重复实现截断、媒体占位、UTF-8 边界处理、错误语义与前端预览链路。                                               |
| 指令文件内容来源            | 直接读取会话内存中的 `userMemory` 切片（旧 daemon 保留 `readContextInstructionFile` 回退）                                                  | 放开 `/file` 去读扩展或父目录会扩大文件系统沙箱边界，且磁盘文件可能已被后续编辑，偏离会话实际加载内容。                                |
| `systemPrompt` 附加层       | `collectContextData` 与预览器共用同一分层解析函数（基础提示词 + 可选媒体指引 + `appendSystemPrompt` + `SessionStart` 块）                   | 若只展示 `getMainSessionBaseSystemPrompt` 而隐藏 `--append-system-prompt` 或 `SessionStart` 钩子上下文，会误导排障用户。               |
| `autoMemory` 呈现方式       | 保持 `memoryFiles` 单条汇总行（`auto memory`），点击后分节预览（策略 + 按序展示的目录快照与增量）                                           | 把 `memoryFiles` 拆成多条合成行会破坏既有 `/context` 文本布局、CLI TUI 和 `contextCommand.test.ts` 断言，而概览价值提升有限。          |
| 国际化文案落位              | 独立 6 语模块 `context-inspector-messages.ts`，不进主 `i18n` 表                                                                             | `packages/web-templates` 文档导出渲染器会打包整个 Web Shell 主 `i18n` 表并设严格体积门；主表增字会无谓触碰导出包预算。                 |
| 前端组件后端中立            | 在 `ContextUsagePanel` / `ContextUsageMessage` / `contextUsageView.ts` 使用中立可选回调（`onInspectContextItem` / `onOpenContextMessages`） | 在 `ContextUsagePanel` 直接导入 `@qwen-code/sdk` 或 `client/daemon/*` 会破坏 `chat-core/boundary.test.ts` 与 Managed 宿主隔离。        |
| `<details><summary>` 内交互 | 单体分类的「查看」按钮放在非折叠行或严格阻止冒泡并设完整 ARIA                                                                               | 让整条 `<summary>` 触发预览会破坏键盘与触屏的展开/收起交互。                                                                           |

## 8. 约束与护栏

- **模块边界**：
  - `ContextUsagePanel.tsx`、`ContextUsageMessage.tsx` 与 `contextUsageView.ts` 必须保持**零 daemon 值导入**（`packages/web-shell/client/chat-core/boundary.test.ts` 必须全绿）。
  - `packages/cli/src` 生产代码导入 `@qwen-code/qwen-code-core` 必须精确到定义模块路径，不得从包根 barrel 导入（遵守 `eslint.legacy-core-barrel-imports.mjs`）。
  - 文件命名：`packages/cli` 的 `.ts` 文件用 `kebab-case.ts`，React 组件用 `PascalCase.tsx`。
- **导出包体积预算**：
  - 检查器新增文案放入独立 `context-inspector-messages.ts`（不进主 `i18n` 表），并尽量收敛 `ContextUsageMessage.tsx` 改动，确保 `packages/web-templates` 导出渲染器体积保持在阈值内。
- **Web Shell UI 原语与 React 18/19 兼容**：
  - 复用 `packages/web-shell/client/components/ui` 共享原语；任何涉及 ref 透传或 portal 的组件必须使用 `React.forwardRef` 与 `useWebShellPortalRoot()`。
- **路由归属与契约测试**：
  - 所有新增 daemon 路由明确归类为 `live-session-owner`，通过 `withOwnerReadSession` 挂载，登记到 `telemetry.ts`，并同步更新 `session-route-table.test.ts`。
  - 任何异常或未就绪状态严禁回退到 primary runtime。
- **禁止轮询**：
  - 一期只读预览标签与二期 `context_messages` 标签均不得引入定时轮询，仅响应手动刷新。
- **Managed 隔离不受影响**：
  - 两个新能力均为 `NO_MANAGED_EQUIVALENT`，Managed 页面行为与当前逐字节一致，不出现不可用控件。

## 9. 风险与缓解措施

| 风险                                                                    | 影响                                                               | 缓解措施                                                                                                                                                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 列表读取与点击查看之间会话状态变化（压缩、工具/Skill 变更、新轮次）     | 请求的 `itemKey` 或 `messages` `entryIndex` 失效（404 或索引偏移） | 一期使用语义稳定键（`declaration.name`、`server__tool`、`<kind>`、`<index>:<path>`），二期返回 `snapshotRevision`；收到 `404` 时温和提示“上下文已更新，请刷新”而非报错崩溃。                                            |
| 超大工具 schema、系统提示词或工具输出阻塞 daemon 或浏览器 DOM           | 渲染卡顿或内存飙升                                                 | 服务端强约束默认 `256 KiB` 上限与 UTF-8 安全截断；媒体一律占位不传 base64；二期消息索引强制分页（`limit <= 100`），正文严格按需单条读取。                                                                               |
| 二次会话或分屏标签读错主会话上下文                                      | 界面跨会话串数据                                                   | 将 `getContextUsageItem` 与 `getContextUsageMessages` 绑定到各自标签的 `sessionId` 和工作区客户端（对齐 `App.tsx` 中 `openContextUsagePanel` 与恢复逻辑），并在渲染前校验 `response.sessionId === requestedSessionId`。 |
| 分类行内「查看」按钮误触 `<details>` 折叠                               | 交互别扭或键盘操作异常                                             | 将「查看」按钮放在无子项的分类行（`System prompt`、`Messages`）或在头部按钮精确阻止冒泡，并以单测固定非折叠区域位置。本 PR 第一期验证仅覆盖单测；自动化 Playwright 桌面/移动与 Space/Enter 键盘测试延后到后续跟进。     |
| 第一期自动化 Playwright 桌面/移动浏览器验证延后                         | 键盘/焦点与视觉回归在本 PR 中仅依赖单测                            | 明确记录第一期验证仅覆盖单测；可用时手动执行浏览器冒烟流程，并将自动化 Playwright 桌面 + 移动套件（含 Space/Enter 键盘检查）登记为后续跟进。                                                                            |
| `packages/qwen` 子进程省略可选上下文明细字段                            | serve + `qwen` 子进程下缺少 Startup context 子行与 Skill tool 行   | 记录字段级对等缺口：`packages/qwen` 在实现前省略 `startupContextItems` 与 `skillToolDefinitionTokens` 且不声明 `sessionContextUsageItem`；两个协议字段仍保持可选，缺失字段时降级行为不变。                              |
| 存在 `appendSystemPrompt` / `SessionStart` 块时 `systemPrompt` 计数变化 | 若误改基础分支可能影响既有 `contextCommand.test.ts` 断言           | 仅在可选层非空时拼接计入；保持全部既有 `contextCommand.test.ts` 绿灯，并补充含 `appendSystemPrompt` / `SessionStart` 的专项用例。                                                                                       |
| 导出 HTML 转录意外打入检查器代码                                        | 触发 `packages/web-templates` 体积门失败                           | `ContextUsageMessage.tsx` 仅做最小增量（渲染可选 `startupContextItems` 及可选回调），新检查器组件与文案全部放在转录导出入口依赖图之外。                                                                                 |

## 10. 交付切片、验证计划与验收标准

### PR 1 — 第一期：非对话类上下文只读预览

**交付内容**：

- 共享模块 `context-inspector.ts` 与 `contextCommand.ts` 中的 `startupContextItems` 拆项。
- ACP 扩展方法 `qwen/status/session/context_usage_item` + `HYDRATING_ACP_EXT_METHODS` + `GET /session/:id/context-usage/item` + ACP-HTTP `_qwen/session/context_usage_item` + `telemetry.ts` + `session_context_usage_content` 能力（`NO_MANAGED_EQUIVALENT`）。
- `@qwen-code/acp-bridge`、`@qwen-code/sdk`（`DaemonClient` / `DaemonSessionClient`）与 `web-shell` daemon SDK 接线。
- `ContextUsageMessage` / `ContextUsagePanel` / `ArtifactPanel` / `App.tsx` 只读预览标签（含二次会话绑定与旧 daemon `readContextInstructionFile` 回退）+ 6 语 `context-inspector-messages.ts`。

**验证计划与验收标准（第一期）**：

- `packages/cli` 单测：
  - `context-inspector.test.ts` 与 `contextCommand.test.ts`：覆盖全部 7 类精确解析且与计费一致；扩展与父目录指令文件不走磁盘即可预览；`autoMemory` 分节展示策略、按发送顺序排列的快照与增量更新；`startupContext` 正确分类 6 种 kind（`mcp_instructions`、`agent_roster`、`environment`、`git_snapshot`、`deferred_tools`、`other`）；`maxBytes` 下的 UTF-8 安全截断；未知 key 解析为 `undefined`。
  - `acpAgent`、`idle-session-hibernation`、`serve` 路由测试（`session-route-table.test.ts`、次工作区归属隔离、ACP-HTTP dispatch）；路由层的 `400`（非法参数，包括未开二期前的 `category=messages`）与 `404`（未知 key）断言归属 `packages/serve/src/server.context-usage-item.test.ts`。
- `packages/sdk-typescript` 与 `packages/acp-bridge` 单测：
  - 能力表、`sessionContextUsageItem` 参数编码与错误透传。
- `packages/web-shell` 单测：
  - `ContextUsageMessage.test.tsx`、`ContextUsageMessage.neutral.test.tsx`、`ContextUsagePanel.test.tsx`、`ContextUsagePanel.source.test.tsx`、`ManagedContextUsagePanel.test.tsx`、`chat-core/boundary.test.ts`、`ArtifactPanel.test.tsx`、`ContextItemPreview.test.tsx`、`App.test.tsx`、`DaemonSessionProvider.open-scheduler.test.tsx`。
  - 验收：点击 7 类条目均能打开去重的只读标签；Managed 面板零下钻按钮；未声明 `session_context_usage_content` 的 daemon保留 `onOpenMemoryFile` 回退且隐藏不支持的查看入口；二次会话标签调用对应会话的读取器并拒绝不匹配的 `sessionId`。冷启动时先绑定操作再完成能力协商，仍应出现支持的查看入口。
- 浏览器验证（本 PR 第一期验证仅覆盖单测；自动化 Playwright 桌面 + 移动套件及 `Inspect` 的 Space/Enter 键盘检查延后到后续跟进）：
  - 可用时手动冒烟流程：打开上下文面板，依次展开 `Built-in tools`、`MCP tools`、`Instruction files`（含非工作区/扩展条目）、`Auto memory`、`Skills`、`Startup context` 并点击 `System prompt`；验证只读预览标签正确展示正文、语法格式、截断提示（截断场景）、复制与刷新，且不向对话流插入消息。
- 构建与门禁：`npm run build && npm run typecheck && npm run lint`，检查 `packages/web-templates` 导出渲染器体积，并完成连续两轮干净自审。

### PR 2 — 第二期：结构化 `messages` 上下文窗口检查器

**交付内容**：

- `context-inspector.ts` 中新增消息窗口投影与 `category=messages` 单条/单 part 读取。
- ACP 扩展方法 `qwen/status/session/context_usage_messages` + `HYDRATING_ACP_EXT_METHODS` + `GET /session/:id/context-usage/messages` + ACP-HTTP `_qwen/session/context_usage_messages` + `telemetry.ts` + `session_context_usage_messages` 能力（`NO_MANAGED_EQUIVALENT`）。
- Bridge、SDK 与 Web Shell daemon SDK 接线。
- `ContextMessagesPanel.tsx`（`ArtifactPanel` 的 `kind: 'context_messages'` 标签），从 `ContextUsagePanel` 的 `Messages` 行接线打开。

**验证计划与验收标准（第二期）**：

- `packages/cli` 单测：
  - 正确分类压缩前缀（`compressed_summary`、`post_compact_attachment`）、`system_reminder`、`task_notification`、`tool_call`、`tool_response`、`user`、`model` 与 `memory_recall` part。
  - 计费严格对齐：全部条目的 `messagesBilledTokens` 之和等于 `breakdown.messages`；尾部 skill 列表与已追踪 skill 正文保留在时间线内并标注 `billedCategory: 'skills'`。
  - 媒体安全占位（顶层与 `functionResponse.parts` 嵌套 `inlineData`/`fileData` 均输出占位文本，零 base64 泄漏）与 `thoughtSignature` 省略。
  - 筛选（`all` / `compressed` / `reminder` / `tool` / `user_model`）、排序（`order` / `tokens_desc`）、分页（`offset` / `limit`）以及单 part 下钻（`category=messages&itemKey=<index>&part=<partIndex>`）。
- `packages/web-shell` 单测：
  - `ContextMessagesPanel.test.tsx`、`ContextUsagePanel.test.tsx`、`ArtifactPanel.test.tsx`、`ManagedContextUsagePanel.test.tsx`、`chat-core/boundary.test.ts`。
  - 验收：无 `session_context_usage_messages` 时入口隐藏；分页、筛选、排序、过期 `404` 提示、截断提示、复制以及会话归属清理全部通过。
- 浏览器 E2E 验证（Playwright，桌面与移动视口）：
  - 从 `ContextUsagePanel` 打开 `Messages` 检查器，查看包含压缩摘要、系统提醒、工具调用/返回与媒体占位的会话；切换「窗口顺序 / 占用从高到低」、按「压缩摘要 / 工具」筛选、展开单条与单个 part，确认只读声明可见且无 base64 泄漏。
- 构建与门禁：`npm run build && npm run typecheck && npm run lint`，检查 `packages/web-templates` 导出渲染器体积，并完成连续两轮干净自审。

## 11. 开放问题

1. **第一期只读预览标签的去重粒度**：
   - _备选方案_：按条目去重（`context-item:${sessionId}:${category}:${itemKey}:${part ?? 'all'}`），或每会话仅复用单个只读预览标签（`context-item:${sessionId}`）。
   - _默认建议_：先采用按条目去重，与现有 `openMemoryFilePreview`（`memory-file:${absolutePath}`）行为保持一致，方便用户在多标签间对比两个 MCP 工具 schema 或两份指令文件；若后续反馈点多了标签过杂，再考虑单标签复用模式。
2. **`Skills` 下 Skill 工具声明的查看入口**：
   - _默认建议_：在面板中当 `skillToolDefinitionTokens > 0` 时，于 `Skills` 下提供一条轻量可查项（如 `skill tool schema`）或头部查看动作，让用户能完整解释 `breakdown.skills` 与单个 skill 行之和之间的差值，同时不改动 CLI `/context` 的文本输出。
3. **CLI `/context` 后续是否需要同步提供子命令（如 `/context inspect ...`）？**
   - PR 1 与 PR 2 保持聚焦在 Web Shell 不扩范围；但把逻辑沉淀在 `packages/cli` 的 `context-inspector.ts` 后，若后续需要给 CLI 加子命令可以直接复用，成本极低。
