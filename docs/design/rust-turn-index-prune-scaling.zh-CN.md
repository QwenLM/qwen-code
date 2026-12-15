# Rust Turn-Index 剪裁与哈希扩展性优化

[English version](rust-turn-index-prune-scaling.md)

## 问题与实测基线

turn-index 请求需要扫描并哈希原始转录，把剪裁后的 JSONL 传回 daemon，再由 Node.js 主线程逐条解析。现有紧凑投影能加速暖前缀读取，但没有可用 projection base 时，冷请求仍会构建 dense index。此外，原生 chunk 哈希路径即使遇到只消费 chunk root 的调用方，也无条件计算线性 SHA-256。

本机 Xeon Platinum 8163 支持 AVX2、不支持 SHA-NI。对冻结的 417.0 MiB `01fa59e9` 转录进行一轮诊断测量（页缓存已热，输出重定向到 `/dev/null`）得到：

| 模式                           |  1 线程 |  4 线程 |  8 线程 |
| ------------------------------ | ------: | ------: | ------: |
| `prune-transcript`             | 2.00 秒 | 1.66 秒 | 1.35 秒 |
| `prune-transcript --emit-hash` | 4.85 秒 | 1.50 秒 | 1.54 秒 |

这些单轮数据只用于定位，不作为 PR 最终基准。8 线程带哈希运行的 `perf` 采样把 60.7% CPU 归于 AVX2 SHA-256（28.9% 线性哈希、31.8% chunk worker 哈希），22.4% 归于 JSON 字符串扫描。最终对拍采用交错臂和每次运行的中位数。

## 目标

1. 保留原始字节 chunk 校验，同时允许原生调用方停止计算无人消费的线性 SHA-256。
2. 新增 compact-turn 协议，只传输紧凑 turn/hook 构造所需字段，并按原生工作单元批量组帧，同时减少字节数与 `JSON.parse` 次数。
3. 对可证明线性的冷转录直接构建紧凑投影；分支、损坏、managed、side-task、fragment 或其他不支持形态仍回退 dense index。
4. 保持旧 prune 输出、原始 offset/length、缓存 envelope 与外部 snapshot-signature 校验兼容。

## 非目标与边界

- 不修改 `catalog.rs`（S6）与 `usage.rs`（S8）。
- 不修改 `.v4` / `.v4.proj` 持久化 schema、hook 聚合语义、HTTP 响应结构、ACP 或 daemon 生命周期。
- 不在 Rust 中重新实现导航 label、hook 聚合、时间戳或损坏行容错恢复；这些继续由现有 TypeScript 消费方负责。
- 不削弱前缀校验、行大小限制、软链防护、中止/超时处理或缓存准入。

## 分层设计

### 1. 显式 chunk-only 原生哈希

`prune-transcript` 新增显式 chunk-only 哈希开关。未传开关时，现有 trailer 逐字节不变。传入后，helper 只计算 full-chunk 与 tail 哈希，不创建也不喂给 linear-hash worker；trailer 明确声明省略 linear 字段，不把空状态摘要冒充转录摘要。并行 chunk worker 从共享有界队列拉取任务而非静态轮询槽位，避免单个密集或超长 carry 块阻塞空闲 worker。

TypeScript trailer 解析器把返回形状与请求的 `chunkOnly` 严格绑定，并在 spawn 前拒绝矛盾参数组合。原生索引 pass 选择 chunk-only，并返回现有 dense/compact 持久化索引都已支持的 `prefixSha256: '' + chunkState`。增量 pass 保留 initial-tail midstate，因此跨追加边界的 chunk 仍能校验整个原始前缀。旧行 trailer 消费方及纯 JavaScript fallback 不变。

### 2. 批量 compact-turn 投影模式

独立选择的 `compact-turn-v1` prune 模式复用现有常规文件打开、64 KiB 边界网格、最大行计量、并行保序 worker、原始字节哈希与稳定性检查。

