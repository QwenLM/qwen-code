# 不可信持久化 transcript 读取器

[English](untrusted-persisted-transcript.md) | [简体中文](untrusted-persisted-transcript.zh-CN.md)

## 背景

daemon 已为注册的不可信次级工作区暴露仅持久化的会话与分组目录。本设计新增一个独立的 workspace 限定 REST 契约，只读取 active 持久化 transcript，不启动 ACP、不加载工作区设置与项目定义的能力，也不创建路由专属的游标签名密钥。

默认 `GET /session/:id/transcript` 路由（及其 `GET /session/:id/turn-index` 兄弟路由）现共享同一 daemon-local 读取路径，因此其索引缓存能活过 ACP 子进程退出，而不是每次冷重开都在新子进程里重建。它保留既有的经 live bridge 状态解析归属与文件-backed 每工作区游标密钥，并仍在无游标的首个 backward 页前经 bridge flush 已存活的 recorder（不启动子进程）。由于 daemon-local 回放不传完整 `Config`，回放的工具调用回退到持久化工具名、`kind: "other"`、空 `locations`——与 workspace 限定路由一直使用的回退一致。这是已接受的取舍：默认会话区在 daemon 侧 threading 回放 `Config` 之前会失去已解析的工具图标与文件链接；有专门测试钉住该回退形状。

## 契约

daemon 宣告无条件的 `workspace_persisted_transcript` 能力，并提供：

`GET /workspaces/:workspace/session/:id/transcript?cursor=<opaque>&limit=<1..500>`

workspace 选择器先精确匹配注册的 workspace id，再匹配 URL 解码后的可移植绝对 cwd。未知或未注册的选择器以 `workspace_mismatch` 失败关闭。可信主、次级工作区与不可信次级工作区可以读取。不可信主工作区仍被拒绝，以保持既有复数路由的安全模式边界。

只读取 active 持久化 JSONL。归档会话返回 `session_archived`；active/archive 冲突返回 `session_conflict`；缺失会话返回 404。响应复用 `DaemonSessionTranscriptPage`，包含由既有可见历史投影产生的无 id `session_update` 帧。原始 JSONL 与隐藏系统记录永不返回。

## 安全边界

workspace 限定路由不得启动或预热 ACP、加载设置、解析 agents 或 skills、发现工具、运行外部命令、创建持久化游标密钥，或写入路由专属的 daemon/debug 日志。它以 daemon-local 读取持久化 JSONL；每页还可同步读取 bridge 的内存会话摘要判断会话是否存活，该内存读取不联系子进程。唯一可能发出的子进程 RPC 是在首个 backward 页前 flush 一个已存活会话的 recorder（live-flush 屏障），它排空待写记录而不启动子进程。既有的 daemon 级 HTTP 访问日志与遥测不属于本路由专属的无写入保证。singular 路由共享同一 daemon-local 读取、回放（不加载设置、不使用项目工具注册表）与 live-flush 屏障，并额外经 live bridge 状态解析归属。

直接持久化 transcript 读取在 debug 会话日志被抑制的状态下运行。归档协调器在位置检查、索引构建、记录读取、session-id 校验与回放全程持有共享会话锁。每条返回记录必须携带请求的 session id；不匹配以快照冲突失败关闭。

直接回放上下文只包含 session id、更新 sink、可选消息重写与可选累计用量。没有完整 `Config` 时，工具显示元数据回退到持久化的工具名与描述。不查询任何项目控制的工具注册表。

## 游标生命周期

core 读取器接受显式游标编解码器。既有调用方继续使用文件后端编解码器。daemon 每进程创建一个随机主密钥，从 workspace id 与规范化 cwd 派生独立的 32 字节 HMAC 密钥，并按注册运行时缓存内存编解码器。因此新路由的游标在 daemon 重启时过期，且不能跨工作区重放。

游标冻结文件身份、字节大小、active 叶子、回放位置与回放状态。第一页之后的纯追加不改变快照。删除、归档、截断、替换、等长原地改写（冻结大小仍匹配但 mtime 变化）、叶子变化或 session-id 不匹配返回 `transcript_snapshot_unavailable`。保留 uuid 的等长原地改写后再追加则不会被检出：文件变长使等长 mtime 守卫不再运行，而页正文按冻结偏移从活文件读取（见「兼容性与限制」）。

## 失败与竞态处理

第一页时，路由检查 active/archive 位置，但位置未知时仍尝试 active 读取器，以免损坏的 active 存储被静默报为缺失。游标页只校验冻结的 active 快照。`ENOENT` 时，游标页返回快照不可用；第一页重新检查位置，以在返回缺失前发现归档竞态。

