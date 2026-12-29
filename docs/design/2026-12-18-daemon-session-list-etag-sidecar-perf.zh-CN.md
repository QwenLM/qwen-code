# Daemon 会话列表 Fast-ETag 与 Sidecar 位图性能优化

[English](2026-12-18-daemon-session-list-etag-sidecar-perf.md) | [简体中文](2026-12-18-daemon-session-list-etag-sidecar-perf.zh-CN.md)

状态：已实现并完成本地验证（已合入最新 `origin/main` `00b38be88083`，集成 A/B `05ab03514824`）。

## 问题背景

对连续运行 4.9 小时的本机 `v0.30.6` Daemon（24 个工作区）的线上剖析显示，`GET /workspaces/:ws/sessions` 占全站非 SSE HTTP 总耗时的 55% 以上（1,846 次累计 800s；仅 `qwen-code` 工作区 1,103 次 `200 OK` 即达 P50 666ms、P95 1,154ms、Max 3,162ms），`POST /sessions/catalog` 亦累计 851 次 139s。

在 `origin/main` 上核实了三重叠加根因：

1. `session-list-etag.ts` 只要返回页中存在任意 `sourceType === 'scheduled_task'` 会话，就直接放弃写入 `fastEtagEntries`。活跃工作区首页常态包含定时任务（Top 50 含 4 条、Top 200 含 14 条），导致带 `If-None-Match` 的轮询与 `POST /sessions/catalog` 100% 穿透 fast-304，每次都重跑全量排序、sidecar 读取与响应体 SHA-256。
2. 即便页面不含 `scheduled_task` 命中了 `fastEtagEntries`，`worktreeTargetsStillMatch` 仍对页内每个 worktree 独立执行完整祖先目录链 `lstat`。可复现的量是差值而非绝对总数（绝对总数取决于计数口径与页大小）：20 个 worktree 目标时 head 与 base 计数相同（单个 32-worker 波次，无差值）；64 个目标且页返回全部 64 行时，head 比 base 恰少 8 次共享祖先 `lstat`（每个共享祖先在每个额外并发波次各一次），因为请求级去重只在超出 32-worker 批的波次间显现。两套独立 harness 测得相同的 8 次差值但绝对总数不同（页 64 计数口径 200 vs 208；页 100 口径 136 vs 144）。
3. `session-list.ts` 在 `WATCHED_PERSISTED_SIDECAR_TTL_MS`（15s）到期时直接删除 `persistedSidecarMasks` 且永不重建，导致后续请求永久退化为对不存在的 `.goal.json` / `.artifacts.json` / `.worktree.json` 执行全量 `ENOENT` 探测，直至下一次整目录重扫。

## 目标与非目标

### 目标

- 解除 `scheduled_task` 对 `fastEtagEntries` 的一票否决，使含定时任务的页面正常命中 fast-304，同时在 cron 任务文件变更时立即失效。
- 在单次请求校验与录制内去重共享祖先目录 `lstat`，同时完整保留逐请求的 symlink 替换防护。
- 在 15s watchdog 全量 sidecar 探测完成后，于 watcher 健康且探测期无并发脏事件时安全重建 `persistedSidecarMasks`。

### 非目标

- 不越界改动 `packages/core/src/services/sessionService.ts` 的归档冷扫路径（`archive-meta.jsonl` 流式读取），留作独立 core 后续切片。
- 不引入跨请求的 worktree `lstat` 缓存，避免掩盖请求间的 symlink 替换。

## 方案设计

### 1. 用 Cron 文件印记围栏替代 `scheduled_task` 一票否决

- 在 `session-list-etag.ts` 中对 `getCronFilePath(workspaceCwd)` 采集 no-follow `lstat` 印记（常规文件记录 `(dev, ino, nlink, size, mtimeNs, ctimeNs)`，不存在时记录缺失标记与父目录身份）。
- 遇到符号链接或不可读错误一律 fail-closed（返回 `undefined`），跳过 fast-ETag 录制；若 `markPendingTaskSessions` 期间 `readCronTasks` 发生读取失败，同步调用 `onCatalogVersionsObserved(undefined)` 阻止将缺失 `scheduledTaskPending` 的残缺页写入快路径缓存。
- 在 `captureSessionListEtagBefore` 与 `recordSessionListResponseEtag` 之间执行 before/after TOCTOU 围栏及 `COARSE_FS_CLOCK_TICK_MS`（50ms）时钟沉降校验；在 `checkFastSessionListNotModified` 中校验 `cronTasksStamp`，同步覆盖 `GET /workspaces/:ws/sessions` 与 `POST /sessions/catalog`。

