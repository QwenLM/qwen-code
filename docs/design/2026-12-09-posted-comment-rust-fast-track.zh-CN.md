# Posted-Comment 归因扫描的 Rust 快路径

[English](2026-12-09-posted-comment-rust-fast-track.md) | [简体中文](2026-12-09-posted-comment-rust-fast-track.zh-CN.md)

- **状态：** 提案 —— 尚未实现。排在 PR #19611（crate 模块化）合入之后。
- **日期：** 2026-12-09
- **跟踪：** Issue #19401 方向②（可选的 Rust 加速器）。方向①已交付。
- **相关既有工作：** `docs/design/2026-12-03-rust-session-scanner.md`、`docs/design/2026-11-08-bound-pr-comment-watch.md`、PR #19411（`scan-pr-commands`）

## 问题陈述

`packages/cli/src/serve/server/posted-comment-attribution.ts` 中的 `postedCommentIdsForTranscript` 回答「这个会话自己发过哪些评论？」，供 `GET /sessions/:id/posted-comments` 与 PR-watch 在每条来料评论上的自回声过滤使用。它位于绑定 PR watch 的投递路径上，因此每条来料评论都会感受到它的延迟。

Issue #19401 在 `origin/main` `def36127fc8` 上报告了三个症状：301 MiB 转录冷扫 `3,173.5 ms`、RSS `+903.3 MB`；74 MiB 为 `849.2 ms` / `+319.0 MB`；超过 512 MiB 时因 `Buffer.concat(...).toString('utf8')` 抛 `ERR_STRING_TOO_LONG` 而静默返回空集。

**这三个症状都已消除**，由方向①交付：PR #19415（`bed3789450b`）、PR #19452（`8f944a0f65d`）、PR #19461（`9675af2d7d5`）。扫描现在从缓存 offset 出发按 256 KiB 分块流式读取，并在解码或 `JSON.parse` 之前对每行做字节预筛。剩下的是纯 CPU 成本——权威 JS 路径仍要在单线程 V8 循环里走完未读区间的每一个字节。

本设计只覆盖这个剩余的加速器，不提议任何归因语义改动。

## 目标

- 把 301 MiB 转录的冷扫墙钟时间压到 **150 ms 以下**，调用进程 RSS 增长 **10 MB 以下**。
- 保持 JS 路径为归因的**唯一权威**，并保留其作为可用回退。
- 与 JS 路径在两个可观测输出上严格 parity：标识符集合，**以及**驱动增量缓存 offset 的已消费字节数。

## 非目标

- 不改动哪些命令算作「创建」的判定。读取、列表、review 对象与形似 shell 注释的写法，范围与今天完全一致。
- 不在 Rust 侧重写 `indexShellCalls` 或 `extractPostedCommentIds`。
- 不检测「被更大的文件就地替换」的转录（这已是 JS 路径的明确非目标）。
- 不做多转录批处理。调用方每次只扫一份转录。

## 现状（实测）

基线在 `origin/main` `7eeb28f931b` 上复测，Linux x64、Node 26.12.1、合成夹具、每次测量一个全新进程，并清掉环境里的 `QWEN*` 与 `NODE_OPTIONS`。

| 臂            | 夹具    | 冷扫（第 1 / 第 2 次） | RSS 增长       | 追加扫描     | id 数（冷扫 → 追加后） |
| ------------- | ------- | ---------------------- | -------------- | ------------ | ---------------------- |
| 构建          | 74 MiB  | 321.6 / 312.2 ms       | 27.9 / 29.3 MB | 0.9 / 0.8 ms | 807 → 808              |
| 构建          | 301 MiB | 1192.6 / 1274.6 ms     | 30.2 / 30.2 MB | 1.3 / 1.6 ms | 3,279 → 3,280          |
| 源码（`tsx`） | 74 MiB  | 349.5 / 356.1 ms       | 38.9 / 37.1 MB | 1.0 / 0.8 ms | 807 → 808              |
| 源码（`tsx`） | 301 MiB | 1198.3 / 1285.4 ms     | 44.6 / 42.8 MB | 1.1 / 1.2 ms | 3,279 → 3,280          |

