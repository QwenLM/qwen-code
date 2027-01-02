# Microcompaction 窗口动态阈值、可读清理占位符与重读抖动提醒

[English](microcompaction-thrashing-guard.md) | [简体中文](microcompaction-thrashing-guard.zh-CN.md)

## 问题与背景

在一次 1M 上下文窗口模型的长生产会话（`8ce79b0f-c1ad-4a8a-b021-83658514a600`）中，三项相互耦合的行为构成了正反馈死循环：

1. **50 万字符的固定大小阈值未随窗口缩放。** `DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD` 写死为 `500_000` 字符（约 125K tokens），触发时压到 `250_000` 字符（仅保留最近 5 条结果）。在 1M 模型下仅占用 20%–28% 上下文时就频繁触发（单轮触发 11 次、清空 903 条工具结果），反复击穿 prompt cache。
2. **被清理的 `read_file` 占位符缺少定位信息。** 旧 `read_file` 输出只留下泛泛的 `[Old tool result content cleared]`，同时 `disarmFileReadCacheAfterEviction` 正确解除了未修改文件的读缓存保护。模型丢失“之前读过哪个文件及哪段行号”的线索后立刻重复读取同一批文件（759 次 `read_file` 中有 669 次是清理后重读，单个核心文件在一轮内被读了 161 次）。
3. **缺少针对「微压缩导致失忆重读」的软收敛提示。** 现有的硬停机检测（`StalledToolGuard`）在并发批次中只要有少量新行或偏移微调就会清零轮次计数，导致「读文件 → 触发微压缩 → 失忆重读 → 再次微压缩」的死循环不受约束。

## 设计方案

### 1. 默认 `toolResultsTotalCharsThreshold` 随有效上下文窗口缩放

保持 `DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 500_000` 作为 `<= 256K`（`DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS = 262_144`）窗口模型的基线不变，在 `packages/core/src/config/clearContextDefaults.ts` 新增纯函数 `resolveDefaultToolResultsTotalCharsThreshold(contextWindowTokens?)`：

- 当 `contextWindowTokens` 省略、非有限数或 `<= 262_144` 时：返回 `500_000`（完全保持 128K/200K/256K 模型及既有单测的默认行为）。
- 当 `contextWindowTokens > 262_144` 时：按 `round(500_000 * contextWindowTokens / 262_144)` 线性放大，并设上限 `MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 2_000_000`：
  - 512K（`524_288`）→ `1_000_000` 字符（约 250K tokens，显著早于 ~446K 全量自动压缩）。
  - 1M 十进制（`1_000_000`）→ `1_907_349` 字符（约 477K tokens，显著早于 850K 全量自动压缩）。
  - 1M 二进制（`1_048_576`）及更大窗口 → 封顶 `2_000_000` 字符（约 500K tokens，早于 891K+ 全量自动压缩）。

严格尊重用户显式配置：

- `Config` 通过 `hasExplicitToolResultsTotalCharsThreshold()` 记录构造入参中是否显式设置了 `toolResultsTotalCharsThreshold`，同时 `getClearContextOnIdle()` 的既有返回结构保持不变。
- 若用户显式配置了 `toolResultsTotalCharsThreshold`（含 `500_000`、自定义值或 `-1`）或通过 `toolResultsThresholdMinutes < 0` 关闭旧版清理，则完全按用户值执行，不参与缩放。
- 发送前微压缩（由 `LlmClient` 调用的 `CompactionRereadGuardRegistry.runBeforeSend()`）通过 `MicrocompactOptions.contextWindowTokens` 传入当前模型的有效上下文窗口：综合考虑 `modelOverride`、正数 `contentGeneratorConfig.contextWindowSize`、剥离 runtime snapshot 前缀后的 `tokenLimit()`，并在配置了 `config.autoCompactTokenLimit` 时向下夹紧，确保 microcompaction 始终先于全量自动压缩触发。

### 2. 为被清理的 `read_file` 保留轻量定位占位符

当自动微压缩（`idle`、`size` 或 `force`）清理 `read_file` 结果（含直调与经 `tool_call` 桥接调用），且能从匹配的 `functionCall.id` 无歧义恢复唯一 `file_path` 时，用单行定位占位符替代裸占位符：

- 若能从输出头部 `Showing lines X-Y of ... total lines.` 提取行范围（或在单次调用无歧义时回退从参数 `offset`/`limit` 或 PDF `pages` 推导），生成 `[Old tool result content cleared: read_file <basename> (lines X-Y)]`。
- 若无行/页范围，生成 `[Old tool result content cleared: read_file <basename>]`。
- 无法恢复 `id`/`file_path`、同一 `id` 被多个不同路径复用存在歧义（fail-closed）或非 `read_file` 工具时，统一回退为传统裸 `[Old tool result content cleared]`。

向后兼容与不变量：

