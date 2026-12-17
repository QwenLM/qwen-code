# 原生会话扫描器中深度 1 键遍历的去重

[English](2026-12-08-rust-depth1-keywalk-dedup.md) | [简体中文](2026-12-08-rust-depth1-keywalk-dedup.zh-CN.md)

- **状态：** 已实现（PR #19571，#19515 第 1 条）
- **关联 Issue：** Part of #19402；#19515 第 1 条。承接 [2026-12-07-rust-usage-scanner.zh-CN.md](2026-12-07-rust-usage-scanner.zh-CN.md) 中的 Rust 用量扫描器。

## 问题

`packages/core/vendor/session-scan` crate 中有三个函数都要遍历单个顶层 JSON 对象以触达其深度 1 的键。本 PR 开放时它们同在 `src/qwen-session-scan.rs`；#19611 已把该文件拆成模块，因此它们现在分别位于 `src/search.rs`（`verify_disqualified_tail`）与 `src/usage.rs`（`line_fork_check`、`scan_usage_line_fast`）：

- `verify_disqualified_tail` —— 拒绝尾部粘连、或带有转义/重复顶层 `"type"` 的已失格搜索行。
- `line_fork_check` —— 检测原始的顶层 `forkedFrom` 键。
- `scan_usage_line_fast`（本 PR 开时名为 `scan_non_telemetry_usage_line`）—— 读取结构性的顶层 `timestamp`，判定 JS 首次原始匹配的行时间是否可能不同，并自 #19618 起还路由顶层 `forkedFrom` 与 `subtype: "ui_telemetry"`。

三者各自携带同样两套机制的副本：字符串 token 扫描（开引号、转义跟踪、闭引号、下标推进）与深度记账（`{`/`}`/`[`/`]`/`,` 转移、深度 1 键位谓词、干净闭合判定）。这些副本在机制上逐字等价，却只能靠人工保持同步。日后对转义规则或粘连行规则的改动若只落在其中一份，另外两份会被静默落下；而三个函数供不同子系统使用（搜索、用量回退、用量行时间），漂移不会集中表现为某一个失败区域。

## 设计

抽取**机制**，把**策略**留给各调用方。

- `StringToken` + `scan_string_token(b, i)` 零分配地定位一个字符串 token，给出 `token_start`、`str_end`、`next` 与 `has_escape`。返回 `None` 表示缺闭引号——各调用方本来就把这种情况当作畸形行。
- `Depth1` 持有 `brace`、`bracket` 与 `expect_key`。`step(c)` 返回 `Continue`、`Closed` 或 `Malformed`；`at_key()`、`at_depth1()` 与 `clean_close(next, len)` 暴露调用方分支所需的谓词。

两者都以 `pub(crate)` 放在 `src/json.rs`，紧挨它们所依赖的字符串扫描原语。那是两个调用方本就都在引用的唯一模块，因此这次拆分不需要新增模块，也不需要放宽任何可见性。

### 合并 #19618 之后共享的是什么

本 PR 开放期间 `origin/main` 合入了 #19618。它把 `scan_non_telemetry_usage_line` 重命名为 `scan_usage_line_fast(trimmed, check_top_forked)`，把顶层 `forkedFrom` 检测与 `subtype` 去重并入其中，并且——对本次重构最关键——把它的字符串扫描改为 `find_quote_backslash_or_e2`，从而也拒绝字符串值内的裸 U+2028/U+2029。因此该遍历的字符串扫描**已不再与另两处是同一机制**，另两处仍用 `find_quote_or_backslash`。

合并后的共享面是：

- `Depth1` —— 三个遍历都用。usage 遍历在 `step` 之前保留自己的 `if c >= 0x80 { return Err(()) }` 策略，以及自己的闭合策略（fork 路由、`FORK_PARSE_UTF8_BOUND`、`FastUsageLine` 返回）。
- `scan_string_token` —— 仅 `verify_disqualified_tail` 与 `line_fork_check`。`scan_usage_line_fast` 保留其内联扫描。

让三者共享字符串扫描，意味着要么教另两个遍历也拒绝 U+2028/U+2029（这是它们不该有的行为改动，因为对它们而言 JS 恢复仍是权威），要么给 helper 参数化一个扫描器与拒绝开关——为一个调用方在最热路径上引入间接派发。两者都不成立，因此把这处分叉显式留下。

