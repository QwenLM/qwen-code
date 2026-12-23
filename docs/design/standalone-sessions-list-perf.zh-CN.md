# Standalone 会话列表并发与条件重验证

[English](./standalone-sessions-list-perf.md) | [简体中文](./standalone-sessions-list-perf.zh-CN.md)

## 状态

本设计已在 Daemon 性能切片 S3 中实现。本文说明有界且 fail-closed 的方案；实测结果与验证记录见 Pull Request。

## 问题与现状

`GET /standalone/sessions` 先获得 persisted/live 一页，再逐条串行校验候选。每次校验都重复执行删除日志检查、忽略大小写的发现、active/archive 位置读取及创建元数据读取。热点来自最终的 standalone 安全过滤，而非响应序列化。串行校验循环与响应体 ETag 行为在 v0.29.8 就已存在；本 PR 优化的是这一既有成本结构并新增列表前条件短路，而不是修复新引入的串行循环。

该路由此前依赖响应体 ETag。命中 `If-None-Match` 虽能节约传输字节，服务端仍需跑完整个校验管线，才知道响应体没有变化。

观察到的 v0.29.8 → v0.29.9 P50 回退，主要候选是 #19539 新增的逐会话 recency 增强（`enrichRecencyTimes` / `getSessionRecencyAt`）：sidecar 缺失时它会回退到转录扫描并写入 sidecar。本 PR 未触及该路径；对其做 profile 或加界是明确的后续候选。

现有工作区列表 ETag 机制不能直接照搬。Standalone 列表还过滤删除日志记录、外部或子会话记录、大小写冲突与 active/archive 错位。正确的快路径必须覆盖所有这些输入，包括与请求页相反的归档目录。

使用全局 `qwen` 0.29.9，在完全隔离的回环 daemon 上，以 100 份合法短 standalone 转录测得基线：

| 基线（两次独立运行） |      冷 200 | 5 次热 200 均值 | 完整列表后的 304 |
| -------------------- | ----------: | --------------: | ---------------: |
| 第 1 轮              | 1785.017 ms |     1248.902 ms |      1175.125 ms |
| 第 2 轮              | 1918.558 ms |     1159.777 ms |       603.418 ms |

每次响应都包含全部 100 个会话与 39,914 个未压缩字节。该基线证明真实性能缺口，但不承诺任意文件系统或转录大小下的收益。

## 目标

1. 用有界并发校验一页，同时严格保持输出顺序、逐会话生命周期锁、abort 行为与 `SessionArchivingError` 处理。
2. 仅在转录及所在目录指纹不变、且没有对应删除记录时，复用已核实的 durable standalone 元数据。
3. 已证明未变化的条件请求应在完整 standalone 列表管线之前返回，并在 200/304 响应上保留 `Cache-Control: private, no-cache`。
4. 只要缓存状态或任一输入无法证明稳定，就退回既有完整校验。

## 方案

### 保序的有界校验

`StandaloneSessionService.list()` 使用仓库现有 `runWithConcurrency`，固定并发上限为 8。每个候选拥有独立的下标结果槽，并仍在 `lifecycle.runSharedMany([sessionId], ...)` 内执行。启动的工作结束后，服务按下标聚合结果，因此完成先后不会错排或错删行。workers 前后保留现有 abort 检查，并把调用方 `AbortSignal` 传给 helper。

### Durable 元数据缓存

每个 runtime 各持有一个插入序 LRU，最多记录 512 个单会话校验结果。只有可读取的顶级 standalone 记录能入缓存；缺失、foreign、conflict、子会话、依赖父级 lineage、命中删除日志或不可验证的条目都不缓存。

