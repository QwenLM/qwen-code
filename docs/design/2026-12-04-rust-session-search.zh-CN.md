# Rust 双轨跨会话全文搜索（`searchSessionContent`）

[English](2026-12-04-rust-session-search.md) | [简体中文](2026-12-04-rust-session-search.zh-CN.md)

- **状态：** 已实现（已通过 PR #19167 合入 `4e48cc22f75e`；`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin` 四平台二进制均由 `.github/workflows/verify-session-scan-helper.yml` 校验）
- **日期：** 2026-12-04
- **关联 PR / Issue：** PR #19167（合入提交 `4e48cc22f75e`）、后续跟踪 issue #19200（跟进 PR #19271）、后续性能 issue #19596（由 PR #19613 实现，合入提交 `fceaf5126e9`）；PR #19011（`qwen-session-scan` 会话目录扫描器）的后续优化；与 PR #19163（大转录索引加速）业务正交

## 背景与问题

`SessionService.searchSessionContent()` 支撑 Web Shell 侧边栏搜索路由 `GET /workspace/:id/sessions/search` 与 `GET /workspaces/:workspace/sessions/search`。在 PR #19011 解决目录列表扫描瓶颈后，对本机生产 `qwen serve`（0.29.4）的实测剖析表明，跨会话全文搜索仍是显著的交互延迟与事件循环热点：

- 在真实 `qwen-code` 会话目录（1,683 个活跃会话，最近 200 个文件合计 **1,036.9 MiB**，单文件最大 **216.0 MiB**）上，`GET /workspace/qwen-code/sessions/search?q=verify-pr&maxResults=20` 耗时 **13,496.5 ms**（仅返回 4.3 KiB 响应）。
- 对最近 20 个真实文件（351.1 MiB）的字节分布剖析揭示了根因：
  - `system`（含 `subtype`）：占 **66.6%** 字节（58,936 行）——从不参与搜索。
  - `tool_result`：占 **28.0%** 字节（6,235 行）——从不参与搜索。
  - 无文本 `assistant` 与带 `subtype` 的 `user`：占 **0.7%** 字节——从不参与搜索。
  - 真正可搜索的 `assistant` + `user` 文本记录仅占 **4.6%** 字节（1.04 GiB 中约 48 MiB）。
- 现有纯 JavaScript 路径先同步执行 `fs.readdirSync` + 逐文件 `fs.statSync`，再在 Node.js 单线程事件循环上**完全串行**流式读取最多 `maxFiles`（默认 `200`）个文件，把全部字节解码为 V8 UTF-16 字符串并逐行 `JSON.parse()`，绝大部分时间浪费在解析随后立刻丢弃的 ~95.3% 字节上。

## 目标

1. 将大型工作区（最近 200 文件约 1 GiB）的跨会话全文搜索耗时从 **~13.5 s 降至 ~100–300 ms**，同时把重 CPU 与磁盘 I/O 移出 Node.js 主线程。
2. 与现有 `SessionService.searchSessionContent()` 保持 **100% 行为等价**：
   - 严格保持 `mtime DESC` 命中顺序以及 `maxFiles` / `maxResults` 上限。
   - 严格保持 `sessionBelongsToCurrentProject(sessionId, cwd, signal)` 项目归属过滤，确保非当前项目的命中不会挤占 `maxResults` 配额。
   - 严格对齐 `extractRecordSearchText` / `projectUserTranscriptForDisplay`、ECMA-262 空白折叠、逐码点 Unicode 大小写折叠（含希腊语终结西格玛 `ς → σ`、改变长度的 `U+0130`、辅助平面字符如 Deseret）以及不撕裂代理对的 `buildSearchSnippet`。
   - 严格保持 `AbortSignal` 取消传播语义。
3. 复用 PR #19011 已落地的零外部依赖 `qwen-session-scan` 单二进制与发布流水线（**不引入新二进制或外部 crate**），并将与并发 PR #19163 的合并冲突面压到最低。

## 非目标

