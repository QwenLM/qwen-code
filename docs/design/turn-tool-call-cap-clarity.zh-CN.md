# 单轮工具调用上限错误归因、诊断摘要与 Web Shell 快捷恢复

[English](./turn-tool-call-cap-clarity.md)

- **状态：** 草稿
- **影响范围：** `packages/core`、`packages/sdk-protocol`、`packages/acp-bridge`、`packages/cli`、`packages/serve`、`packages/web-shell`

## 问题背景

当用户未配置 `model.maxToolCallsPerTurn` 时，`Config` 会回落到默认安全上限 `DEFAULT_MAX_TOOL_CALLS_PER_TURN = 1000`，且该配置项在设置弹窗中默认隐藏（`showInDialog: false`）。然而 `TurnToolCallCap` 与 ACP daemon 侧的工具循环守卫（`recordDaemonToolCalls`）在命中上限时，无论用户是否显式设置过该项，此前一律上报 `LoopReason.EXPLICIT_CAP`。

在真实生产会话（`8ce79b0f-c1ad-4a8a-b021-83658514a600`）中，这引发了四个叠加问题：

1. **归因错误与误导：** CLI 与 Web Shell 对从未配置过 `model.maxToolCallsPerTurn` 的用户报错称“达到了 `model.maxToolCallsPerTurn` 设定的上限，请在设置中调高上限”——用户不仅在设置弹窗里找不到该项，在模型重复读取空转时盲目调高上限反而更危险。
2. **缺少诊断摘要：** 用户和父会话（`create_sub_session`）无法一眼判断是大型任务确实需要分轮继续，还是模型在只读空转（例如单文件反复 `read_file` 161 次且 0 次写入）。
3. **父会话错误信息丢语义：** 子会话暂停后，父会话仅收到泛化文本（`sub-session dispatch failed: Tool-call loop protection stopped this turn...`），在 `turn_result` 与父会话通知中丢失了真实停止原因与工具分布。
4. **Web Shell 缺少安全快捷恢复入口：** 出于安全考虑，`loop_detected` 保持不可盲目重试（`isRetryableTurnErrorKind` 返回 `false`），但用户缺少一键切入收敛续做或汇总当前进展的快捷动作。

## 目标

- 在 Core、ACP `Session`、Hosted Harness、CLI 与 Web Shell 全链路准确区分默认安全上限（`default_cap`）与用户显式配置上限（`explicit_cap`）。
- 为每次 `turn_tool_call_cap` 停止采集轻量、确定性的单行诊断摘要（`toolCallSummary`），保持协议字段扁平，且不向远端遥测泄露文件名。
- 沿 `LoopStopDetail`、ACP `RequestError.data`、`acp-bridge` `turn_error`、`sdk-protocol`（`DaemonTurnErrorData` / `DaemonLoopStop`）、`turn_result` 与 `create_sub_session` 父会话汇报链路端到端透传 `loopReason: 'default_cap'` 和 `toolCallSummary`。
- 修正 CLI 与 Web Shell 全部 6 种语言的提示文案，并在可交互的 Web Shell `turn_tool_call_cap` 停止卡片上提供两个安全的输入框填入快捷动作（**继续实施**、**汇总当前进展**），同时避免增加静态 HTML 导出渲染器包体积。

## 非目标

- 85% 预算预警或自动 wind-down 收尾轮次（属于后续切片）。
- microcompaction、上下文清理或 LLM 传输层改造。
- 修改 `isRetryableTurnErrorKind` 使 `loop_detected` 盲目重放原始 prompt。
- 将 `model.maxToolCallsPerTurn` 暴露到设置弹窗中。

## 设计方案

### 1. 区分默认上限与显式配置

- `Config`（`packages/core/src/config/config.ts`）记录 `maxToolCallsPerTurnExplicit = params.maxToolCallsPerTurn !== undefined && params.maxToolCallsPerTurn !== null`，并提供 `isMaxToolCallsPerTurnExplicit(): boolean`。
- `LoopReason`（`packages/core/src/telemetry/types.ts`）新增 `DEFAULT_CAP = 'default_cap'`。
- 在 `packages/core/src/services/turn-tool-call-cap.ts` 提供共用函数 `resolveTurnToolCallCapReason(config, limit)`：当 `config.isMaxToolCallsPerTurnExplicit()` 为 `true` 时返回 `LoopReason.EXPLICIT_CAP`（仅对未实现该方法的极简单测 mock 回退为 `limit !== DEFAULT_MAX_TOOL_CALLS_PER_TURN`），否则返回 `LoopReason.DEFAULT_CAP`。
- `TurnToolCallCap`（供 `client.ts`、`agent-core.ts`、`hosted-turn-tool-call-cap.ts` 共用）与 ACP `Session.ts`（`recordDaemonToolCalls`）统一复用该函数。

