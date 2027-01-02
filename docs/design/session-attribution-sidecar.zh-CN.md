# 会话提交归因 Sidecar 持久化设计

[English](session-attribution-sidecar.md) | [简体中文](session-attribution-sidecar.zh-CN.md)

状态：已实现

## 问题陈述

此前 `ChatRecordingService.recordAttributionSnapshot()` 会在每个非重试回合将完整的 `system:attribution_snapshot` 记录追加到 `<sessionId>.jsonl`（只要序列化结果与上一次不同）。由于 `CommitAttributionService` 在每次用户提问时都会递增 `promptCount` 并在 `fileStates` 中累积已修改文件，长会话会在 append-only 转录中不断重复序列化整张 `fileStates` 表，形成 `O(turns * files)` 的二次方膨胀。

在线上实测（`qwen serve` `0.29.9`）中，单个会话转录（`abfb5860-aa5d-463d-b1a8-f20ff111e62f.jsonl`）膨胀到 **1,217,347,954 字节（1.13 GiB）**，超过 `SESSION_TRANSCRIPT_MAX_INDEX_BYTES`（1 GiB）硬上限，导致每次打开都返回 `HTTP 413 transcript_too_large`。在该 1.13 GiB 文件中，**2,966 条 `system:attribution_snapshot` 就占了 994.02 MiB（85.6%）**，而全部真实对话、工具结果与遥测数据合计仅约 167 MiB。每条超过 64 KiB 的快照还会把元数据锚点推出 `METADATA_REANCHOR_BYTES` 尾部窗口，级联引发数千条重复的 `custom_title` 与 `session_source` 重锚记录。

虽然 PR #20110 将 `CommitAttributionService` 改为按会话隔离，解决了共享 ACP 进程内的跨会话污染，但每轮全量追加进 `.jsonl` 的持久化方式仍然会导致单个长会话以及所有既有大会话在恢复后继续二次方膨胀。

## 现状

- 恢复会话时，`SessionTranscriptReader.readRestoreProjection()` 与 `LlmClient.restoreAttributionFromSession()` 都只读取**最后一条**归因快照，`.jsonl` 中此前的所有历史快照完全是冗余死数据。
- 其他可变且仅需最新值的会话元数据（`.title.json`、`.branch.json`、`.artifacts.json`、`.goal.json`、`.prompt-time.json`、`.recency.json`）均已采用与 `<sessionId>.jsonl` 同目录的 sidecar 文件。
- `PersistedSessionListCache` 会忽略 `.jsonl`、`.title.json` 与目录相关 sidecar 之外的文件名，因此写入 `.attribution.json` 不会触发工作区会话列表缓存失效。

## 目标

1. 将本地 JSONL 会话的归因持久化改为常数级体积（`O(files)`），通过原子覆盖写 sidecar `<chatsDir>/<sessionId>.attribution.json` 仅保留最新快照。
2. 停止向本地 `<sessionId>.jsonl` 追加 `system:attribution_snapshot` 记录（包括 `restoreToolBranch` 与 `forkSession` 路径）。
3. 对最新归因快照仍位于 `<sessionId>.jsonl` 中的既有会话保持完全向后兼容。
4. 将 `<sessionId>.attribution.json` 完整接入全部会话生命周期操作：恢复（daemon 选择性恢复与 CLI 全量 `/resume`）、归档/取消归档、归档冲突消解、删除、fork/branch、`/cd` 项目目录迁移，以及 writer lease / archive generation 写围栏。
5. 保持 Managed 会话（`ManagedSessionRecordSink`）行为不变，继续由其权威日志统一承载元数据。

## 非目标 / 范围边界

- 不修改 `CommitAttributionService` 的内存隔离（由 PR #20110 独立解决）。
- 不在读取/恢复时原地改写磁盘上既有的 `.jsonl` 文件；既有会话在下一次对话回合起立即停止因 `attribution_snapshot` 继续增长，fork 既有会话时会从新副本中剔除历史 `attribution_snapshot` 行。
- 不修改 Rust `qwen-session-scan` 辅助程序；历史 `.jsonl` 中的 `attribution_snapshot` 索引继续保留以支撑向后兼容回退。

## 设计方案

### 1. Sidecar 格式与独立模块（`packages/core/src/services/session-attribution-sidecar.ts`）