每条非空物理行变为一个 tuple，包含原始 `offset`、去掉行终止符前的原始 `length`，以及紧凑 record 对象或显式无效记录标记。原生工作单元输出一个 JSON 数组，不再为每条物理行输出一份 JSON 文档。TypeScript 每个数组只解析一次，校验 `0\t0` 批帧前缀与 `[scanStartOffset, snapshotSize]` 条目边界，再把 record 对象直接交给现有紧凑 accumulator；tuple 畸形、无效标记或 accumulator 拒绝一律 fail-closed 并立即中止 helper 子进程，避免继续扫描剩余大文件。空物理行保持现有的“不产生记录”行为。

紧凑对象保留身份、父链、时间、prompt、删除遥测、managed 与 subtype 信息。payload 选择按 `(type, subtype)` 匹配，确保 `user` 记录不会因同名系统 subtype 丢失 `displayText`/`hookContext`/`attachmentReferences`；非对象 `message` 保持原样走标准 validator；`turn_result` 与合法 hook 候选保留完整 payload。原始 offset/length 仍指向未剪裁源记录，供后续 label/detail/hook 重读。

snapshot header 显式声明所选投影模式。模式不匹配、batch 畸形、意外 trailer、组帧错误或 trailer 后仍有数据都是协议失败，不允许部分成功。

### 3. 共用冷建与增量紧凑构造

现有紧凑 accumulator 继续负责 UUID/Bloom 准入、active leaf 推进、metadata re-anchor、导航 turn、assistant preview、turn-result 关闭、promptId 与 hook 分组。原生 batch 路径只替换 JSON 文本解码，不引入第二套 turn 状态机。

冷建增加空 base 变体，准入条件包括：

- 第一条 conversation record（包括根 metadata 记录）的 parent 必须为 null；纯 metadata 转录不写出 `anchorBaseLeafUuid`/`anchorDepth`，与 dense-to-compact 构造器保持一致；
- 后续 conversation record 必须接到当前 leaf 或受支持的 metadata anchor；
- managed header、`forkedFrom`、side-task source、删除遥测、重复 UUID、foreign session、record 畸形与非线性 parent 全部 fail-closed 并立即中止 helper 子进程；
- 冷建结果必须有 replay leaf，遵守 `SESSION_TRANSCRIPT_MAX_INDEX_BYTES` 与 `computeHeapBudgets()` 堆/估算上限，并在完成钩子之后复验 snapshot-signature 与 frozen-leaf 再准入缓存；
- 最终 UUID Bloom 按实际接受的物理记录集合精确重建，与 dense-to-compact 构造器一致，且冷建摄入阶段不会因 Bloom 假阳性拒绝合法记录。

在 spawn 之前，两道形态预检会拒绝可证明不支持的冷建形态，使其不必付出一次被丢弃的原生扫描：

- 有界的 256 KiB 尾部窗口以填充循环读取，合法短读只会从前端缩短窗口而不会截掉尾部。当整份快照都落在窗口内（`start === 0`）时，从索引 0 起按完整冷建 leaf 规则重放；当 `start > 0` 时，以窗口内第一条非 re-anchor 会话记录为种子（跳过窗口前 base leaf 未知的前导 re-anchor），重放窗口内其余全部会话记录。窗口内若出现携带非空 `deletedTelemetryPromptIds` 或 `deletedTelemetryAgentLaunchIds` 墓碑的 `system` 记录亦直接拒绝。这能抓住窗口内任意位置的普通分叉、末条记录分叉、尾部遥测墓碑以及不支持的尾部 re-anchor 形态，同时不会把共享窗口前 base leaf 的兄弟 re-anchor 误判为发散。
- 对整个快照做原始字节扫描，查找 `"subtype":"rewind"` 与 `"forkedFrom":` 两个标记：1 MiB 分块、带重叠携带、命中即提前退出并响应中止信号。由于 JSON 字符串值内部的引号均以反斜杠转义，这两个字面量不会误命中消息或工具输出里的转义文本。该扫描从不 JSON.parse。其余 fail-closed 形态（`side_task`、窗口前的 `deletedTelemetry*` 及重复 UUID、损坏等无标记深部分歧）仍在扫描中途 fail-closed 并回退 dense。

预检只负责拒绝；准入仍要求完整原生扫描成功，dense 对所有被拒绝形态保持正确性 oracle 地位。

