# Tool Span 关联标识与结构化元数据

[English](2026-12-12-tool-span-correlation-metadata.md) | [简体中文](2026-12-12-tool-span-correlation-metadata.zh-CN.md)

状态：已实现（QwenLM/qwen-code#20045 的 PR 1），2026-12-12。

## 1. 问题与现状

在 Hosted Managed Agent 会话（以及 CLI 与 ACP 路径）中，导出的工具调用 span 目前存在以下缺口，导致无法可靠关联与诊断：

1. **Tool span 缺少归属 Prompt ID**：`qwen-code.interaction` 与 `qwen-code.llm_request` 都写入了 `qwen-code.prompt_id`，但 `packages/core/src/telemetry/session-tracing.ts` 中的 `startToolSpan`、`startToolExecutionSpan` 和 `startToolBlockedOnUserSpan` 并未将 `qwen-code.prompt_id` 写入 span 属性。当父 interaction span 不可读时，消费端只能退回从下游 `tool_result_injected` 事件恢复关联，而未注入结果的终态调用根本没有该事件。
2. **早期失败、拒绝、取消调用缺少 tool span**：
   - 在 Hosted Harness（`packages/cli/src/serve/hosted-workspace-tool-tracing.ts` 与 `hosted-workspace-tool-turn.ts`）中，`finishToolSpan` 和 `finishUnstartedCall` 在未调过 `ensureToolSpan` 时会静默返回，`refuseBatch` 则完全不产出 tool span。
   - 在 `CoreToolScheduler`（`packages/core/src/core/coreToolScheduler.ts`）中，在 `validating` 之前被拒或失败的调用（L1 权限拒绝、未知工具、`CodeModeOnly` 拒绝、无 PreToolUse hook 时的参数校验失败）从未创建 `qwen-code.tool` span。
   - 在 ACP `Session`（`packages/cli/src/acp-integration/session/Session.ts`）中，在工具解析前早退的调用（未知工具、被禁用的 `tool_call` 桥接、前置取消等）不产出 tool span。
3. **缺少结构化 MCP 身份与审批结果**：
   - Hosted MCP 对模型暴露哈希后的工具名（`mcp_<32hex>`），且 `HostedToolSpanTracker` 仅写了 `tool.call_id`（缺少 `gen_ai.tool.call.id`、MCP server 身份、远端工具名与 `tool.failure_kind`）。
   - `CoreToolScheduler` 与 ACP `Session` 仅在 `ToolCallEvent` 日志事件上记录 `tool_type` / `mcp_server_name`，未写入 `qwen-code.tool` span。
   - 审批结果目前只存在于子 span `qwen-code.tool.blocked_on_user` 上，自动放行、策略直接拒绝、hook 拦截和分类器拦截在 `qwen-code.tool` 上均缺少结构化审批元数据。

## 2. 目标与范围边界

### 目标

- 在所有 `qwen-code.tool`、`qwen-code.tool.execution` 与 `qwen-code.tool.blocked_on_user` span 上写入 `qwen-code.prompt_id`（显式传入，或从父工具、子 Agent、interaction 上下文继承）。
- 在 Hosted Harness、`CoreToolScheduler` 与 ACP `Session` 中，为所有完成、失败、拒绝、取消及嵌套工具调用产出携带稳定调用 ID（`tool.call_id`、`gen_ai.tool.call.id`，嵌套时附带 `tool.parent_call_id` / `tool.source`）的 `qwen-code.tool` span，覆盖无 result-injection 事件的调用。
- 在 `qwen-code.tool` 上按需保留低基数结构化元数据：
  - MCP 身份：`tool.type`（`"native"` | `"mcp"`）、`mcp.server.name` 与 `mcp.tool.name`。
  - 审批结果：`tool.approval.outcome` 与可选 `tool.approval.source`。
- 在 `docs/developers/development/telemetry.md` 中同步文档化新增属性。