每一格都非空转：id 数恰好等于夹具的创建对数，且每次追加让集合恰好增长一个。

读这张表有两点须知：

- 源码臂的 RSS 含 `tsx` 即时编译 TypeScript 的开销，因此两臂的 RSS **不是**同口径。墙钟时间可比；验收以构建臂为准。
- 这些数字与方向①落地时记录的基线（301 MiB 源码 `827.7 ms` / 构建 `934.6 ms`、RSS 约 `22 MB`）**不可**直接比较。夹具不同——本次带真实 shell 信封与 3,279 个创建对——且 `main` 自那以后已前进。差异如实报告，未做调和；不声称复现了早先的数字。

以本基线计，`< 150 ms` 目标在构建臂上约需 **8x** 的降幅。增量追加路径已在 2 ms 以下，所以加速器的价值集中在冷扫。

夹具形状：每 400 行一个创建对（`assistant` / `functionCall` 后接 `tool_result` / `functionResponse`），其余行都是不含 marker 的 `ui_telemetry` 或散文 `text` part。74 MiB = 322,790 行 / 807 对；301 MiB = 1,311,586 行 / 3,279 对。

结果的 `output` 必须带真实 shell 工具信封——`Directory: …`、`Output (stdout and stderr combined): …`、`Execution Error: (none)`、`Exit Code: 0`、`Signal: …`、`Process Group PGID: …`。裸 URL 会在提取器的 header 边界检查处被拒，因此不带信封的夹具什么都归因不到，在它上面测得的任何时间都是空转。这一点是在测量过程中被抓到的：第一版夹具对着 809 个预期创建对报出 `idCount: 0`。修正后的夹具每个对恰好产出一个 id，且 runner 现在会拒绝任何 id 数为零、或追加后集合未增长的格子。

## 方案架构

### 1. 新增 Rust 子命令

给 `qwen-session-scan` helper 增加 `scan-posted-comments`：

```
qwen-session-scan scan-posted-comments <transcript-path> --offset <bytes> --max-line-bytes <bytes>
```

它只读 `[offset, size)`，按固定大小分块流式读取，并把每条**候选行**以一条分帧 JSON 记录写到 stdout，最后一条终止记录携带已消费字节数。候选行指原始字节里含至少一个归因 marker 的行。行文本原样输出；helper 不解析 JSON，也不解释条目。

线上形状（每行一个 JSON 对象，`version` 钉住）：

```
{"version":1,"type":"header"}
{"type":"line","text":"<原始行，经 JSON 字符串转义>"}
{"type":"done","consumed":<bytes>}
```

`consumed` 计到区间内最后一个完整换行（含该换行）为止，与下面的 JS 契约一致。

### 2. TypeScript 接入

`postedCommentIdsForTranscript` 的缓存、offset 与配对逻辑完全不动。只有 `scanTranscriptLines` 增加双轨：先试 helper，任何失败都对同一区间回退到既有的流式 JS 扫描。候选行按字节序喂给同一个 `onLine` 回调，因此 `indexShellCalls` 与 `extractPostedCommentIds` 的运行方式与今天完全相同。

回退是 fail-open 且对调用方静默的：helper 缺失、非零退出、协议中止、超时，或 `consumed` 与区间不符，都返回 JS 结果。复用 `packages/core/src/services/session-scanner.ts` 里既有的按二进制退休与兄弟扫描结果共享机制，不另造一套。

## 设计决策与理由

### D1 —— 输出候选行，而不是已配好的对

Issue #19401 允许「候选行」或「提取出的 tool-use + tool-result 对」两种形态。本设计选候选行。

`pendingShellCommands` 是**跨行、跨增量扫描有状态、并且进扫描缓存持久化**的。某次扫描里索引到的 call，可能与之后一次追加里到达的 result 配对。让 Rust 输出对，就要求复制这份被携带的状态及其驱逐规则（非 shell 复用同一 id 时 `commands.delete(id)`），从而造出第二个权威；它的分歧在评论被错误抑制或错误投递之前都不可见。候选行只保留一个权威，并让 parity 成为「仅关于字节区间」的性质。

