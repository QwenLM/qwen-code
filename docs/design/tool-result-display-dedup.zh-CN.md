# 工具结果展示载荷去重（无损内嵌信封）

[English](tool-result-display-dedup.md) | [简体中文](tool-result-display-dedup.zh-CN.md)

状态：已实现并在真实语料上验证。「大 Transcript 413 变砖与体积治理」系列的第 4
部分（写侧瘦身二）。

## 问题陈述

会话转录把每条工具结果存了两份：

- `message.parts[*].functionResponse` —— 面向模型的载荷，恢复 LLM 历史所必需。
- `toolCallResult.resultDisplay` —— 仅供 UI 的载荷，只在 TUI / Web Shell 回放
  对话时需要。

展示载荷是两者中更大的一个。在一个真实 982 MiB 会话（`62b7c668`）中，
`tool_result` 行重 53.44 MiB，其中仅展示载荷就占 42.85 MiB。主要成本来自
`FileDiff` 展示：它在统一 diff `fileDiff` 之外还携带完整的 `originalContent`
与 `newContent`——33.6 MiB 的全文，而真正的 diff 只有 1.98 MiB。`shell_result`
展示还同时存 `text` 与 `output`，二者经常完全相同。一旦剥离
attribution/telemetry 快照（PR 3），这份展示载荷就成为驱动 1 GiB 快照尺寸拒绝
（`SESSION_TRANSCRIPT_MAX_INDEX_BYTES`）与 256 MiB 全量回放预算
（`SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES`）所致 `transcript_too_large`
413 的转录体积中最大的剩余单一来源。它不移动索引缓存准入上限
（`INDEX_CACHE_OVERSIZED_MAX_BYTES`）——索引估算按条目数计算，超限转录仍以
未缓存方式继续服务。

## 现状（消费者审计）

写侧：

- `chatRecordingService.ts` 的 `createToolResultRecord` 先净化展示
  （`sanitizeToolCallResultForRecording` → `compactToolResultDisplayForRecording`，
  把字符串上限设为 32 000 字符、diff 50 000、文件内容 16 000），再赋给
  `record.toolCallResult`。`restoreToolBranch` 复用同一函数。绑定 Managed
  sink 时（`this.managedSink`），`enqueueRecordWrite` 把同一记录交给
  `managedSink.write`，Managed 日志把 `JSON.stringify(record)` 原样作为正文
  发布；Java 工具详情读取方（`JdbcManagedToolDetailsStore`）要求原样的
  `shell_result` 形状（type/version/truncated/outcome），因此记录器对 Managed
  会话跳过信封，保持展示原样。

读侧——所有从磁盘物化完整记录的 TypeScript 路径都经过
`validateTranscriptRecord`（`utils/transcript-records.ts`）：

- `session-transcript-side-records.ts` 的 `readSegmentRecords`（读取器的物理行
  读取）对每个分片做校验。
- `prepareTranscriptRecords` 对每条记录做校验；`sessionService.ts` 的
  `reconstructHistory` / `loadSession` / `loadArchivedSession` 使用它。
- `managedPageIndex` 校验投影记录（Managed 会话保持原样、从不携带信封，故
  还原在其上是空操作）。

Rust 索引 pass（`prune-transcript`）在裁剪时整体丢弃 `toolCallResult`，搜索时
跳过 `tool_result` 行，因此从不读取展示载荷。完整展示由 TS 读取器在回放时从
原始物理行重新读出。

经上述已校验/重建路径拿到记录的展示内容消费者包括 Web Shell 工件面板（经
`transcript-replay.ts`）、导出 `collect.ts` 与 `live-task-service.ts`。有三个
CLI 读取方绕过校验直接解析裸 JSONL 并解读 `resultDisplay`，因此它们在读取点
显式还原：洞察 `DataProcessor.ts`（从 `FileDiff` 展示统计文件/行数）、
`serve/virtual-subagent-sessions.ts`（`findToolCallMetrics` 读取
`task_execution.executionSummary`）与 OpenTUI 恢复适配器
（`ui/opentui/transcript-adapter.ts`，目前没有生产调用方，但已还原，避免将来
接线时把信封渲染成 blob）。`sessionService.ts` 其余的裸 `jsonl.read*` 站点
都是结构性的（标题、链行走、file-history 提取），不解释展示内容。fork 从已
校验记录重建活跃分支并在写回时重新施加 `slimToolResultDisplay`，因此信封（与
体积收益）在副本中保留。

