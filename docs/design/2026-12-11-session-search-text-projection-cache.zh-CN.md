# 会话内容搜索：可搜索文本投影缓存

[English](2026-12-11-session-search-text-projection-cache.md) | [简体中文](2026-12-11-session-search-text-projection-cache.zh-CN.md)

状态：本次改动已实现。下文的基准数字是在开发机生产语料上的实测观察，不构成保证。

## 问题

跨会话内容搜索（`SessionService.searchSessionContent`，由
`GET /workspace/:key/sessions/search` 提供）会流式读取每个候选转录，并匹配
`user`/`assistant` 消息文本。在真实生产存储上，可搜索文本只占字节的极小部分：

- 抽样 `~/.qwen/projects/-home-shaojin-wensj-git-qwen-code/chats` 中最新的 20 个
  `qwen-code` 会话：原始 JSONL 共 3,011.3 MB、262,820 行，其中可搜索的
  `user`/`assistant` 纯文本只有 15.43 MB（0.51%）。
- 其余 99.49% 是 `tool_result`、`attribution_snapshot`、`ui_telemetry`、
  `file_history_snapshot` 等内容搜索从不匹配的记录。

由此产生两个后果：

1. **冷盘延迟。** 扫描最新的 200 个 `qwen-code` 转录，是为了匹配兆字节级文本而读取
   吉字节级数据。在 OS 页缓存冷态下这需要数十秒，而且由于请求之间不保留任何成果，
   每次搜索都要完整重做。
2. **静默的覆盖上限。** `maxFiles` 默认 200，因此第 201..N 个会话根本不会被搜索。
   在抽样存储上，这把大部分历史对内容搜索隐藏了起来，且没有任何信号告知用户结果集
   已被截断。

## 现状

- `packages/core/src/services/session-search-scanner.ts` 拥有双轨：原生
  `search-sessions` helper 做并行 I/O 与字节级候选粗筛，TypeScript 做权威匹配、
  项目归属校验与摘要构造，并逐条重读上报的行以确认。
- `packages/core/vendor/session-scan/src/search.rs` 实现该 helper。它在每个文件的
  首个命中处停止，且不保留已解析的内容。
- 侧车与缓存约定已经存在：`session-prompt-time-sidecar.ts`（按会话的 JSON 侧车、
  原子写、权限 `0600`）、`session-transcript-index-cache.ts`（位于 `cache/` 下的
  按 runtime 缓存目录、防软链创建、realpath 包含性校验、体积/数量上限、孤儿清理），
  以及作为只读信任门的 `allowSidecarWrite`。

## 目标

- 搜索未变化的转录时不读取其原始字节。
- 转录增长时只解析追加区域来更新（同时顺序重哈希已缓存前缀以检出原地改写）。
- 相对权威 TypeScript 搜索，绝不产生假阴性或假阳性。
- 只读 runtime 上绝不写缓存文件。
- 绝不回归冷盘搜索延迟，包括冷存储上的首次搜索（同时如实说明在页缓存暖态下常见
  词提前退出路径的微小开销）。
- 把内容搜索覆盖扩展到 200 个会话以上，直至缓存的饱和上限（`4096` 条目 /
  `512 MiB`，淘汰时保留最近修改的转录），同时不让最坏情况比今天更慢。

## 非目标

- 不改 Web Shell UI、不加 SDK 流式方法、不加 SSE 路由。流式搜索结果属于另一项工作。
- 不改权威 TypeScript 匹配语义（`extractRecordSearchText`、
  `normalizeSessionSearchQuery`、`normalizeSigma`、`indexOfCaseInsensitive`、
  `buildSearchSnippet`、`belongsToProject`）。
- 不引入新的原生依赖。helper 仍是零依赖 Rust crate。
- 不做全文索引、排序或正则搜索。

## 方案

两个原生子命令拆分工作，使**搜索绝不为投影构建付出代价**：

- `search-sessions-text` 回答查询。对每个候选，它要么搜索当前投影，要么交回既有的
  `scan_one_search_file`。它不做任何写入。
- `build-search-text` 构建与扩展投影。TypeScript 在一次成功的缓存搜索之后，以后台、
  限流、按字节设界的后台任务触发它，绝不在请求路径上运行。

### 投影侧车

每个会话一个紧凑二进制侧车 `<sessionId>.qst`，放在按 chats 目录划分的缓存目录中。
每个侧车存储：