逐文件指纹在创建元数据读取前后各取一次，包含候选转录路径的 `lstat` 身份、常规文件/硬链接约束、size、`mtimeNs` 与 `ctimeNs`。另一层是目录索引：每次列表或条件重验证对每个现存 chats 目录只建立一次大小写文件名索引（目录 `dev`/`ino` 身份加该候选的大小写等价文件名集），在整页复用，同时仍在逐会话 shared 锁内对每个转录路径执行实时 `lstat`；条件快路径会重新读取目录索引，而不是信任构建时的副本，因此目录部分并不是逐文件的前后快照。单会话 durable 键不绑定目录 `mtimeNs`/`ctimeNs`，从而在无关会话或 sidecar 写入目录时保留未改动会话的 durable 缓存。条件 304 记录额外携带双归档视图完整大小写折叠目录文件名集指纹，因此即使目录时间戳或 persisted content/sidecar 版本尚未漂移，外部新建、改名或删除文件也会使 memo 失效。当前 durable 转录所在目录必须存在，但对侧目录可以缺失；缺失用稳定的哨兵状态表示，而不是主动创建目录。复用要求读取后快照相同，并且文件名严格位于预期位置。这样覆盖追加、重命名、active/archive 移动、删除、替换及大小写 twin 引发的目录变化，而不削弱存储归属规则，也不只依赖文件系统时钟粒度。缓存项必须具有读取期间不变的快照，且只认可一个正常转录位置。

成功的 standalone 写操作会清除该 runtime 的 memo 响应记录，保证下一次请求不复用变更前的判断。物理快照仍负责外部写操作与清理待完成等路径的 fail-closed 检查。逐会话删除日志检查仍位于缓存复用之前。

### 列表前的条件校验

服务提供仅供 standalone 路由使用的条件列表操作。通常它委托给和 `list()` 相同的完整列表，对准确响应体计算弱 ETag，并记录产生该响应的输入。后续匹配请求先检查该记录，仅在未通过时才调用完整列表。

每个查询 key 包含 runtime 身份、解析后的 runtime base directory、worktree root、受信任状态影响的 sidecar 策略、全局 persisted-cache clear epoch，以及规范化后的列表查询参数。每个 runtime 最多保留 32 条响应 memo。Abort 信号和条件 header 属于单次请求输入，不是缓存键。

只有请求携带 `If-None-Match` 验证器、完整列表捕获了自己的 live summaries 和所选 persisted 快照、最终页没有合并失败、截断或被抑制的大小写冲突、没有任何原始页行在被 standalone 过滤丢弃后缺少 durable 校验（非法 id/worktree/branch/子会话/source 的行因此拒绝建立记录）、构建期间 retirement-fence 状态未发生漂移、完整 deletion journal ID 集合有界且构建期间不变、且每个 durable 候选均与请求归档状态一致并产生被接受的指纹，记录才可启用。若反向归档视图存在但尚无 fresh 版本（缺失、in-flight、脏，或无健康 watcher 且超过 persisted TTL），memo 构造阶段仅在请求归档视图报告健康 watcher（`readFreshPersistedListVersions(...).hasHealthyWatcher === true`）时，才通过现有只读列表 API 读取它并禁止 sidecar 写入；当请求的归档视图没有健康 watcher 且反向目录存在但没有 fresh 版本时，跳过预热与记录建立，路由改为通过 `matchesIfNoneMatch()` 比较重算后的 ETag（见 [Standalone 会话列表条件 GET 支持](./2026-12-14-standalone-sessions-conditional-get.zh-CN.md)）。只要后续条件 miss 重建时反向快照仍不 fresh，该预热就可能重复；它不会出现在后续快路径 304 中。每次快路径验证：

1. 规范化后的可见 live summaries（用 `isHiddenCatalogSource` 过滤隐藏 `agent`/`agent-host` 行，与工作区快路径一致），以及原始页全部 session id 的 bridge retirement-fence 状态（`isBridgeSessionRetirementFenced`）均未变化。Archived 页对 live summaries 使用显式 `no-live` 标记，同时仍校验 retirement-fence 状态；active 页仍必须取得真实的 live 观察值。
2. 每个现存的归档视图，其 persisted 列表快照必须 fresh 且内容/sidecar 版本与记录相同。若对侧目录原先缺失，`missingArchiveState` 替代版本推断，并且必须重新确认目录仍缺失；出现新建、替换或其它错误均强制 miss。此负向状态既不伪造版本号，也不要求原本不存在的目录必须存在。
3. 双归档视图的完整大小写折叠目录文件名集指纹未变化。即使目录时间戳与 persisted 版本尚未漂移，外部新建、改名或删除转录也会被抓出。
4. 已实际建立的 persisted 视图没有健康 watcher 时，记录年龄小于 2 秒，与现有工作区列表策略一致。
5. 完整 journal ID 集合未变化。超过 100 条时禁用响应 memo，而不接受被截断的集合。journal 列表无法读取时同样处理：不建立记录、快路径校验 miss，因此携带验证器的请求会降级为与无条件请求相同的完整列表，而不是失败，并记录限流的 daemon 告警以便诊断。
6. 每个记录的 durable 候选在各自 shared 生命周期锁内仍拥有已接受的文件/目录指纹。之后再次检查 journal 集合。

