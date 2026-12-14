# Rust 会话扫描流的共享 NDJSON 帧解析器

[English](session-scan-ndjson-frame-parser.md) | [简体中文](session-scan-ndjson-frame-parser.zh-CN.md)

- **状态**：已实现（`#20147` 的跟进，闭合评审项 R1-2）
- **日期**：2026-12-13
- **关联**：`#19608` 阶段二 a 的 worker 传输层已由 `#20147` 合入（`a0f0a2703b9f`），该切片见[常驻 Rust session-scan worker](rust-session-scan-persistent-worker.zh-CN.md)。R1-2 由 **`#20147` 的评审**提出并延后到本跟进 PR：NDJSON 帧校验器被手抄进下文列举的那些扫描器，且各副本已经互相漂移。

## 问题背景

说 JSON 信封的那些 Rust 会话扫描子命令共用同一套信封：一条 `header` 帧、零或多条记录帧、最后一条 `done` 帧，每行一个以 `\n` 结尾的 JSON 对象。并非每个流式子命令都如此——见「非目标」。把 helper 的 stdout 变成这套信封的代码——跨分片的行组装、行长上限、空行洪泛守卫、`header`/`done` 次序、重复记录拒绝与违例闩锁——是按**调用点**各写一份，而不是按**协议**写一份。

这种重复已经产生了可观察的漂移，而不只是维护成本：

- artifact 扫描器的 **one-shot** 臂接受空行却不计数，也接受第二条 `done` 帧；而它的 **worker** 臂两者都拒绝。prompt-time 扫描器在**两臂**都拒绝。
- 空行计数在 `pr-command-scanner` 与 `usage-scanner` 中是**累计**的，在 artifact 与 prompt-time 扫描器中却是**连续**的。
- 行长上限在 `pr-command-scanner` 中按 **UTF-8 字节**度量，在 artifact 与 prompt-time 扫描器中按 **UTF-16 码元**度量；`usage-scanner` 根本没有上限。

因此改动帧规则必须推理并应用八次，而 parity 用例比较的是**结果**、不是校验器严格度，所以没有任何东西抓得住这种分叉。

## 现状

四个 core 服务中的八个调用点各自驱动一份状态机：

| 调用点                                      | 臂       | 行组装                        | 上限 | 空行       | 重复 `done` |
| ------------------------------------------- | -------- | ----------------------------- | ---- | ---------- | ----------- |
| `session-artifact-scanner.ts`               | worker   | 文本                          | 字符 | 连续       | 拒绝        |
| `session-artifact-scanner.ts`               | one-shot | `StringDecoder` + 文本        | 字符 | **不计数** | **接受**    |
| `session-prompt-time-scanner.ts`            | worker   | 文本                          | 字符 | 连续       | 拒绝        |
| `session-prompt-time-scanner.ts`            | one-shot | `StringDecoder` + 文本        | 字符 | 连续       | 拒绝        |
| `pr-command-scanner.ts`                     | worker   | 文本                          | 字节 | 累计       | 拒绝        |
| `pr-command-scanner.ts`                     | one-shot | 原始 `Buffer`，按 `0x0A` 切分 | 字节 | 累计       | 拒绝        |
| `usage-scanner.ts`（`summarize-usage`）     | one-shot | `readline`                    | 无   | 累计       | 拒绝        |
| `usage-scanner.ts`（`--projects-dir` 发现） | one-shot | `readline`                    | 无   | 累计       | 拒绝        |

两臂在违例**代价**上也不同：worker 臂违例会中止 worker 请求并落到 one-shot 再起一次进程（第二个进程、对同一批的第二次扫描），而 one-shot 违例杀掉子进程并结算 `null`/`undefined`，让调用方回退到流式 JS。**信号并不统一**：pr-command、prompt-time 与 usage 三个臂传 `'SIGKILL'`，而 artifact 臂的 `killHelperChild` 发的是 Node 默认的 `SIGTERM`。因此忽略 `SIGTERM` 的 helper 在该臂会「管道被销毁但进程仍在」，整批被扫两遍——与 worker 臂付出的双扫代价相同。`killHelperChild` 与 abort 路径、不活动看门狗共用，换信号是一项独立的行为决策，不属于本次抽取。