- 源文件身份：`dev`、`ino`、`size`、`mtime_secs`、`mtime_nanos`；
- 源字节 `[0, size)` 的 `prefix_sha256`；
- 首条记录的 `sessionId` 与 `cwd`（项目归属的属主）；
- 每条可搜索记录一个条目：精确的源 `lineOffset`、`lineLength`，以及折叠后的可搜索文本。

文本用与匹配路径相同的 `fold_js_string_into` 折叠（小写、`ς → σ`、JS 空白折叠），
因此暖搜索是在几 KB 上做普通 `contains`，而不是解析数百 MB。条目以借用的字节切片
被搜索，因此提前命中的查询绝不会为每条记录分配字符串。

### 搜索路径

对每个候选，按与 `search-sessions` 相同的 mtime 降序 / 文件名升序（共享
`enumerate_search_candidates`）：

1. 用 `open_regular_nofollow` 打开转录并 stat。不读任何字节。
2. 若 `QST1` 侧车存在且其 `dev`/`ino`/`size`/`mtime_secs`/`mtime_nanos` 与转录
   全部相等，搜索其条目并上报首个命中。上报的 `lineOffset`/`lineLength` 由既有
   TypeScript `readAndConfirmMatchedLine` 确认，与 `search-sessions` 完全一致。
3. 否则在 `file_idx` 处记录一次缓存未命中。原始扫描名额通过连续分类水位线严格按
   mtime 降序分配（绝不由先到达的线程抢占）。前 `max_raw_files` 个未命中交给未改动
   的 legacy 匹配器（每个 worker 复用单个 `SearchWorkerScratch`，在 Unix 上对不小于
   8 MiB 的未缓存大文件经共享 `probe_large_search_file` / `run_tail_chunk_task`
   分块并行，其探测名额与续块簿记由两条搜索循环共用的同一个 `ProbeQueue` 承担，
   列表期的分块判定 `fans_out` 与池宽决策 `search_worker_count` 亦由池大小决策与
   名额认领共用）；超过 `max_raw_files` 的未命中输出 `NoMatch`，与今天截断行为
   一致。缓存命中消耗 0 个原始名额。

由于第 3 步复用未改动的 legacy 匹配器与大文件分块并行，冷搜索的代价与今天相同——
包括以 O(1) 丢弃不匹配的超长行、在粘连行之前提前退出，以及大转录的多线程分块。
若较旧的 helper 二进制以退出码 2 拒绝 `search-sessions-text`，TypeScript 仅为该
二进制禁用文本子命令并回退到 legacy `search-sessions`，不会报废该二进制或惩罚其
门控。

### 构建路径

`build-search-text` 遍历同样排序的候选。对每个候选只以 `open_regular_nofollow`
打开一次，按其 `fstat` 身份在**预留任何字节预算之前**先跳过已是最新状态的 `QST1`
投影与 `QSS1` 跳过标记：

| 条件                                                                                                    | 动作                                                                     |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `dev`/`ino`/`size`/`mtime` 匹配既有 `QST1` 侧车或 `QSS1` 跳过标记                                       | 无需处理；消耗 0 字节预算。                                              |
| 单个转录 `size > max_bytes`                                                                             | 计入 `oversize`（该预算永远装不下）；消耗 0 字节预算。                   |
| `dev`/`ino` 相等、`size` 增长、`cachedSize-1` 处字节是换行符，且 `sha256([0, cachedSize))` 等于已存摘要 | 预留完整 `fstat` 大小，只解析 `[cachedSize, size)`，扩展条目并原子重写。 |
| 其他任何情况（缺失、截断、替换、inode 交换、前缀被改写、侧车损坏）                                      | 预留完整 `fstat` 大小，从原始转录重建。                                  |

追加判定会重新哈希已缓存前缀。这是一趟顺序的内存带宽级读取，不做 JSON 解析；
活跃哈希器会被带入抽取过程，因此新的前缀摘要不需要第二趟读取。省掉这一步会让
「原地改写且同时增长」的文件提供过期文本，那就是假阴性。

抽取在逐行解析过程中增量强制 `MAX_PROJECTION_BYTES`（16 MiB）、
`MAX_PROJECTION_ENTRIES`（2,000,000）与 `MAX_OWNER_BYTES`（64 KiB），超限时立即
中止而不是无界缓冲内存。当文件无法投影——粘连对象、深度受限记录、超过
`MAX_SEARCH_LINE_BYTES`（64 MiB）的行，或投影超出上限——构建器会原子写入一个带
身份与 SHA-256 trailer 的 80 字节 `QSS1` 跳过标记。`parse_header` 拒绝 `QSS1`，
因此搜索始终回退到原始匹配器（零假阴性）；而后续构建会跳过该未变化文件，不再重读
也不消耗预算。