- 不引入落盘倒排索引 / 全文索引库。
- 不扩展到归档会话搜索（范围保持与现有 `searchSessionContent` 一致，仅 `active`）。
- 不变更 REST API 协议或摘要裁剪格式。
- 不修改 `session-scanner.ts` 与 `session-scanner.test.ts`。PR #19167 遵守该约束，以免与 PR #19163 冲突；后续改动只允许以纯新增的只读接口触碰 `session-scanner.ts`。PR #19271 现已不再修改它：起初为此新增了一个只读访问器，现改用 `main` 在 #19832 中新增且函数体相同的 `isSessionScannerBinaryRetired`；`session-scanner.test.ts` 仍未改动。

## 技术方案

### 1. Rust 辅助程序新增子命令：`search-sessions`

在 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 中新增子命令：

```text
qwen-session-scan search-sessions <chats_dir> --query-stdin [--threads N] [--max-files N]
```

- **通过标准输入传查询词（`--query-stdin`）**：避免用户搜索词暴露在进程参数（`ps`）中，杜绝 `-` 开头查询词引起的参数注入，也不受操作系统 `ARG_MAX` 限制。
- **目录扫描与安全文件打开**：
  - 读取 `<chats_dir>`（`ENOENT` 输出空流并退出 0；其他错误退出 1 交由 TypeScript 回退 JS 原样抛错）。
  - 按 `/^[0-9a-fA-F-]{32,36}\.jsonl$/` 过滤会话文件。
  - 使用 `symlink_metadata`（`lstat`）与 `open_regular_nofollow`（`O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` 一致性校验），安全跳过符号链接、FIFO、socket 与目录，不阻塞也不泄露目录外文件。
  - 按 `(mtimeMs DESC, filename ASC)` 确定性排序（与 TypeScript 比较器完全一致），并截断至 `max_files.max(1)`。
- **动态任务窃取多线程扫描 + 有序 NDJSON 流式输出**：
  - 工作线程（`std::thread::scope`，2–16 线程）通过共享 `AtomicUsize` 动态领取 `0..total` 文件下标，避免 100–450 MiB 大文件拖慢其他线程。
  - 通过轻量 `Mutex<BTreeMap<usize, FileSearchResult>>` 重排缓冲严格按 `mtime DESC` 顺序向 stdout 流式输出并及时 `flush`：
    - 协议头：`{"version":1,"type":"header"}`
    - 命中：`{"type":"match","name":"<file>","sessionId":"<firstSid>","cwd":"<firstCwd>","lineOffset":<u64>,"lineLength":<usize>,"fileSize":<u64>,"dev":"<u64>","ino":"<u64>"}`
    - 回退：`{"type":"fallback","name":"<file>"}`
    - 结束哨兵：`{"type":"done"}`
  - 未命中与跳过的文件不输出行（即使扫数百个文件，stdout 也仅数 KB）。
  - 一旦 stdout 管道关闭（`BrokenPipe`，例如 TypeScript 已凑齐 `maxResults` 或请求被取消），共享 `AtomicBool` 立即通知全部工作线程退出。