### 非目标（在 #20045 的后续 PR 中独立处理）

- 扩展 `managed-agent-server` / WebShell 的 `getWebShellToolDetails`（PR 3）。
- 为模型请求尝试增加展示安全的失败原因码与 `LogToSpanProcessor` 验证（PR 2）。
- 改变默认敏感属性过滤策略（`telemetry.includeSensitiveSpanAttributes` 维持默认 `false`）。

## 3. 设计方案

### 3.1 Core `session-tracing.ts` 契约

1. **Prompt ID 解析与继承**：
   - `qwen-code.prompt_id` 优先取显式 `promptId`，否则依次回退至父 `SpanContext` 属性（`qwen-code.prompt_id`、子 Agent 下的 `qwen-code.subagent.invoking_request_id`，以及 `interactionParentCtx['qwen-code.prompt_id']`）。
   - 在 `qwen-code.tool`、`qwen-code.tool.execution`（`StartToolExecutionSpanOptions` 支持可选 `promptId`）与 `qwen-code.tool.blocked_on_user`（attrs 支持可选 `prompt_id`）上写入 `qwen-code.prompt_id`。
   - 将 `qwen-code.prompt_id` 保存到 `SpanContext.attributes`，即使外层 interaction span 已结束，嵌套工具与执行/阻塞子 span 仍可稳定继承。

2. **结构化审批与失败元数据**：
   - 新增闭集类型：
     - `ToolApprovalOutcome`：`'proceed_once' | 'proceed_always' | 'auto_approved' | 'modify' | 'cancel' | 'denied' | 'expired' | 'parked' | 'aborted' | 'error'`
     - `ToolApprovalSource`：`ToolBlockedSource | 'policy'`（`'cli' | 'ide' | 'user' | 'hook' | 'auto' | 'policy' | 'system'`）
     - `ToolFailureKind`：由 `packages/core/src/telemetry/constants.ts` 中 `TOOL_FAILURE_KIND_*` 常量构成的闭集联合类型。
   - 新增 `setToolSpanApproval(span, outcome, source?)`，写入 `tool.approval.outcome` 与可选 `tool.approval.source`。
   - 扩展 `endToolSpan` 的 `ToolSpanMetadata`，新增可选 `failureKind`（`ToolFailureKind`）、`errorType`（`string`）、`approvalOutcome`、`approvalSource`：
     - 非取消失败且提供 `failureKind` 时，写入 `tool.failure_kind = failureKind` 且 `error.type = errorType ?? failureKind`。
     - 提供 `approvalOutcome` 时，写入 `tool.approval.outcome`（及可选 `tool.approval.source`）。
   - 保持 parked 等待语义不变：Hosted 审批挂起时 `qwen-code.tool.blocked_on_user` 记录 `decision: 'parked', source: 'system'`，`qwen-code.tool` 仍以无终态结果结束（`endToolSpan(span)`）。

3. **结构化 MCP 元数据**：
   - 所有调用方在 `startToolSpan` 上写入 `tool.type`（`'native'` 或 `'mcp'`）；对于 MCP 工具同时写入 `mcp.server.name`（Core/ACP 取 `DiscoveredMCPTool.serverName`，Hosted 取 `serverId`）与 `mcp.tool.name`（Core/ACP 取 `DiscoveredMCPTool.serverToolName`，Hosted 取远端工具名）。

### 3.2 Hosted Harness（`hosted-workspace-tool-tracing.ts`、`hosted-workspace-tool-turn.ts`）