## 目标

- 无损缩减持久化的 `toolCallResult.resultDisplay` 载荷。
- 回放 UI 逐字节一致：还原后的 `resultDisplay` 与净化后的展示完全相等。
- 不引入外部 blob/sidecar 文件，因此会话移动、删除、归档、fork 与写者 lease
  无需任何改动。
- 与 vendored Rust 二进制 100% 兼容（不改 `.rs` 与二进制）。
- 严守三个接线文件的 TS 行数棘轮。

## 范围边界

- 不触碰 `recordUiTelemetryEvent` 与 `METADATA_REANCHOR_BYTES`（PR 3）。
- 不触碰 `session-transcript-compactor.ts`、`commands/sessions/**`、
  `serve/routes/session-compact.ts`、`daemon-housekeeping.ts`（PR 1）。
- 不触碰 `packages/web-shell/**`（PR 2）。
- 不触碰 `packages/core/vendor/session-scan/**`（Rust）。

## 方案

一个自描述、无损的信封在能够缩小时整体替换 `resultDisplay`。信封位于既有
JSONL 记录内部。

### 模块布局

编解码器（信封格式、`slimToolResultDisplay`、
`restoreToolResultDisplayEnvelope`、尺寸常量）位于
`utils/tool-result-display-envelope.ts`，一个 utils 叶子模块。它是唯一规范
API：记录器、校验器、CLI 裸 JSONL 读取方与分页预算辅助模块都从定义模块导入，
其测试位于源码旁（`utils/tool-result-display-envelope.test.ts`），不再保留
services 再导出壳。编解码器放在 utils，是因为通用还原咽喉点
`validateTranscriptRecord` 本身是 utils 模块，而架构 lint 规则
`no-core-utils-upward-import` 禁止 utils 从 services 向上导入运行时值。编解码器是同构的（node + 浏览器）：`validateTranscriptRecord`
会被打进浏览器 daemon SDK（`sdk-typescript` 的 `daemon/transcript`，platform
`browser`），因此编解码器避免 node 专属运行时依赖。其唯一导入是
`fflate`（raw DEFLATE，monorepo 他处已用）；UTF-8 与 base64 用标准
`TextEncoder`/`TextDecoder`/`btoa`/`atob` 全局，而非 `node:zlib` 或 `Buffer`。
它也不从 `utils/` 外部导入任何类型，以保持 `sdk-typescript` 的
`tsconfig.public-surface.json` 在直接从源码编译 `transcript-records.ts` 时与
`packages/core/src/**` 隔离。

### 信封格式

```json
{
  "$qwenDisplayEnvelope": 1,
  "enc": "deflate",
  "data": "<原始展示 UTF-8 JSON 经 raw-DEFLATE 压缩后的 base64>"
}
```

`data` 是 `fflate.deflateSync(utf8(JSON.stringify(display)), { level: 9 })` 的
base64 编码。DEFLATE 的 LZ77 窗口把重复的全文（`originalContent` ≈
`newContent`）与重复的 shell `text`/`output` 折叠为单份，因此信封既是压缩也是
去重。该流是标准 raw DEFLATE，与 `node:zlib.inflateRawSync` 互通。

### 写侧

`slimToolResultDisplay(toolCallResult)` 在 `createToolResultRecord` 的最终
`record.toolCallResult = …` 赋值处施加，位于净化之后、边界诊断之后（因此诊断
仍观察到未信封化的展示）。绑定 Managed sink 时（`this.managedSink`）跳过，
因为 Managed 记录原样发布、其 Java 工具详情读取方要求原样的 `shell_result`
形状。以下情况原样返回输入：

- 没有展示；
- 展示的规范 JSON 低于 `TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES`（8 192）——
  小结果保持原样，回放不付解压成本；
- JSON 超过 `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES`（4 MiB）——病态防护；
  记录净化早已把各字段限制在此之下；
- 序列化后的信封不会比原样展示更小（不可压缩的媒体/随机数据）。

### 读侧