### D2 —— marker 集字节精确，不得漂移

JS 预筛 marker 是 `functionCall`、`functionResponse`，以及两字节序列 `\u`（字面反斜杠加 `u`）。前两个来自 `ATTRIBUTION_PART_KEYS`；第三个是逃生口，用于以 unicode 转义写出的键（`\u0066unctionCall`），这类键不含字面 marker。

三者都是 ASCII，不可能出现在多字节 UTF-8 序列内部，因此搜原始字节是精确的。Rust 侧必须用同样这三个 marker，含 `\u`。丢掉 `\u` 会静默丢失转义键的归因；多加 marker 只会浪费时间。

### D3 —— `--max-line-bytes` 由外部传入，绝不硬编码

JS 的上限是 `getSessionTranscriptMaxLineBytes()`，它返回 `SESSION_TRANSCRIPT_MAX_LINE_BYTES`（32 MiB），**除非装了测试覆盖值**。在 Rust 里硬编码 32 MiB 会在每个调低上限的测试下破坏 parity，而那些测试恰恰是钉住超大记录行为的。生效值必须每次调用传入。

### D4 —— 已消费字节是一等输出，不是副作用

缓存存的是 `offset + consumedBytes`。若 helper 对同一区间报出与 JS 扫描不同的计数，下一次增量扫描就从错误字节开始，可能切断或跳过一条记录。因此 parity 必须显式断言 `consumed`，不能只断言标识符集合。

要精确复现的语义：

- 尾部不完整行（`size` 之前没有终止换行）**不**被消费，留给下一次扫描。
- 超过上限的记录丢弃已缓冲的分片、**不**解码，但其字节**计入**已消费，因此一条超大记录不会卡住后续归因。
- 字节计到最后一个完整换行（含该换行）为止。

### D5 —— 跨分块边界的 marker 需要 overlap 处理

marker 可能横跨两个分块。`scan-pr-commands` 已用「分块级快跳 + 对待定行前缀做边界检查 + 尾部 overlap 缓冲」解决了这个问题。新子命令应复用这个形状而不是另造；朴素的逐分块搜索会漏掉跨边界被切开的 marker，并静默丢失归因。

### D6 —— 每次调用单线程

归因每次调用只扫一份转录，且位于评论投递路径上。`scan-pr-commands` 是多文件多线程的，因为它的调用方批处理整个目录。这里多线程只会增加复杂度而没有可分摊的工作量，所以子命令单线程；收益来自原生字节扫描与跳过解码/解析，而不是并行。

### D7 —— 模块归位跟随 #19611

PR #19611 删除 `packages/core/vendor/session-scan/src/qwen-session-scan.rs`（−16,113 行），拆成按领域分模块的 Cargo crate，并改动 `.github/workflows/verify-session-scan-helper.yml`。现在在单文件里实现这个子命令会与那次删除相撞，并重复二进制重编义务。因此子命令在 #19611 **之后**落地，作为它自己的模块（例如 `posted_comments.rs`），与 `pr_commands.rs` 并列。

## 约束与风险

- **vendored 二进制是提交进仓的产物。** helper 的源码 sha256 内嵌进每枚二进制，`Verify Session Scan helper` 车道会重建每个 vendored target 并比对。改 crate 就产生对全部四个 vendored target（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）的重编义务，外加 Windows 的 `--emit=metadata` 类型检查。
- **本机只能编两个 target。** 实测：`x64-linux` 与 `riscv64-linux` 成功；`arm64-linux` 失败于 `linking with cc failed`（无 aarch64 交叉链接器），`arm64-darwin` 失败因为缺少 `xcrun --sdk macosx`。两枚 arm64 二进制必须从该车道的 `session-scan-binaries-<run_id>_<head_sha>` artifact 取回并提交。在此之前本地 `arm64-linux` 二进制内嵌的是旧摘要，在 aarch64 宿主上会表现为「stamps the local helper binary with the exact sha256」这条测试红——那条红意味着同步未完成，不是代码回归。
- **包体积门。** vendor 二进制体积计入 npm 160 MiB 解包上限；新子命令不得让二进制明显变大。
- **静默回退会掩盖回归。** 因为 JS 路径始终可用，helper 坏掉只会退化为「没有加速」而不是失败。所以验收要求「原生臂确实跑了」的正面证据，不能只看结果一致。
- **逃生口的成本。** `\u` 是个宽 marker。在散文带 unicode 转义的转录上，候选比例上升、加速比下降。验证计划单独测量这一形状，而不是假定 0.5% 的候选率。