helper 可用性只门控原生尝试本身。#19341 大 delta 规则（`base < delta × 16` → dense 重建）保留引入 helper 检查之前的条件，使不发布 scanner 二进制的正式构建（darwin-x64、win32-x64）仍能把主导性增量从持有内存的 JS 扩展路径引开。

冷原生构造仅在原生 helper 可用且启用、且文件达到 `max(native-min, persisted-index-min)` 时在现有 build semaphore 内运行。缓存发布继续遵循受信任 workspace 的准入和持久化路径。小文件、不支持的转录形态、helper 失败及禁用 Rust / 无 helper 环境继续使用现有 dense-index 路径。

## 兼容性与失败语义

| 场景                                         | 必须保持的行为                           |
| -------------------------------------------- | ---------------------------------------- |
| 不带新参数的现有 prune 调用                  | 现有 record frame 与 hash trailer        |
| Managed header                               | 不进入 compact 缓存，回退 managed reader |
| Fork、rewind/非线性链、重复 UUID 或 fragment | dense 重建，不做线性化近似               |
| 合法但末尾无换行的记录                       | 当前页面可读，但不生成可扩展 appendState |
| 畸形、粘连、foreign-session 或删除遥测 delta | fail-closed，并保留现有大 delta 回退规则 |
| 恰好达到/超过行上限 1 字节                   | 保持 measuredBytes 计量与既有错误映射    |
| 前缀改写、截断、inode 替换、mtime 不稳定     | 不为撕裂快照生成摘要或发布缓存           |
| 输出若干 batch 后 helper 崩溃                | fallback 前丢弃可变 delta accumulator    |
| 不受信任 workspace                           | 不创建持久化缓存目录或文件               |

## 涉及文件

- `packages/core/vendor/session-scan/src/main.rs`：新增 prune 参数与校验。
- `packages/core/vendor/session-scan/src/prune.rs`：可选线性哈希与紧凑批量输出，并补 Rust 测试。
- `packages/core/src/services/session-scanner.ts`：显式 hash/trailer 与 batch 组帧。
- `packages/core/src/services/session-transcript-prefix-hash.ts`：chunk-only 结果与直接 record 回调。
- `packages/core/src/services/session-transcript-turn-projection.ts`：共用直接 record 与冷线性构造，以及在 spawn 前拒绝不支持形态的有界冷形态预检（填充循环尾部重放与全快照 rewind/fork 标记扫描），还有不依赖 helper 的大 delta 回退条件。
- `packages/core/src/services/session-transcript-reader.ts`：冷/增量投影构建接线与 max-bytes 透传。
- `scripts/bench-transcript-index.mjs`（及 `scripts/tests/bench-transcript-index.test.js`）：下文各测量表背后的 A/B 测量 harness。
- 相关 TypeScript 同址测试、vendored 原生二进制及本双语文档。

本切片有意不重写 `sha256.rs`：profiling 证明现有 AVX2 实现已在执行。承重修复是在 chunk-only 校验足够时停止要求它执行天然串行的线性路径，而不是另加一个未经测量的哈希实现。

## 验证计划

1. `cargo test`、release 构建 warnings 拒绝与二进制源码摘要校验。
2. Rust 覆盖 scalar/AVX2、串并行、chunk size、LF/CRLF、行上限边界、畸形记录与紧凑 tuple parity。
3. TypeScript 双轨测试证明 helper 真正参与，并验证冷建、多步增量、managed/fork/rewind、hooks、损坏输入、超长行及中途失败的语义相等。
4. 使用 417.0 MiB 与 980.7 MiB 真实转录的隔离副本 A/B：冷 `readTurnIndexPage`、前缀扩展、全分页 parity、管道字节、batch/`JSON.parse` 次数及交错的 1/4/8 线程耗时。
5. 全量 build、typecheck、聚焦 Vitest、format、lint、文件行数棘轮与至少两轮开放式自审。

## 真实输入实测结果