- `HostedToolSpanTracker.ensureToolSpan` 写入 `tool.call_id`、`gen_ai.tool.call.id`（`providerCallId ?? callId`）、可选 `tool.parent_call_id` / `tool.source`、`tool.type` 及 MCP 身份（`mcp.server.name`、`mcp.tool.name`），同时覆盖新批次、恢复批次以及计划模式拒绝的 MCP 批次（在计划模式拒绝覆写 `input` 前即从 `mcpInput` 提取 `spanMeta`）。
- 在 `HostedToolSpanTracker` 上新增 `recordApproval(callId, outcome, source?, failureKind?)` 及语义辅助方法（`recordHookBlock`、`recordPermissionDeny`、`recordAskOutcome`）：若 span 已打开则立即写入，否则暂存至 `ensureToolSpan` 打开时写入，避免自动放行的调用过早开 span 或在前序兄弟调用 park 时泄漏未结束 span。
- 覆盖所有 Hosted 审批决策点：策略拒绝（`'denied'`, `'policy'`）、PreToolUse/PermissionRequest hook 拦截（`'denied'`, `'hook'`）、无审批策略时的 PreToolUse `ask`（`'denied'`, `'policy'`, `'non_interactive_denied'`）、auto 分类器拦截（`'denied'`, `'auto'`）、超时/未响应含命令阶段审批超时（`'expired'`, `'system'`, `'permission_denied'`）、`runApprovalWait` / `ask` 的人工/自动结果（`'proceed_once'`/`'auto_approved'`/`'cancel'`/`'expired'`/`'aborted'`），以及自动放行路径（`'auto_approved'`, `'policy'`/`'hook'`/`'auto'`）。
- 确保所有未启动终态调用均产出 `qwen-code.tool` span，并在 `refuseBatch` 中保留已缓冲的 hook 归因：`refuseBatch`、整批拒绝、单条拒绝与 `finishUnstartedCall` 经由 `finishRefusedBatch` / `finishRefusedRequest` / `finishUnstartedCall` 先 `ensureToolSpan` 再以准确的 `failureKind`、`approvalOutcome`、`approvalSource` 和 `cancelled` 状态结束 span。

### 3.3 `CoreToolScheduler` 与 ACP `Session` 对齐

- **`packages/core/src/core/coreToolScheduler.ts` + `tool-span-helpers.ts`**：
  - 允许 `openToolSpan` 接受可选 `tool`（覆盖注册表查找前即被拒的调用），从 `DiscoveredMCPTool` 或 `toolRegistry.getMcpToolIdentity(canonicalName)` 填充 `tool.type`、`mcp.server.name`、`mcp.tool.name`。
  - 对 `prepareToolCall` / `finishToolCall` 中早退失败、被拒、取消的调用补齐 tool span 并终结，同时记录已在 `applyPreToolUse` 中终结的 callId 防止重复创建 span；`enter_plan_mode` 同批兄弟调用跳过记为 `plan_mode_blocked` 且不附带审批拒绝结果。
  - 在 `setToolCallOutcome`、`finalizeBlockedSpan`（将 `ProceedOnce`、`ProceedOnceAndSwitchToDefault`、`RestorePrevious` 统一映射为 `'proceed_once'`）、`applyPreToolUse` 拦截与各类策略/计划/非交互/后台拒绝分支向 `toolSpan` 与 `qwen-code.tool.blocked_on_user` 写入一致的 `tool.approval.outcome` / `tool.approval.source`。
- **`packages/cli/src/acp-integration/session/Session.ts` + `session-tool-span.ts`**：
  - 在 `startToolSpan` 上补全 `tool.type`、`mcp.server.name`、`mcp.tool.name`。
  - 当 `earlyErrorResponse` 在工具解析前触发（`TOOL_NOT_REGISTERED`、`CodeModeOnly` 拒绝、禁用 `tool_call` 桥接、前置取消等）时产出并终结 `qwen-code.tool` span；并将 `UNHANDLED_EXCEPTION` 映射为 `tool_exception`、`EXECUTION_TIMEOUT` 映射为 `timeout`、`PostToolUse` 中止映射为 `post_hook_stopped` 同时保留原有审批结果。
  - 在自动放行、策略/hook/计划拒绝与用户确认分支记录 `tool.approval.outcome` / `tool.approval.source` 及 `failureKind`。

