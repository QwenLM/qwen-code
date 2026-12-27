# 会话转录无损瘦身与 413 自愈

[English](session-transcript-compaction.md) | [简体中文](session-transcript-compaction.zh-CN.md)

状态：本 PR 已实现（后端闭环）。Web Shell 界面、写入侧快照瘦身与重锚预算由后续独立 PR 承接。

## 问题

`SESSION_TRANSCRIPT_MAX_INDEX_BYTES` 是读侧愿意建索引的转录快照硬上限（1 GiB）。`.jsonl` 一旦超过它，会话就再也打不开：所有读取路径都抛 `SessionTranscriptTooLargeError(dimension: 'snapshot')`，daemon 将其映射为 `413 transcript_too_large`。会话退出 live 集合后没有任何回到内部的通路——转录被「变砖」。

PR #20134 之前，`chatRecordingService` 每次归因变化都把完整快照内联写成 `system:attribution_snapshot` 记录。长会话里这些记录占据文件主体（实测语料中占 86–91% 字节）。PR #20134 把新写入改到 `<sid>.attribution.json` sidecar，但刻意不做磁盘迁移，因此历史转录保留了它写过的每一条内联快照。

本机 daemon 实测：6 个 1.15–1.41 GiB 的会话已不可读，另有 7 个处于 835–982 MiB，距离同一道悬崖只差一周的高强度使用。CLI、daemon 与 housekeeping 此前都无法无损回收这部分空间。

## 现状

- 读侧在 `buildIndex` 里、任何解码之前就拒绝超限快照。
- `sessionService` 与 Rust catalog 扫描器都从 **64 KiB 尾部窗口**读取 `custom_title` 与 `session_source`（`TAIL_READ_SIZE`、`LITE_READ_BUF_SIZE`），标题另有头部窗口回退。写入侧每 32 KiB（`METADATA_REANCHOR_BYTES`）重追加一次这些锚点，正是为了让最新锚点留在该窗口内。
- `session-writer-lease` 是排他的生命周期写入者闸门；`acquireSessionArchiveWriteLock` 加归档 generation 栅栏负责把短存储 mutation 与旧式 recorder 串行化。lease 还要求日志以换行结尾——撕裂的尾行被视为「被写入者之外的力量改写」。
- 归因 sidecar 由 `writeSessionAttributionSidecarAsync` 写入（原子、`0o600`、no-follow、16 MiB 上限）。

## 目标

1. **无损**回收历史转录中可回收的字节。
2. 当瘦身结果可证明落在索引上限之下时，让读侧透明自愈。
3. 给运维显式的 CLI 与 REST 入口，并用预防巡检让会话不再越过悬崖。

## 范围边界

本 PR **不**触碰：

- Web Shell 恢复界面 —— 由独立 PR 承接。唯一例外是穷举映射 `DAEMON_CHAT_CAPABILITY_MAP` 中的一行机械登记（`session_transcript_compact: []`）：该映射以 `ServeFeature` 为键，新注册表 tag 在获得显式决策前是编译错误。空数组即「不翻转任何 chat region」的保守决策，与 `session_retire_if_idle` 同形；不改任何组件、样式或行为。
- `packages/core/src/services/chatRecordingService.ts` —— 写入侧瘦身与重锚预算由独立 PR 承接。
- Rust 扫描器源码与 vendored 二进制 —— 无 `.rs` 改动，因此无需重编二进制。
- `sessionService.loadArchivedSession` 的归档前置检查：归档转录超过调用方 `maxBytes` 时仍在恢复读取之前抛 413。归档会话通过显式 CLI/REST 入口瘦身。
- 恢复读取（CLI `/resume`、ACP `loadSession`、daemon `/load` 背后的 `readSessionRestoreTranscript`）：它们的 `maxBytes` 预算最多 256 MiB，远低于 1 GiB 的自愈阈值；且基于 rename 的自愈会改变 inode，使 `loadSessionFromState` 针对读取前归档身份的断言失败。因此恢复路径刻意不包自愈（两个 restore projection 读取都给 `getCachedIndex` 传 `allowAutoCompact: false`），`sessionService.ts` 保持不变。

