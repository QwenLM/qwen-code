# Daemon 用量面板增量月账本、历史月磁盘摘要与僵尸缓存清理

[English](2026-12-18-daemon-usage-incremental-ledger-cache.md) | [简体中文](2026-12-18-daemon-usage-incremental-ledger-cache.zh-CN.md)

状态：已实现并完成本地验证（基线 `812d5fc9092e`，切片提交 `4e65574de1db`，集成 A/B `05ab03514824`）。

## 问题背景

线上 `v0.30.6` Daemon 实测 `GET /usage/dashboard` 耗时高达 **18,684ms**，并引发 >1s 主线程事件循环卡顿。核查磁盘用量账本发现四处瓶颈：

1. 当月活跃账本 `~/.qwen/usage/token-usage-2026-12.jsonl` 已达 **170.6 MiB**（40 万+ 行）。`tokenUsageService.ts` 的 `completedMonthCache` 仅缓存 `month < currentMonth`，每次 60s dashboard TTL 过期都从 0 字节全量重读重解析 170 MiB。
2. 历史完结月（`token-usage-2026-11.jsonl`，**186.4 MiB**）仅内存缓存，Daemon 重启后冷启动仍全量重扫数百 MiB。
3. `~/.qwen/usage_record.jsonl` 已达 **58.1 MiB**（7,724 条），每次追加都全量重读（约 488ms），且缺乏跨进程追加锁（现场已出现 1 条并发写拼接坏行）。
4. `~/.qwen/cache/usage-summary/usage-summary.v2.json` 膨胀至 **54.7 MiB** 且抽样 6.8% 为已删除会话的僵尸条目：根因是目录发现阶段任一项目缺失 `chats/`（`ENOENT`/`ENOTDIR`）都会全局置位 `hadDiscoveryDirErrors`，导致整份缓存的僵尸清理被跳过。

## 目标与非目标

### 目标

- 为活跃当月 `token-usage-YYYY-MM.jsonl` 增加按 `(dev, ino, parsedBytes)` 的增量续读缓存，保证 tokens、requests、按日分桶与 `sinceLocalDate` 窗口证据 100% 精确一致。
- 为历史完结月（`month < currentMonth`）持久化轻量磁盘汇总缓存，显著加速 Daemon 重启后的冷启动查询。
- 为 `usage_record.jsonl` 增加增量偏移读取与锁文件串行追加，并将 `usage-summary.v2.json` 僵尸清理改为按目录维度精准隔离失败目录。
- 与开放 PR `#21159`（单轮 sidecar probe memoize）保持正交，`usageHistoryService.ts` 仅做极小接入（净增 +9 行）。

### 非目标

- 不将用量账本从 JSONL 迁移至 SQLite，保持与现有 CLI/SDK 读写契约 100% 兼容。
- 不变更 `/usage/dashboard` HTTP 响应结构。

## 方案设计

### 1. 活跃月增量账本与完结月磁盘摘要（`token-usage-ledger-cache.ts`、`tokenUsageService.ts`）

- 按 `(filePath, timeZone, dev, ino)` 跟踪活跃月 `parsedBytes` 与双点锚点（头 128B + 尾 256B `pread` 校验）；文件仅追加时只解析新增尾部至最后一个完整 `\n`，截断、换 inode 或锚点失配时自动回退全量扫描。
- 通过 `mergeFilteredLedgerIds` / `mergeFilteredLedgerExecutionRows` 严守 `sinceLocalDate` 窗口证据隔离与 10,000 条执行证据预算边界，绝不泄漏窗口外 ID。
- 将完结月聚合摘要持久化至 `<runtimeBaseDir>/cache/token-usage-months/token-usage-YYYY-MM.v1.json`，校验 `(filePath, timeZone, dev, ino, size, mtimeMs)`，使用 `openNoFollow`、`0o700`/`0o600` 权限与原子临时文件 `rename`，超 10,000 条证据预算时跳过逐条 `executionRecords` 序列化，并遵循 `QWEN_DISABLE_USAGE_SUMMARY_CACHE`。

### 2. `usage_record.jsonl` 增量缓存、加锁追加与按目录僵尸清理（`usage-record-incremental-cache.ts`、`usage-summary-cache.ts`、`usageHistoryService.ts`）

- 从 `parsedBytes` 增量解析 `usage_record.jsonl`（头尾锚点校验、跳过坏行不影响后续行、仅冻结新增记录）。
- 通过 `appendUsageRecordsLockedSync`（`${target}.lock`，250ms 有界重试 + >5s 陈旧锁回收，异常时安全降级）串行化同步追加，防止多进程大行撕裂粘连。陈旧锁回收采用原子所有权转移（先 rename 到私有 `.reclaim.<uuid>` 路径，复核身份后仅 unlink 该私有路径），保证两方竞态下不会误删竞态回收者新取的锁；若 rename 移走的是新锁，会在有界重试内反复复核锁路径并尝试硬链接还原，残余的三方竞态（第三个追加者持续占用锁路径）或不支持硬链接的文件系统可能耗尽该重试窗口，此时被隔离的新锁将作为惰性孤儿文件原样保留（0 字节、无任何自动回收路径，仅由这条罕见的耗尽路径产生）并打 debug 日志，而不是删除仍被持有者视为有效的唯一锁副本。批量追加期间约每 1s 刷新一次锁 mtime，避免长批次在中途被当作陈旧锁回收；有界等待取锁失败时先打 debug 日志再降级为无锁追加。
- 用 `failedDiscoveryDirs` 集合替代全局 `hadDiscoveryDirErrors`（忽略 `ENOENT`/`ENOTDIR`），使 `pruneZombieSummaryCacheEntries` 仅保护磁盘仍存在且确实扫描失败的目录，其余失效条目全部清理。