crate 里另有两处遍历各自带内联字符串处理：`has_trailing_after_first_object` 只问第一个对象之后是否还有内容，记账是纯 brace；以及自 #19613 起的 `line_has_complete_top_level_object`，它是在带符号深度上跑的整行 `in_string`/`escape` 状态机。两者都不定位 token 边界，也都不判定 depth-1 键位置，因此都不属于本 PR 覆盖的键遍历。把它们的字符串处理并入 `scan_string_token` 是另一处改动，此处是有意留在范围之外，而非疏漏。

每个函数保留自己的循环、自己的键策略，以及自己对畸形或粘连行的返回值。`verify_disqualified_tail` 在闭合处仍返回布尔值而非直接 bail；`line_fork_check` 仍返回 `ForkCheck`；`scan_usage_line_fast` 仍返回 `Result<FastUsageLine, ()>`，且仍在其键分支内经 `JsonParser` 推进 `i`。

### 为什么不做成一份共享骨架

让一个遍历器驱动全部三者，需要一个至少六个钩子的 visitor：初始键期望、键处理器、非键处理器（只有用量遍历有）、闭合返回值、畸形返回值、落空返回值——还要允许处理器推进游标。这比它替换掉的三个循环更重，而且会把间接派发放进扫描器最热的路径。只共享机制，既消除了会漂移的重复，又让每份策略保持可读、每个循环保持单态。

### 范围

仅限这三处深度 1 键遍历。`has_trailing_after_first_object` 同样扫描字符串并跟踪花括号深度，但它没有方括号跟踪、没有键位、也没有键策略——是另一种更简单的形状，刻意不动。

## 验证

行为必须保持不变，因此证据是差分的而非断言式的。