## 方案

### 核心原语：`session-transcript-compactor.ts`

`inspectSessionTranscriptCompaction(filePath)` 流式扫描一次，返回 `{ fileBytes, overIndexCap, attributionSnapshotCount, attributionSnapshotBytes, redundantReanchorCount, redundantReanchorBytes, estimatedAfterBytes, canCompact }`。它绝不写入。

`compactSessionTranscript(options)` 在排他闸门下执行改写：

1. 获取 `SessionWriterLease`（`reclaimPolicy: 'local'`、`takeoverPolicy: 'never'`）。lease 被持有或已 sealed、或锁的归属无法验证时返回 `{ status: 'busy' }`——绝不改写活会话。随后取 `acquireSessionArchiveWriteLock`，读取归档 generation 并断言一次（这也会拒绝 `archive/` 中已存在副本的转录）。获取时捕获的 generation 会在 rename 之前再次断言，因此规划与替换之间的推进以 `busy` 中止。
2. 规划：剥离**全部**内联 `system:attribution_snapshot`；剥离 `system:custom_title` / `system:session_source` 中与该子类型最新锚点同值的重锚重复行，保留最新一条。
3. 尾部窗口守卫：仅当最新锚点在改写**之后**仍完整落在 64 KiB 尾部窗口内时，才剥离该子类型的重复行。距离按该锚点之后被删除的字节计算，包含另一子类型的删除量。若会漂出窗口，该子类型整体保留。取值不同的锚点永不剥离。
4. 改写到同目录 `.compact-<uuid>.tmp`（绝不以 `.jsonl` 结尾，目录扫描器不会把它误认成会话）。瘦身开始时清理超过 10 分钟的陈旧 `.compact-*.tmp`（崩溃进程遗留）。未被重连的保留行**逐字节原样**输出；被重连的行只在原始行字节里替换 ASCII `parentUuid` 记号，因此同一行其他地方即使含非法 UTF-8 也原样保留。指向被删节点的 `parentUuid` 沿被删链折叠到最近的保留祖先，并用 visited 集合防环。源文件的尾换行状态被原样复现。
5. fail-closed 引用守卫：被删 uuid 在保留行中只允许作为其唯一的顶层 `parentUuid` 出现。任何其他出现都会中止整次改写（`status: 'unsafe'`），而不是静默破坏本模块未建模的引用。
6. 对已写文件做第二次流式校验：0 新增解析错误、0 悬空 `parentUuid`，且记录类型计数与「源计数减去被剥离记录」完全一致。
7. 当 sidecar 尚不存在时，通过 `writeSessionAttributionSidecarAsync` 把**最后一条合法**归因快照迁移到 `<sid>.attribution.json`，随后要求该 sidecar 确实以常规文件存在：sidecar 写入器对超过 16 MiB 上限的载荷会静默跳过，而这一跳过以 `unsafe` 中止。该步骤发生在改写被证明安全之后、替换之前，因此改写前的拒绝不会留下 sidecar；若后续步骤（源复核、备份、归档 generation 再断言或 rename）中止，本次瘦身创建的 sidecar 会被再次删除。只有这条 HEAD 快照保留下来：对已瘦身历史转录的检查点 fork（`atRecordId`）不继承归因，与不保留逐轮内联历史的 sidecar 时代会话一致。
8. 复核源文件 `size`/`mtimeMs`/`dev`/`ino`，可选先全量备份到 `backupDir`，再次断言第 1 步捕获的归档 generation，再以原权限位原子 `rename` 覆盖源文件。失败时清理临时文件；只要 rename 未发生，同时删除本次瘦身创建的 sidecar。

`tryAutoCompactOversizedTranscript(options)` 按规范路径用 single-flight map 协调。仅当文件超限、探测确认含可回收冗余、且 `estimatedAfterBytes` **严格小于**上限时才执行。busy、不可回收或仍然超限的转录快速返回 `false`，让调用方原样重抛 413 而不是死循环。