`restoreToolResultDisplayEnvelope(record)` 在 `validateTranscriptRecord` 返回
的记录上调用——这是唯一的 TS 校验咽喉点——并由三个裸 JSONL 展示消费者
（`DataProcessor.ts`、`findToolCallMetrics` 与 OpenTUI 适配器）显式调用。它
解压并 `JSON.parse` 回精确的原始展示。没有信封时返回同一记录引用（热路径零
分配）。每个信封对象最多解压一次：还原结果以信封对象为键记忆化在模块级
`WeakMap` 中，因为结构性流程（消息组列举与删除会对同一批裸记录对象多次运行
`prepareTranscriptRecords`）从不读取展示。解压通过共享的有界输出缓冲区
（`inflateSync` 配合 ceiling + 1 字节的 `out` 缓冲区）与解码前的 `data` 长度
上限约束在写侧 4 MiB 上限内，因此伪造或损坏的载荷无法无界分配内存。损坏的
信封降级为缺失展示，并通过 `validateTranscriptRecord` 的诊断通道报告非
致命 `corrupt_tool_result_display` 诊断（warning，
`affectsCompleteness: false`），而不是把信封对象泄漏给渲染器（同构编解码器
避免本应为回调注入的 Node 专属 `debugLogger`）。本地校验把该诊断视为非致命
并只丢弃损坏的展示；Managed 读取围栏（`validateManagedReaderFacingRecord`）
会拒绝任何带诊断的记录，因此 Managed 正文中的损坏信封会让该次投影显式失败。
Managed 写入方从不产生信封（见上方 sink 守卫），所以走到这条路径需要正文本身
已损坏或为外来记录。

分页选择按物理分片字节计预算，而还原信封会返回大得多的记录。因此当页内含
已还原信封时，读取器按还原后的序列化字节计账
（`services/transcript-page-restored-budget.ts`）：向后页保留最新后缀，向前页
保留最旧前缀，锚定页保留目标记录（优先裁掉可选前缀而不丢弃目标之后仍能放下
的记录），使物理上很小的页不会序列化超过工作区响应上限而在 413 死锁。未含
信封的页保持旧行为不变。

### 无损保证

精确保留展示的 JSON 序列化形式。值为 `undefined` 的可选属性会被
`JSON.stringify` 省略，这与记录序列化到 JSONL 的方式完全一致，因此还原相对
磁盘曾经存储的一切都是逐字节精确的。

## 设计决策与理由

- **内嵌信封，而非外部 blob。** 外部 sidecar 能把字节移出 JSONL，但需要在
  PR #20134 安全级别下完整接入生命周期（`moveSessionSidecars`、删除、归档、
  fork、lease 写围栏）。由于信封在记录内部，每个生命周期操作天然携带它；
  面与风险收敛为一个写钩子加一个读钩子。
- **压缩整个展示，而非逐字段引用。** 跨字段引用（展示 → `message` 输出）会
  依赖 message parts 与展示同处一个物理分片；记录可能被拆成分片。自包含的
  压缩载荷可独立还原，对分片安全。展示内部的精确等值重复（shell
  `text`/`output`）由 DEFLATE 自身消除。
- **在 `validateTranscriptRecord` 还原。** 它是完整记录物化的通用 TS 咽喉点
  （读取器分片、`prepareTranscriptRecords`、`loadSession`、Managed 投影）。
  解读 `resultDisplay` 的裸 JSONL 消费者在读取点显式还原；结构性裸读保持
  不动。
- **尺寸下限 + 收益兜底。** 让小展示保持原样（无读 CPU），且绝不增大不可压缩
  载荷。

## 约束

- TS 行数棘轮：`chatRecordingService.ts` 保持极简委托（一行 import 加上赋值
  处的 Managed-sink 守卫），远低于 diff-scoped 硬门禁。`transcript-records.ts`
  远低于硬上限。所有新逻辑都在新编解码器模块
  （`utils/tool-result-display-envelope.ts`）与分页预算辅助模块
  （`services/transcript-page-restored-budget.ts`）。
- 架构：utils 保持叶子层；编解码器是 utils 同级模块（校验器也在 utils），
  故 utils 不导入 services、也不需要 services 再导出壳，满足
  `no-core-utils-upward-import`。
- 浏览器 SDK bundle：`validateTranscriptRecord` 会被打进 `sdk-typescript`
  浏览器 daemon transcript bundle，该 bundle 断言不含 node 专属内置模块。因此
  编解码器同构，并向 `packages/core` 依赖新增 `fflate`（`^0.8.2`，monorepo
  lockfile 已有）；lockfile 在同一改动中更新。