构建被双重设界：`--max-files` 个候选与跨未缓存/已更新文件的 `--max-bytes` 原始转录
字节（默认 1 GiB）。读取前按已打开描述符的 `fstat` 体积预留整个文件（且读取止于
`stamp.size`），因此预算绝不会被读了一半或并发增长的转录超出。由于已是最新状态的
条目不消耗预算，后续调用会从上一次预算停止处继续；大于整个 `--max-bytes` 的单文件
会在 `done` 汇总的 `oversize` 字段中上报，并由原始扫描回答。

### 缓存位置、写入与生命周期

- 目录：`<runtimeBaseDir>/cache/search-text/<sha256(chatsDir)>`。按 chats 目录做键
  使 active 与 archived 存储互不混淆；位于已解析的 runtime base dir 之下，意味着
  次要 workspace 绝不可能写进主 runtime 的存储。
- 创建方式对齐 `session-transcript-index-cache.ts`：目录权限 `0700`、每一层都用
  `lstat` 拒绝软链、并对 runtime base dir 做 `realpath` 包含性校验。TypeScript 拥有
  创建权；helper 只往已存在的目录里写。
- 写入以 `O_CREAT | O_EXCL | O_NOFOLLOW` 加权限 `0600` 写到唯一临时名，再 `rename`。
  临时路径上被植入的软链会被拒绝；最终路径上被植入的软链会被替换，绝不会被穿透写入。
  `O_NOFOLLOW` 取自 `platform.rs`，因为 arm64 Linux 上它的值不同。
- 超过 16 MiB 的侧车不缓存（改为写入 `QSS1` 跳过标记）；原始扫描仍然正确。
- TypeScript 在一次成功的缓存搜索后异步尽力清理，按目录限流为每 5 分钟一次：仅删除
  转录 `lstat` 返回 `ENOENT` 的条目（`EACCES`/`EIO` 等瞬时错误保留侧车不动），顺带
  清扫早于 5 分钟构建截止时间的遗留 `.tmp` 文件，再按**最旧转录优先**（以转录自身的
  `mtimeMs` 为键，而非侧车写入时间）淘汰，强制 `4096` 条目与 `512 MiB` 总量上限。

### 只读信任边界

`SessionContentSearchOptions.allowSidecarWrite` 由路由既有的 `runtime.trusted` 经
`searchWorkspaceSessionsForResponse` 传入。该保证是结构性的，而非一个开关：

- `search-sessions-text` 完全不含写入路径，因此在任何 runtime 上都安全。
- 当 `allowSidecarWrite` 为 `false` 时，TypeScript 仅在缓存目录已存在时才解析它、
  绝不创建，也绝不触发构建器。

### 抬升覆盖上限

调用方显式传入 `maxFiles` 时，它仍是硬上限。走默认值时，缓存原生路径考虑**全部**
会话（`--max-files <sessionFileCount>`），而 `--max-raw-files` 保持 legacy 默认的 200。
缓存命中不消耗原始预算，因此：

- 冷态下最坏情况恰好等于今天的工作量——按确定性 mtime 降序最多 200 次原始转录扫描；
- 随着后台构建器 warming 缓存，每次搜索都能触达更深，直至缓存饱和上限（`4096` 会话
  / `512 MiB`，保留最新转录）；
- JavaScript 兜底与 legacy 原生路径仍保留 200 文件切片，因此 helper 被禁用或不可用
  时绝不会变成无界扫描。

`AbortSignal` 全程被尊重：既有的 helper 看门狗、按序归并输出与循环中途让出均未改变。
后台构建器复用 `unrefSessionScannerChild` 与 `terminateSessionScannerChild` 并在
5 分钟截止时间上带幂等结算守卫，绝不继承调用方信号，且忽略退出码因此绝不会门控或
报废 helper 二进制。

## 设计决策与理由

- **在请求路径之外构建。** 抽取每条可搜索行，严格比「在首个命中处停止」的匹配器做
  更多工作。在真实语料上实测：对一个常见查询折叠 200 个文件约需 91 s，而 legacy
  匹配器约 0.7 s 就能回答。把这份工作放进搜索会是严重回归，因此构建器改为后台、
  限流且按字节设界。