在转录文件同目录以紧凑单行 JSON（权限 `0o600`）保存 `<chatsDir>/<sessionId>.attribution.json`：

```json
{
  "version": 1,
  "updatedAt": "2026-12-12T00:00:00.000Z",
  "snapshot": {
    "type": "attribution-snapshot",
    "version": 1,
    "surface": "cli",
    "fileStates": {},
    "promptCount": 1,
    "promptCountAtLastCommit": 0
  }
}
```

- **写路径（`writeSessionAttributionSidecarAsync`）**：
  - 按规范化文件路径经共享的 `serializeFileOperation`（`omni/json-cache-file.ts`，同目录 prompt-time sidecar 已在用）串行排队，防止较早快照的原子 rename 覆盖较新快照。
  - 在创建目录前以及 `atomicWriteFile(..., { mode: 0o600, noFollow: true, assertCanCommit })` 最终 rename 前调用 `assertCanCommit()`。
  - 使用 `noFollow: true`，若目标位置存在预置软链则原子替换软链本身而非穿透写入目标文件。
  - 对序列化后的载荷施加同一个 `MAX_ATTRIBUTION_SIDECAR_BYTES` 上限：超限快照跳过写入并告警，避免用读取端会拒绝的内容覆盖掉仍可读取的 sidecar。
- **读路径（`readSessionAttributionSidecarAsync`）**：唯一的读取入口，全部生产调用方都走它。
  - 通过 `openNoFollow({ nonBlocking: true })` 打开，基于已打开的描述符校验 `stat.isFile()`（拒绝软链、目录与 FIFO），同时在 `stat.size` 与分块读取阶段双层执行 `MAX_ATTRIBUTION_SIDECAR_BYTES = 16 MiB` 上限，校验 `version === 1` 且 `snapshot.type === 'attribution-snapshot'`，并在 `finally` 中 best-effort 关闭描述符。
  - 文件缺失、损坏或不可读时返回 `undefined` 以平滑回退。不再提供 `signal` / `maxBytes` 选项，也不再导出同步读取函数：没有任何生产调用方传过这两个选项或调用同步读取，因此读取上限直接在真实的 16 MiB 边界上验证，而不是靠调低的测试上限。EXDEV 搬运回退仍保留自己基于 fd 的同步有界读取。
- **带围栏写入（`writeFencedSessionAttributionSidecar`）**：接受 `snapshot: AttributionSnapshot | undefined`；传 `undefined` 表示在同一道围栏下移除 sidecar，rewind 正是以此使其失效。
  - 有 writer lease 时，写前调用 `lease.assertOwnedAndUnchanged()`，并在 `assertCanCommit` 中复验 `!lease.isReleased`。
  - 无 lease 的旧模式通过 `acquireSessionArchiveWriteLock` 与 `assertSessionArchiveGeneration` 加锁校验，并在 `assertCanCommit` 中复验 `lock.assertHeld()`。
  - 移除分支与写入分支走同一条按路径的 `serializeFileOperation` 队列，并在 unlink 前紧接调用 `assertCanCommit()`。若在队列之外移除，已为该路径排队的写入会把快照 rename 回来，覆盖掉这次 rewind。
- **生命周期辅助函数**：`removeSessionAttributionSidecar`、`moveSessionAttributionSidecar`（原子 rename + 跨设备 EXDEV 走基于 fd 的 no-follow 读与原子写回退）、`extractLastLegacyAttributionSnapshot`、`resolveRestoredAttributionSnapshot` 与 `copyForkAttributionSidecar`。

### 2. 记录路径（`ChatRecordingService`）