- Rust 兼容：信封嵌套在 `toolCallResult.resultDisplay` 内；记录顶层键不变，
  故 Rust 结构解析器与 prune/search 快路径不受影响。已用 `prune-transcript`
  对新格式文件验证。
- 向后兼容：旧文件没有信封，还原是空操作，读取完全一致。前向注意：信封之前
  的二进制读新文件会把信封对象当作展示；vendored Rust 二进制不受影响，因为它
  从不读取展示。

## 风险

- 某个不经校验直接读裸 JSONL 的展示内容消费者会看到信封。审计发现三个（洞察
  指标、虚拟子代理任务指标与 OpenTUI 恢复适配器）；三者已在读取点显式还原并
  有回归测试覆盖。Managed 会话保持原样。其余裸读都是结构性的，从不解读展示。
- 读 CPU：借助 `WeakMap` 记忆化，每个信封对象最多解压一次，结构性流程复用
  还原结果。JS 原始行索引构建通过 `parseLine` 选项跳过还原，Rust feeder 则
  裁剪展示，因此索引构建从不解压。会校验记录的结构性物化（如消息组列表）仍
  每次物化还原一次；记忆化不跨物化。
- 解压炸弹 / 损坏信封：还原侧通过共享的有界解压输出缓冲区与解码前的 base64 长度
  上限执行写侧 4 MiB 上限；超限或损坏载荷降级为缺失展示并产生诊断。Managed
  正文仍会在正文尺寸核算之前还原，因此该上限在那一处同样承重，而不只是本地
  `chats/*.jsonl` 的信任问题。

## 验证计划

- 单元：新模块测试（信封/还原往返、兜底、损坏信封、校验接线）；既有记录器、
  读取器、回放、压缩与 transcript-records 套件。
- 真实语料 A/B：对真实会话的每条 `tool_result` 记录施加生产
  `slim`/`restore`；测量行字节缩减，并对每条信封记录断言逐字节往返。
- 生命周期 rig（真实生产代码、隔离 HOME）：经 `loadSession` 冷恢复、
  `transcript-replay` 投影、`forkSession`、`moveSessionToProject`（/cd）、
  `archiveSessions` + `loadArchivedSession`、`removeSessions`（无新 sidecar）。
- Rust：对新格式文件跑 `prune-transcript`。

### 已验证结果

- 真实会话 `62b7c668`（982 MiB）：`tool_result` 行 53.44 → 22.78 MiB
  （−57.4%）；1 517 / 4 230 条记录被信封化；全部 1 517 条无损往返。
- 真实会话 `dc315aa3`（926 MiB）：`tool_result` 行 47.42 → 23.07 MiB
  （−51.4%）；1 135 / 4 516 条记录被信封化；全部 1 135 条无损往返。
- 单元：27 个编解码器测试、4 个还原分页预算测试、fork 再瘦身与 OpenTUI
  还原测试，加上记录器、读取器、native-select、回放、洞察、虚拟子代理套件
  ——全部通过。移除解压上限、破坏 base64 多分块循环、移除分页还原字节预算、
  移除 fork 再瘦身四组变异均被测试杀死（4/4）。
- 按 verify 形态的页面探针（600 条中文 sanitizer 上限 diff，limit 250，
  maxBytes 4 MiB）：向后 12 页，单页最多 52 条 / 序列化 8.35 MiB（路由上限
  32 MiB），全部 601 条记录还原哈希精确。
- 解压炸弹探针（86,984 字符载荷膨胀为约 67 MB JSON）：在 4 MiB 上限处被拒绝
  并给出 `corrupt_tool_result_display` warning；隔离进程 RSS 增量约 15.7 MB。
- 生命周期：六个阶段全过；fork 重新瘦身并保留信封；删除后零新增展示
  sidecar。
- Rust `prune-transcript` 解析新格式文件并照旧丢弃 `toolCallResult`；分片
  偏移指向原始完整行。

## 验收标准

- 回放的 `resultDisplay` 与改动前净化展示逐字节一致。
- 旧转录读取不变；新转录透明读取。
- 无新 sidecar/blob 文件；生命周期操作不变。
- vendored Rust 二进制不变且兼容。
- 改动文件的棘轮与 lint 门禁通过。

## 开放问题

- 未来 PR 是否还应在记录之间把展示与面向模型的 `message` 输出去重（在实测
  语料上罕见，且引用方案对分片不安全）；压缩已经捕获了真实会话中占主导的
  展示内部重复。