测量全部在隔离副本与 runtime 目录内进行，不接触常驻 daemon。437,277,542 字节转录前缀的 SHA-256 为 `5e5eb77064aea6e48563aa335b8cb9209bc4ef14c84538095f0e6cf39e7f8958`；1,028,292,618 字节前缀的 SHA-256 为 `f7ad0e4ce97ef88234e6ab1532e75f5591bade512b30ca092b433e2061a4afcf`。二者均以完整 LF 记录结束且低于 `SESSION_TRANSCRIPT_MAX_INDEX_BYTES`。第二个会话较新的 1,156,715,796 字节版本已超过该上限，所以新旧冷路径都会按预期拒绝 dense 构建，其耗时不计入 A/B。

三轮交替 `readTurnIndexPage` 冷探针在每臂使用全新 runtime 与同一冻结输入。下表为逐臂中位数，不是不同测量维度的 Rust/JS 标签：

| 输入               |   旧冷构 |   新 compact 冷构 |  旧 dense cache | 新 dense cache |
| ------------------ | -------: | ----------------: | --------------: | -------------: |
| 437,277,542 字节   | 2,106 ms |   909 ms（2.32×） | 40,108,840 字节 |         0 字节 |
| 1,028,292,618 字节 | 6,799 ms | 2,372 ms（2.87×） | 94,488,354 字节 |         0 字节 |

较小输入的新旧探针返回相同的 26-turn tail page，较大输入返回全部 19 turns。仅排除 `snapshot` 与随副本变化的 `lastUpdated` 后，大文件公开页面的 JSON SHA-256 完全相同：`691fa1e2f5732543c9108b0c4ac4331b55c951a291bea6d43d5a74f246c3a757`。完整 reader rig 还抽样 50 个展开页面，比较 tail/cursor 物理记录、restore projection 与 hook，全过程无 parity 差异、无失败页异常。

原生数据流经 Rust 排空后交给真实 TypeScript 组帧消费端。下表 `JSON.parse` 只计算 legacy 每条记录一次与 compact 每个 batch 一次，以及 header/hash trailer；不声称包含之后的 lazy label 投影。

| 输入               |   旧字节数 |       compact 字节数 | 旧记录解析数 | compact batch/header/trailer 解析数 |
| ------------------ | ---------: | -------------------: | -----------: | ----------------------------------: |
| 437,277,542 字节   | 19,568,899 | 14,476,938（-26.0%） |       31,980 |                                 420 |
| 1,028,292,618 字节 | 40,163,228 | 32,196,163（-19.8%） |       76,123 |                                 983 |

两种流的 chunk root、全 chunk-hash 列表的 SHA-256 以及 tail midstate 全部一致。dense-index 读取器仍在使用 legacy 明文剪裁；表中显示的是可选 compact-turn 模式的完整线上字节，并不声称每个 dense 读取都能使用更窄字段集。

`prune-transcript --emit-hash` 与新增 `--chunk-only` 的三轮中位数测量采用轮换臂顺序并完全排空 stdout：

| 输入               | 旧 linear，1/4/8 线程     | 新 chunk-only，1/4/8 线程 | 8 线程耗时比 | chunk-only 内 1→8 扩展 |
| ------------------ | ------------------------- | ------------------------- | -----------: | ---------------------: |
| 437,277,542 字节   | 4,337 / 1,540 / 2,060 ms  | 3,824 / 966 / 748 ms      |        2.76× |                  5.12× |
| 1,028,292,618 字节 | 13,760 / 4,788 / 4,845 ms | 11,096 / 3,178 / 2,112 ms |        2.29× |                  5.25× |

暖状态下，五次 append-and-tail 增量 rig 在较小文件上测得改前 629.9 ms、改后 172.9 ms；较大文件测得改前 636.9 ms、改后 703.1 ms，不能证明该输入的增量收益，因此不把这次测量改写为提升。较大完整 rig 的最大事件循环卡顿由 295 ms 降为 60 ms。绝对耗时会随并行宿主负载与文件缓存状态变化，冷探针也不包含完整 reader 的所有 lazy label 重读。1 GiB dense 内存上限继续保留；超过该值仍走原有 `SessionTranscriptTooLargeError` 路径。

## 待决问题

实施开始时无。若冷紧凑构造遇到无法从现有 accumulator 证明 dense 语义的转录形态，该形态保持回退，不新增原生特例。