- Rust 单测：44 passed、0 failed（`RUSTFLAGS="-D warnings" cargo test`）——#19611 拆分后 crate 自带 29 条，本 PR 增加 15 条。这 15 条就是本 PR 写的十条用例按模块分区的结果：其中五条跨两个调用方断言，因此各拆成 `search.rs` 半侧与 `usage.rs` 半侧，每条断言逐字保留——拆分前 27 条断言，拆分后仍是 27 条。没有为了把跨模块用例留在一起而放宽可见性。覆盖由**按合项**枚举的变异扫描判定，覆盖两个面，并且**按判定结果**枚举：每一处 bail 都同时变异它返回的值与跳过它的遍历。helper 面（24 格）：字符串起始偏移、转义跳进长度、转义标记、key 切片边界、游标推进；`at_key` 的三个合项各自及两个深度合项同时去除；`at_depth1` 的两个合项各自；`clean_close` 的两个合项各自；逗号臂的两个深度合项各自、整个守卫、以及其赋值极性；孤立 `]` 守卫的下溢与跳过两形；闭合守卫的跳过；花括号/方括号的自增与自减。接线面（28 格）：各调用方 `clean_close` 返回值的三种变体、初始 `expect_key`、`Malformed` 映射的改返回值与跳过 bail 两形、`Continue` 与 `Closed` 两臂上的游标推进，以及两个共享扫描调用方各自的 `None`（未闭合字符串）映射与键消耗复位。**52 格全部击杀，无一存活。** #19611 拆分后该扫描按模块执行——`json.rs` 24 格、`search.rs` 10 格、`usage.rs` 18 格——且运行前每个锚点都重新解析为唯一的（文件，出现序号）对：其中十一个原本按单文件编号、如今出现在两个模块里，另两个因 helper 方法加上 `pub(crate)` 而位移。十二格会被 `-D warnings` 在任何测试跑起来之前拒绝；每格都消掉对应 lint 后重测，均被击杀。
- 该枚举被更正过五次，四次来自评审而非扫描自身，一次来自合并。第一次它只覆盖共享谓词，漏掉每个调用点的接线——评审者指出 `verify_disqualified_tail` 只有负向夹具，使 `clean_close(i, len)` → `bracket == 0` 与 → `false` 都能存活，前者接受粘连尾并丢掉第二条记录，后者杀掉 ~95% 快路径。第二次它仍只变异了 `at_key` 的 `expect_key` 合项：另一位评审者指出其两个**深度**合项从未变异，去掉任一个都会让嵌套开括号内的键形 token 被当成顶层键——`{{"timestamp":"t"}}` 会报出它并不具有的结构性 timestamp。补扫其余合项时又暴露出逗号臂的 bracket 合项。第三次，一位沙箱验证者把孤立 `]` 的 bail 改成**跳过**（而非改其返回值）重跑扫描，四格存活：所有孤立 `]` 夹具都在其后重新打开一个方括号，于是即使 bail 从不触发，`clean_close` 也会拒绝该行。此前的扫描只让深度下溢或改了返回值，从未让遍历在孤立 `]` 之后保持良构。一条不再开括号的姊妹测试击杀这四格；随后又把同一维度扫到其余判定点（闭合守卫、逗号极性）与各调用方的游标推进。三条新测试覆盖这些缺口暴露的格。第四次更正来自合并本身而非评审：usage 遍历保留自己的字符串扫描后，把 `shared_string_scan_skips_the_escaped_byte` 路由到它，就让该夹具离开了共享 helper，转义跳进长度与转义标记两格重新存活。现将夹具钉在仍使用 `scan_string_token` 的两个调用方 `line_fork_check` 与 `verify_disqualified_tail` 上。抓到这一点靠的是合并后重跑扫描——当时断言仍全绿。第五次，评审者指出两个共享扫描调用方各有两处接线未被钉住——`None` 映射与键消耗复位——探针确认四个变异体都保持套件全绿却翻转可观察行为。我此前的枚举覆盖了 `Malformed` 映射与闭合接线，却从未覆盖这两类。现由一条测试经调用方本身钉住这四格。
- 若干变异体在任何测试跑起来之前就被 `-D warnings` 在编译期拒绝（dead code、未用赋值、无意义自赋值、未用变量、未用参数）。编译错误不等于测试覆盖：逐一在屏蔽该 lint、把参数下划线化、或把变异改写成删除而非自赋值之后重测，它们也都被测试击杀。不推进游标的跳过是非终止变异体而非行为候选，因此跳过格都前进一字节。每条新断言还各自单独对其守卫的变异体做过隔离核验，均承重。两条孤立 `]` 测试刻意互补：重开方括号的夹具击杀回绕减法变异体（否则它会落回零并通过 `clean_close`），不再开括号的夹具击杀跳过变异体（重开的方括号会让 `clean_close` 替它拒绝该行）。
- 消费该扫描器的 core 套件，在与 `origin/main` 合并后的树上重跑：八个套件合计 `496 / 496`。最初测量的六个——`session-scanner`、`usage-scanner`、`usageHistoryService`、`tokenUsageService`、`usage-dashboard-service`、`session-search-scanner`——现合计 467，因为 #19613 新增了四条搜索用例；另外 29 条来自 #19623 的两个 prompt-time 套件（25 + 4）。两组都消费同一份 helper。`session-scanner.test.ts` 含源码摘要漂移守卫，因此它同时证明重编后的 helper 与改后的源码一致。
- 全仓 typecheck 干净。
- **冻结真实语料上的逐字节 A/B。** 把 269 个项目目录下的 9,997 份转录（16 GiB）复制成快照，使活跃会话写入无法在两臂之间移动输入。基线臂在每次合并 main 后都从**当前 merge-base**（`origin/main` tip，现含 #19618、#19623 与 #19613）重建——用更早的基线会把上游的行为改动算到本次重构头上。两个 x64-linux helper 对同一快照运行：
  - `summarize-usage --files-stdin --threads 1`：一致，35,770,735 字节，两臂 sha256 同为 `88bfbde8c0482f49…`。字节数低于 #19618 之前的测量（52,481,552），因为 #19618 裁剪了 execution-ID 载荷；两臂都带该改动。
  - 对每个项目的 chats 目录以三个查询（`timestamp`、`forkedFrom`、`assistant`）跑 `search-sessions`：三者全部一致。
  - 默认线程数下的 `summarize-usage --files-stdin`：字节数相同、行多重集相同，字节顺序不同。**对照：** 改前的 helper 对自己连跑两次同样逐字节不同而行多重集相同，故该顺序是多线程完成顺序的固有属性，非本次引入。