- **存折叠文本而非原文。** 存折叠形式让暖搜索变成普通子串判定，并使侧车保持很小。
  折叠通过唯一的 `select_search_text` 选择器与匹配路径共享，因此两者不会漂移。
  投影折叠只省去了逐段提前退出，这使它成为超集粗筛：可能过报（由 TypeScript 对照
  原始行确认），但绝不会漏报。
- **按会话侧车，而非整 workspace 单包。** 单包在每次追加时都要整体重写，并会让并发
  写入串行化。按会话文件使追加成为局部重写，不需要跨会话锁，也与 prompt-time 侧车
  约定一致。代价是每个会话多一次小文件打开，相对它省下的吉字节级读取可以忽略。
- **带 SHA-256 trailer 的二进制格式。** 带边界检查的游标加上覆盖整个 body 的摘要，
  能检出截断、位翻转与撕裂写。仅靠身份无法检出侧车损坏，而文本中一个被破坏的字节
  可能隐藏命中，因此该摘要对「零假阴性」保证是承重的。
- **身份中使用纳秒 mtime。** 毫秒取整会让同一毫秒内的改写被当作未变化而放行。
- **借用式条目迭代。** 暖搜索逐条目校验 UTF-8 并在首个命中处停止，因此常见查询不必
  为物化每条记录付出代价。

## 约束

- 改动 crate 内任何 `.rs` 都会移动内嵌源码摘要，因此每个 vendored target 都必须用
  `node scripts/build_session_scan.mjs <target>` 重编，并由
  `.github/scripts/verify-session-scan-helper-parity.cjs` 校验。本次改动已同步全部
  四个 target：x86-64 Linux 与 riscv64 Linux 在本机重编，两个 ARM64 target 取自校验
  车道产物，落盘前逐个确认内嵌当前源码摘要且同时含两个新子命令。
- `packages/core/src/services/sessionService.ts` 被
  `scripts/ts-file-size-ratchet.json` 钉在当前行数。两个搜索接口移到了本就消费它们的
  `session-search-scanner.ts` 并再导出，因此公开导入面不变，也不会超出钉值。
- helper 流协议不变（`header` / `match` / `fallback` / `done`），因此 TypeScript 消费端、
  门控、冷却与看门狗被原样复用。
- 既有 parity 夹具钉住「每次搜索一次原生搜索 spawn」。它们通过
  `setSessionSearchTextBuildForTesting(false)` 禁用后台构建器，使每次 spawn 都被
  原样计数且 parity 测试中不会启动未等待的后台 helper；后台构建器有自己独立的测试套件。

## 风险

- **身份过期。** 同时保持 `dev`、`ino`、`size` 与纳秒 `mtime` 的改写，与未变化文件
  无法区分。这与持久化转录索引使用的契约相同。TypeScript 的逐命中确认仍会拒绝任何
  真实行已不再匹配的候选，因此失效模式是病态改写下的漏命中，绝不是假阳性。
- **覆盖逐步增长。** 冷存储不会立即搜索全部会话，而是随后台构建器 warming 缓存触达
  更深。这是刻意的：用「即时全覆盖」换取「有界最坏情况且搜索路径无回归」。
- **后台磁盘工作。** 构建器每次调用最多读 1 GiB，每个缓存目录每分钟至多一次
  （由 256 项有界表节流）。5 分钟截止时间由**派生它的父进程**强制，而非构建器自身。
  子进程与截止定时器**各自都被 unref**——两处独立的 unref，每一处都承重——因此都
  不会让进程无法退出；这也意味着一次性 CLI 可能在定时器触发前就退出，留下一个只受
  字节设界、不受墙钟设界的构建。子进程并非 `detached`：它仍在父进程的进程组里，
  发给前台进程组的终端中断仍会打到它。留下的孤儿仍然安全：它的 `.tmp` 可能被另一
  进程的清理回收，其 rename 随之失败而已。
- **磁盘增长。** 由单侧车上限、条目数上限、总字节上限与孤儿清理共同设界。按实测
  0.51% 的文本占比，整个存储的投影约为其原始体积的 0.5%。

## 验证计划