同一未缓存快照的并发请求共享一次构建，其完成包含快照复验与缓存准入：若文件在构建期间被改写或替换（等长 mtime 前进、identity 变化或截断），所有共享者都收到 `transcript_snapshot_unavailable`，而非撕裂的构建结果。复验期间的瞬时 stat 错误（`EMFILE`、`EIO`、`EACCES`）返回已构建的快照但不缓存，不让本就就绪的页失败；文件缺失仍失败关闭。准入复用该次复验 stat 返回的长度：归属检查、类预算计算、回收与缓存写入都针对这一个已验证的文件状态同步执行。

回放在协议边界上是页事务的：回放转换失败前已发出的更新以 `partial: true`、通用回放错误且无 next cursor 返回。挂起工具调用与累计用量只在回放成功后才载入签名游标。

## 兼容性与限制

singular 路由保留其文件-backed 持久化游标密钥、归属解析与 ACP 错误映射；仅读取改为 daemon-local（见背景），故改动前它签发的游标仍可消费。workspace 限定路由保持既有默认请求窗口 100、最大请求窗口 500、256 MiB 快照上限、32 条目索引缓存（64 MiB 共享字节预算加独立 256 MiB 超大索引预算，最坏字节保留为两者之和 320 MiB）与五分钟缓存有效期。workspace 限定路由另对每页施加 4 MiB 持久化源记录、32 MiB 序列化响应 JSON 与 64 KiB 游标状态上限。`limit` 是前向页的记录数上限；后向页至多扩展到 `3 * limit` 条记录，以保持轮次与工具调用/结果边界。单条聚合记录超过源预算返回 `transcript_page_too_large`；超大回放游标把本来成功的页以 partial 终止，且不发出续页游标。首次索引扫描仍与冻结快照大小成线性。

类预算满时，准入较新快照会腾退同一文件被取代或不可达的快照——但仅当腾退回收后新快照放得下时才执行。不可达条目无论时间先后均可回收：identity 变化（identity 守卫拒绝其游标，即使备份恢复了更早的 mtime）、长度超过当前文件（大小守卫拒绝，即使同毫秒截短保留了 mtime）、等长但 mtime 不同（mtime 守卫拒绝）。取代关系按长度判定，绝不按 mtime 先后：原地同步可以追加后恢复更早的源时间戳，因此较新的 mtime 不使更短前缀成为 live，较早的 mtime 也不使较长索引失效。同 identity 的严格更短前缀包含于准入快照，按先验后逐回收；较长的同 identity 索引仍能服务冻结偏移，受保护。被拒的准入从不腾退：回收仅在能促成准入时发生，从而保护仍可读的追加前缀；冻结前缀读取从不回收 live 较新索引。指向被腾退前缀的冻结游标按需重建。腾退本身只损失时延：无论索引是否缓存，页正文都按冻结偏移从活文件读取，因此腾退从不改变页返回的内容。该读取模型以仅追加写入为前提：保留 uuid 的等长原地改写后再追加，会在冻结游标下返回被改写的前缀正文，无论索引是否缓存——文件变长使等长 mtime 守卫不再运行，重建或缓存的提示项都指向被改写的字节。检出它需要校验冻结前缀的字节本身（在游标中携带摘要并与当前前缀比对），这会重读前缀，列为后续工作。字节预算腾退限于条目所属预算类内部：释放共享字节并不能准入超大索引，类满拒绝会保留驻留索引而非在它们之间抖动。冷会话恢复（`readRestoreProjection`）与分页、轮次索引、turn-hooks、tool-calls 及热恢复统一走同一个 `getCachedIndex` 准入路径，不再单独构建后再经独立 offer 门入池。冷恢复在工作区 `--acp` 子进程中执行，其内存 `indexCache` 为进程内 `Map`；对于可信工作区，`getCachedIndex` 通过[跨进程持久化转录索引缓存设计](2026-12-07-persisted-transcript-index-cache.zh-CN.md)所述的有界磁盘缓存桥接 daemon 与子进程边界（针对 `>= 1 MiB` 转录，在 `<runtimeBaseDir>/cache/transcript-index/` 仅持久化物理字节偏移索引元数据与增量前缀哈希状态），而不可信次级工作区传入 `allowPersistedIndexCache: false`，绝不读取、写入该缓存或创建其目录。32 条目计数上限是独立的全局 LRU，仅由准入后的 `pruneCache()` 执行：超大条目仍可能占用 warm 小索引的槽位，同一文件的新快照也不会仅因计数满就定向回收其被取代前缀（除非字节预算分支触发回收，否则旧前缀随 LRU 或 TTL 自然淘汰）。这些规则取代旧 [selective-session-restore 设计](2026-08-08-selective-session-restore.md)的缓存与扫描次数约束：其「准入需要逐出已缓存值时跳过 offer」、「完成值的字节预算准入不得逐出已缓存值」、「自身估算超过整个缓存字节预算的索引不得保留」、「校验前保持新索引请求内局部再做 offer」、「失败的选择性读取不留下已完成缓存条目」、「一次冷投影恰好执行一次顺序全量索引扫描」以及「冷加载与恢复在两种 writer-lease 模式下都恰好构建一次新索引」（含在 lease 内重建而不复用未变更的已缓存快照）不再成立——在 `getCachedIndex` 命中时，冷恢复于 `buildIndex` 之前直接返回 `cached.value`（零扫描、零构建）；仅追加增长时先校验缓存前缀摘要再仅扫描新增区间；冷恢复在构建完成时即经 `getCachedIndex` 共享并准入，早于选择与归属校验（因此构建期间发生并发追加而被最终快照校验拒绝时，已校验的冻结前缀仍保留在缓存中供重试增量扩展；构建校验通过后才在后续选择读取或归属校验被拒时，物理索引仍可保留在缓存中，但归属校验仍在缓存之外对每次恢复执行；构建期间的非追加变更仍按快照不可用拒绝且不入缓存）；`getCachedIndex` 准入在按类限定的字节分支上以先验后逐回收同文件被取代快照；32 条目上限由全局 LRU 执行；超大类保留超出共享预算的索引。其非覆盖归属规则（完成仅在条目仍标识该构建时更新或删除条目）以及「内部从不调用公开的分页/缓存查询 API」规则（`readRestoreProjection` 仅走模块私有的 `getCachedIndex`，不调用公开的 `readPage`/`readTurnIndexPage`/`readTurnHooksPage`）仍然成立。随缓存索引保留的 Managed 消息投影与 hook 聚合，按加入后条目所属的预算类记账——保留正文使条目跨过共享预算时移入超大类——合并后的条目放不下时不予保留。该加入同样适用先验后逐的回收：同文件被取代的快照挡住目标类时，仅当回收后合并条目放得下才回收。不可达子句要求已验证的当前文件状态，仅 `getCachedIndex` 准入路径具备；冻结前缀下的增长记账（hook 聚合、冻结游标下解码的投影）以一次新的活文件 stat 为基准，只回收严格短于活文件的条目（live 索引无论 identity 恒等于该长度）：冻结读期间的原地截短会使当前完整索引在同 identity 下短于冻结快照，该条目是 live 索引而非历史前缀。stat 失败则跳过回收（仅无需回收即放得下的增长才保留），不盲目回收；被增长的条目自身排除在自己的回收扫描之外。投影仅在共享构建经验证的准入之后挂载，由保留分支记账，并发分页不会让保留正文脱离预算。