### 2. 轻量诊断摘要（`toolCallSummary`）

- `LoopStopDetail` 新增可选扁平字段：`toolCallSummary?: string`。
- 在 `packages/core/src/services/turn-tool-call-cap.ts` 新增轻量统计器 `TurnToolCallStats`：
  - 统计各工具调用次数，取次数最高的 Top 2（次数相同时按工具名字典序稳定排序）。
  - 统计写入类工具次数（`edit` 与 `write_file`）。
  - 按路径统计 `read_file` 调用次数（读取 `file_path`、`absolute_path` 或 `path`，最多跟踪 2,048 个不同键）；仅当单个文件最高重复次数 `>= 3` 时展示，输出清洗后的文件 basename（不暴露完整目录路径）。
- 格式化为中立、简洁的单行技术摘要，例如：
  `read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161`
- `TurnToolCallCap` 同时维护 `committedStats` 与 `attemptStats`，在流式重试事件（`LlmEventType.Retry`）时清空 `attemptStats`，避免作废尝试污染摘要。
- **隐私边界：** `toolCallSummary` 不写入远端 `LoopDetectedEvent` 遥测 / RUM 属性（避免上报工作区文件名）；远端遥测仅继续上报 `loop_reason`（现可准确区分 `default_cap` 与 `explicit_cap`）、`tool_call_count` 与 `tool_call_limit`。

### 3. 端到端透传与父会话汇报

