# Rust 用量回放：安全消除回退与超大单文件分块扫描

[English](rust-usage-fallback-chunk-parallel.md) | [简体中文](rust-usage-fallback-chunk-parallel.zh-CN.md)

- **日期：** 2026-12-11
- **状态：** [#20006](https://github.com/QwenLM/qwen-code/pull/20006) 已于 2026-12-12 合入。下文实测数据来自该改动。
- **跟进（2026-12-12）：** 如果系统拒绝创建外层线程，调用线程接手同一队列，本阶段不再启动外层工作线程。此规则覆盖目录发现、发现后的文件扫描和显式文件列表。已启动线程保留已领取的任务。在线程创建全部或部分被拒绝时，验证每个输入只有一个结果且包含末尾 `done`，按索引排序后与无限制时一致。并行度降低可能增加延迟。
- **跟进覆盖（2026-12-12，[#20131](https://github.com/QwenLM/qwen-code/pull/20131)）：** 已提交的拒绝用例现包含一个 `> 16 MiB` 会话，使单文件分块线程池同样被拒绝；另有一条 Rust 单测钉住「从未运行的分块槽只能产出 `fallback`，绝不产出部分 `ok`」。部分拒绝见证（`partially_refused_partition_pool_requests_sequential_rescan`）由 [#20224](https://github.com/QwenLM/qwen-code/pull/20224) 新增，而非 #20131；两者均见 §8.10。
- **关联 Issue：** [#19402](https://github.com/QwenLM/qwen-code/issues/19402)
- **范围：** 仅 Rust 性能切片 S8（`usage.rs`、其 CLI 标志及 usage-scanner 对拍面）

## 1. 问题与实测证据

0.29.9 的用量 Dashboard 在主线程用 JavaScript 回放大型转录时，可能长时间卡住 daemon。给定的线上观测是 `GET /usage/dashboard?range=today` 耗时 **25,766 ms**，而响应体只有 `5,069 B`。本次改动在独立 worktree 中首次原生扫描真实 `~/.qwen/projects` 的 35 天窗口，在 **6,231 份受扫文件**中确认 **62 个 fallback 文件 / 3,672,250,449 B**。

调查没有根据 issue 标题或子串出现次数推断原因，而是对每份拒绝文件运行原始二进制，在 `/tmp` 的 crate 副本中用只读诊断埋点记录首个拒绝的物理行，再用 JavaScript 权威实现解析同一行。每完成一类修复就重新扫描，暴露同一文件的后续拒绝行。初始分布如下：

| 固定基线下的首个拒绝形态            | 文件数 |    基线字节数 |
| ----------------------------------- | -----: | ------------: |
| 无可恢复对象的截断或畸形记录        |     24 | 1,200,892,614 |
| 合法记录中原始的 U+2028 / U+2029    |     12 | 1,771,609,480 |
| 被当作歧义拒绝的嵌套 `forkedFrom`   |      1 |   405,277,843 |
| 超过原 64 MiB 上限的物理行          |      4 |   293,606,620 |
| 小型重复/转义键及有意保留的语义边界 |     21 |       863,892 |

四个超长行文件包含 70.00 MiB 的 parity 夹具。最大真实会话（`abfb5860`）超过 1 GiB。仅按文件并行时，其他文件可以先完成，而最大文件仍由一个核心独自拖到尾部。

## 2. 目标与非目标

### 目标

1. 消除常见合法记录的回退，同时保持 JavaScript 权威实现给出的摘要不变。
2. 对明确不同的 JavaScript 语义继续 fail-closed，而不是返回“近似相等”的答案。
3. Unix 上把不小于 16 MiB 的文件按换行边界分块扫描，然后按文件原有顺序归并。
4. 证明畸形记录、Unicode 边界、分块交界、execution ID 上限、模型/工具首次出现顺序及真实冻结语料上的等价性。
5. 发布前按二进制新鲜度契约重建全部必需 vendored helper。

### 非目标

- 不修改 `catalog.rs`（S6）、`prune.rs`、`sha256.rs`（S7），也不改变其行为。
- 不增加新的 daemon、常驻原生 Worker 或公共用量 Dashboard schema。
- 不接受所有畸形 JSON、原型敏感记录、非字符串 execution ID、JavaScript 日期归一化变体，或无法建立原生 header 的记录；这些仍由 JavaScript 恢复。
- 不把 helper 单项计时宣称为其他常驻 daemon 或其他机器在特定缓存/负载条件下的基准。

## 3. 回退行为

### 3.1 优先走原生热路径

保留现有逐字节扫描器作为热路径。只有 fork 标记、重复/转义判别字段、畸形记录或其他需要进一步判读的拒绝点，才进入较慢的结构检查。

JSON 重复判别字段采用 last-wins。不过，只有原始行含精确 `"ui_telemetry"` 子串时才应用 telemetry 事件。JavaScript 的行门禁不会仅因 `JSON.parse` 能把 `"ui\u005ftelemetry"` 解码成同名字段，就将这种纯转义别名计入事件。该差异曾由真实双轨分歧发现，并由新增 parity 夹具锁定。

### 3.2 与宿主一致的物理行边界

Node 22.23.4 把原始 U+2028/U+2029 保留在同一记录中，Node 24.22.1 与 26.12.1 则按它们拆行。桥接层用内存流一次性探测宿主 readline 的实际行为，仅在观察到拆行时向两个入口传入 `--readline-unicode-separators`。

- 带此标志时，字节分发器按 UTF-8 序列 `E2 80 A8`、`E2 80 A9` 切分完整物理记录，与 Node 26 readline 对齐。
- 不带标志时，这些序列留在 JSON 字符串内，走普通 JSON 解析，与 Node 22 对齐。
- 响应帧始终转义 U+2028/U+2029，避免解码后的模型名拆开 NDJSON 帧，导致整批文件回退到 JS。
- 两条路径共用相同的时间戳与事件累加器。这是调用方兼容性标志，不是缓存，也不是尽力而为的版本猜测。

### 3.3 没有可恢复 telemetry 的畸形行

快速解析失败后，原生扫描器复刻 JavaScript 的平衡对象恢复框架：

- 原始 fork 标记和可恢复对象同时出现时，保留 JS fallback。因为如何筛选 fork 恢复对象会改变事件是否计入结果。
- 可恢复对象与精确 telemetry 标记同时出现时，保留 JS fallback。直接忽略一个可恢复的 telemetry 对象不安全。
- 无法恢复任何对象时，仅保留原始行的时间戳效果。较小的尾行由 `lastTsFallback` 决定结束时间；超过 JavaScript UTF-16 64-KiB 解析阈值的行则复刻 `extractLastTopLevelTimestamp`。
- 若能恢复非 telemetry 对象，在 header 已建立后，该对象只影响时间戳；不会凭空构造模型或工具事件。

这条边界覆盖常见的撕裂写入与损坏行，又不会把所有畸形行都视为无 telemetry。

单行缓冲上限提高到 **128 MiB**，足以覆盖实测的 70.00 MiB 记录，同时保留内存上界。文件无法读取、可恢复但有歧义的行、非有限累加值及下文特殊情形，仍返回 `status:"fallback"` 交给 JavaScript。

### 3.4 有意保留的 JavaScript 恢复项

最终真实目录原生扫描只剩 **8 份微型审计夹具 / 10,275 B**，并非普通大型用户转录：

| 保留的边界                                                      | 文件数 | 原因                                                                                       |
| --------------------------------------------------------------- | -----: | ------------------------------------------------------------------------------------------ |
| 非字符串 `execution_id`                                         |      1 | JavaScript 可能把 truthy 数字保留在 Set 中，包括参与去重；静默丢弃或字符串化都会改变行为。 |
| 模型/函数名为 `toString`                                        |      3 | 不完整模拟原型敏感的对象行为，交回 JavaScript。                                            |
| 无效但被 JavaScript 归一化的日期，例如闰日变体、4 位小数、24 点 |      3 | 原生严格 ISO 解析器有意比 `Date.parse` 窄。                                                |
| 原生 header 缺少 `cwd` 元数据                                   |      1 | 原生结果要求可信的项目/header 投影，不凭空构造一个。                                       |

需要保留对象筛选的 glued telemetry、非法 timestamp 转义及孤立 UTF-16 surrogate 等其他 fail-closed 夹具，也继续留在既有测试套件中。

## 4. 超大单文件分块扫描

### 4.1 适用条件与分块布局

Unix 上，已打开的常规文件在 `threads > 1` 且长度至少为 **16 MiB** 时可分块。除文件级工作线程外，同一批次共享 `threads` 个分块名额。每个文件最多申请八个名额，不等待；可用名额少于两个或竞争失败时顺序扫描。所有名额在顺序重扫前归还。扫描工作线程总数不超过 `2 × threads`，避免两级并发相乘。第一个之后的每个边界前进至下一个 `\n`，最多向前探测 **1 MiB**。找不到完整行边界时，回到原有顺序原生扫描。

所有工作线程对同一个已打开文件使用 positional reads（`pread`），不共享或移动同一个文件游标。每块独立持有读取和行 scratch 缓冲，包括 128 MiB 行上限。在计划范围结束前提前读到 EOF 被当作错误，不会当成成功的部分结果。

如果第一分块没有产出可用的原生 header，就退回顺序扫描，因为后续分块中的 header 才可能是 JavaScript 认可的首个合法 header。非 Unix 构建保留顺序实现。

### 4.2 有序归并，而非仅满足交换律的 reduce

分区结果按分区下标存放，即使工作线程乱序完成，也始终按分区序号归并：

- 真 header 只采自第零块；非首块的占位 header 只用于跳过重复的 header 解析。
- `has_rows` 区分“本块没有保留记录”与“末条记录没有 timestamp”。空的尾块不会擦掉此前的末行时间。
- `lastTsFallback`、最早/最晚事件时间及最大观测时间沿用 JavaScript 定义。
- 计数、token 用量与工具耗时求和后，再次检查都是有限值。
- f64 加法不满足结合律：只有当每个被累加的输入都是整数、且总量级低于 2^53 时，分块部分和才与顺序/JavaScript 的从左到右求和逐位一致。累加器因此记录原始数值输入；一旦出现分数输入（或超出量级上界），该文件改为顺序重扫而不是归并部分和。这样即使旧转录或手写转录带有分数 `duration_ms`/token，也仍守住逐字段一致的契约；该规则与账本路径既有的“超出安全整数范围就顺序重算”一致。
- 模型与工具首次出现顺序由各分块自身的 `model_order`、`tool_order` 驱动，**不能**通过遍历 `BTreeMap` 获得。真实 A/B 曾捕获并修复过这一具体差异。
- post-run 事件保留分块顺序及 20,000 条上限。
- execution-ID 集合精确在 10,000 条时合并；达到 10,001 时标记 overflow，并沿用既有省略行为。未收集 ID 时，顺序事件计数上限仍适用。

除了宿主 readline 兼容性标志外，NDJSON 结果结构和 TS 适配层不变。跨文件完成顺序是原有 worker 流的性质，并不是单文件内部的归并顺序。

## 5. 验证设计

### 5.1 单测与协议测试

- `cargo test` 用真实 >16 MiB 转录对比 `threads=1` 与 `threads=4`，覆盖乱序完成的分区结果、模型/工具出现顺序、恰好 10,000 / 10,001 个 execution ID、Unicode 原始分隔符与畸形尾行的组合，以及有界换行探针的负例。
- 既有 `usage-scanner.test.ts` 继续比较 JavaScript parity，同时调整原生预期，区分新支持形态与前文有意保留的回退形态。
- `usage-scanner-fallback-chunks.test.ts` 从过大的旧测试文件中独立出来，覆盖 >16 MiB 跨块文件和 70 MiB 物理行。>16 MiB 和 70 MiB 的主夹具要求直接得到 `status:"ok"`；嵌套 Unicode+fork 夹具仅在宿主拆行时返回 `fallback`，否则返回 `ok`。两条测试都要求通过非零请求/token 见证完整 JS 摘要 parity。

### 5.2 真实语料双轨报告

原 62 个 fallback 文件全部复制为**只读冻结夹具**，总计 `3,675,260,277 B`。两臂在独立 Node 进程内以空 replay cache、归零的扫描启用阈值和同一快照运行。原生臂通过透明 `exec` 跟踪包装器使用真实 helper；另一臂强制 JavaScript 回放。复制期间有 **0 个文件**发生 size 或 mtime 变化，因此本轮没有活体文件豁免。

最终报告为 **47 条记录**的完整深相等，包括全部字段、模型/工具顺序、supplement 及 execution ID：

- 请求数：**53,667**
- 总 token：**17,189,247,482**
- 两臂规范化记录数组 SHA-256：`4ac45e09dd74b95e52d26932ef81ff27dc7ddd0bf579ee307b6a13e6f1911048`
- 快照活体文件豁免数：**0**

启用分块并行前后哈希相同。这不是仅凭空摘要相同，也不是仅凭出现了 spawn 就推断 parity。

### 5.3 实测 A/B 结果

`abfb5860` 的冻结快照约 **1.01 GiB**。顺序臂是固定的 fallback 修复实现，新增臂是分块并行实现。命令以 `A B B A` 交错，再重复一次，以暴露缓存位置偏差。每份输出的 SHA-256 与字节长度均一致。

| 臂      | 四次耗时（s）               | 范围（s）    |
| ------- | --------------------------- | ------------ |
| 顺序 R4 | 7.902、8.674、7.845、10.218 | 7.845–10.218 |
| 分块 MT | 2.660、2.297、2.425、3.383  | 2.297–3.383  |

完整真实 35 天目录使用 `base, sequential R4, chunked MT, chunked MT, sequential R4, base` 的顺序。下表给出全部结果，不挑选中位数：

| 臂          | 首次位置（s） | 反序位置（s） | fallback 文件数 | fallback 字节数               |
| ----------- | ------------: | ------------: | --------------: | ----------------------------- |
| 0.29.9 基线 |       239.166 |        43.335 |              62 | 3,713,635,733 / 3,717,147,210 |
| 顺序 R4     |       152.130 |        58.681 |               8 | 10,275                        |
| 分块 MT     |    **41.608** |    **27.298** |           **8** | **10,275**                    |

目录在采样期间为活目录且持续追加，因此基线两次 fallback 字节数不同，部分输出字节数也不同。第一基线臂承受了显著缓存/负载代价。反序 R4 也需要完成基线通过提前拒绝而回避的工作，其 helper 单项耗时不能误当成原始 JavaScript fallback 回放的代价。用户侧收益是 54 份大文件现在留在原生路径；冻结语料 parity 报告证明其记录保持一致。

## 6. 验收标准与限制

本改动必须满足以下条件：

- 当前真实目录只保留已明确分类的微型残余，而不是靠隐藏的零数据或空 parity 宣布成功。
- Rust 测试与三套相关 TypeScript 套件在两个 Node 主版本上都真正执行（无 skip）、构建、typecheck、行数/测试体积门禁、格式化和 lint 全通过。
- 四枚 vendored helper 均内嵌 CI 要求的当前生产源码摘要；本机不能交叉链接的产物从官方 artifact 工作流取回，校验后提交，不使用 `--ours` 冒充。
- 最后一次源码改动和二进制重建之后，最终 parity 报告仍逐字段一致。

本文**不**宣称在公共 4170 daemon 上重新测到端到端请求延迟：避免干扰常驻 daemon 是刻意执行的约束。Windows/ARM 的可观测 Dashboard 行为仍由 CI 和对应构建产物验证；非 Unix 生产路径保持顺序扫描。

## 7. 评审第二轮（2026-12-11）

沙箱验证与 triage 在 head `8098ff81726` 上提出三条可办项，本轮全部修复；上文第一轮测量作为历史保留、不改写。

### 7.1 新增分块用例在 CI 的 Node 主版本上必红

该用例把“嵌套 `forkedFrom` + 原始 U+2028”这一行的预期硬编码成 Node 26 的答案（`fallback`）。在 Node 22 上这行是一条合法 JSON 记录，`ok` 才是正确结果，因此用例确定性失败——它正是两个红 CI job 的唯一根因（`Linux unit tests (shard 2/2)`：1 failed / 25,227 passed；`Test (ubuntu-latest, Node 22.x)` 只是聚合门禁）。依赖切分的预期现在按运行宿主推导。

修复后在 Node 26.12.1 与 Node 22.23.4（CI 主版本）上分别实测：两套 usage 套件 **39/39**；计入 session-scanner/helper 套件后为 **95/95**。

### 7.2 分块归并在分数输入下会漂移

f64 加法不满足结合律。`duration_ms: 0.1` 重复 200 次时，顺序臂与 JavaScript 权威都是 `20.000000000000014`，而 2/4/8 分块分别得到 `19.99999999999996` / `19.999999999999993` / `20.000000000000004`。真实语料之所以一致，只是因为当前采集端产出整数 `Date.now()` 差值；schema 并不要求整数。

累加器现在记录原始数值输入，只有全部为整数且总量级低于 2^53 时才使用归并，否则顺序重扫（仍是原生、仍精确）。变异见证：删除该守卫后，新增分数夹具恰以上述顺序值与分块值失败；源码已按字节恢复。

### 7.3 Node 26 的 flag 路径此前没有 CI 覆盖

此前禁掉两处 flag 传递仍能全绿，因为 CI 跑 Node 22、flag 本就关闭。新增 `setUsageReadlineUnicodeSeparatorsForTesting` 可在同一宿主强制任一模式，并有一条用例通过真实 helper 断言两个方向：切分 → `fallback`（fork 守卫对撕裂行 fail-closed），不切分 → `ok`。变异见证：禁掉传递后该用例在 Node 22 上失败（`expected 'ok' to be 'fallback'`），原本存活的变异现已被杀。

### 7.4 评审关于空白尾段的顾虑——已实测，不构成分歧

triage 询问“行尾原始 U+2028 切分后的空余段（或空行）是否会推进 JavaScript 的结束时间，而原生跳过它”。JavaScript 权威在 `usageHistoryService.ts:598` 就是 `if (line.trim().length === 0) continue;`，即同样跳过、不推进。现在有一条用例在两个主版本上钉住这一点：三个夹具分别是「以原始分隔符结尾的闭合记录」「以原始分隔符结尾的撕裂记录」「尾部空行」，断言完整 JS parity 以及精确的 `endTimestamp` / `lastTsFallback`。

重复的 depth-1 fork 预检也收敛为单个 `fork_row_is_dropped` helper，使小行与大行两条路径不会再漂移。

承重控制：把新测试文件跑在 base helper 上 **4/4 失败**，说明这些断言都不是空见证。

### 7.5 自审发现：上一轮的冒号规则是错的

无方向重读 JavaScript 权威后发现：`extractLastTopLevelTimestamp` 在 depth-1 冒号的**两侧**都会跳过空格与制表符，而第一轮却把原生 raw 提取器改成要求紧邻冒号（并把这个错误规则写进了单测）。因此写成 `"timestamp" : "…"` 的 >64 KiB 撕裂尾行，只在原生臂丢掉结束时间戳。现已恢复 JavaScript 的空白规则；单测改为断言各种空白变体，外加「无冒号」「仅 depth-2」两个负例；并新增跨语言夹具把 `endTimestamp`（depth-1 值）与 `lastTsFallback`（首个原始匹配）分别钉住。变异见证：还原紧邻冒号规则后该用例以 `separator " " → None` 失败。

### 7.6 真实端到端 Dashboard 验证

用隔离的 `qwen serve` 实例（独立端口、独立 `HOME`/`QWEN_HOME`/`QWEN_RUNTIME_DIR`，不碰常驻 daemon）承载**真实转录**——冻结真实语料的硬链接副本，因此不会写入任何活文件——并响应 `GET /usage/dashboard?range=month`。每臂各起新进程，所以每次测量都是进程内冷缓存。

| 臂                 | 顺序一（新臂最前） | 顺序二（新臂最后） |
| ------------------ | -----------------: | -----------------: |
| 本 PR 的 helper    |      **11,162 ms** |       **5,674 ms** |
| 0.29.9 base helper |          38,186 ms |          22,692 ms |
| 纯 JavaScript      |          28,274 ms |          24,054 ms |

三臂响应字节数完全相同，`summary` 对象**深相等**（17,162,535,438 tokens；53,505 请求；32 会话；75,445 工具调用），说明提速没有改变答案。新臂在两种顺序下都最快，包括它跑在最前、页缓存最不利的那次。所有 rig 进程都已回收：零残留 daemon，活 `~/.qwen` 语料未被修改。

## 8. 第三轮对抗审计（2026-12-11）

对完整 diff 做无方向逐行复审，并针对 JavaScript 权威与 0.29.9 基线 helper 构造对抗探针后，复现出前两轮引入的 **六类静默分歧缺陷**（均为 `head != JS` 且 `base == JS`）。全部六类均已修复、固化为永久 Rust 与 TypeScript 回归测试，并逐项完成变异见证（**6/6 KILLED**，源码按字节恢复）。

### 8.1 跨分块浮点总和超过 2^53

`scan_usage_file_mt_unix` 此前只在单个分块内检查 `merge_is_exact()`，漏掉了各分块各自小于 2^53（如 `5e15 + 1`）、但跨分块求和超过 2^53 的情形（分块归并给出 `10_000_000_000_000_002`，顺序与 JS 为 `10_000_000_000_000_000`）。守卫现汇总全部分块的 `float_input_abs`，只要 `!(total_float_input_abs < 2^53)` 即顺序重扫。

### 8.2 重命名 `>= 16 MiB` 会话命中 `keep_exec_id_sessions`

在 `--projects-dir --omit-execution-ids --manifest-stdin` 下，`force_keep_exec_ids` 按文件名 UUID 判定，而第 0 分块会在解析 header 后按 `header.sessionId` 动态翻开 `collect_exec_ids = true`。后续分块不解析 header，且 `merge_usage_partitions` 按初始值覆盖 `omit_exec_ids`，导致重命名的大文件丢失全部 execution ID。`scan_usage_file_mt_unix` 现将第 0 分块的 `omit_exec_ids` 与 `omit_exec_ids_default && !force_keep_exec_ids` 比对，不一致即顺序重扫。

### 8.3 嵌套深度超过 `JsonParser` 256 层上限的合法 JSON

`last_recoverable_json_object` 此前忽略 `parser.hit_depth_limit`，会把 V8 `JSON.parse` 可正常解析的 270 层嵌套 `ui_telemetry` 行误判为不可恢复的语法错误，从而静默丢弃整条遥测事件。现改为返回 `Result<Option<&[u8]>, ()>`，命中 `hit_depth_limit` 一律 fail-closed 返回 `Err(())`。

### 8.4 `<= 64 KiB` 嵌套 `forkedFrom` 的 `JSON.stringify` 不变性

对包含 `"forkedFrom"` 且 UTF-16 长度 `<= 64 KiB` 的行，JS `retainTranscriptRows` 会执行 `JSON.parse` + `Object.hasOwn(record, 'forkedFrom')` + `JSON.stringify(record)`，可能把 `\uXXXX` 解转义为 `ui_telemetry`/`forkedFrom`/`timestamp`，把整数键 `"0"` 前移到顶层 `"timestamp"` 之前，或因重复键覆盖删掉嵌套 `"timestamp"`。新增 `nested_fork_restringify_safe`：此类行只要含 `\u`、含两处及以上原始 `"timestamp"`，或唯一 `"timestamp"` 位于嵌套层，一律安全 fallback。安全的单时间戳记录（包括真实 405 MiB 文件 `befb64c3`）以及 `> 64 KiB` UTF-16 记录仍走原生 `ok`。

### 8.5 `> 64 KiB` 撕裂尾行时间戳中的原始控制字符与非法转义

`raw_last_top_level_timestamp` 此前调用 `JsonParser::skip_string()`，会拒收后一处 depth-1 `"timestamp"` 中的原始 `\t` 或非法 `\x` 转义而保留前值；而 JS `extractLastTopLevelTimestamp` + `unescapeJsonString` 会覆盖为不可解析原串并回退到 `lastTsFallback`。现改用 `scan_string_token` 并复刻 `unescapeJsonString`。

### 8.6 首行（`is_first`）逃逸 `"ui\u005ftelemetry"`

首行分支在 `scan_usage_line_fast` 因转义 `subtype` 升级到 `parse_usage_telemetry_line` 时未清零 `parsed.ui_event`，与非首行及 JS 的原始 `line.includes('"ui_telemetry"')` 门禁不一致。现已统一清零 `parsed.ui_event = None`。

### 8.7 修复后复验与合并上游 S6

- 第三轮 12 组对抗探针从 **7 处真实缺陷转为 12/12 通过**；扩展的 13 组探针在 **Node 26.12.1 与 Node 22.23.4 均 13/13 通过**，并覆盖跨分块 `postRunApiEvents`、尾分区全 fork 与 12,000 同 ID 省略溢出。
- 冻结 62 份真实文件仍保持 **54 ok / 8 明确 JS 恢复**，收紧后的守卫未造成真实语料回退反弹。
- 合入最新 `origin/main`（含 S6 `#19981` 的 `catalog.rs` 与 `#20029` 恢复的主线构建与棘轮门禁）后，四枚 vendored helper 均从合并后的 crate 重建，确保 S6 与 S8 同时保留。

### 8.8 专家评审加固

闭合专家评审中提出的三项非阻塞行内建议：

- **零分配 UTF-16 长度判定**：在 `parse_malformed_usage_line` 与 `nested_fork_restringify_safe` 中以 `utf16_len_lossy_exceeds(bytes, 64 * 1024)` 替换 `String::from_utf8_lossy(trimmed).encode_utf16().count() > 64 * 1024`，直接基于 `slice::utf8_chunks()` 早退计数，避免 128 MiB 非法 UTF-8 行触发 ~384 MiB/worker 的临时堆膨胀。
- **分块线程生命周期**：`scan_usage_file_mt_unix` 使用 `spawn_scoped`，归还名额前按分块顺序逐一 `join` 已启动的线程，即使中途创建失败也如此。这取代了共享结果锁。创建或等待线程失败时按单文件顺序重扫。并发上限针对活跃扫描线程，不包括退出期间短暂存在的内核任务。
- **单文件级分块早停**：引入 `cancel_file` 原子标志，任一分块命中真实 fallback 或触发顺序重扫时通知兄弟分块在下一读块提前退出（同时允许第 0 分块先解析首行，确保无 header 文件稳定返回 `Empty`）；命中真实中段 fallback 时直接返回 `Fallback`，免去重复顺序扫描前半文件。
- Rust 单测扩充至 **85/85**（新增 `utf16_len_lossy_exceeds_matches_from_utf8_lossy` 与 `mt_partition_early_cancel_handles_midfile_fallback_and_headerless_empty`）。

### 8.9 追加对抗审计

后续 39 组对抗扫描（在 Node 26 与 Node 22 上对比 `head` / `base` / JS）又复现出两类静默分歧（`head != JS` 且 `base == JS`），现已全部修复并补充永久 Rust/TS 回归测试及变异见证（§8.8–§8.9 共 **5/5 KILLED**）：

- **畸形尾行 64 KiB 阈值按未 trim 原始行计量**：JS 在未 trim 的 `lastLine` 上判定 `lastLine.length <= MAX_TRAILING_PARSE_CHARS`。`parse_malformed_usage_line` 现改为对未 trim 的 `raw_line` 调用 `utf16_len_lossy_exceeds(raw_line, 64 * 1024)`，修复因首尾空白使原始长度超 64 KiB 而 trim 后 `<= 64 KiB` 导致的尾时间戳分歧。
- **RFC 8259 空白包裹的合法非对象 JSON 数组**：JS `parseLineTolerantWithIntegrity` 先 `JSON.parse` 并在成功解析为非对象数组（`[…]`）时直接返回 `[]` 而不做对象恢复，而遇到 BOM `\uFEFF`、NBSP `\u00A0`、`\x0c` 等非 JSON 空白时会抛错再进入对象恢复。`last_recoverable_json_object` 现仅剥除 RFC 8259 空白（`trim_json_ws`）后识别合法 JSON 数组并返回 `Ok(None)`（命中 `hit_depth_limit` 则 `Err(())` fail-closed），在两类空白下均与 JS 严格一致。

### 8.10 嵌套分块拒绝的覆盖（#20131 评审 R1-1 与跟进）

外层线程池拒绝用例原先使用 425–1275 B 的会话，永远到不了 `scan_usage_file_mt_unix`，因此没有任何已提交测试驱动嵌套拒绝层。现新增第四个会话，填充至超过 `USAGE_SINGLE_FILE_MT_MIN_BYTES`（16 MiB），并保留两种入口（`--files-stdin` 与 `--projects-dir`）下与无限制 `--threads 4` 对照的规范化全帧深相等、逐会话请求/token 明细以及索引排列校验。由于发现阶段按目录序输出，帧按清单顺序对齐后再断言。夹具改为复用 `transcript(sessionId, lines, projectId)`，不再手写落盘形状；每个会话一个项目目录，发现阶段仍看到四个目录。

实测变异见证（结束后源码与二进制均按字节还原）：

| 变异                                                                    | 常驻见证                                                               | 结果                                                                                             |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 分块池返回 `None` 后丢失顺序重扫                                        | 带 >16 MiB 会话的 TS `prlimit --nproc=1` 用例                          | **KILLED** —— 同一变异下旧 tiny 夹具仍绿                                                         |
| `merge_usage_partitions` 跳过缺失槽而非返回 `Fallback`                  | `missing_partition_slot_falls_back_rather_than_merging_partial_counts` | **KILLED** —— 绝不可能产出部分 `ok`                                                              |
| 去掉嵌套 `Err(_)` 分支的 `cancel_file` + `spawn_failed`（评审验收变异） | `partially_refused_partition_pool_requests_sequential_rescan`          | **KILLED** —— 仅靠 TS `prlimit` 用例看不到：全拒绝时所有槽为空，`results.first()` 守卫已强制重扫 |

`prlimit` 无法确定性造出部分嵌套拒绝：`RLIMIT_NPROC` 按 UID 计数，因此每次创建都被拒。按评审给出的首选方案，可注入 spawn 接缝现已扩展到分块循环：`scan_usage_file_mt_unix` 成为 `scan_usage_file_mt_unix_with` 的薄包装，后者接受与 `run_usage_worker_pool_with` 同形的 spawn 闭包；每个分块的闭包在函数内部构造、类型无法由调用方命名，故以 Box 传入。除每分块这一次小分配外，正常路径行为不变。新用例构造 >16 MiB 会话，在第三次 spawn 处拒绝（分块 0 与 1 真实运行），断言返回 `None`（顺序重扫）且恰好尝试三次，并配一条无拒绝对照断言归并为单个 `ok` 且 40 条请求齐全。`LD_PRELOAD` 的 `EAGAIN` 矩阵保留为二进制层旁证：`FAIL_AT=2/3/4` 时变异体输出 `status:"fallback"`，修复版输出 `status:"ok"`；`FAIL_AT=0/1/5/6` 两臂一致。

**单行验收（#20224 评审 R1-1）。** 只删除嵌套 `Err(_)` 分支里的 `spawn_failed = true;` 曾使该见证保持绿：拒绝分支仍设置 `cancel_file`，两个存活分块观察到后返回 `Fallback`，`results.first()` 的 let-else 已经返回 `None`。而生产上存活分块可能在取消落地前跑完各自区间，得到 `[Ok, Ok, None, None]` 且 `need_rescan` 为 false，于是 `merge_usage_partitions` 返回 `Fallback`，`scan_one_usage_file_with_base` 直接透传为 `status:"fallback"` 而非顺序重扫。现见证消除该竞态：可注入 spawn 在返回前等待每个存活分块的 `ScopedJoinHandle::is_finished()`（30 s 上限），使拒绝确定性地落在它们完成之后。实测：只删除 `spawn_failed = true;`（并把 `let mut` 放宽为 `let` 以便变异体在 `-D warnings` 下仍可编译）现在使用例变红，文档里的成对变异也仍为红。此项无需任何生产改动，修复完全在测试的 spawn 接缝内。

夹具由 drop 守卫清理，而非末尾的 `fs::remove_file`，因此断言 panic（包括评审复跑验收变异）也不会遗留文件。实测三臂：修复后的清理在单行变异下失败且遗留 **0** 个文件；同一变异下旧的末尾清理形式失败且遗留 **1** 个（16.8 MB）；干净的修复臂通过且遗留 **0** 个。 守卫与超大夹具现已抽到模块级（`TestUsageFile` 与 `padded_usage_session(label, session, requests)`），对齐 crate 内 `TestDir` 先例，便于邻近超大夹具用例逐步迁移；抽取后已重测，单行变异仍被杀死且遗留 **0** 个文件。上提的条目带 `#[cfg(unix)]`：其引用的超大阈值为 Unix 专有，无门时夹具自身会给 Windows 测试剖面增加一条 E0425。该门只消除这一条——剖面其余的 Windows 测试错误属于 main 自身、不在本 PR 范围内。请求时间戳每行前进一秒，使可能迁移到该 helper 的万行级邻近夹具保持时间单调。常驻见证 `padded_usage_session_guard_removes_fixture_even_on_panic` 在工作线程内 panic，断言守卫已删除夹具。

本轮 Rust release 套件：**103/103**（`-D warnings`）——这是撰写本节那一轮的历史快照，不是对合并树的声称：合入 main 的 W 系列工作并新增 panic 路径 drop 守卫见证后，冲突解决轮的套件为 **151/151**，本 PR 见证已在该树上复测全绿。§8.8–§8.9 的计数属于此前那次改动。