- **经真实 TypeScript 消费服务的服务层 A/B**，而不只是裸 helper：对全部 9,997 个候选跑 `summarizeUsageTranscriptsWithRust`，对全部 269 个 chats 目录跑 `searchSessionsWithRust`，改后臂指向已提交的 x64 helper，基线臂指向与上文相同的 merge-base 重编件。两者均一致——同样的 9,997 条逐文件结果（6,754 `ok`、3,179 `empty`、52 `fallback`、12 `skip`），`timestamp` / `assistant` 同样命中 1,212 / 425 条，且每个目录都真的调用了 helper，而非被跳过改走 JS 路径。`forkedFrom` 查询在该语料上零命中，因此 forked 分支在那里未被触达。第二份语料由真实记录组合而成，带生产写法 `forkedFrom: { sessionId, messageUuid }`，以三臂见证补上该缺口（该对象形状本身已有继承自上游的单测夹具钉住，快照缺的是任何真实 forked 转录）：改前带 forked 等于改后带 forked，且两者都不同于把 `forkedFrom` 剥离后的同一批记录。因此该分支既被保留、也确实被走到。
- **真实 `qwen serve` daemon，经 HTTP 端到端。** 打包后的 CLI 按臂各起一次，runtime 目录放入 30 个项目下的 5,646 份真实转录，`GET /usage/dashboard?range=month` 两臂返回相同 JSON（7,765 字节，sha256 `ebe5b9ffe0197b29…`）——48,750,279,576 tokens、262,132 次请求、1,914 个会话。`QWEN_SESSION_SCAN_BIN` 背后挂了一个 exec 包装器，记录到每臂各 1 次 `summarize-usage` 调用，因此原生路径确实被走到而非被静默跳过。首次尝试用的是 `range=all`，该路由会静默回退成 `today`，两臂 dashboard 全为 0；在改正 range 并加上「摘要非零」断言之前，该对比一直是空见证。搜索路由以同样方式覆盖（#19613 重写的正是该路径）：第二对 daemon 使用 400 份转录，其 `cwd` 经重新组合指向 rig 工作区，以三个查询打 `GET /workspaces/:workspace/sessions/search`。三者返回相同 JSON（命中 23 / 50 / 50），每臂记录到 3 次 `search-sessions` 调用。
- 性能：同一快照、`--threads 1`、三轮交错计时，对当前 merge-base（`fceaf5126e9`，合并 #19613 之后）测量，中位数改前 58.3 s、改后 55.8 s；逐轮区间 56.2–60.4 s 与 55.7–55.9 s。**这两个区间不重叠，但仍不是提速。** 每轮都是基线臂先跑，两个对照把该差值归因于跑序而非代码：反序后得到 new 先 55.4 s / base 后 54.2 s，以及 new 先 55.3 s / base 后 55.6 s——差值坍缩并变号；把**同一份**二进制连跑两次得到 56.3 s 与 55.2 s，在毫无代码差异的情况下就有 1.1 s 落差。因此读作无回归、也无实测提速。绝对耗时随主机负载变化——同一对比在更早几轮测得空闲主机 52.7/52.5 s、更繁忙主机 56.6/55.7 s——并始终远低于 #19618 之前的测量（空闲 82.6/79.5 s，繁忙 101.3/91.3 s），因为 #19618 既优化了扫描又裁剪了载荷；两臂都带该改动。

## 平台二进制

每个目标的已提交 helper 都必须携带新的源码摘要，否则 `Verify Session Scan helper` 工作流会报其过期。`session-scanner.test.ts` 的摘要校验只解析并执行宿主平台那一份二进制，因此在 x64 上 core 套件全绿并不说明另外三份的状态——riscv64 根本不在该测试覆盖内，因为没有 riscv64 runner 会跑 vitest。`x64-linux` 与 `riscv64-linux` 由 `scripts/build_session_scan.mjs` 本地构建。`arm64-linux` 与 `arm64-darwin` 无法在本机交叉链接——前者需要具备 AArch64 能力的链接器（由 x86_64 的 `cc` 驱动时 `rust-lld` 拒绝 `--fix-cortex-a53-843419`），后者需要 macOS SDK。`Verify Session Scan helper` 车道在这两个目标各自的原生 runner（`ubuntu-24.04-arm`、`macos-15`）上构建并上传 `qwen-session-scan-<target>` 产物；这两份二进制已从该车道同步并在本次提交中，各自核过携带新源码摘要且与此前已提交的构建不同。逐目标的覆盖并不一致：`x64-linux`、`arm64-linux` 与 `arm64-darwin` 还会在原生环境跑那 44 条 Rust 单测，而 `riscv64-linux` 在 `ubuntu-24.04` 上交叉构建、一条也不跑。四条腿仍都会执行已提交的那份二进制——riscv64 经 `qemu-riscv64`——并把它的输出与新构建对比，其中包括触达被重构遍历的 `search-sessions` 与 `summarize-usage` 两个子命令。该对比就是本次改动的跨架构行为证据；上文的本地 A/B 只覆盖 x64。自 #19611 起构建改由 `cargo` 驱动，摘要覆盖 **crate 内每一个 `.rs`**，因此对任一模块的改动——包括注释或单测——都会让四份 helper 再次失效，重编与同步必须是推送前的最后一步。