## 目标

- 一份帧实现、一个模块，八个调用点全部驱动它。
- 每个 op 保留自己的记录解析器；帧规则不再按 op 各写一份。
- 剩余的逐站点差异变成该模块中**显式、具名的选项**，而不是副本之间的静默分叉。
- 不改线协议、不改 Rust helper、不改 vendored 二进制。

## 非目标

- **不**统一两种违例*策略*。worker 臂保持「中止后走 one-shot」，one-shot 臂保持「杀掉子进程后走 JS」（信号按臂不同，见上文）；两者都被既有对抗与回退用例钉住。策略现在是各臂传入的单个回调参数，因此差异在一处声明，而不是每份副本各自重新推导。
- **不**触碰常驻 worker 自身的传输帧（`session-scanner-worker.ts` 中带逐 `id` 关联的 `ok`/`chunk`/`done`/`cancelled`/`error`）。那是另一套协议，没有 `header`/`done` 信封、也没有记录 key；把它塞进本机器只会为单个调用方增加旋钮。
- **不**合并 `session-search-scanner.ts`，尽管它在同一二进制上说同一套 `header`/`done` 信封，并保留自己的 `sawHeader`/`sawDone`/`protocolInvalid` 闩锁——那是第九份手抄实现。它的逐帧函数体要 await `searchSessionFileForQuery`，事件联合还含 `progress`/`fallback`/`match`，无法直接驱动本机器。在此点名是因为它最容易被漏掉：它完全不计数空行（`if (!rawLine) continue;`），且遇到第一条 `done` 就 break，所以在 `session-scan-ndjson.ts` 里收紧这两条规则**不会**波及 `search-sessions`。
- **不**合并 `session-export-scanner.ts`（`project-export`）。它跑在同一二进制上，但把流分帧为 `<tag>\t<json>` 并自带累计式空行计数器，需要另一套解析器。
- **不**改 `usage-scanner` 的 `readline` 传输。其 `--readline-unicode-separators` 行为是刻意且按版本门控的；机器通过 `pushLine` 接受已定界的行，从而保持该传输原样。
- 不改 Rust 源码，因此无需重编 vendored 二进制，源码摘要也不移动。

## 方案

新模块 `packages/core/src/services/session-scan-ndjson.ts` 导出 `createSessionScanNdjsonMachine<T>(options)`。机器负责：

1. **行组装** —— `pushText(text)` 严格按 `\n` 切分，跨调用携带未终结的尾部，剥掉一个尾随 `\r`，`finish()` 在流结束时冲刷尾部。只按 `\n`（绝不按 Unicode 行分隔符）切分，使原始 `U+2028`/`U+2029` 留在帧内。
2. **行长上限** —— `maxLineBytes`（UTF-8）或 `maxLineChars`（UTF-16），对已组装的行与增长前的待定尾部都做检查。
3. **空行洪泛** —— `emptyLinePolicy: 'cumulative' | 'consecutive'` 配 `maxEmptyLines`。
4. **信封** —— 首帧必须是 `header`；第二条 `header`、第二条 `done`、或 `done` 之后的任何记录都是违例。
5. **重复记录** —— 机器检查并写入**调用方持有**的 `seenKeys` 集合，因为流式扫描器复用同一集合，以便只把未交付的目标重放给 one-shot 路径。
6. **违例闩锁** —— 首次违例调用一次 `onViolation(reason)`，闩住 `invalid`，并停止后续一切处理与冲刷。

每个 op 只需提供：

