# 精简持久化 `ui_telemetry` 并收敛元数据重锚

[English](slim-persisted-ui-telemetry.md) | [简体中文](slim-persisted-ui-telemetry.zh-CN.md)

- 状态：已实现（写侧剥离 `api_response.response_text`）；`tool_call.function_args` 保留（发现读侧消费者，见[CI 后的范围调整](#ci-后的范围调整)）；重锚收敛已审计并刻意保留（见[重锚边界](#重锚边界)）。
- 日期：2026-12-14。
- 范围：「大 Transcript 413 / 体积治理」系列的 PR 3。仅写侧。不改 Rust 源码或预编译二进制。

## 问题

剥离历史 `attribution_snapshot` 载荷（PR 1）后，真实长会话仍由 `system:ui_telemetry` 记录持续膨胀。实测会话 `e001ca26-5f7f-4603-a71d-33652bfed8f9` 中为 **52,131 条 / 54,994,466 字节（52.45 MiB）**，约占剩余转录三分之一。两个字段重复了已在别处持久化的内容：

- `qwen-code.api_response.response_text`——完整回复文本，已存于 `assistant` 消息。**没有任何读侧消费者**从转录回读它，故本 PR 从持久化镜像中移除。
- `qwen-code.tool_call.function_args`——完整工具参数，已存于前一条 `assistant` 的 `functionCall` part。这是更大的载荷（单条可达数十 KiB），但 checkpoint 恢复验收测试仍断言持久化记录上的它，故暂**保留**（见[CI 后的范围调整](#ci-后的范围调整)）。

本 PR 还审计 `custom_title` / `session_source` 的重锚节奏（`METADATA_REANCHOR_BYTES = 32 * 1024`）能否在不破坏目录尾部窗口契约的前提下收敛。

## 消费者审计

逐一核查了持久化 `system:ui_telemetry` 的全部读侧消费者，**含 `integration-tests/`**（首轮只扫 `packages/`，漏了 checkpoint 恢复测试；由 CI 暴露）以及 fork/branch 复制、rewind 与 resume 回放路径。下表列出每个消费者实际从转录回读的字段。

| 消费者                                                                                              | 从持久化 `uiEvent` 回读的字段                                                                                                                                                                                                                                                                                                                                        | 是否读 `function_args` / `response_text`？                 |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Rust `vendor/session-scan/src/usage.rs`（`parse_ui_event_object`、`apply_ui_telemetry_event`）      | `event.name`、`event.timestamp`、`execution_id`、`model`、`duration_ms`、`input/output/cached/thoughts/total_token_count`、`function_name`、`success`、`metadata.model_added_lines`、`metadata.model_removed_lines`；其余键一律 `skip_value`                                                                                                                         | 否                                                         |
| Rust `turn_projection.rs`                                                                           | `hook_lifecycle` 契约 + `prompt_id`；其余 `ui_telemetry` 透传/折叠                                                                                                                                                                                                                                                                                                   | 否                                                         |
| Rust `transcript_select.rs`                                                                         | `event.name`（生命周期判定）、hook 生命周期 id、`prompt_id`                                                                                                                                                                                                                                                                                                          | 否                                                         |
| Rust `prune.rs`（`p_prune_ui_telemetry`）                                                           | 非 hook 事件仅保留 `event.name` + `prompt_id`；`hook_lifecycle` 整体保留                                                                                                                                                                                                                                                                                             | 否                                                         |
| Rust `export.rs`                                                                                    | 仅 subtype 白名单                                                                                                                                                                                                                                                                                                                                                    | 否                                                         |
| `services/usageHistoryService.ts` → `telemetry/uiTelemetry.ts`（`UiTelemetryService`）              | `event.name`、`event.timestamp`、`execution_id`、`model`、`duration_ms`、token 计数、`function_name`、`success`、`decision`、`duration_attributed_ms`、`duration_overlap_ms`、`metadata.model_added_lines/removed_lines`、subagent 身份、`prompt_id`                                                                                                                 | 否                                                         |
| `services/session-transcript-reader.ts`                                                             | 将非生命周期 `uiEvent` 汇入 `UiTelemetryService` 回放（字段同上）                                                                                                                                                                                                                                                                                                    | 否                                                         |
| `services/session-turn-state.ts`                                                                    | `parseHookLifecycle` + `prompt_id`                                                                                                                                                                                                                                                                                                                                   | 否                                                         |
| `acp-bridge/src/transcript-replay.ts`（`parseTelemetryTiming`、生命周期解析器）                     | `event.name`、`duration_ms`、`response_id`、`prompt_id`、`subagent_id`、`call_id`、`function_name`、`status`、`started_at_ms`/`started_at`、`ttft_ms`、`first_visible_offset_ms`、`model`、`event.timestamp`、`execution_id`、`permission_classifier`；`parseTelemetryTiming` 明确把 `response_text`/`function_args` 留在原地（由 `transcript-replay.test.ts` 钉住） | 否                                                         |
| `cli/src/acp-integration/session/history-replayer.ts`                                               | 委托给 `transcript-replay.ts`                                                                                                                                                                                                                                                                                                                                        | 否                                                         |
| `utils/message-group-deletion.ts`（`telemetryRecordIdentity`）                                      | `permission_classifier`、`tool_api_overlap_adjustment`、`subagent_id`、`prompt_id`/`promptId`、`call_id`/`callId`                                                                                                                                                                                                                                                    | 否                                                         |
| `vscode-ide-companion/src/services/qwenAgentManager.ts`                                             | `event.name`、`function_name`、`status`、`duration_ms`、`status_code`                                                                                                                                                                                                                                                                                                | 否                                                         |
| `integration-tests/interactive/tui-checkpoint-restore.test.ts`                                      | 断言持久化 edit `tool_call` 的 `call_id`、`execution_status`、`status`、`success` **及 `function_args`**（初版与回放 edit）                                                                                                                                                                                                                                          | **是——`function_args`**                                    |
| `services/chat-recording-message-deletion.test.ts`                                                  | 断言被删 prompt 的遥测被移除、保留 prompt 的被留下；原用 `response_text` 作内容标记，**已迁移到 `response_id` 身份**，不再回读 `response_text`                                                                                                                                                                                                                       | 已迁移（不再读 `response_text`）                           |
| `services/session-fork-record-remap.ts`（`remapSystemPayloadForFork`）                              | fork / `/branch` 复制边界：重摊整个 `uiEvent`，重写 `prompt_id` / `promptId` / `sessionId`；本 PR 也在副本上应用精简辅助函数，源记录不变                                                                                                                                                                                                                             | 复制 `response_text`（现于边界精简）；保留 `function_args` |
| `services/chatRecordingService.ts`（`rewindRecording`）                                             | 从活动分支记录读取持久化 `hook_lifecycle` 的 `event.name`、`promptId`、`executionId`，使被移除的 hook 失效                                                                                                                                                                                                                                                           | 否                                                         |
| `services/sessionService.ts`（`replayUiTelemetryFromConversation`，恢复时由 `core/client.ts` 调用） | 把非生命周期持久化 `uiEvent` 回放到 `UiTelemetryService`（与用量路径相同的 token/计时字段）                                                                                                                                                                                                                                                                          | 否                                                         |
| `integration-tests/test-helper.ts`（`_parseToolLogsFromStdout`）                                    | 从**实时 OTel console stdout** 解析 `function_args`，非持久化镜像                                                                                                                                                                                                                                                                                                    | 仅实时，不受影响                                           |
| `agents/agent-transcript.ts`                                                                        | `tool_lifecycle` 的生产者（写侧）                                                                                                                                                                                                                                                                                                                                    | 不适用                                                     |
| `services/tokenUsageService.ts`                                                                     | 消费**实时** `ApiResponseEvent`，写自己的月度账本；不读持久化 `ui_telemetry`                                                                                                                                                                                                                                                                                         | 不适用                                                     |

OTel/RUM/span 路径（`telemetry/loggers.ts`、`log-to-span-processor.ts`、`qwen-logger.ts`）读的是**实时内存**事件而非持久化副本，且本就把 `function_args`/`response_text` 排除在 span/RUM 之外。本 PR 从不改实时事件，故它们不受影响。

### 剥离字段（仅持久化副本）

| 事件                     | 移除字段        | 安全依据                                        |
| ------------------------ | --------------- | ----------------------------------------------- |
| `qwen-code.api_response` | `response_text` | 重复 `assistant` 消息文本；无消费者从转录回读。 |

### 保留字段（逐字节）

- `tool_call.function_args`——仍被 checkpoint 恢复验收测试断言；保留至该消费者迁移到规范的 `assistant` `functionCall` 来源（后续）。
- 全部 token 计数、`duration_ms`、`duration_attributed_ms`、`duration_overlap_ms`、`started_at_ms`、`ttft_ms`、`generation_ms`、`first_visible_offset_ms`。
- 身份字段：`execution_id`/`executionId`、`call_id`/`callId`、`function_name`、`prompt_id`/`promptId`、`response_id`、`model`、`auth_type`、`status`、`success`、`decision`、subagent 身份、`permission_classifier`、`tool_api_overlap_adjustment`。
- `tool_call.metadata` diff 统计（小且为数值；`model_added_lines` / `model_removed_lines` 被 JS 与 Rust 用量路径共同消费）。
- `api_error` 整体保留：`error_message` 短小且与展示相关，`failure_reason` 是被消费的展示安全码；无大冗余载荷。
- `request_lifecycle`、`tool_lifecycle`、`hook_lifecycle` 契约整体保留（严格解析器，每个字段都被消费）。这些事件本就紧凑。

## 方案

新增纯函数 `packages/core/src/services/ui-telemetry-persistence-slim.ts`：

```ts
slimUiTelemetryEventForPersistence(uiEvent): PersistableUiTelemetryEvent
```

- 对 `api_response` 返回删除 `response_text` 后的**新对象**；对其余事件（含 `tool_call`）原样返回输入。
- **绝不 mutate 输入**，故实时事件仍以完整载荷喂给 OTel / RUM / UI 遥测流。仅持久化副本被精简。

`ChatRecordingService.recordUiTelemetryEvent()` 以一行包裹所存 `systemPayload.uiEvent` 完成委托；所有 gating/身份逻辑继续读原事件。`session-fork-record-remap.ts` 在 fork / `/branch` 复制边界应用同一辅助函数，使变更前记录被复制进新转录时也满足不变量（源记录不变）。该改动为 >5000 行文件的 +2/−1 行，在 diff-scoped TypeScript 文件体积守卫的 +30 净增预算内（静态清单已由 #20461 移除）。

## CI 后的范围调整

首版同时剥离 `function_args` 与 `response_text`（冻结语料 −6,903,041 字节）。CI 的 `tui-parity` 车道随后使 `integration-tests/interactive/tui-checkpoint-restore.test.ts`（H11a，三运行时）失败，签名 `expected undefined to deeply equal {…}`，落在读取持久化 edit `tool_call.function_args` 的断言（354 与 425 行）。该测试是 `function_args` 的真实读侧消费者，被只扫 `packages/` 的审计漏掉。

为遵守零回归硬原则，本版**保留 `function_args`**，仅剥离 `response_text`。移除 `function_args`（更大的收益）作为后续，把 checkpoint 恢复断言迁移到规范的 `assistant` `functionCall` 参数；本环境无法复验该真实模型交互 E2E，故刻意不在此做。

第二轮 CI（Linux unit shard 2/2）又使 `services/chat-recording-message-deletion.test.ts` 失败——它用持久化 `response_text` 值作为保留/删除的内容标记。由于 `response_text` 不再持久化，该单测**已迁移为按稳定的 `response_id` 身份断言删除/保留**（删除/保留遥测的意图不变），在精简生效下本地 20/20 通过。这是 `response_text` 唯一的持久化镜像消费者；其余 `response_text` 断言均针对实时事件/OTel 导出或断言「不含」，不受影响。

### 评审跟进（第 1 轮）

- **调用点钉住（R1-1）：** deletion 测试额外断言转录不含 `"response_text"`；回退录制器 slim 包裹会让它变红（变异见证：4 个 deletion 用例失败）。
- **fork / branch 复制边界（R1-3）：** `remapSystemPayloadForFork` 在把 `ui_telemetry` 复制进 fork / branch 时应用精简辅助函数（prompt-id 重映射与透传两条路径）；源转录不变且仍复制 `function_args`。新增 fork 测试钉住（变异见证：还原修复前 remap 使新 fork 测试变红）。
- **消费者表（R1-2）：** 补充 `session-fork-record-remap.ts`、`rewindRecording` 与 `replayUiTelemetryFromConversation` 三个读者。

## 重锚边界

`METADATA_REANCHOR_BYTES = 32 * 1024` 重锚 `custom_title` 与 `session_source`，使目录能在有界窗口内找到它们。审计确立本 PR **保持不变**的原因：

- `catalog.rs` 先从**尾部 64 KiB** 窗口读 `custom_title`，再回退头部 64 KiB 窗口，最后才回退 `.title.json` sidecar。`session_source` 从头部读（有界续读）并带尾部回退。对于标题/来源落在两个窗口之外且无 sidecar 的转录，周期重锚是唯一发现路径。
- `session_source` **没有 sidecar**。`chatRecordingService.test.ts`（「reanchors session source after more than the tail window is appended」）钉住了即便来源早早记录、在追加 65 KiB 后仍要重锚。移除会破坏该契约。
- `custom_title` 确有 sidecar，且两个目录读取方（Rust 与 JS 回退 `buildSessionListItemFromRecords`）都会回退到非 `prompt` 的 sidecar。因此对*周期*标题重锚做 sidecar 门控跳过原则上可行，**但**：
  - sidecar 把展示名截断到 256 码点（`MAX_DISPLAY_NAME_CHARS`），对更长标题并非权威；
  - `session-writer-lease.test.ts`（「restores and re-anchors a persisted title outside the active UUID chain」）在真实文件系统上钉住了**恢复强制**重锚——此时 sidecar 已匹配；没有新的录制器状态就无法区分强制锚与周期锚；
  - sidecar 门控跳过需要的恢复强制 bypass 是新的录制器状态；source 重锚另有上面的测试钉住（即便来源早早记录），故两者都不在本写侧精简 PR 范围内（行预算已非阻碍：diff-scoped 守卫允许 >5000 行文件净增最多 +30 行）。

决策：逐字节保留重锚（零回归）。后续可引入带显式恢复强制 bypass 的 sidecar 门控周期跳过（source 重锚按测试继续保留）。此处记录边界，而非静默破坏尾部窗口契约。

## 验证

- `npm run build --workspace=@qwen-code/qwen-code-core` 与 `npm run typecheck`。
- 新单测 `ui-telemetry-persistence-slim.test.ts`：剥离 `response_text`、保留 `function_args`、保留字段、不可变性、生命周期透传、`api_error` 透传、`structured_output` 参数保留。
- 调用点与 fork 钉住：`chat-recording-message-deletion.test.ts`（20/20，含不含 `"response_text"` 断言）、`sessionService.test.ts` fork 测试（forkSession 套件 51/51）与 `session-fork-record-remap.test.ts`（4/4，两条 remap 路径、不可变、`function_args` 保留、null 安全）。变异见证确认两条新断言在回退录制器 wrap / remap slim 时变红、还原后转绿。
- 消费者回归：`chatRecordingService.test.ts`、`chatRecordingService.customTitle.test.ts`、`chatRecordingService.autoTitle.test.ts`、`usageHistoryService.test.ts`、`message-group-deletion.test.ts`、`acp-bridge/transcript-replay.test.ts`、`cli/history-replayer` 与 Rust parity 测试。
- 本地真实环境验证（隔离 `QWEN_HOME`、假 OpenAI server、真实 CLI 进程）：录制一轮后持久化 `api_response` 不带 `response_text` 且保留 `read_file` 的 `tool_call.function_args`；往源转录注入旧版 `response_text` 后运行真实 `--resume <sid> --fork-session`，fork 副本的 `api_response` 不含它而源仍保留该标记；随后真实 `--resume` 退出码 0（覆盖 resume 回放路径）。
- 真实语料 A/B（`e001ca26-…` 的**冻结快照**，160.46 MiB，sha256 `b07ecfb41c819ec1961e2a654987f1e84ce0f5b9d27c090c408687cc0cadf906`；源会话是活的，故先复制一份以保证可复现）：「改后」臂把每条持久化 `uiEvent` 过一遍生产辅助函数；两臂各跑全部读取方。

### 实测 A/B（真实会话 `e001ca26-…` 的冻结快照）

| 指标                                        | 改前                    | 改后        | 差值                  |
| ------------------------------------------- | ----------------------- | ----------- | --------------------- |
| 总 `.jsonl` 字节                            | 168,256,249             | 167,161,080 | −1,095,169（−0.651%） |
| `ui_telemetry` 字节                         | 54,994,466              | 53,899,297  | −1,095,169（−1.991%） |
| `ui_telemetry` 记录数                       | 52,131                  | 52,131      | 0（记录数不变）       |
| `tool_call` / `api_response` / 生命周期记录 | 11,296 / 5,472 / 34,551 | 相同        | —                     |

等价性（改前 vs 改后，逐字段）：

- 往返保真：52,131 / 52,131 条 `ui_telemetry` 行除被移除的 `response_text` 外逐字节重序列化一致（0 异常）。
- Rust `summarize-usage`：一致（排除文件专属快照令牌）。样本：7 个模型、11,296 次工具调用（10,698 成功 / 598 失败）、34,062 行新增 / 4,700 行删除、6,284 个请求 execution id。
- JS `UiTelemetryService.getMetrics()`：一致。
- ACP 回放（`createTranscriptReplayMachine`，`includeTiming: true`）：投影 69,287 条记录，**0 处 emission 不一致**；两臂各 17,549 个 timing frame，hook/tool/request 生命周期更新一致（两臂各 9,208 条 hook 生命周期事件）。

## 约束 / 兼容性

- 不改 Rust `packages/core/vendor/session-scan/**` 或四枚预编译二进制。
- 不改 `recordToolResult`（PR 4）、压缩器 / `sessions` 命令 / `session-compact.ts`（PR 1）、`packages/web-shell/**`（PR 2）。
- 既有转录不动；仅新持久化的记录被精简。读取方容忍缺失的 `response_text`，故新旧记录共存。