- **单文件双层完备行扫描器**：
  1. **物理行读取**：256 KiB 分块缓冲按 `\n`、`\r\n` 及独立 `\r` 切行（对齐 Node `readline` 的 `crlfDelay: Infinity`），记录精确字节 `(lineOffset, lineLength)`；单行超过 `64 MiB` 时对该文件返回 `fallback`。
  2. **首条有效记录头解析**：严格解析首个非空行以提取 `(sessionId, cwd)`；若首行损坏、粘连（`}{`）、非对象、含孤立代理对或缺少头字段，则整文件返回 `fallback` 交由 TypeScript 执行 `jsonl.parseLineTolerant`。
  3. **非可搜索行零分配快跳过（~95.3% 字节）**：首行之后的行先窥视顶层键（最多 16 个键 / 4 KiB），一旦发现非 `"user"`/`"assistant"` 的 `"type"` 或出现 `"subtype"`，即用紧凑 SWAR 加速的 `in_string` / `escape` / `depth` 状态机扫描行尾，验证：
     - `depth` 在最后一个字节 `}` 之前始终 `>= 1`（拦截 `}{` 粘连行与 `}GARBAGE{` 尾随对象）；
     - 后续顶层（`depth == 1`）未再出现 `"type"` 或含反斜杠转义的键（拦截重复键或转义键覆写 `"type"`）。
       任一守卫触发均转入完整严格解析（并在非法/粘连行上触发文件级 `fallback`）。
  4. **可搜索行精确文本抽取与 Unicode 匹配（~4.6% 字节）**：
     - 严格解析无 `subtype` 的 `user`/`assistant` 记录，完整复刻 `projectUserTranscriptForDisplay`（校验 `systemPayload` 为普通对象、检测 `hookContext` 或末尾 `<qwen:user-prompt-submit-context>` part、优先采用权威 `displayText` 含空串 `""`，以及在无 `systemPayload` 时剥离旧格式末尾 hook-context part）。
     - 按精确的 25 个 ECMA-262 `/\s/` 空白码点（显式排除 `U+0085` NEL）折叠为单空格，并用 `char::to_lowercase()` + `'ς' → 'σ'` 折叠字符（已针对 Node 26 在全部 1,114,112 个 Unicode 码点上实测 0 差异）。
     - 命中首条匹配记录后立刻停止读该文件并输出精确 `(lineOffset, lineLength)`。

### 2. TypeScript 编排模块（`session-search-scanner.ts`）

为满足 `scripts/ts-file-size-ratchet.json`（抽离后将 `sessionService.ts` 行数上限从 `7,693` 下调至 `7,473` 行），同时在当时避开 PR #19163 开放期间对 `session-scanner.ts` 的改动（现行规则见上文非目标），将全部搜索辅助函数与双轨编排收拢至独立模块 `packages/core/src/services/session-search-scanner.ts`：

- **业务权威判定全部留在 TypeScript**：
  - 每收到一条 Rust `"match"`，TS 先执行 `sessionBelongsToCurrentProject(sessionId, cwd, signal)`；非当前项目直接忽略且不计入 `maxResults`。
  - 属于当前项目的命中行由 TS 经 `openNoFollow` 打开文件（遇到 `EUNVERIFIABLE` / `ELOOP` / 非常规文件时严格 fail-closed 跳过，不按路径二次普通打开），校验 `dev`/`ino`（可验证时）与 `size >= lineOffset + lineLength`，读取精确物理行及前后各 1 字节换行边界哨兵，再执行权威的 `jsonl.parseLineTolerant` → `extractRecordSearchText` → 空白折叠 → `indexOfCaseInsensitive` → `buildSearchSnippet`。
  - 凡边界校验失败、文件并发截断/重写、解析或复核未命中，或 Rust 返回 `"fallback"` 的单文件，均对该单文件无缝回退至 `searchSessionFileForQuery`。
  - 一旦确认 `hits.length >= maxResults`，TS 立刻终止 Rust 子进程并返回 `hits`。
  - 若 Rust 进程异常退出、在收到 `{"type":"done"}` 之前流被截断（且尚未凑满 `maxResults`）、输出非法协议行，或在等待下一条 helper 输出/等待 helper 退出期间连续停滞 `30 s`（仅面向 helper 的无进展守卫：TS 执行归属/命中确认 I/O 期间暂停、helper 退出即永久撤防，触发时通过 `debugLogger.warn` 记录），TS 无缝回退至纯 JS 路径重新扫描。对返回用法退出码 `2`（或 `126`/`127`、永久派生错误 `ENOENT`/`EACCES`/`ENOEXEC`/`EPERM`）的不兼容二进制，进程内永久淘汰并输出一条 `debugLogger.warn` 日志，避免重复派生；I/O 退出码 `1` 保持瞬时语义。