### 读侧接线

- `session-transcript-reader.ts`：`buildIndex` 的超限守卫委托给 `assertTranscriptSnapshotIndexable`（同样的 warn、同样的 413）；`getCachedIndex` 变成经由 `withTranscriptAutoCompact` 调用 `getCachedIndexOnce` 的薄包装，除非调用方传入 `allowAutoCompact: false`。遇到 `snapshot` 维度的 413 时自愈一次，并用**被替换后文件**的 identity、size、mtime 重试。两个 restore projection 读取（`readRestoreProjection` 与 `readLiveRestoreProjection`）都传 `allowAutoCompact: false`，因此恢复读取保持原有的 413 行为、绝不 rename 文件；`readPage` 与 turn-index 读取仍走自愈。cursor 与 turn-index 快照令牌改为从已建索引读取 `fileIdentity` / `snapshotSize` / `lastUpdated`，因此自愈后的读取签发的令牌描述的是真实存在的字节（在未自愈路径上是 no-op，读侧本就校验过二者一致）。
- 恢复读取不包自愈：其 `maxBytes` 预算最多 256 MiB，远低于 1 GiB 自愈阈值；基于 rename 的自愈还会改变 `loadSessionFromState` 与读取前归档身份断言所用的 inode。413 自愈位于转录 reader 索引路径与显式 CLI/REST 入口；`sessionService.ts` 无改动。

reader 接线守住行数棘轮：reader 保持在 7368 行上限之下，`sessionService.ts` 保持在 7324 之下。

### CLI：`qwen sessions compact`

`qwen sessions compact [sessionId]`，支持 `--all-large`、`--min-mb <N>`（默认 512）、`--dry-run`、`--backup-dir <dir>`、`--json`。`--json` 每个会话输出一行 JSON，形状与 REST 响应体一致。busy 或 unsafe 的转录把退出码置 1，但不中止其余候选。

### Daemon REST

Capability `session_transcript_compact`（基线 `v1`，登记在由 `serve/capabilities.ts` 再导出的 SDK 注册表中，并配 `legacy` parity 行）。

- `POST /workspaces/:workspace/session/:id/compact`
- `POST /session/:id/compact`（可选 body `{ workspace?, cwd? }` 或 `?workspace=...`；无选择器时先查 live 归属，再跨 **active** managed 条目解析持久化归属，绝不默认回退到 primary runtime；只在非 active 条目中找到的会话返回 `503 workspace_runtime_unavailable`）

所有权为 `persisted-workspace`。unknown、untrusted、draining、removed 工作区遵循共享的 workspace 失败语义，永不回退到 primary。mutation 门以 strict 运行，改写经 `SessionArchiveCoordinator.runSharedMany` 串行化。

请求体（可选）：`{ dryRun?: boolean }`。存在但非布尔的 `dryRun` 返回 `400 invalid_dry_run`，转录保持原样。

`200 OK`：

```json
{
  "v": 1,
  "sessionId": "<id>",
  "status": "compacted" | "already_compact" | "dry_run",
  "beforeBytes": 1358873327,
  "afterBytes": 160519553,
  "savedBytes": 1198353774,
  "removedRecords": { "attributionSnapshots": 3040, "redundantReanchors": 0 },
  "rewiredParentUuids": 6055,
  "migratedAttributionSidecar": true
}
```

`409 Conflict`（活会话或 writer lease 被占用）：
`{ "error": "...", "code": "session_busy", "sessionId": "<id>" }`

`404 Not Found`：
`{ "error": "...", "code": "session_not_found", "sessionId": "<id>" }`

fail-closed 拒绝额外返回 `422`，`code: "transcript_compact_unsafe"`。它刻意不折叠进 `session_busy`——后者会让运维去关闭一个并非问题所在的会话。

### Housekeeping