### 2. 单次请求作用域的 Worktree 祖先 `lstat` 去重

- 在 `worktreeTargetsStillMatch` 与 ETag 录制阶段引入严格限于单次调用的 `DirectoryAncestorStampCache`，使共享 `.qwen/worktrees` 的同批 worktree 每轮仅对每个唯一祖先目录 `lstat` 一次。
- 将单调用方 `AbortSignal` 隔离在外层 `runWorktreeStatSingleFlight` 边界，避免单个取消的请求污染兄弟校验。

### 3. 15s Watchdog 探测后安全重建 `persistedSidecarMasks`

- 为 PR、worktree、artifacts、goal、prompt-ledger 五类 sidecar 读取器补充 `onObservedFile` 回调：文件存在或非 abort 读失败均置位（fail-safe，绝不将读失败误判为缺失）。
- 通过 `sidecarMaskEligibleSessions`（`WeakSet`）与模块级单调递增计数器 `sidecarMaskDirtyEpoch` 控制重建边界。全量探测（`activeMask === undefined`）完成后，仅对原始带 scanner `sidecarMask` 的行，在 `isWatcherHealthy()` 成立、当前 load 未被替换且探测期间 `sidecarMaskDirtyEpoch` 未推进时写回重建位图；JS 回退路径产生的行保留既有重验契约。

## 设计决策、约束与风险

- **禁止跨请求缓存 symlink 检查**：`DirectoryAncestorStampCache` 严格绑定单次校验或录制周期，保持逐请求 symlink 替换检测语义不变。
- **粗粒度时钟沉降窗口**：`scheduled_tasks.json` 写入后 50ms 内跳过 fast-ETag 录制，期间请求仍正常返回 200/304。
- **文件行数约束**：`session-list.ts` 当前约 4,950 行（位于棘轮绿色区间且零 Advisory），后续切片若继续修改需先抽离同级 helper。

## 验证计划与验收标准

- 单元测试（`packages/cli`）：聚焦 `session-list` 集共 29 个测试文件 / 374 用例（含 `session-list.test.ts` 与新增 `session-list-etag.s1-perf.test.ts` + `session-list-etag.s1-perf.sidecar-mask.test.ts`，12 用例）覆盖 `scheduled_task` fast-304 命中、cron 变更/读失败失效、worktree 祖先 `lstat` 去重及 symlink 替换失效、15s 后 mask 重建与竞态围栏及 JS 回退资格隔离。六个承重守卫全部由已提交的单点变异见证钉死（变异后套件必红）：50ms 沉降围栏、no-follow `lstat`、`onReadFailed` 围栏、WORKTREE fail-safe 位、请求级祖先缓存的**两个**调用点（fast-304 校验路径在 `size=100` 返回 64 行的确认 fast 304 上测量；record 路径在 `clearSessionListEtagCache()` 后的慢路径 304 上以 64 个 worktree 目标测量，其 record 步骤运行祖先缓存），以及 cron 印记相等围栏——后者用直接 record 边界裁决夹具模拟粗粒度时钟情形（印记读于已沉降 inode 替换之前、沉降参照置于其后）。GOAL/ARTIFACTS 的 `onObservedFile` 存在位观察另由直接 enrichment 调用见证钉死：重建 mask 的 GOAL/ARTIFACTS 位不被列表探测消费（仅 WORKTREE 位门控 warm-hit worktree 重校验），故在观察点处断言。
- Build、typecheck、ESLint、Prettier 与 `scripts/ts-file-size-ratchet.mjs` 全部通过。
- 打包 Daemon 真机 A/B headline `12.7ms` → `3.6ms`（3.5×）测自六片合流 bundle `05ab03514824` vs 基线 `812d5fc9092e`（首页含 4 条 `scheduled_task`）；该 bundle 不是本仓库中的对象，故此数字不得归因于本切片单独效果。本切片自身编译路由实测（4 任务 + 40 worktree 页）：304 中位延迟 `20.265ms` → `8.626ms`（2.35×），机制证据为快路径 lookup 0 次对 5 次。

## 后续工作

- 在独立 core 切片中优化 `packages/core/src/services/sessionService.ts` 的 `archiveState=archived&sortBy=archivedAt` 冷扫（`archive-meta.jsonl` 流式读取及冷 `enrichPromptTimes` 读取）。