- `parseFrame(line)` → `{kind:'header'} | {kind:'done'} | {kind:'record', key, record}`，畸形帧返回 `undefined`。载荷形状与 `version` 校验留在 op 侧。
- `onRecord(key, record, lineChars)` —— 交付，包括 `onResult` 回调与 map 写入两种形态的分流。
- `onViolation` —— 该臂的策略（中止 worker 请求，或强杀子进程）。
- `onProgress?` —— 每条被接受的帧触发一次，供 one-shot 不活动看门狗使用。
- `isStopped?` —— 该臂的外部停止守卫（`settled`、`signal.aborted`）。

`pushLine(line)` 为 `readline` 驱动的调用方喂入同一套信封，跳过组装。

## 设计决策与理由

**一台机器、参数化策略——而非单一策略。** 评审给出的第一个修法就是「每模块一个参数化帧解析器……让两个调用点都驱动它」。统一违例策略会改变「行为不端的 helper 让调用方付出什么代价」，而这一点被既有用例钉住；抽取不得改变结局。因此策略是回调，被共享的是**帧**规则。

**三处刻意的 fail-closed 对齐。** 其余全部保持行为不变；这三处不是，且都由新用例钉住：

1. artifact one-shot 臂缺失的空行计数与对重复 `done` 的接受属于漂移而非设计：同模块的 worker 臂与 prompt-time 两臂都拒绝。现在该处也拒绝两者，与其余所有站点一致。
2. 机器在外部停止守卫转真时**在分片中途**即停止。四份流式副本只在分片入口检查该守卫，因此「交付过程中触发中止的回调」之后，该分片剩余部分仍会被处理。`pr-command-scanner` 与 `usage-scanner` 本就逐行停止；机器把这条更严格的规则统一到所有站点。
3. pr-command **worker** 臂的上限改到机器的度量点。它原先只在剥掉尾随 `\r` 之后度量完整行，并且是把未终结尾部**先追加**进 `pendingLine` 再检查长度。机器改为在组装前度量原始分片、在追加前检查尾部，因此恰好等于字节上限的 CRLF 行现在在该处被拒绝，待定缓冲也不会再超出上限一个分片。另外四个 `pushText` 站点（artifact 两臂、prompt-time 两臂）与 pr-command one-shot 臂本就在组装前度量原始片段，这一点上它们不变。它的见证是机器的 CRLF 度量对用例——该臂经 `pushText` 驱动的正是这一机制；没有另造 2 MiB 的 worker 模式夹具。

三者都只会**停止**调用方已要求停止的工作、把缓冲收得更紧，或拒绝 helper 根本不会产生的流。

**`seenKeys` 仍由调用方持有。** 让机器自己持有该集合会破坏批中回退契约：worker 崩溃后扫描器要按已交付的 key 过滤 `wireTargets`。把既有集合传进来，使该契约逐字节不变。

**`pr-command-scanner` 的 one-shot 臂从原始 `Buffer` 组装改为 `StringDecoder` + 文本。** 原注释为 `Buffer` 路径给出的理由是避开 `readline` 的 Unicode 分隔符切分；机器只按 `\n` 切分，该性质得以保留。字节度量保持不变，因此上限仍按 UTF-8 字节计；待定长度按每片增量累计、而不是每次重新度量整个前缀，因此「长行分多片到达」仍与原来一样是 O(chunk)。

**发现流的 `dir_err` 帧是按出现序号取 key 的记录。** 它们受信封约束（在 `header` 之后、`done` 之前）但没有身份：helper 可能对同一目录上报两次，原实现把两条都追加。按 `dir_err:<当前已收条数>` 取 key 让重复检查对它们不生效，从而精确保留该行为。带索引的帧按 `idx:<n>` 取 key，复现原先跨 `disc` 与 `file` 两种帧的 `entriesByIdx.has(idx)` 重复检查。发现解析器返回一个可辨识的记录联合（`dir_err` | `entry`）。

**`done` 载荷留在 op 侧。** 发现流的 `done` 携带 `discovered`；其解析器校验该整数并记录下来，然后返回普通的 `{kind:'done'}`。机器不为单个 op 长出载荷概念。

## 约束

