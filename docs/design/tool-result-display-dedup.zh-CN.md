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
attribution/telemetry 快照（PR 3），这份展示载荷就成为驱动 256 MiB 索引上限与
413 `transcript_too_large` 失败的转录体积中最大的剩余单一来源。

## 现状（消费者审计）

写侧：

- `chatRecordingService.ts` 的 `createToolResultRecord` 先净化展示
  （`sanitizeToolCallResultForRecording` → `compactToolResultDisplayForRecording`，
  把字符串上限设为 32 000 字符、diff 50 000、文件内容 16 000），再赋给
  `record.toolCallResult`。`restoreToolBranch` 复用同一函数。Managed 会话走
  独立 sink，不受影响。

读侧——所有从磁盘物化完整记录的 TypeScript 路径都经过
`validateTranscriptRecord`（`utils/transcript-records.ts`）：

- `session-transcript-side-records.ts` 的 `readSegmentRecords`（读取器的物理行
  读取）对每个分片做校验。
- `prepareTranscriptRecords` 对每条记录做校验；`sessionService.ts` 的
  `reconstructHistory` / `loadSession` / `loadArchivedSession` 使用它。
- `managedPageIndex` 校验投影记录（Managed 日志从不携带信封，故还原在其上是
  空操作）。

Rust 索引 pass（`prune-transcript`）在裁剪时整体丢弃 `toolCallResult`，搜索时
跳过 `tool_result` 行，因此从不读取展示载荷。完整展示由 TS 读取器在回放时从
原始物理行重新读出。

展示内容消费者（Web Shell 工件面板经 `transcript-replay.ts`、导出
`collect.ts`、`live-task-service.ts`、洞察 `DataProcessor.ts`）都通过上述
已校验/重建路径拿到记录。`sessionService.ts` 其余的裸 `jsonl.read*` 站点都是
结构性的（标题、链行走、fork 字节拷贝、file-history 提取），不解释展示内容；
fork 逐字拷贝信封，并在 fork 的读取时还原。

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
`utils/tool-result-display-envelope.ts`，一个 utils 叶子模块。公开属主模块
`services/tool-result-display-storage.ts` 重导出该 API，记录器经它接线。编解码
器放在 utils，是因为通用还原咽喉点 `validateTranscriptRecord` 本身是 utils
模块，而架构 lint 规则 `no-core-utils-upward-import` 禁止 utils 从 services
向上导入运行时值。编解码器是同构的（node + 浏览器）：`validateTranscriptRecord`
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
仍观察到未信封化的展示）。以下情况原样返回输入：

- 没有展示；
- 展示的规范 JSON 低于 `TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES`（8 192）——
  小结果保持原样，回放不付解压成本；
- JSON 超过 `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES`（4 MiB）——病态防护；
  记录净化早已把各字段限制在此之下；
- 序列化后的信封不会比原样展示更小（不可压缩的媒体/随机数据）。

### 读侧

`restoreToolResultDisplayEnvelope(record)` 在 `validateTranscriptRecord` 返回
的记录上调用——这是唯一的 TS 校验咽喉点。它解压并 `JSON.parse` 回精确的原始
展示。没有信封时返回同一记录引用（热路径零分配）。损坏的信封静默降级为缺失
展示，而不是把信封对象泄漏给渲染器（同构编解码器避免依赖 Node 专属的
`debugLogger`）。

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
  在此还原使每个展示消费者透明，而无需触碰众多裸 `jsonl.read*` 站点。
- **尺寸下限 + 收益兜底。** 让小展示保持原样（无读 CPU），且绝不增大不可压缩
  载荷。

## 约束

- TS 行数棘轮：`chatRecordingService.ts` 接线净零（赋值 RHS 改变；新增一行
  import），落在其 5 912 上限。`transcript-records.ts` 未设上限。所有新逻辑
  都在新编解码器模块（`utils/tool-result-display-envelope.ts`）及其 services
  重导出（`services/tool-result-display-storage.ts`），两者都远低于 5 000 行
  设 pin 阈值。
- 架构：utils 保持叶子层；编解码器是 utils 同级模块，services 模块仅重导出，
  满足 `no-core-utils-upward-import`。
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

- 某个不经校验直接读裸 JSONL 的展示内容消费者会看到信封。审计未发现此类：
  所有展示内容消费者都流经已校验/重建路径。这是主要的正确性假设，由
  读取器/回放/导出测试套件覆盖。
- 读 CPU：每条信封记录在物化时解压一次。索引路径用裁剪文本（无展示），故
  解压只发生在完整记录回放物化时，而该处本就要读取整行。
- 解压输出无硬上限：还原侧未对解压后的载荷体积设硬上限（写侧以
  `TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES` 限制输入为 4 MiB）。会话转录位于
  用户自有配置目录，不跨越不可信网络边界，因此构造的 deflate 炸弹仅属本地信
  任边界内的理论风险。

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
- 单元：17 个新模块测试、210 记录器、323 读取器、169 回放——全部通过。
- 生命周期：六个阶段全过；删除后零新增展示 sidecar。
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