- **启用阈值与紧急开关**：
  - `QWEN_DISABLE_RUST_SESSION_SEARCH=1`（或全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1`）强制走纯 JS 路径。
  - 查询词含孤立 UTF-16 代理对时直接走 JS 路径（UTF-8 标准输入无法无损编码孤立代理对）。
  - 小工作区直通阈值：当活跃会话文件数 `< RUST_SESSION_SEARCH_DEFAULT_MIN_FILES`（默认 `16`，可通过 `QWEN_SESSION_SEARCH_MIN_FILES` 覆盖）**且**总字节数 `< RUST_SESSION_SEARCH_DEFAULT_MIN_BYTES`（默认 `1 MiB`，可通过 `QWEN_SESSION_SEARCH_MIN_BYTES` 覆盖）时，复用已采集的 `lstat` 留在进程内 JS 执行（免除小目录 2–3 ms 派生开销，同时保证单文件数 MB 以上的大会话仍能命中 Rust 快路径）。
  - JS 回退路径 `searchSessionFileForQuery` 同步改用 `openNoFollow`（`O_NONBLOCK` + `isFile()`），确保双轨一致拒绝软链与 FIFO 且不挂起。

## 设计决策与权衡

| 决策项         | 选定方案                                                                 | 理由                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 辅助二进制形态 | 复用 `qwen-session-scan` 新增 `search-sessions` 子命令                   | 零新增打包/权限/发布流水线，直接复用 `resolveSessionScanner` 与 `verify-session-scan-helper.yml`。                                     |
| TS 模块拆分    | 独立 `session-search-scanner.ts` + `sessionService.ts` 薄委托            | 将 `sessionService.ts` 棘轮上限从 7,693 行下调至 7,473 行；PR #19167 当时也因此未触碰 `session-scanner.ts`（历史原因，见上文非目标）。 |
| 查询词传输     | `--query-stdin`                                                          | 不在 `ps` 参数中泄露搜索词，避免 `-` 开头参数歧义与 `ARG_MAX` 上限。                                                                   |
| 输出协议       | 带 `(lineOffset, lineLength)` 的有序流式 NDJSON                          | 凑满 `maxResults` 立刻早停、避免大行打爆 stdout 缓冲，且摘要裁剪 100% 留在 TS 权威路径。                                               |
| Unicode 保真   | 显式 25 码点 ECMA-262 空白 + `char::to_lowercase()` + `ς→σ`，TS 逐条复核 | 全量 1,114,112 码点实测 0 差异；TS 复核兜底保证即便未来 Unicode 版本演进也逐字节一致。                                                 |

## 约束与风险

- **多平台预编译二进制**：`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin` 四平台预编译二进制均已同步至当前源码摘要，并由 `.github/workflows/verify-session-scan-helper.yml` 校验（未覆盖或过期平台自动回退 JS 轨，不兼容的退出码 2 二进制经一条告警日志后永久淘汰）。
- **无进展超时回退**：30 秒无进展守卫仅在等待下一条有效 helper 流事件或等待 helper 退出时运行（TS 执行确认/归属 I/O 期间暂停、helper 一旦退出即永久撤防），既不会误杀持续产出结果的慢盘扫描，也不会把 TS 侧慢确认 I/O 误算为 helper 卡死；仅当 helper 本身静默停滞满 30 秒时才终止子进程、输出 debug 告警并回退 JS。
- **与并发 PR #19163 协同**：两者共享 `qwen-session-scan.rs`、`verify-session-scan-helper.yml`、`.github/workflows/.size-baseline` 及预编译二进制；`search-sessions` 独立成块放置在 `qwen-session-scan.rs` 内，合并时仅需合并 `main()` 1 行分派并重编一次二进制。
- **符号链接与 FIFO 安全**：Rust 与 JS 双轨统一使用 `O_NOFOLLOW | O_NONBLOCK` + `isFile()` 拒绝软链、非常规文件与 `EUNVERIFIABLE` 文件身份（fail-closed，不按路径二次打开）。

## 验证计划与验收标准

1. **单元与契约测试**：
   - `packages/core/src/services/sessionService.search.test.ts` 全部既有测试在默认阈值、强制走 Rust（`QWEN_SESSION_SEARCH_MIN_FILES=0`）与强制走 JS（`QWEN_DISABLE_RUST_SESSION_SEARCH=1`）三种配置下全绿。
   - 新增 `packages/core/src/services/session-search-scanner.test.ts`，覆盖：ASCII / 中文 / emoji 代理对、`U+0130`、Deseret 辅助平面大小写、希腊语终结西格玛（`Σ`/`σ`/`ς`）、`U+0085` 非空白 vs `\uFEFF`/`\u3000` 空白、跨 part 空白折叠、`displayText`（含空串 `""`）、旧格式末尾 hook-context 剥离、`subtype` 跳过（字符串与 `null`）、重复/转义 `"type"` 键、`}{` 粘连行与 `}GARBAGE{` 损坏行、查询词与内容含孤立 UTF-16 代理对、跨项目过滤不挤占 `maxResults`、软链与 FIFO 拒绝且不挂起、`AbortSignal` 扫描中途取消、子进程崩溃/截断 fail-closed 回退 JS，以及 `-` 开头查询词不触发参数解析错误。
2. **本机真实数据双臂对拍与性能基准**：
   - 在本机真实 `qwen-code/chats`（1,683 会话，最近 200 文件 1.04 GiB）上，针对高命中、部分命中、零命中、中文/Unicode 等多类查询分别开启 Rust 与关闭 Rust（`QWEN_DISABLE_RUST_SESSION_SEARCH=1`）双臂运行 `SessionService.searchSessionContent`，断言返回 `{ sessionId, snippet }[]` **100% 深度相等**并记录端到端提速比。
3. **仓库与 CI 门禁**：
   - 同步扩展 `.github/workflows/verify-session-scan-helper.yml` 对 `search-sessions` 的已提交/现编一致性与软链/FIFO 校验，并更新 `.github/workflows/.size-baseline`。
   - `npm run build`、`npm run typecheck`、`npm run lint`、TS 行数棘轮、workflow 体积/预算门禁及受影响 Vitest 套件全绿。

## 实测验证结果（Linux x64 本机基准）

在 Linux x64（`rustc 1.99.1`、Node.js v26.12.1）上针对本机真实 `qwen-code/chats` 目录（1,683 个活跃会话，最近 200 文件合计 1,036.9 MiB，单文件最大 216.0 MiB）做双臂实测，并断言开启 Rust 与 `QWEN_DISABLE_RUST_SESSION_SEARCH=1` 返回结果 100% `assert.deepStrictEqual`：

| 查询类型                                     | 命中数 | JS（改动前） | Rust（改动后） | 提速倍数 | 一致性 |
| -------------------------------------------- | -----: | -----------: | -------------: | -------: | :----: |
| 高命中 ASCII（`verify-pr`，`maxResults=20`） |     20 |   1,173.7 ms |       113.0 ms |    10.4x | EXACT  |
| 高频词早停（`test`，`maxResults=20`）        |     20 |     168.5 ms |        45.8 ms |     3.7x | EXACT  |
| 中低命中中文（`过载诊断`）                   |      3 |   8,139.6 ms |       508.2 ms |    16.0x | EXACT  |
| 多词空白折叠（`session  scanner`）           |      5 |   7,900.6 ms |       498.4 ms |    15.9x | EXACT  |
| 零命中全扫（1.04 GiB）                       |      0 |   8,856.0 ms |       499.8 ms |    17.7x | EXACT  |

## 后续性能优化（#19596）：字节预筛、单文件分块并行与消除整文件回退

- **日期：** 2026-12-09
- **触发背景：** 当大型活跃工作区最近 200 个转录增长至 **3.2–3.4 GiB**（单文件达 **156–448 MiB**，其中约 96% 为 `system:attribution_snapshot` / `tool_result` / `system:ui_telemetry`）时，第一期方案遇到四个结构性瓶颈：
  1. 单核有效吞吐上限仅 **~353 MiB/s**（低于页缓存读带宽约 11 倍），原因在于每条非对话行都运行逐字节 `verify_disqualified_tail`，且 `JsonParser::skip_string` 在跳过 `assistant` 工具负载时逐字节推进。
  2. 仅按文件粒度并行导致 156–448 MiB 超大单文件钉死单个工作线程，既限制多核扩展性，又在队头阻塞有序流式输出与 TS 早停。
  3. 大文件中只要出现单条崩溃截断行或孤立 UTF-16 代理对，即触发整文件回退至单线程 JS（例如 `qwen-code-x1` 中 3 个合计 **614.5 MiB** 的文件被迫回退，将端到端搜索拖慢至 **8.9–15.0 s**）。
  4. 超过 `64 MiB` 的单行即使不可能命中查询也会触发整文件 JS 回退。

### 核心改动（零线协议变更）

1. **完备字节级预筛（`QueryPrefilter`，AVX2 + 跨平台 8 字节 SWAR）**：
   - 从 `folded_query` 提取最具选择性的安全字节段（最长 64 字节）：排除 `"`、`\`、`/` 的可打印 ASCII，以及大小写不变的 Unicode 区间（平假名、片假名、CJK 基本与扩展 A、韩文音节、Emoji）——已在全部 1,114,112 个码点上穷举验证：除 `U+0130`（`İ → i\u0307`）与 `U+212A`（`K → k`）外无任何其他码点折叠入安全集合。
   - 在每个 256 KiB 读缓冲上做单遍 SIMD/SWAR 扫描，同时检测 `(needle | \u | 含 'i' 时的 [0xC4,0xB0] | 含 'k' 时的 [0xE2,0x84,0xAA])`，并配合栈上跨块重叠窗口保证零漏报。未命中的 256 KiB 缓冲直接跳至末尾 `\r`/`\n`，不切内部行、不解析 JSON；未命中的 `>64 MiB` 超长行以 O(1) 内存流式丢弃而不触发回退。
   - 不存在安全字节段的查询（如希腊语 `οδυσσευς`）平滑退化为 `QueryPrefilter::None`。
2. **单遍非对话行快跳过 + SWAR `JsonParser`**：
   - 在 `try_fast_skip_non_searchable` 中新增单遍 AVX2/SWAR 判定 `tail_may_override_or_glue`：只要行尾既不含 `\u` 也不兼含 `"type"` 与（`"user"` 或 `"assistant"`），即直接跳过 `verify_disqualified_tail`，即便在无预筛或高频词命中预筛时也能省去约 98% 的行尾状态机扫描。
   - `JsonParser::parse_string` 与 `JsonParser::skip_string` 共用 8 字节 SWAR 扫描器 `find_json_string_special` 快速定位 `"`、`\` 与 `< 0x20`。
3. **消除截断行与孤立代理对引发的整文件回退**：
   - 解析出首条记录头之后，若某行未触及嵌套深度上限却解析失败，且不包含任何闭合的顶层 `{...}` 对象（`line_has_complete_top_level_object`，严格镜像 `recoverObjectsFromLine`），则 `jsonl.parseLineTolerant` 必返回 `[]`，Rust 侧直接跳过该损坏行；`}{` / `}GARBAGE{` 粘连行仍保留回退至 JS。
   - 由于 Rust 搜索仅在查询词不含孤立代理对时启用，`JsonParser::parse_search_text_value` 在 `parts[].text` 与 `displayText` 遇到孤立 UTF-16 代理对时按屏障切分为多个合法 UTF-8 片段分别匹配，既不跨孤立代理对误连也不再回退整文件（用户 hook-context 末尾 part 含孤立代理对时仍保守 fail-closed 回退）。
4. **两阶段单文件分块并行（`#[cfg(unix)]`）**：
   - 对 `>= 8 MiB` 且 `threads > 1` 的大文件，工作线程先在单次 `pread` 路径中探测前 `2 MiB`（`LargeProbe`，顺带解析首行身份；若前 2 MiB 即命中则直接返回，高频词查询零多余分块开销）。
   - 仅当 2 MiB 探测未命中时，才将 `[2 MiB, file_size)` 动态扇出为 `4 MiB` 行对齐尾块（`align_chunk_start_unix`，对 `\n`、`\r\n`、独立 `\r` 及跨块超长行保证与串行扫描逐行等价），放入按 `(file_idx, chunk_idx)` 排序的小顶堆优先级队列，并配合每文件 `earliest_hit_chunk` 早停取消与最早块就绪即流式输出。
   - 非 Unix 平台保持按文件并发，同时完整享有预筛、SWAR、快跳过与零不必要回退优化。

### 实测验证结果（#19596，Linux x64 本机基准）

在静态真实工作区上通过 `searchSessionContentInDir`（`maxResults=20`、`maxFiles=200`）端到端实测（`rustc 1.99.1`、Node.js v26），断言纯 JS、旧 Rust（`origin/main`）与新 Rust（#19596）三臂结果 100% `assert.deepStrictEqual`：

- **`qwen-code-x1`（3.39 GiB，120 个文件，最大单文件 448 MiB，改动前含 3 个合计 614.5 MiB 的整文件 fallback）**：

| 查询类型                                 | 命中数 |     纯 JS | 旧 Rust（`main`） | 新 Rust（#19596） | 相对旧 Rust | 相对纯 JS | 一致性 |
| ---------------------------------------- | -----: | --------: | ----------------: | ----------------: | ----------: | --------: | :----: |
| 零命中 ASCII（`zzzxxyy...`）             |      0 | 46,527 ms |          8,956 ms |            194 ms |       46.1x |    239.6x | EXACT  |
| 零命中中文（`过载诊断`）                 |      0 | 52,159 ms |         11,182 ms |            361 ms |       31.0x |    144.4x | EXACT  |
| 低命中 ASCII（`fix issue`）              |     13 | 29,670 ms |          2,489 ms |            626 ms |        4.0x |     47.4x | EXACT  |
| 早停查询（`verify-pr`，`maxResults=20`） |     20 |  8,974 ms |          1,548 ms |            135 ms |       11.5x |     66.7x | EXACT  |
| 高频早停（`session`，上限 20）           |     20 |    320 ms |             69 ms |            124 ms |        0.6x |      2.6x | EXACT  |
| 非 ASCII 折叠词（`οδυσσευς`，无预筛）    |      0 | 40,902 ms |         15,052 ms |          1,712 ms |        8.8x |     23.9x | EXACT  |

- **`qwen-code-x9`（552 MiB，29 个文件，最大单文件 156 MiB）**：

| 查询类型                              | 命中数 |    纯 JS | 旧 Rust（`main`） | 新 Rust（#19596） | 相对旧 Rust | 相对纯 JS | 一致性 |
| ------------------------------------- | -----: | -------: | ----------------: | ----------------: | ----------: | --------: | :----: |
| 零命中 ASCII（`zzzxxyy...`）          |      0 | 6,777 ms |            564 ms |             57 ms |        9.9x |    119.5x | EXACT  |
| 低命中 ASCII（`fix issue`）           |      3 | 5,341 ms |            522 ms |             93 ms |        5.6x |     57.5x | EXACT  |
| 高频早停（`session`，上限 20）        |     20 |    57 ms |             31 ms |             30 ms |        1.0x |      1.9x | EXACT  |
| 非 ASCII 折叠词（`οδυσσευς`，无预筛） |      0 | 6,794 ms |            455 ms |            154 ms |        2.9x |     44.0x | EXACT  |

- **新增测试覆盖（#19596）**：新增 5 组 Rust 单元测试，原在 `qwen-session-scan.rs`，#19611 之后位于 `session-scan` Cargo crate 各模块（crate 合计 29/29 全绿——#19596 的 5 组搜索套件加上合并带入的 artifact/prompt-time/usage/pr-command/export 覆盖，涵盖 1,114,112 码点预筛不变式穷举与独立 `has_i`/`has_k` 断言、AVX2/SWAR/标量边界对齐、孤立代理对与截断行判定以及 `3..=64` 字节步长分块行切分验证）；`session-search-scanner.test.ts` 新增 3 组双轨 Vitest 套件（29/29 全绿，含 >64 MiB 单行丢弃/重同步契约）；`sessionService.search.test.ts` 补齐事件驱动的确定性 mid-scan abort 校验（60/60 全绿）。
- **多平台二进制同步**：全部四个预编译目标（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）由 `.github/workflows/verify-session-scan-helper.yml` 按 helper 源码摘要钉住。至 #19610 为止源码是单文件 `qwen-session-scan.rs`（最终摘要 `0fe443fc447c`；搜索分节切片 `5692664f8e02` 在每次 main 同步中逐字节不变，main 在该分节内的唯一新增是 #19618 的语义等价 SWAR 辅助函数 `find_byte_swar` 与 `find_quote_backslash_or_e2`）。自 #19611 起源码为 `session-scan` Cargo crate，摘要覆盖 crate 全部源文件（当前 `904923441fe5cfca`），四个已提交二进制均内嵌该摘要。Windows（`x86_64-pc-windows-msvc`）元数据检查 0 告警通过。
- **跟进覆盖（已合入 PR #19613 的评审）**：>64 MiB 丢弃/重同步用例新增四条直接 CLI 夹具。两条派发路径对这一形状都在同一 256 KiB 网格上读取：`--threads 1` 时是整文件顺序扫描；helper 默认（`default_threads()` = `available_parallelism()` 夹到 `2..=16`）下，不小于 `SEARCH_PARALLEL_FILE_MIN_BYTES`（8 MiB）的文件被派给 2 MiB 的 `LargeProbe`，其唯一范围门是 `line_start >= range_end`——超长行不会在 probe 范围内终止，故 probe 一路读到上限并自行升级。tail chunk 仅在 probe 返回 `NoMatch` 时才入队，因此这些夹具在任何线程数下都不会进入分块扇出；这正是 `--threads 4` 比对逐字节一致的原因，该比对钉的是 Seq reader 与 Pread probe 的一致性，而非分块对齐。**Case C** 把 needle 放在巨行最开头，使 `current_line_may_match` 在越过上限时已为真，由 mid-buffer 超限分支升级、不进入丢弃状态。**Case D** 在已被丢弃的行内部跨越读缓冲边界，且 tail 长于一个缓冲，由 mid-buffer discard 臂的 `boundary_may_match(&scratch.overlap_tail, seg)` 判定。**Case E** 重复该跨界但 tail 短于一个缓冲，使终止符落在跨界缓冲内，由 terminated-segment discard 臂自己的 `boundary_may_match` 站点判定。**Case F** 让一条刚超上限的行在「越限缓冲」内结束、needle 靠近行尾，由 terminated-segment 超限守卫判定而非其 mid-buffer 孪生分支。跨界夹具把 needle 切在「边界前 `needle.len - 1` 字节」处（Case D 的 20 字节 needle 为 19/1，Case E 的 22 字节为 21/1）——`overlap_bytes()` 为 `bytes.len().max(3) - 1`，保留窗口刚好够用，少保留一字节即丢命中——该切分以**实际写入磁盘的字节**开窗见证，每条夹具的 tail 均对照读缓冲尺寸断言以防判定臂被静默调换，两个尺寸常量均从 helper 源码读取（锚定测试模块而非已解析二进制，后者可能被 `QWEN_SESSION_SCAN_BIN` 指向别处）而非镜像拷贝。Case B 的注释点名它实际走的 discard-state resync 臂（`prefilter.may_match(seg)`）。每条夹具均断言恰好一次回退事件，且 `--threads 4` 输出逐字节一致。