对于已缓存物理快照的仅追加增长（`fileIdentity.ino !== 0`、同 `(dev, ino)` 且 `base.snapshotSize < snapshotSize`），`getCachedIndex` 从最大的有效缓存前缀做增量扩展，而不再从字节 0 全量重解析。每个已缓存索引可在 `WeakMap` 中附带一份紧凑的 `IncrementalIndexState`（仅保留 `branch_checkpoint` 三个载荷字段的精简 branch-point 提示、4 字段执行引擎累加器快照、原始起始时间、循环字节估算及整段前缀的 SHA-256 摘要 `prefixSha256` 与 `endsWithNewline`），并在缓存准入时与索引基础体积原子合并计入所属预算类（仅当单条附加会跨过共享→超大边界或超出本类上限时自动放弃保留，确保无预算外常驻内存）。扫描增量区间 `[base.snapshotSize .. snapshotSize)` 前，构建器以协作让出方式流式读取 `[0 .. base.snapshotSize)` 原始字节校验 `prefixSha256` 与末尾 `\n`（不做 JSON 解析）；任何失配（含保留末尾字节的等长原地改写前缀）立即安全回退到从字节 0 全量重建，命中则直接复用该活跃 `crypto.Hash` 续算 `[base.snapshotSize .. snapshotSize)`。增量扩展对 `byUuid`、`branchPointRecords` 与 `navigationOrdinal` 采用写时复制（并清除被 rewind 移除轮次的旧序号），保证指向旧前缀的冻结游标与轮次快照保持不可变。全量冷构建、增量扩展与冷提问时间扫描共用进程级构建并发信号量（默认 2），且 `readPage` / `readTurnIndexPage` / `readTurnHooksPage` / `readSessionToolCalls`（包括 daemon 的默认及工作区限定 HTTP 转录、轮次索引、turn-hooks 与 tool-calls 路由，以及 Managed 投影）将 `AbortSignal` 透传至前置预中断检查、引用计数的共享在飞构建、信号量等待队列与 `forEachLineInSnapshot` 流读取，使已取消的请求立即脱离且不中断其他活跃共享者。

TypeScript SDK 在 `WorkspaceDaemonClient` 上暴露该方法。它强制原生 REST 传输，无 ACP 路由映射。旧 daemon 可通过新能力检测，对该路由继续返回 404。

## 延后工作

归档 transcript 读取、反向/尾部翻页、live 跟随、自动全量历史加载、worker 线程索引、恢复投影（`readRestoreProjection`）的 `AbortSignal` 取消、跨重启游标、重建时校验冻结前缀摘要（关闭改写后追加残余）与 Web Shell 查看器均为独立后续项。