## 4. 约束与风险

- **不引入敏感载荷泄露**：新增属性均为低基数 ID、server/工具名、失败类型与审批结果枚举；参数与结果载荷仍严格受 `telemetry.includeSensitiveSpanAttributes`（默认 `false`）门控。
- **防止重复或泄漏 span**：`CoreToolScheduler` 避免对 `applyPreToolUse` 已关闭的调用重复建 span；`HostedToolSpanTracker` 缓冲非阻塞审批结果，避免兄弟调用 park 时残留打开 span。
- **Core 导入规范**：`packages/cli` 生产代码仅从 `@qwen-code/qwen-code-core/telemetry/session-tracing.js` 与 `@qwen-code/qwen-code-core/telemetry/constants.js` 直接导入，不从 core 根目录导入。

## 5. 验证计划与验收标准

- `npm run build && npm run typecheck` 与 `node scripts/ts-file-size-ratchet.mjs` 全部通过。
- 单元测试覆盖：
  - `session-tracing.tool-metadata.test.ts`（及现有 `session-tracing.test.ts` 回归验证）：`tool`、`tool.execution`、`tool.blocked_on_user` 上的 `qwen-code.prompt_id`（无 interaction 父 span 独立调用、嵌套工具/执行/阻塞继承、子 Agent `invoking_request_id` 继承）；`setToolSpanApproval`、`endToolSpan` 的 `failureKind` / 显式 `errorType` 覆盖 / `approvalOutcome` / `approvalSource` 与取消 span 的 UNSET 状态。
  - `hosted-workspace-tool-tracing.test.ts`：tracker 侧完成的 MCP span 元数据（`qwen-code.prompt_id`、`tool.call_id`、`gen_ai.tool.call.id`、`tool.parent_call_id`、`tool.source`、`tool.type='mcp'`、`mcp.server.name`、`mcp.tool.name`）、`runExecution` 抛异常（`tool_exception`）、命令阶段审批超时（`expired` / `system` / `permission_denied`）、未启动拒绝/取消调用与已放行配额拒绝（`tool_error`）；turn 侧 `HostedWorkspaceToolTurn` 校验拒绝、策略拒绝、计划模式下哈希 MCP 调用保留 `mcp.server.name`/`mcp.tool.name`、`refuseBatch` 在非法 Unicode 兄弟调用下保留 PreToolUse hook 归因，以及无审批策略时 PreToolUse `ask` 记为 `policy` / `non_interactive_denied`。
  - `hosted-harness-telemetry.test.ts`：端到端 Hosted turn 审批等待（`qwen-code.tool.blocked_on_user`）、parked 行为，以及 `qwen-code.tool` 上的 `qwen-code.prompt_id` / `tool.approval.outcome`。
  - `core-tool-scheduler-span-metadata.test.ts`（及现有 `coreToolScheduler.test.ts` 回归验证）：完成的 MCP tool span 与嵌套 `parent_call_id` + `prompt_id`、早退 L1 拒绝 MCP 与未知工具 span、`cli`/`ide` 来源下的确认结果映射表（`ProceedOnce`、`ProceedOnceAndSwitchToDefault`、`RestorePrevious`、`ProceedAlways`、`ProceedAlwaysServer`、`Cancel`）、PreToolUse 拦截与 PermissionRequest 放行/拒绝的 hook 来源，以及 `enter_plan_mode` 同批兄弟跳过（`plan_mode_blocked`）。
  - `session-tool-span-metadata.test.ts`（及现有 `session-tools.test.ts` 回归验证）：未知工具早退 span、MCP 身份与审批结果、L1 禁用工具拒绝、抛异常 `tool_exception`、`PostToolUse` 中止（`post_hook_stopped` 并保留审批结果），以及 PreToolUse 拦截与 PermissionRequest 放行的 hook 来源。