| 层级                                                                            | 变更内容                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/sdk-protocol`                                                         | 为 `DaemonTurnErrorData` 与 `DaemonLoopStop` 增加 `toolCallSummary?: string`；在 `parseDaemonLoopStop` 中解析透传。                                                                                                                                                      |
| `packages/acp-bridge`                                                           | 从 JSON-RPC 错误 `data` 提取 `toolCallSummary` 并随 `turn_error` 事件发布。                                                                                                                                                                                              |
| `packages/cli`（`Session.ts`）                                                  | 在 `DaemonToolLoopState` 中维护 `TurnToolCallStats`，在 `RequestError.data` 中上报 `DEFAULT_CAP`/`EXPLICIT_CAP` 与 `toolCallSummary`，并对 `TURN_TOOL_CALL_CAP` 使用 `formatLoopDetectedMessage` 生成错误消息，使落盘 `turn_result` 与 bridge 终态保留完整上下文。       |
| `packages/serve`（`hosted-turn-tool-call-cap.ts`、`observation-routes.ts`）     | 在 `hostedLoopStopMessage` 中区分 `default_cap` / `explicit_cap` 并展示 `toolCallSummary`，同时在 Hosted Harness 的 `turn_error` 事件信封中透传 `toolCallSummary`。                                                                                                      |
| `packages/serve`（`create-sub-session.ts`、`create-sub-session-turn-error.ts`） | 对 `turn_error` 事件与 `sendPrompt` 拒绝结果（`turnOutcome` / `turnError`）中的结构化 `turn_tool_call_cap` 停止生成清晰可读的父会话提示，明确给出停止原因、`toolCallSummary` 以及子会话仍打开可继续发送后续指令的说明，不再将其误包装为 `sub-session dispatch failed:`。 |

### 4. CLI / Web Shell 文案与快捷恢复按钮

- **CLI（`packages/cli/src/utils/loop-detected-message.ts`）：**
  - `default_cap`：说明本轮命中默认单轮安全上限（`N tool calls`），有摘要时展示 `Tool calls: <summary>.`，建议继续发送后续指令或在 `settings.json` 中配置 `model.maxToolCallsPerTurn`（设为 0 可关闭）。
  - `explicit_cap`：说明命中 `model.maxToolCallsPerTurn` 设置的上限（`N`），有摘要时一并展示，并明确指向 `settings.json`。
- **Web Shell（`localizedMessages.ts`、`transcriptToMessages.ts`、`managed-session-messages.ts` 及 6 套语言包 `en` / `zh-CN` / `zh-TW` / `ja` / `ru` / `ar`）：**
  - `default_cap` 使用 `error.loopDetected.defaultCap`（说明命中默认安全上限并建议续指令推进或先汇总，不误导用户去设置弹窗查找）。
  - `explicit_cap` 使用 `error.loopDetected.explicitCap`（明确说明可在 `settings.json` 中调整 `model.maxToolCallsPerTurn`）。
  - 携带 `toolCallSummary` 时，在错误文本次行拼接本地化诊断摘要（`error.loopDetected.toolCallSummary`），展示和复制按钮均包含该诊断信息。
  - 在 daemon 与 Managed 转录适配器中保留 `DaemonSystemMessage.data.loop`，同时保持 `isRetryableTurnErrorKind('loop_detected') === false`。
- **快捷恢复动作（`SystemMessage.tsx`、`MessageItem.tsx`、`MessageList.tsx`、`DaemonTranscriptViewport.tsx`、`ChatSurface.tsx`、`App.tsx`）：**
  - 在可交互的 `turn_tool_call_cap` 停止卡片上（仅在提供 `onInsertPrompt` 且非只读、非历史回放、非写入受阻、非静态导出场景时），使用共享 `<Button>` 渲染两个轻量动作：
    1. **继续实施**（`variant="outline"`）：向输入框填入收敛继续指令并聚焦。
    2. **汇总当前进展**（`variant="ghost"`）：向输入框填入不继续调工具、仅总结已确认结论与剩余步骤的指令并聚焦。
  - **HTML 导出包体积控制：** 交互按钮 JSX 在组件分支点内联通过 `typeof __QWEN_HTML_EXPORT__ === 'undefined' && import.meta.env.MODE !== 'transcript'` 门控，4 个交互按钮与提示词 i18n 键在 EN/ZH-CN/ZH-TW/JA/RU 语言包中通过 `import.meta.env.MODE === 'transcript'` 裁剪（阿拉伯语放在 `ar-interactive.ts`），对静态导出渲染器零体积增量；仅静态导出视图本身需要展示的 `defaultCap` / `toolCallSummary` / `explicitCap` 文案计入 `packages/web-templates/src/export-html/build.mjs` 体积账本。

## 关键决策与权衡

- **快捷恢复采用“填入输入框并聚焦”而非直接发送：** 与 Web Shell 现有安全交互模式（`LocalFilesPanel`、`FollowupSuggestions`、`WelcomeSuggestions`、`DataResultCard`）一致，方便用户在发送前检查、微调指令或先切换模型。
- **摘要仅展示 basename 且不进入远端遥测：** 既能让用户和父会话一眼看出是否陷入单文件重复读取，又避免暴露绝对路径或将工作区文件名上报至 RUM 遥测。
- **维持 `loop_detected` 不可重试：** 达到 1000 次工具调用上限后盲目重放原始 prompt 通常只会复现同款失控，引导发送收敛后续指令更安全。

## 风险与范围说明

- **`packages/qwen` 对等性：** 新版 ACP 子进程 `packages/qwen` 尚未实现 `maxToolCallsPerTurn` 与 `turn_tool_call_cap`。由于 `loopReason: 'default_cap'` 与 `toolCallSummary` 均为可选增量字段，daemon、`acp-bridge` 与 Web Shell 在子进程未提供这些字段时会优雅降级；后续在 `packages/qwen` 补齐该上限能力时应沿用相同契约。
- **向后兼容：** 旧版 daemon 或不含 `loopReason` / `toolCallSummary` 的历史记录均沿既有兜底分支正常渲染。

## 验收标准

1. 未配置 `model.maxToolCallsPerTurn` 时，`isMaxToolCallsPerTurnExplicit()` 返回 `false`，Core `TurnToolCallCap`、ACP `Session.ts` 与 Hosted Harness 均上报 `LoopReason.DEFAULT_CAP` 与 `toolCallSummary`。
2. 显式配置 `model.maxToolCallsPerTurn`（包括显式设为 `1000`）时，`isMaxToolCallsPerTurnExplicit()` 返回 `true`，上报 `LoopReason.EXPLICIT_CAP` 与 `toolCallSummary`。
3. `toolCallSummary` 正确汇总 Top 2 工具、写入次数（`edit`/`write_file`）及最高重复 `read_file` 文件名（仅 `>= 3` 次），且流式重试作废的尝试不计入统计。
4. `acp-bridge` 与 `sdk-protocol` 完整透传 `loopReason` 与 `toolCallSummary`；`create_sub_session` 向父会话清晰汇报停止原因、工具分布与可继续指引。
5. CLI 与 Web Shell 全部 6 种语言均正确区分 `default_cap` / `explicit_cap` 并展示 `toolCallSummary`；Web Shell 仅在可交互的 `turn_tool_call_cap` 错误卡片显示两个输入框填入按钮，且 `loop_detected` 保持不可重试。
6. `npm run build`、`npm run typecheck`、受影响包的定向 `vitest` 单测、Web Shell i18n/导出守卫测试以及 lint 全部通过。