`runTranscriptCompactSweep` 是 `daemon-housekeeping.ts` 中的一个隔离 sweep。每个 runtime base 扫描 active 与 archive chats 目录中非 live、体积 ≥ 512 MiB 且仍含可回收内联快照的转录，**每轮最多改写 2 个**。busy 写入者与不可回收文件被静默跳过；单个拒绝绝不中止其余候选。每个 runtime base 的 sweep 用 `runThrottledOnce` 与全局 Qwen 目录下的 `.transcript-compact-<hash>` 标记节流，24 h 内重启不会重新流式扫描语料；该标记参与首轮 catch-up 延迟判定。每个 chats 目录中陈旧的 `.compact-*.tmp` 在每轮改写上限之外先行清理。该 pass 跑在既有 24 h housekeeping 周期上。

## 设计决策与理由

- **先 lease，后归档锁。** 归档锁本身无法证明不存在活写入者，因此绝不作为唯一闸门。
- **保留最新锚点，守住尾部窗口。** 扫描器就是契约；只有在其窗口仍能看到该值时才允许剥离。保守拒绝优于静默的元数据回归。
- **保留行逐字节原样。** 重新序列化会扰动整段对话的键序与数字格式。只有被重连行的 `parentUuid` 记号发生变化。
- **先校验后替换，先迁移后替换。** 计数与链校验针对已写临时文件；sidecar 仅在校验通过后、源文件被替换前落盘。
- **single-flight、单次重试。** 自愈幂等且有界：同一规范路径同时只有一次瘦身，每次读取只重试一次。
- **索引持有快照令牌。** 自愈后冻结身份必须来自真正建好的索引，而不是自愈前的 stat。

## 约束

- writer lease 要求日志以换行结尾；撕裂尾行返回 `busy` 并保持原样。
- 单行超过 64 MiB 时中止改写，而不是在 daemon 中无界缓冲。
- 瘦身是 O(file) 的三次流式扫描（规划、写入、校验），并逐行 JSON 解码。它是维护操作，不是热路径。
- 引用守卫识别 UUID 形状的记号，本仓库所有写入者发出的正是这种形状。

## 风险

- 冗余不足以把文件压到上限之下的转录仍然变砖；读侧原样重抛 413。写入侧瘦身 PR 从源头治理增长。
- 预防巡检每天会重新探测一次大的不可回收文件。24 h 周期与每轮 2 个的改写上限约束了 IO。
- reader 与 compactor 互相导入；双方都只在函数体内触碰对方的绑定，因此该循环绝不会观察到未初始化完成的类或常量。

## 验证计划

- 单测：compactor（计数、折叠、尾部守卫、引用守卫、sidecar 迁移与超限快照拒绝、归档 generation 栅栏、陈旧临时文件清理、权限保留、备份、dry-run、busy、single-flight、重试语义）、reader（`readPage` 自愈并使用替换后文件令牌）、路由（契约响应体、409/404/422、`400 invalid_dry_run`、draining 工作区 503、workspace 失败语义、选择器）、housekeeping sweep（阈值、live 排除、每轮上限、节流标记、陈旧临时文件清理）、CLI 命令（选择、JSON 形状、退出码）。
- `npm run build && npm run typecheck`、TS 行数棘轮、lint/format。
- 真实环境：隔离 `qwen serve`，构造含内联快照与 `parentUuid` 链的 >1 GiB 合成转录；断言 qualified compact 路由、413 透明恢复、活会话 `409 session_busy`，以及 CLI dry-run 与真实瘦身。

## 验收标准

- 变砖的历史会话在自愈后重新可打开，不丢任何对话记录，不新增悬空 `parentUuid`。
- 活会话绝不被改写。
- 最新的 `custom_title` / `session_source` 对两个扫描器都仍然可读。
- REST 响应体字段名与共享契约逐字一致。
- 所有棘轮保持绿。

## 待决问题

- 预防阈值是否应做成运维可配置。
- 归档会话的前置检查是否也应内联自愈（当前依赖显式入口）。