- `recordAttributionSnapshot(snapshot)` 始终先清除 `cachedGitBranch`，保留回合边界刷新 git 分支缓存的既有行为。
- Managed 会话（`this.managedSink`）保持原有通过 `appendRecord` 写入 `attribution_snapshot` 的路径不变。
- 本地 JSONL 会话先按 `JSON.stringify(snapshot)` 去重，再将 `writeFencedSessionAttributionSidecar` 串联进 `this.operationTail`，确保 `flush()` 与 `close()` 在释放 lease 或 `/cd` 迁移前排空待写 sidecar，同时由 lease / archive 围栏阻止陈旧记录器在归档/删除后重建活跃 sidecar。
- 去重键只在写入入队成功之后才设置——managed 分支则是在 `appendRecord` 返回之后——因此两条路径上的同步装配失败都不会挡住下一次相同快照的重试。
- Sidecar 写失败仅记录日志并回滚 `lastAttributionSnapshotJson`（仅当仍等于本次失败快照时），便于下一回合重试，且绝不触发 `enterWriteFailure` 降级主转录写入。
- `restoreToolBranch` 不再重放 `attribution_snapshot`。它的入口守卫会拒绝持有 `managedSink` 的记录器，因此原先「仅 managed 才重放」的分支不可达，已删除；managed 归因由 managed 日志承载，本地归因由 sidecar 承载。
- **Rewind 失效**：`rewindRecording` 与 `restoreToolBranch` 都会入队一次带围栏的移除，使得下一回合之前的 resume 不可能恢复到 rewind 前的快照。旧格式会话随后回退到最后一条保留的转录记录（与引入 sidecar 之前一致）；由本版本写入的会话则在下一次回合写入新 sidecar 之前不恢复任何归因。

### 3. 恢复优先级（`SessionTranscriptReader`、`SessionService`、`LlmClient`）

- **优先级规则**：合法的 `<sessionId>.attribution.json` 优先于旧 `.jsonl` 中的 `attribution_snapshot`；当 sidecar 缺失或损坏时，回退读取 `.jsonl` 中最后一条合法的 `attribution_snapshot`。
- **`SessionTranscriptReader.readRestoreProjection`**：在选择性读记录前异步读取 `.attribution.json`；命中有效 sidecar 时直接填充 `runtime.attributionSnapshot` 并跳过读取旧 `.jsonl` 中的 `attributionUuid`。
- **`SessionService.loadSessionFromState`**：从 `path.dirname(filePath)`（自动覆盖 active 与 archived 状态）读取 `.attribution.json`，并写入 `ResumedSessionData.attributionSnapshot`。
- **`LlmClient.restoreAttributionFromSession`**：通过 `resolveRestoredAttributionSnapshot(conversation.messages, resumedSessionData.attributionSnapshot)` 统一恢复。

### 4. 生命周期接入（`SessionService`、`Config`）

- **归档 / 取消归档 / 迁移（`moveSessionSidecars`）**：随转录同步搬运 `<sessionId>.attribution.json`。
- **归档冲突消解（`reconcileSidecarsOnConflict`）**：删除被丢弃分支的 `.attribution.json`，以保留分支为准。
- **删除（`cleanupRemovedSessionFiles`）**：清理 active 与 archived 两侧的 `<sessionId>.attribution.json`。
- **分叉（`forkSession`）**：复制记录时过滤 `attribution_snapshot`，使 fork 既有膨胀会话立刻剥离历史快照。提交后调用 `copyForkAttributionSidecar`：HEAD fork 复制源 sidecar（或旧 `.jsonl` 回退）；历史检查点 `atRecordId` fork 仅复制不晚于 `atRecordId` 的旧快照（不泄漏检查点之后的 HEAD sidecar 修改）。
- **`/cd` 目录迁移（`Config.getCurrentSessionArtifactMoves`）**：在 `chatRecordingService.flush()` 之后将 `${this.sessionId}.attribution.json` 一并迁往新项目目录。

## 设计决策与权衡

- **原地覆盖写 sidecar vs. JSONL 增量编码**：恢复始终只需要最新一份状态。独立 sidecar 与既有 `.title.json`、`.branch.json`、`.artifacts.json`、`.goal.json` 保持架构一致，彻底消除 `O(turns)` 转录增长，避免把尾部元数据锚点推出 64 KiB 窗口，且无需改动 Rust 扫描器格式。
- **Best-effort 写容错**：提交归因属于辅助元数据，sidecar 写入失败不得打断 `flush()` 或降级主对话持久化。
- **历史检查点 fork 隔离**：当指定 `atRecordId` 时，若复制当前 HEAD sidecar 会把检查点之后的文件编辑错归入历史分支，因此历史 fork 不继承 HEAD sidecar。旧格式源仍能提供检查点时期的记录；由本版本写入的源不保留逐回合历史，因此这类 fork 在自己首次回合之前不继承归因。曾考虑用「不晚于检查点」的判据携带 HEAD sidecar，但已否决：转录中的 user 记录数不是 `promptCount` 的可靠代理——mod、cron 与 retry 重入同样写 user 记录却不递增该计数，判据可能高估检查点位置并泄漏检查点之后的状态。
- **Rewind 选择移除而非重写**：只存最新值之后，检查点时期的精确归因已不可恢复，因此直接丢弃 sidecar，而不是用仍含被回退编辑的内存实时状态重写。空归因优于虚高的提问计数与陈旧条目。
- **读写对称的字节上限**：读取端会拒绝的写入不得摧毁上一份仍可读的 sidecar，因此载荷上限与读取上限一致。