- 导出 `MICROCOMPACT_CLEARED_PREFIX` 与 `isClearedToolResultPlaceholder(text)`，同时识别传统裸常量以及严格校验的单行、限长定位占位符（禁止 `\r`/`\n`/`\t`、禁止内嵌 `]`、细节非空）。
- `isAlreadyCleared(part)` 接入 `isClearedToolResultPlaceholder(output)`，使定位占位符在后续检查中按 `0` 字符计数、保持幂等且不会被重复清理。
- `collectMicrocompactionEdits` 原已持久化非默认 `replacementText`，本次同步扩展 `replayMicrocompactionEdits` 允许 `isClearedToolResultPlaceholder(edit.replacementText)`，保证会话 `--resume` 与守护进程重启恢复后保留定位占位符，同时拒绝被篡改的多行或非法内容。
- 自动清理沿用既有 `tokensSaved` 记账方式（仅 `model` prune 扣减摘要长度），避免短输出产生负值或触发 `tokensSaved === 0` 短路。

### 3. 单轮「微压缩后重读抖动」一次性软收敛提醒

新增 `CompactionRereadGuard` 与 `CompactionRereadGuardRegistry`（`packages/core/src/core/compaction-reread-guard.ts`），由 `LlmClient` 按 `prompt_id` 持有（最多 32 条的 FIFO 有界 Map，生命周期与 `toolCallCaps` 一致）：

- 记录本轮内触发的 size-based `microcompaction` 次数（`triggerReason === 'size' && toolsCleared > 0`）及其清理的 `evictedReadPaths`。
- 在每次 `SendMessageType.ToolResult` 发送前（通过 `runToolResultCheckpoint()` 紧接 size-based 微压缩之后），将本次成功的 `functionResponse` 与已提交的 `model` 侧 `functionCall` 历史关联（当本轮尚无被清理文件时 O(1) 直接返回，无额外开销）：
  - 若本次包含对某跟踪路径成功的 `edit` 或 `write_file`，视为模型正在推进修改，清空该路径的抖动计数与淘汰标记，避免边改边读误报。
  - 若本次包含对本轮已被微压缩清理路径的成功 `read_file`（含直调与 `tool_call` 桥接），累加其清理后重读次数。
  - 复用 `call_id` 指向多个不同路径时 fail-closed，不计入。
- 触发与冷却策略：
  - 需满足 `sizeMicrocompactionCount >= 2` 且本批次涉及的已清理文件路径清理后重读次数 `>= 4`。
  - 单路径提醒后需再额外重读 `4` 次才可再次提醒，且单轮总提醒次数封顶 `2` 次；同一批次中多个文件同时跨过阈值时合并为一条提醒。
- 注入位置与生命周期：
  - 以 `{ text: wrapSystemReminder(body) }` 追加在 `requestToSend` 的 `functionResponse` 之后（与 `autoMemoryRecallPart` 相同，确保 Gemini/OpenAI/Anthropic 的 `functionCall`/`functionResponse` 配对不被打断）。
  - 纯软引导：不中止当前轮次，也不改动 `StalledToolGuard` 或 `TurnToolCallCap` 的硬停机逻辑。
  - 在每次新交互开始（`UserQuery`/`Retry`/`Cron`/`Notification`/`Teammate`/`Goal`）时重置；在 turn 无待执行工具调用正常结束或中止时于 `finally` 中回收；在 `ChatCompressed`（`COMPRESSED`）、`tryCompressChat`、`tryCompressChatFast`、`resetChat` 及 `initialize` 切换会话时清空。

## 影响范围与双子进程一致性

- **共享执行链路覆盖：** 交互式/无头 CLI 与 ACP（`packages/cli/src/acp-integration/session/Session.ts` 通过 `runModelRound` 调用 `LlmClient.sendMessageStream`）共享 `LlmClient`，因此三项能力在 CLI、TUI、Headless 与 `qwen serve` 守护进程会话中统一生效，无需改动 `Session.ts`。
- **新 `packages/qwen` 子进程：** 使用上游同步的 Harness 运行时，不具备 0.x 的 `LlmClient` 与 `clearContextOnIdle` 微压缩实现，无对应改动。
- **非目标范围：** 不新增 settings schema 配置项，不修改遥测 schema、`TurnToolCallCap`、`StalledToolGuard` 或底层 provider 协议适配器。

## 验证与验收

- `microcompact.window-placeholder.test.ts`：覆盖窗口缩放分段公式、显式配置与旧版禁用优先、定位占位符格式/边界清理/幂等性及 `collectMicrocompactionEdits`/`replayMicrocompactionEdits` 往返。
- `compaction-reread-guard.test.ts`：覆盖触发阈值、桥接调用、批次合并、冷却与单轮上限、`edit`/`write_file` 进度重置、错误响应与歧义 ID 处理。
- `client.microcompaction-thrashing.test.ts`：覆盖 `LlmClient.sendMessageStream` 下的 1M 窗口缩放、显式阈值保留、`autoCompactTokenLimit` 夹紧、`modelOverride` 窗口切换、`functionResponse` 后置 `<system-reminder>` 注入及跨 turn 重置。
- 执行全仓 `npm run build`、`npm run typecheck`、`npm run lint` 及 `packages/core` 受影响单元测试套件。
