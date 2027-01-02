# Diff Remember：尾部文件变更提醒

[English](2026-12-28-diff-remember.md) | [简体中文](2026-12-28-diff-remember.zh-CN.md)

- 状态：已实现（opt-in 设置，默认关闭）
- Issue：[#22741](https://github.com/QwenLM/qwen-code/issues/22741)
- 日期：2026-12-28

## 问题

用户在 Qwen Code 之外编辑文件后，模型会继续使用上一次 `read_file` 的内容，直到用户明确要求重新读取。`FileReadCache` 已经知道模型读过或写过哪些文件，以及它们的 `(mtimeMs, sizeBytes)` 指纹是否发生变化，但这些 stale 状态只会在模型再次读取或写入文件时体现。目前没有机制主动把变更行推入下一次模型调用。

## 目标

- 按会话跟踪智能体读取或编辑过的文件，包括 `cwd` 和 `~` 之外的路径，且不要求存在 `.git`。
- 在下一轮用户请求之前，如有被跟踪文件在磁盘上发生变化，追加一个带行号的紧凑 `<system-reminder>`。
- 同一轮中已通过 `@path` 附加的文件不重复提醒。
- 对已删除文件或大文件给出简短的重读提示，并严格遵守内存和提示预算。
- 状态随会话生命周期清理。
- 通过 opt-in 设置发布（`diffRemember.enabled` 默认 `false`）。

## 非目标

- 不替代读取前覆盖保护：`checkPriorRead` / `FileReadCache` 已会拒绝对 stale 文件执行 `Edit` / `WriteFile`。
- 不处理上下文压缩后的自动重读提醒（issue #13273）。
- 不跟踪任意的 shell 读写（`cat`、重定向）以及 `grep` 片段。
- 不跨进程或跨会话持久化快照。
- 不跨执行环境（容器子智能体、SSH 工作区）桥接 diff-remember 快照。

## 架构

### 复用 `FileReadCache`

`FileReadCache` 继续作为“哪些文件被读过/写过”及其 inode/指纹新鲜度的唯一数据源。新增的增量 API：

- `listEntries()` 返回只读的 `FileReadCacheEntrySummary` 记录（`inodeKey`、`realPath`、`mtimeMs`、`sizeBytes`、`dev`、`ino`）。
- `setObserver(observer)` 接收已接受的 `recordRead`、`recordWrite`、`invalidate`、`invalidateByPath`、`clear`、`dropEntries` 及淘汰通知。暂存操作只在 `FileReadCacheStage.commit()` 时通知，`discard()` 不通知。
- `recordRead` / `recordWrite` 接受可选的 `snapshotContent` 或 `captureSnapshotFromDisk` 提示。现有工具调用点传入提示；`grepReadTracking` 不传入，因此 grep 不进入快照。

不引入并行的路径/指纹跟踪器。当 `fileReadCacheDisabled` 为 true 时不存在缓存条目，Diff Remember 也不生效。当执行环境处于活动状态时（容器子智能体或 SSH 工作区）同样不生效，因为这些工具在父进程 `FileReadCache` 之外执行；v1 不跨该边界桥接快照。

### 有界文本快照

`DiffRememberService` 只保存按规范化路径索引的有界文本快照，每个条目带有当前 `FileReadCache` 的 `inodeKey` 和 `(mtimeMs, sizeBytes, dev, ino)` 指纹：

- 最多 `100` 个快照，按 `lastAccess` 进行 LRU 淘汰；
- 单个文件最大 `1 MB`；
- 规范化后的解码文本（CRLF → LF）、`path`，以及仅用于避免重复发送已投递 diff 的 stat 指纹。
- 通过临时文件+rename 替换文件时会将快照重新绑定到新 inode，并与旧内容比较；智能体自己的原子编辑会替换同一路径的快照，不产生错误提醒。
- 编码感知解码复用读取管线辅助函数（在支持范围内处理 UTF-16/GB18030/Shift_JIS）；二进制检测不会把 UTF-16 中的 NUL 字节视为二进制。

外部编辑后，快照层不会提升 `FileReadCache` 的读取基线：缓存保持 `stale`，从而保留 prior-read 保护。`FileReadCache` 的失效/清空/淘汰会同时删除对应快照。

### 通过 `LlmClient` 尾部注入

提醒在 `LlmClient.sendMessageStream` 中通过现有的逐轮尾部 drain 块添加（与 `drainPendingMcpServerInstructionsReminder`、`ImageGenerationReminder.drain` 等并列）。`DiffRememberService.preparePromptReminder()` 计算提醒和 commit 回调；在 `chat.addHistory({ role: 'user', parts: [{ text: reminder }] })` 成功后，再由回调提交快照更新。这样会在历史尾部追加纯 system-reminder 记录，保持系统/工具/启动前缀的可缓存性不变。

仅 `SendMessageType.UserQuery` 会注入；`ToolResult`、`Steer`、`Retry`、`Hook`、`Cron`、`Notification`、`Teammate`、`Goal` 和子智能体不会注入。

### `@path`

`readManyFiles` 通过 `FileReadCache.recordRead` 记录 `@path` 附件；传入快照提示会在本轮提前刷新快照，因此不会在同一轮产生 diff。附件通过正常的 `FileReadCache.recordRead` 快照提示刷新快照；提醒从不扫描组装后的提示文本，因此未真正附加的文本 `@path` 既不会刷新快照也不会抑制提醒。如果无法观察到附件路径，则 fail-open（宁可多一条提醒，也不丢失变更）。

## 限制与消息

| 常量                      | 值                |
| ------------------------- | ----------------- |
| `MAX_FILE_BYTES`          | `1048576`（1 MB） |
| `MAX_TRACKED_FILES`       | `100`             |
| `CONTEXT_LINES`           | `3`               |
| `MAX_DIFF_LINES_PER_FILE` | `200`             |
| `MAX_DIFF_BYTES_PER_FILE` | `8192`            |
| `MAX_PROMPT_BYTES`        | `20480`           |
| `MAX_DETAILED_FILES`      | `15`              |

精确格式与参考扩展 `qwen-diff-reminder` 保持一致，并在 diff 行中转义嵌套的 `<system-reminder>` 标签：详细 `Note:` 头 + `cat -n` 编号行；大幅变更 `+N/-M` 提示；大文件提示；删除文件提示；预算省略后缀。

## 配置

顶层设置 `diffRemember.enabled`（boolean，默认 `false`，需要重启）通过 `loadCliConfig` 传入 `ConfigParameters.diffRememberEnabled`，并通过 `Config.getDiffRememberEnabled()` / `getDiffRememberService()` 暴露。用户可在 `~/.qwen/settings.json`、`.qwen/settings.json` 或 `/settings` 中开启。

## 验证

- `diff-remember.test.ts`：通过 `FileReadCache` 捕获快照、紧凑 `cat -n` diff、单次发送、保持读取缓存为 stale、原子 inode 替换与自身写入抑制、纯删除/多 hunk/超限场景、有界 diff 降级、UTF-16 捕获、显式 `@path` 附件处理、单文件与硬性提示预算、LRU 淘汰、标签/路径转义，以及缓存失效/staging 时的清理。
- `fileReadCache.test.ts`：现有缓存行为保持通过；observer/staging 与淘汰行为在 `diff-remember.test.ts` 中断言。
- `at-path-mentions.test.ts` 与 CLI `atCommandProcessor.test.ts`：共享的 `@path` 解析规则。
- `client.diff-remember.test.ts` 与 `client.diff-remember.flow.test.ts`：尾部历史追加顺序、先写历史后 commit、无提醒路径、历史写入失败时不 commit，以及完整 `sendMessageStream` 中 UserQuery 注入与 Cron/并发副查询排除。
- `read-file.test.ts`、`read-file.diff-remember.test.ts`、`readManyFiles.test.ts`、`write-file.test.ts`、`edit.test.ts` 中的工具测试：完整/分片读取、`@path` 附件、写入、编辑以及 LRU fast path 重新挂载的快照交接。
- `config.test.ts` 与 `diff-remember-settings.test.ts`：opt-in 默认值、缓存禁用与执行环境行为、新会话时清理快照。
- E2E 场景：`.qwen/e2e-tests/2026-12-28-diff-remember.md`（本地计划：开启设置、编辑被跟踪文件、验证提醒与 stale 读取缓存行为）。

## 风险

- 最坏情况下快照内存为 100 × 1 MB；对 opt-in 的 v1 可接受，后续可调整。
- observer 的顺序/提交必须保持 `FileReadCache` 读取基线不变，已由测试覆盖。
- 安装 `qwen-diff-reminder` 的用户可能收到重复提醒；已写入文档。
- 任意 shell 写入仍不跟踪；作为已知限制记录。