缺少观察值、版本过期、live/journal 变化、文件指纹异常或缺失、以及任何不确定状态均为 miss，绝不重放缓存正文。miss 执行完整列表，并对当前结果计算 ETag。

`computeSessionListBodyEtag()` 提供与工作区列表一致的弱正文摘要格式，`matchesIfNoneMatch()` 复用现有弱标签比较。响应码与 ETag 语义由此确定；普通 200 响应仍经过现有 Express/gzip 中间件。提前 304 自行结束响应，因此对接受 gzip 的客户端显式设置 `Vary: Accept-Encoding`，与中间件本应给对应 200 添加的头部一致。

## 文件与边界

- `packages/cli/src/serve/conversations/standalone-session-service.ts`：保序并发、以 runtime 为界的有界 durable/响应缓存、条件列表校验及写操作失效。
- `packages/cli/src/serve/routes/standalone-sessions.ts`：转发条件 header、显式设置弱 ETag，并在不改变查询与错误契约的前提下提前返回 304。
- 同目录测试：顺序、并发上限、abort/error、缓存失效与 ETag 行为。
- 本中英双语设计文档。

本改动不修改 core 会话存储、`session-recency.ts`、`session-catalog.ts`、persisted-list 内部、live-summary 生成、分页、deletion journal 格式或工作区列表快 ETag 实现，只复用现有只读观察/API 接口。

## 正确性与运维约束

- 缓存是进程内且 runtime scoped，永远不会取代持久化 journal 或转录。
- miss 可以比 hit 慢，但绝不会返回旧缓存正文。URL、runtime、信任状态、归档状态与查询参数在 key 中隔离。
- 一次 HTTP 请求内的既有完整响应仍是权威快照；锁无法无限期冻结第三方文件系统。快照稳定性与 shared 锁保持现有请求级一致性，同时阻止检测到变更后的复用。
- 非常规文件、超出观察安全形状的大小写冲突、不可用的 freshness 数据与过大 journal 都禁用 memo。
- 绝对加速比例取决于会话数与磁盘开销。确定性传输收益仅是有效快路径 304 的零字节正文。

## 验证计划

1. 单元测试以逆序完成任务证明输出顺序、峰值并发恰为 8、异常原样传播、仅归档异常跳过，以及 abort 语义不变。
2. 真实文件夹具证明缓存复用、追加/mtime 失效、active/archive 移动、重命名、删除、journal 增删、foreign/child 排除及缓存上限。
3. 条件测试证明未变化的匹配请求跳过完整 durable inspection；查询变体 miss；persisted/live/journal/durable 变化后的 200 返回正确新正文；不完整观察不能启用快路径。
4. 路由测试证明 identity/gzip 的 `private, no-cache`、弱 ETag 304/200、早退，以及非法查询、cursor、断连处理不变。
5. 执行 build、typecheck、相关 Vitest、Prettier、限域 ESLint 与仓库 TS 文件行数棘轮。
6. 使用相同独立隔离、100 份转录、无模型调用的回环 daemon，对全局 0.29.9 与新 bundle 做 A/B，记录冷 200、热 200、304 延迟、字节、文件/journal 变更响应及清理证据。不连接 4170 常驻 daemon。

## 验收标准

- 每次 miss 或失效后，输出字节和过滤语义与完整列表一致。
- 缺少任一完整 durability/freshness 守卫的路径不得返回列表前 304。
- 有界并发实现保持顺序和 lifecycle/abort/error 语义。
- 所有 memo 结构均有界且以 runtime 为界。
- PR 包含可复现实测，并如实说明未验证项及平台限制。

## 待决问题

无。若其他平台上的双视图 freshness 或 durable 指纹成本过高，安全处置是仅禁用受影响的 memo，而不是降低校验强度。