- 零依赖模块：除自身类型外无任何导入，因此不会与持有 `MAX_EMPTY_STDOUT_LINES` 的 `session-scanner.ts` 形成导入环。
- 常量留在原处；每个调用点传入自己的上限与空行限额。
- 任何扫描器入口的公开 API 均不变。
- 违例原因字符串被统一，这会改变一行 debug 日志。各站点原先各自命名规则（`malformed JSON frame`、`duplicate file idx`、`unexpected done frame` 等），机器改为命名共享规则（`malformed frame`、`duplicate record key`、`duplicate done frame`）。八个驱动点中有七个完全忽略该参数——它们的策略是零参回调——第八个即 pr-command one-shot 臂把它拼进自己的 `Rust scan-pr-commands protocol abort (…); falling back to JS.` debug 行。因此可观察影响只是该行 debug 文本，不涉及任何 API、线帧或用户可见面。

## 风险

- **热路径上的帧回归。** 此处出错会让 daemon 静默退化为 JS 扫描或丢记录。以「原样跑全部扫描器套件」加定向机器用例缓解。
- **三处对齐可能拒绝过去被接受的流。** 只有「连续空行 >1024」、「重复 `done`」、或「恰好等于 pr-command **worker** 臂字节上限的 CRLF 行」的流受影响，而交付提前停止只发生在调用方自己已中止之后。Rust helper 这些都不产生。
- **重复检测的次序。** 机器在 `parseFrame` 成功之后才检查 `seenKeys`，而两处原实现先查自己的 map。对重复 key 而言两种次序都以同一违例告终，结局不变。

## 验证计划

- 新增 `session-scan-ndjson.test.ts`：跨分片组装、尾随 `\r` 剥离、未终结尾部冲刷、多字节与 `U+2028`/`U+2029` 安全、字节对字符上限、两种空行策略、全部八种信封违例、重复 key 拒绝、违例闩锁只触发一次、策略回调重入、分片中途停止、逐帧进度、`isStopped`、以及调用方持有的 `seenKeys`。
- artifact 扫描器既有协议违例表新增两行，钉住被收紧的 one-shot 臂（重复 `done`、空行洪泛）。
- 既有套件必须原样保持全绿：artifact、prompt-time、pr-command、usage（主套件与 fallback-chunk 套件）、`session-scanner`，以及两套常驻 worker 套件。
- 共享机器的变异见证：逐条移除帧规则，套件必须转红。机器执行的每条规则都有具名见证，包括 `handleLine` 的上限复检（用带上限的 `pushLine` 驱动——今天没有生产调用方这么用）以及每一个不同的违例原因；只断言违例**条数**会让原因失去钉桩。
- 机器自身钉不住的判断，补调用点层见证：pr-command worker 臂 `finish()` 之后的 `!stream.invalid` 闸门、pr-command one-shot 的尾部冲刷、prompt-time one-shot 的行长上限（在流结束**之前**杀进程）、以及 discovery 的 key 方案（`dir_err` 按出现序号、`disc`/`file` 共用 `idx`）。
- `npm run build && npm run typecheck`、仅对改动文件跑 ESLint/Prettier、TS 行数棘轮与 diff 级测试体积门禁。

## 验收标准

- 上述**八个列举的**调用点全部驱动 `createSessionScanNdjsonMachine`；它们都不再保留自己的行组装、信封次序或重复 key 检查。「非目标」中点名的两处按设计保留各自的帧逻辑。
- 唯一的行为变更是上文披露的三处 fail-closed 对齐（各有用例覆盖），加上「约束」中记录的 debug 日志原因字符串统一。
- 无 Rust、vendored 二进制或线协议变更。
- `main` 上已存在的套件在所有既有期望未被改写的前提下通过；本 PR 对它们只新增用例与表格行。机器套件是本 PR 新建的，其自身断言在评审中被加强（断言确切违例原因而非条数、补上限边界）。

## 开放问题

无。统一两种违例策略仍是一项独立的行为决策，在此明确不在范围内。