## 设计决策、约束与风险

- **零格式破坏**：落盘 JSONL 文件与既有工具逐字节兼容，畸形行容错在冷读与增量读下行为一致。
- **非普通文件兜底**：FIFO 等非普通文件跳过增量缓存，直接走 `accumulateMonthByDay`。
- **仅追加约定**：增量校验基于 `(dev, ino, size, mtime/ctime)` 与固定头/尾锚点，不会重读已提交的中段字节。对锚点之外中段字节做等长就地改写**无论是否伴随追加**都超出约定：从已提交偏移增量续读会漏掉被改写的中段字节，直到 inode/锚点/size/mtime 变化或进程重启触发全量重扫。完结月磁盘摘要不受影响，因为它们按 `mtime` 失效；仓库内所有写入方都只做追加。
- **符号链接 `chats/` 目录**：按目录清理通过 `stat` 解析扫描失败的 `chats/` 目录，目标存在的符号链接（即使目标不可读）会保留其缓存条目，悬空符号链接（`ENOENT`/`ENOTDIR`）按缺失处理并清理。
- **冷路径开销（已接受的权衡）**：构建增量状态与锚点使首次（冷）扫描慢于基线全量读——在 40 MiB 活跃月账本上实测：JS 字节范围冷读 `516.72ms` 对基线 `369.89ms`，原生 Rust 冷读 `40.24ms` 对 `28.86ms`。接受该开销是因为稳态命中与追加快得多（未变化刷新 `0.80ms` 且零读取，仅追加刷新只读新增字节），而后者才是面板的主导负载。
- **低冲突边界**：核心增量逻辑收拢于两个新建同级 helper（`token-usage-ledger-cache.ts`、`usage-record-incremental-cache.ts`），`usageHistoryService.ts` 仅净增 +9 行。

## 验证计划与验收标准

- 单元测试（`packages/core`）：24 个用量套件全部通过（第十二轮收口头实测 591/591），含 `token-usage-ledger-cache.test.ts`、`token-usage-ledger-cache.invalidation.test.ts` 与 `usage-record-incremental-cache.test.ts`，覆盖增量精确一致、尾部半行等待、截断/换 inode 回退、超 10,000 条月中窗口、完结月磁盘摘要命中与失效（含严格日历日校验：拒收越月、同月畸形日期、非闰年 2 月 29 日与孤立 `latestDayRecords` 伪造，同时放行合法闰日）、有界重试回收与身份门控 mtime 续期的加锁追加、按目录僵尸清理与符号链接 `chats/` 目录语义。
- 真实体量打包产物 A/B（复制 186.4 MiB `2026-11` + 170.6 MiB `2026-12` + 58.1 MiB `usage_record.jsonl`，总计 250,059,598,082 tokens / 894,243 次请求，**100% 精确一致**）：当月追加 50 行后刷新 `137.9ms → 10.3ms`（**13.4×**），稳态命中 `156.9ms → 5.7ms`（**27.5×**），冷进程重启 `307.1ms → 215.9ms`，`usage_record.jsonl` 追加 1 行后刷新 `487.7ms → 1.3ms`（**375×**）。

## 后续工作

- 若与 `#21159` 同期合入，在 `usageHistoryService.ts` 附近协同处理极小冲突即可。
- **已跟踪（待 `#21159` 合入后）：去重两个同级 byte-range helper。** `appendHeadAnchor`/`appendRollingAnchor` 在 `token-usage-ledger-cache.ts` 与 `usage-record-incremental-cache.ts` 中逐字节相同，chunk/`0x0a` carry 循环结构也一致，而精确区间读取器已经分叉（`readExactRange` 短读时返回截断 Buffer；`readExactHandleRange` 返回 `undefined`）。今后任何对偏移/锚点算术的修复都得改两处。应收敛为一个与记录类型无关的共享 byte-range 工具（用逐行回调参数化 parse/freeze/dropped 差异）。此项刻意延后，以避免与开放 PR `#21159` 冲突——后者正改动同一同级 helper 区域；评审接受以跟踪项替代在本 PR 内重构。
- 活跃月 `bytesRead === stats.size` 缓存守卫（扫描中途截断竞态）与并发更新历史缓存守卫（重叠读取竞态）暂缓配确定性夹具：两者不注入调度器钩子都无法复现，且不为测试单独增加生产接缝。
- 未改动账本路径的变异覆盖仍有四个存活项——磁盘摘要读取的文件权限校验（`L-S2-file-mode-off`）与硬链接计数校验（`L-S2-hardlink-off`）、活跃月时区续读守卫（`I-tz-resume-guard-off`）、冷读磁盘摘要时 ENOENT 的 debug 日志静默分支（`L-new-disk-read-enoent-silence-off`）；作为覆盖缺口如实披露并延后到跟进处理，不在本 PR 内补钉。