## 约束与风险

- **文件行数棘轮**：`chatRecordingService.ts`、`sessionService.ts`、`session-transcript-reader.ts`、`client.ts`、`config.ts` 均受 `scripts/ts-file-size-ratchet.json` 约束。将 sidecar 读写与辅助逻辑收敛在 `session-attribution-sidecar.ts` 可保证所有改动文件均不突破棘轮上限。
- **跨版本降级回切**：若会话在新版本写入 `.attribution.json` 后降级到旧版本（向 `.jsonl` 追加较新快照）再升级回新版本，sidecar 会优先被读取直到下一次回合覆写。鉴于归因属辅助元数据且正常升级不会再向 `.jsonl` 追加快照，此权衡可接受。
- **与 PR #20110 的冲突面**：初版刻意避开 PR #20110 在 `client.ts`、`config.ts`、`commitAttribution.ts` 中对 `CommitAttributionService` 实例化改造的改动行，保持双向无冲突合并。
- **#20110 落地后的融合**：本 PR 开放期间 #20110 已合入 main，因此本分支合入该提交，并在唯一的 `client.ts` 冲突处保留双方语义：恢复仍经 `resolveRestoredAttributionSnapshot` 按「sidecar 优先于旧记录」解析，解析出的快照交给 `config.getCommitAttributionService()` 的按会话服务，而非进程级单例。sidecar 负责提供值，#20110 负责决定归属哪个会话。

## 评审跟进轮

行内评审线程与第 5 轮沙箱验证共提出十一项。本轮全部闭合；其中描述守卫或测试窗口的那些，现在都有一条能被定向变异杀死的夹具。

| 项                         | 改动                                                        | 现在会失败的变异                                                                                      |
| -------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| R2-2 移除绕过写入队列      | 移除走同一条按路径队列，并在 unlink 前紧接围栏校验          | 改回立即 unlink 会让「orders a fenced removal after a write already queued for the same sidecar」失败 |
| R1-5 重复的串行化实现      | 删除自有 `mutationQueue`，改用共享 `serializeFileOperation` | 无——行为保持不变，写入串行化用例仍绿                                                                  |
| R1-6 仅测试使用的读取面    | 删除同步导出、`signal` 与 `maxBytes`                        | 无——死面已删除；上限改为在真实 16 MiB 边界上钉住                                                      |
| R1-2 不可达的 managed 重放 | 从 `restoreToolBranch` 删除死的 `managedSink` 展开          | 无——入口守卫已证明不可达                                                                              |
| R2-1 / M3 FIFO 臂无判别力  | 新增「写者写入后关闭」的 FIFO 臂                            | 从异步读取移除 `fstat.isFile()` 会让该臂失败                                                          |
| R1-3 分块循环从未被执行    | 新增超过 64 KiB 的多分块往返                                | 首块后即 break 会让它失败                                                                             |
| N8 内层 lease 复验无见证   | 新增「lease 在写前断言内部被释放」用例                      | 去掉 `isReleased` 复验会让它失败                                                                      |
| R2-4 去重键重置无见证      | `restoreToolBranch` 用例改为经记录器记录                    | 删除该重置会让 restore 后重新写入同一快照的断言失败                                                   |
| R2-3 managed 载荷未断言    | 增加载荷深比较                                              | 把 `systemPayload` 置空会让它失败                                                                     |
| R1-4a 围栏臂预先满足       | 增加归档前写入作为「持久化仍活着」的对照                    | 只选中该用例时，「从不入队 sidecar」的变异会让该对照失败                                              |
| R1-7 归档侧移除臂预先满足  | 新增「仍处归档态时删除」用例                                | 把清理循环限制为 `active` 会让它失败                                                                  |