## 验证计划与验收标准

### Parity 矩阵

两臂跑同一批夹具，比较**两个**输出。按双轨纪律，小夹具必须把原生路径的三个数量阈值强制归零，否则 helper 根本不会被调用，parity 断言就是空转。

| 形状                          | 钉住什么                                   |
| ----------------------------- | ------------------------------------------ |
| 只有不含 marker 的噪声        | consumed 相等；零候选；无 id               |
| 已知比率的创建对              | id 集合相同；consumed 相同                 |
| marker 横跨分块边界           | 候选不丢（D5）                             |
| 以 `\u` 转义写出的键          | 逃生口被遵守（D2）                         |
| 尾部不完整行                  | 两臂都不消费（D4）                         |
| 超上限记录 + 调低的测试覆盖值 | 两臂都跳过但计数（D3、D4）                 |
| 超上限记录后接有效对          | 后续归因不被卡住                           |
| 冷扫后增量追加                | 被携带的 `pendingShellCommands` 跨边界配对 |
| 缩小 / 替换                   | 两臂都从零重扫                             |
| 缺失、不可读或非普通文件      | 相同的 fail-open 空集                      |

### 变异见证

每条新守卫配一条能击杀它的具名用例，锚点按当前源码重取，并字节级还原：

- 删掉 `\u` marker → 转义键用例必须红，且只有它红
- 硬编码上限而不读 `--max-line-bytes` → 调低上限的用例必须红
- 把尾部不完整行计为已消费 → 不完整行用例必须红
- 跳过边界 overlap → 跨边界 marker 用例必须红
- 无条件把 `consumed` 报成 `size - offset` → 不完整行与超大记录用例必须红

阳性对照（用常量输出替代真实扫描）必须在两臂都红，证明装置能失败。

### 原生臂的贡献

断言 helper 确实被调用且有贡献——spawn 次数与候选分帧——而不只是最终 id 集合一致。对旧的纯 JS 用例跑同一变异作对照，使「parity 测试通过」不会被误读成「加速器可用」。

### 真实环境 A/B

用构建后的 CLI 驱动真实隔离 `qwen serve`，覆盖大多行转录与单条巨录转录两种形态，冷扫与追加各测，两臂对拍，每次全新进程。记录墙钟时间与 RSS。

### 验收标准

1. 301 MiB 冷扫 **< 150 ms**、调用进程 RSS 增长 **< 10 MB**，在构建臂上测得。
2. 上面每条 parity 行在两臂都通过，含 `consumed`。
3. 每条变异见证都击杀其具名用例，字节级还原，且阳性对照为红。
4. 回退被证明：强制 helper 失败（二进制缺失、非零退出、协议中止、超时），观察到 JS 结果不变。
5. 四枚 vendored 二进制都内嵌新源码摘要；Windows metadata 检查通过；helper 车道绿。
6. 既有归因测试套件无回归。

## 待决问题

- 子命令命名：`scan-posted-comments` 还是更通用的 `scan-lines --markers` 表面。通用表面会引来 marker 不同的第二个消费方，重新打开 D2 所关闭的漂移风险；除非出现第二个消费方，否则倾向窄名。
- helper 应输出候选行的原始文本，还是输出文件内的字节偏移让 TS 自己去读。原始文本更简单、只有一条读取路径；偏移能避免在 stdout 上重复大行，但会多出一次读取和一个一致性窗口。