- Rust 单测：侧车往返，以及每一个单字节翻转与每一处截断都被拒绝；逃逸快照的条目被
  拒绝；LF、CRLF、单独 CR、无结尾换行、跨越多个 256 KiB 读块的记录，以及恰好落在
  `READ_BUF - 1` / `READ_BUF` 边界的 CRLF 的精确偏移；保留首个命中同时完整抽取；
  跳过非可搜索与 subtype 记录；hit/append/行中边界/truncate/inode 交换/原地改写的
  判定；`create_new_nofollow` 拒绝已有文件、活软链与悬空软链（含权限 `0600` 正向
  对照）；`.qst` 处软链被替换且其目标未被触碰；超大投影与超过 64 KiB 的属主串被
  拒绝；超过读取上限的被植入侧车在读取任何字节前即被拒绝（含恰好等于上限的正向
  对照）；增量 16 MiB 上限中止写入 80 字节 `QSS1` 跳过标记（`parse_header` 拒绝、
  `build-search-text` 零字节跳过）；构建预算跳过最新条目并在后续调用继续推进；单文件
  `oversize` 上报；多线程下确定性 mtime 降序原始槽位分配；共享 `ProbeQueue` 的
  认领边界（尺寸阈值与线程数）、其空闲谓词，以及名额认领与决定 worker 池大小的
  列表期 `fans_out` 判定使用同一谓词；共享池宽决策在需要分块时扩到完整线程数，
  否则以文件数为上限；投影搜索循环的 `LargeProbeOutcome::Immediate` 分支返回探测区
  命中并释放探测名额而不挂起。
- 一条 Rust parity 用例断言：在多样语料（CJK、希腊词尾 sigma、`İ`、Kelvin 符号、
  转义引号、孤立代理项、`displayText`、hook context、subtype、多 part 与跨 part
  查询）上，raw 折叠报告的每个命中都在投影折叠中存活，并对检查次数、命中次数、不同
  命中查询数及显式跨 part 命中设有防空转守卫。
- TypeScript 用例：冷搜索由 legacy 匹配器回答并调度带节流与在途去重的后台构建；
  构建 spawn 非 `detached` 且 stdio 全为 `ignore`，构建截止定时器被 unref、到点
  杀掉停滞子进程并释放在途名额使后续搜索能重新暖机，且超时子进程迟到的 `close`
  不会清掉接替构建的在途名额；暖搜索复用投影且不重写（侧车 inode 稳定性）；过期候选被拒绝；追加只解析追加区域；
  截断、同尺寸同 mtime 的 inode 交换、亚秒级纳秒 mtime 变更、同长度原地前缀改写均
  验证实际重建（`built === 1` 与完整 `extracted`）；损坏侧车修复并暖复用；被植入软链
  与 `resolveSessionSearchTextCacheDir` 软链/realpath 包含性拒绝；只读不写且不创建
  保证（带受信任对照）；Unicode（含真实 `\u212A` Kelvin 符号）与投影相对 JavaScript
  reader 的 parity；仅 `ENOENT` 的孤儿清理（含 `EACCES` 保留）、限流、过期 `.tmp`
  清扫，以及按转录 mtime 排序的数量与字节上限淘汰；多轮有界构建逐步预热越过 200
  文件上限；显式 `maxFiles` 被尊重；禁用开关；退出码 2 仅禁用文本子命令不报废 legacy
  `search-sessions`；单文件 `oversize`；真实在途 `AbortSignal` 取消；同一 `chatsDir`
  下的次要 runtime 隔离。
- 一条路由级用例通过 HTTP 搜索不受信任的次要 workspace，断言结果正确且不创建缓存
  目录，同一用例内的受信任对照证明该断言非空转。
- 既有套件必须保持全绿：`session-search-scanner.test.ts`、
  `sessionService.search.test.ts`、`session-search-probe-deadline.test.ts`、
  `session-scanner.test.ts`、`session-scan-gate.test.ts`、
  `scripts/tests/session-scan-build.test.js`。
- 真实语料 A/B：在最新 200 个转录的冻结副本上对照 merge-base helper，用显式
  `posix_fadvise(DONTNEED)` 驱逐页缓存使冷态为真，并做精确的 match 事件 parity。

## 实测结果

<!-- BENCH:BEGIN -->

在开发机（Linux x86_64、32 核、125 GiB 内存）上，对
`~/.qwen/projects/-home-shaojin-wensj-git-qwen-code/chats` 中最近修改的 200 个转录的
冻结副本实测：**原始 9.972 GiB**。基线臂是 merge-base helper（`search-sessions`），
新臂是 `search-sessions-text`。「冷页缓存」指每次运行前立即用
`posix_fadvise(POSIX_FADV_DONTNEED)` 驱逐全部语料与侧车文件，因此冷态为真而非推断。
每个数字是单臂单次运行；两个查询之间交错了两臂顺序。