本轮实测：两个 sidecar 套件 31/31（22 + 9）；9 行变异矩阵（1 条阳性对照 + 8 条变异）经 Vitest pre-transform 内存替换施加——每行均 KILLED，且失败点就是上表点名的断言，检出全程未被改写。

### 专家评审跟进（P2 / P3）

批准性专家评审留下的两条非阻塞意见也在本轮闭合：

| 项                                                                                             | 改动                                                                 | 现在会失败的变异                                                                                 |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| P2 —— managed 分支在 `appendRecord` 之前就设去重键，同步 append 失败会把后续所有相同快照去重掉 | 键的赋值移到 `appendRecord` 之后，与 sidecar 分支一致                | 改回旧顺序会让「retries an identical managed snapshot after a synchronous append failure」失败   |
| P3 —— 陈旧失败回滚守卫只被「无条件清空也能过」的方向覆盖                                       | 新增夹具：写入 A 在较新快照 B 已持有键之后才拒绝，随后再记录同一份 B | 去掉 `=== dedupJson` 判断会让「keeps a newer dedup key when an older sidecar write rejects」失败 |

加上这两行，矩阵共 11 行且全部 KILLED；sidecar 套件 32/32（22 + 10），`chatRecordingService.test.ts` 210/210。

## 验证计划

1. `packages/core/src/services/session-attribution-sidecar.test.ts`（22 条）：覆盖 sidecar 读写往返、软链/目录/FIFO 加固、读取侧恰好 16 MiB 边界与写入侧超限的字节上限、超过 64 KiB 的多分块往返、best-effort close、写入串行化、排在同路径已入队写入之后的移除、`assertCanCommit` 围栏、EXDEV 搬运回退、`SessionTranscriptReader` 恢复优先级与回退、`SessionService` 归档/取消归档/冲突/删除（含仍处归档态时删除）、HEAD 与检查点 fork（旧格式源与仅 sidecar 源），以及畸形尾部旧记录跳过。FIFO 保留两臂：写者仍在但无载荷（下一次非阻塞读抛 `EAGAIN`），以及有判别力的一臂——写者写入合法载荷后关闭、读端仍被持有，缓冲字节因此读到 EOF，此时只有 `fstat.isFile()` 能拒绝该文件。
2. `packages/core/src/services/session-attribution-sidecar.recording.test.ts`（10 条）：在真实临时文件系统上驱动真实 `ChatRecordingService`——20 回合零 JSONL 膨胀验证、Managed sink 保持不变（含快照载荷本身）、同步 append 失败后重试同一份 managed 快照、新格式与已升级旧会话的 rewind 失效、转录被外部改动后 leased 写入被拒、lease 在写前断言内部被释放时 leased 写入被拒、以归档前写入作为「持久化仍活着」对照的 archive/lease 围栏，以及 `restoreToolBranch` 不留下归因行或陈旧 sidecar、且随后仍接受同一份快照重新写入。
3. 更新 `packages/core/src/services/chatRecordingService.test.ts` 与 `packages/core/src/config/config.test.ts`。
4. 回归套件：`sessionService.test.ts`、`session-transcript-reader.test.ts`、`client.test.ts`、`managed-session-record-sink.test.ts`、`persisted-session-list-cache.test.ts`。
5. 全量门禁：`npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs`、`node .github/scripts/check-test-file-size.mjs`、ESLint 与 Prettier 检查。

## 验收标准

- 本地 JSONL 会话连续记录 N 次不同归因快照后，`<sessionId>.jsonl` 中 `attribution_snapshot` 行数为 0，仅在 `<sessionId>.attribution.json` 保留单份最新快照。
- 仅含旧版 JSONL `attribution_snapshot` 的既有会话，在选择性恢复与全量 `/resume` 两条路径下恢复结果与改动前完全一致。
- 归档、取消归档、冲突消解、删除、fork（HEAD 与检查点）及 `/cd` 迁移后，`.attribution.json` 状态一致，无残留或泄漏。
- rewind（回合回退或工具分支恢复）之后不残留保存 rewind 前状态的 sidecar；下一回合写入新的一份。
- Managed 会话继续经由 `ManagedSessionRecordSink` 记录 `attribution_snapshot`，不生成本地 `.attribution.json`。
- 构建、类型检查、行数棘轮、测试体积门禁、lint、格式化及单元/集成测试全部通过。