投影体积：**9.972 GiB 转录对应 48.36 MiB，缩减 211.2 倍**，200 个会话全部缓存。

不存在查询（`zzqxjvabsentneedle`，0 命中——即冷盘瓶颈）：

| 臂                                          |      ms |
| ------------------------------------------- | ------: |
| 基线，冷 OS 页缓存                          |  82,053 |
| 基线，暖 OS 页缓存                          |     905 |
| 新，尚无缓存，冷页缓存                      |  81,275 |
| 后台构建，生产默认 1 GiB 预算               |   6,603 |
| 后台构建，其余 181 个文件                   |  11,564 |
| **新，缓存已暖，冷 OS 页缓存**              | **287** |
| 新，缓存已暖，暖 OS 页缓存                  |     126 |
| 追加构建（读 65.2 MB，**仅解析 258 字节**） |   1,053 |
| 追加后搜索                                  |     175 |

缓存建成后，冷盘搜索**快 286 倍**（82,053 ms → 287 ms），因为它读的是 48 MiB 投影
而非 9.97 GiB 转录。冷存储上的首次搜索保持不变（81,275 ms 对 82,053 ms）。追加更新
只解析追加的 258 字节；它读取的 65.2 MB 是使追加安全的前缀重哈希。

常见查询（`the`，200 命中——即提前退出情形）：

| 臂                                    |  ms |
| ------------------------------------- | --: |
| 基线，冷 OS 页缓存                    | 667 |
| 基线，暖 OS 页缓存                    |  28 |
| 新，尚无缓存，冷页缓存                | 659 |
| 新，缓存已暖，冷 OS 页缓存            | 265 |
| 新，缓存已暖，暖 OS 页缓存            |  44 |
| 追加构建（读 65.2 MB，解析 243 字节） | 536 |
| 追加后搜索                            |  44 |

冷态无回归（659 ms 对 667 ms）。页缓存暖时，legacy 匹配器对该查询仍更快（28 ms 对
44 ms），因为它在每个文件的首个命中处停止，而缓存路径要为每个会话打开并 stat 一个
侧车；页缓存冷时缓存路径胜出（265 ms 对 667 ms）。这是诚实的权衡：缓存的收益落在
今天本来就慢的那些查询上。

两个查询都报告 `parityExact: true`——match 事件（session id、cwd、行偏移、行长度、
文件大小、dev、ino）在 merge-base helper、未缓存新路径、暖缓存路径，以及追加后搜索
与一次全新基线运行之间逐字节相同。两臂的 fallback 事件均为零。

<!-- BENCH:END -->

## 验收标准

- 搜索子命令绝不写缓存文件——暖机只发生在后台的、受节流的构建器里——且搜索绝不回归
  冷盘延迟（包括通过共享尾块分块处理未缓存大转录）。
- 未变化的转录从其侧车搜索；侧车不被重写，且匹配判定不读取任何原始转录字节。
- 追加的转录只解析追加区域（配合顺序前缀重哈希）；同长度原地前缀改写且同时增长会
  强制完整重建。
- 截断、inode 交换、亚秒级 mtime 变更、侧车损坏与被植入软链都能恢复且不给出错误答案。
- 只读 runtime 绝不创建缓存目录、侧车或临时文件，也绝不触发构建器。
- 在 Unicode 与投影语料上，缓存结果与权威 JavaScript reader 完全一致；在真实语料上
  与 merge-base helper 完全一致。
- 有界后台构建跳过已最新条目并在后续调用中继续推进，直至缓存饱和上限（`4096` 条目
  / `512 MiB`，按最旧转录优先淘汰）；缓存变暖后，内容搜索能触达索引 200 之后的会话；
  缓存冷态时，原始扫描仍按确定性 mtime 降序受 legacy 200 文件预算设界。
- 显式 `maxFiles` 与之前完全一致地被尊重。
- `npm run build`、`npm run typecheck`、`npm run lint`、
  `node scripts/ts-file-size-ratchet.mjs` 与 helper parity 电池通过。

## 开放问题

- 在生产观察到真实暖机行为后，原始扫描与构建字节预算是否应改为按 workspace 可配置。
- 未来的常驻原生 worker 是否应在内存中持有投影并完全省去侧车读取；那是阶段二架构
  项，不在本次范围内。
