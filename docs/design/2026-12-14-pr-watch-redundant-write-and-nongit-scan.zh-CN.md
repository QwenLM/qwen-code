# PR Watch 冗余写盘消除与非 Git 工作区扫描降噪

[English](2026-12-14-pr-watch-redundant-write-and-nongit-scan.md) | [简体中文](2026-12-14-pr-watch-redundant-write-and-nongit-scan.zh-CN.md)

## 状态与范围

- 状态：已实现
- 日期：2026-12-14
- 范围：
  - `packages/cli/src/serve/server/session-pr-refresh.ts`
  - `packages/cli/src/serve/server/pr-watch-drain.ts`
  - `packages/cli/src/serve/routes/session-pr-watches.ts`
  - `packages/cli/src/serve/routes/session-pr-bindings.ts`
  - `packages/cli/src/serve/routes/autofix-pr-watches.ts`（确认非 Git 时增加 `reason: 'not-a-repository'`）

## 背景与问题

对运行 12.78 小时的 `qwen serve` v0.30.0 Daemon 实测发现，PR Watch 后台子系统存在三个高频无谓磁盘 I/O 与日志噪音热点：

1. **终态 PR Watch 文件在每轮 listing 刷新被反复重写**（`packages/cli/src/serve/server/session-pr-refresh.ts`）：
   - `recordListedPrStates()` 对 `gh pr list --state all` 返回的每个已绑定 PR 无条件调用 `writePrWatchState()`（创建临时文件 + `write` + `fsync` + `rename`），即使磁盘文件早已记录相同的终态（`merged` 或 `closed`）且未产生任何新 transition。
   - 由于历史会话绑定的 `merged`/`closed` PR 会不断累积，实测目录内 43 个状态文件中有 38 个已终态，其中 37 个仍在每轮刷新被全量重写，只把 `observedAt` 刷成最新毫秒，而 `detailObservedAt` 已数天未变。
2. **空 `pending` 下的 drain 周期仍每轮原子重写全部绑定文件**（`packages/cli/src/serve/server/pr-watch-drain.ts`）：
   - `drainOnePr()` 只要检测到 `hasBinder` 为 true，就将 `current.lastBoundAt` 改为当前毫秒并在锁内无条件调用 `writePrWatchState()`——即便 `pending` 为空且 `delivered`/`dropped` 全为 0。
   - `lastBoundAt` 的唯一作用是在 partial scan 期间为 7 天淘汰窗（`PR_WATCH_UNBOUND_AGE_MS`）保活；每 5 分钟对所有绑定文件执行一次 `fsync + rename` 属于纯冗余写盘。
3. **非 Git 工作区每轮扫描刷屏 fail-open stderr 告警**（`packages/cli/src/serve/routes/session-pr-watches.ts`、`packages/cli/src/serve/routes/session-pr-bindings.ts`）：
   - 对非 Git 工作区（如 `~/Work`），`listAutofixPrWatches()` 返回 `{ v: 1, available: false, watches: [] }`。
   - `collectActivePrWatches()` 将所有 `available: false` 一概当作检测故障返回 `undefined`（fail-open），导致 `scanWorkspaceBindings()` 每轮扫描都向 stderr 输出 `[serve] PR bindings scan: watch detection unavailable in workspace ... (fail-open)`（三个非 Git 工作区在 12.78 小时内刷屏 480 条）。
   - 此外，Git 工作区若发生持续性的真实检测故障，每次扫描也都会无去重地重复打印 stderr 告警。

## 目标与非目标

目标：

- 在 `recordListedPrStates()` 中消除已终态（`merged` / `closed`）PR Watch 文件的无谓重写，同时严格保持状态迁移检测、`suppressTransitionFiles` 退休、`listedKeys` 覆盖上报以及 `open` 状态 slow-view guard 语义不变。
- 在 `drainOnePr()` 中当 `pending`/`delivered` 无变更且 `lastBoundAt` 位于远小于 7 天淘汰窗的节流窗口内时跳过写盘。
- 让 `listAutofixPrWatches()` 对确认的非 Git 工作区显式返回 `reason: 'not-a-repository'`，并在 `collectActivePrWatches()` 中消费该字段，而不再维护第四份手写 Git 探测遍历。
- 在 `session-pr-bindings.ts` 中对真实 `watch detection unavailable` 的 stderr 告警按工作区做状态转换去重，恢复时自动重武装且内存有界。

非目标：

- 不修改 `git worktree list` 缓存与 `.qwen/tmp` 校验细节（由已合入的 `#20495` 独立负责）。
- 不修改 `PrWatchState` 磁盘结构、`PR_WATCH_UNBOUND_AGE_MS`（7 天）以及 `pr-watch-observation.ts` 的 slow-view guard 逻辑。
- 不跳过 `open` 状态 PR 的 `recordListedPrStates()` 写入。

## 设计方案

### 1. `session-pr-refresh.ts` 跳过终态 PR 的冗余 listing 写盘

在 `recordListedPrStates()` 中，`keys.add(key)` 仍在写入循环之前执行，确保 `listedKeys` 始终完整包含本次 listing 覆盖到的全部 PR（避免已 `closed` PR 退化回 `pr-watch-observation.ts` 里的额外 `gh pr view`）。

在每 PR 互斥锁内部，完成 `readPrWatchState()` 与 `detectPrTransitions()` 后，当且仅当以下条件**全部成立**时跳过 `writePrWatchState()`：

1. `existing.kind === 'state'`（缺失文件必须创建；损坏文件必须告警并重建）。
2. `existing.state.state === state`（任何状态迁移，如 `open -> closed`、`open -> merged`、`closed -> open` 重新打开，或缺失 `state` 字段，均必须写入）。
3. `state !== 'open'`（仅针对已终态 `merged` 与 `closed`）。
4. `existing.state.observedAt !== undefined`（若历史状态文件缺少 `observedAt`，仍写一次补齐）。
5. `(detection?.transitions.length ?? 0) === 0` 且 `(base.pending?.length ?? 0) <= PR_WATCH_PENDING_CAP`（确保绝不跳过新 transition 或超上限截断）。
6. `base.headSha !== undefined || !prWatch.suppressTransitionFiles?.has(stem)`（对于 watch-dir 切换后明确位于 `suppressTransitionFiles` 中的无 `headSha` 精简文件，允许写一次以退休 `stem`；通配符 `PR_WATCH_SUPPRESS_ALL` 不匹配 `has(stem)`，不会造成反复重写）。

#### Slow-view guard 安全性论证（`pr-watch-observation.ts`）

`pr-watch-observation.ts` 通过 `startedAt < Date.parse(previous.observedAt)` 丢弃滞后的慢 view：

- 对于 `open` PR，不跳过 listing 写盘，完全保持现有 `open -> open` 推进 `observedAt` 的契约与 slow-view guard 语义。
- 对于 `merged` / `closed` PR，首次进入终态时因 `existing.state.state !== state` 仍会落盘并把 `observedAt` 推进至终态时刻 `T_terminal`，任何早于 `T_terminal` 发起的慢 view 均已被拦截。进入 `merged`（或被 `listedKeys` 覆盖的 `closed`）后常规 observation 不再发起新 view，持续把 `observedAt` 推后至 `T_terminal` 之后并无额外保护收益；对于因 `linked` 机制仍需继续 view 的终态 PR，不空刷 `observedAt` 反而避免无谓干扰后续 view。

### 2. `pr-watch-drain.ts` 节流 `lastBoundAt` 并跳过无变更 drain 写盘

新增导出常量：

```ts
export const PR_WATCH_LAST_BOUND_REFRESH_MS = 6 * 60 * 60 * 1000;
```

6 小时仅为 `PR_WATCH_UNBOUND_AGE_MS`（7 天）的 1/28，既留足 6.75 天安全余量防止 partial scan 误删，又能在正常运转期间彻底消除每 5 分钟一次的空写盘。

在 `drainOnePr()` 中：

- 在遍历 `pending` 前不再无条件覆写 `current.lastBoundAt`。
- 独立判定 `lastBoundAt` 是否需要刷新：`hasBinder === true` 且满足以下之一：`lastBoundAt === undefined`、`Date.parse(lastBoundAt)` 非有限数值、或 `Math.abs(nowMs - Date.parse(lastBoundAt)) >= PR_WATCH_LAST_BOUND_REFRESH_MS`（取绝对值既避免微小 NTP 回拨触发写盘，又能在时钟异常曾写入遥远未来时间戳时自动纠正）。
- 精确追踪 `pending` 循环中的真实状态变化：
  - `pendingChanged`：磁盘上存在需归一清理的显式空数组 `pending: []`、存在超时丢弃（`dropped`）、存在已完成条目（`outcome.done`）、或保留条目的 `served` 角色组列表相比 drain 前发生变化。
  - `deliveredChanged`：`current.delivered !== initialDelivered`（`recordKey()` 始终分配新数组，哪怕 `delivered` 已满 64 条上限，也能精准捕获新投递以及 `mark.admitted` 仅重试写盘路径）。
- 若 `!pendingChanged && !deliveredChanged && !refreshLastBound`：
  - 清理 `state.inFlight` 中已在磁盘 `delivered` 里的键后直接返回，零写盘。
- 若确需写盘：
  - 当 `hasBinder` 为 true 时，零额外 I/O 成本顺带将 `current.lastBoundAt` 刷新为当前时间戳。
  - 执行 `writePrWatchState()`，成功后清理 `state.inFlight`。

### 3. 识别确认的非 Git listing 并对真实故障 stderr 告警去重

#### `autofix-pr-watches.ts` 显式 `not-a-repository` reason

`listAutofixPrWatches()` 已通过 `resolveGitCommonDirAsync()` 完成后台目录发现，能够确认没有 Git 仓库覆盖当前工作区。`AutofixPrWatchesView` 新增可选字段 `reason: 'not-a-repository'`，仅在单工作区 listing 的确认非 Git 结果上设置：缓存命中确认非 Git 分支，以及 `resolved.definitelyNotRepo` 为 true 的 `worktrees.length === 0` 分支。真实 Git 枚举失败（损坏 `.git`、权限错误、仓库内 `git worktree list` 失败）仍只返回 `available: false` 且不带 reason，保持 fail-open。workspace-qualified 批处理响应成员对已确认的非 Git 工作区同样携带 `reason: 'not-a-repository'`（单工作区 listing 与已确认非 Git 的 memo 快路径均如此）；真实 Git 枚举失败仍省略该字段。

#### `session-pr-watches.ts` 消费 reason

在 `collectActivePrWatches(workspaceCwd)` 中：

1. 先调用 `listAutofixPrWatches(workspaceCwd)`。
2. 若 `listing.unreadable` 非空，无条件返回 `undefined`（fail-open）。
3. 若 `!listing.available` 且 `listing.reason !== 'not-a-repository'`，返回 `undefined`（fail-open）；路径缺失、权限错误与真实 Git 枚举失败都保持未知。
4. 当 `listing.available === false` 且 `reason === 'not-a-repository'` 时，将 autofix watch 列表视为合法空集合，继续执行 `readCronTasks(workspaceCwd)` 定时任务检测（保留损坏 cron 文件、不可解析 gate 与无法解析 remote host 时的完整 fail-open 语义）。
5. 更新 `session-pr-refresh.ts` 中 drain 安全注释：`lastBoundAt` 在 `PR_WATCH_LAST_BOUND_REFRESH_MS`（6 小时，7 天老化窗的 1/28）后一个 tick 内刷新，并在 `pr-watch-drain.write-skip.test.ts` 固定该比例（`PR_WATCH_LAST_BOUND_REFRESH_MS < PR_WATCH_UNBOUND_AGE_MS / 4`）。

#### `session-pr-bindings.ts` 告警去重与恢复重武装

在 `scanWorkspaceBindings()` 中：

- 当工作区没有任何 PR 绑定条目（`rows.size === 0`）时，直接跳过 `collectActivePrWatches()`（无任何条目需要标注 `watching`），并清除该工作区此前可能残留的告警锁存。
- 维护有界的模块级集合 `Set<string>`（`MAX_WARNED_WATCH_UNAVAILABLE_WORKSPACES = 4096`），记录当前处于 `watch detection unavailable` 状态的工作区。
- 当 `watches === undefined` 时：仅在首次进入不可用状态（`!warned.has(workspaceCwd)`）输出既有 stderr 告警并记录（满上限时淘汰最早条目）。
- 当 `watches !== undefined` 时：从集合中移除 `workspaceCwd`，使其恢复后自动重武装，后续再次故障时可重新告警。

## 验证与验收标准

- 单元测试覆盖：
  - `session-pr-refresh.terminal-write.test.ts`（配合既有 `session-pr-refresh.test.ts`）：已 `merged`/`closed` 文件跳过 `writePrWatchState()` 且 `listedKeys` 照常包含；状态变化（`open -> merged`、`closed -> open`）、缺少 `observedAt`、显式 slim-only `suppressTransitionFiles` 退休仍写盘且通配符抑制不造成反复重写；`open -> open` 保持 `observedAt` 推进与 slow-view guard 一致性。
  - `pr-watch-drain.write-skip.test.ts`（配合既有 `pr-watch-drain.test.ts` 与 `pr-watch-drain.scenario.test.ts`）：空 `pending` 且 `lastBoundAt` 未越窗零写盘；缺失、越窗（`>= 6h`）或大幅未来时钟偏移的 `lastBoundAt` 写盘；显式空数组 `pending: []` 写盘归一一次；投递、超时丢弃、`served` 组推进、`mark.admitted` 写盘重试（含 64 条 delivered 环形缓冲区已满时）均立刻写盘；partial scan 无 binder 且空 `pending` 零写盘；`wakeDormant: false` 下的无变更 pending 零写盘；6 小时刷新窗被固定为 7 天未绑定淘汰窗的四分之一以下。
  - `session-pr-watches.test.ts`：`available: false` 且显式 `reason: 'not-a-repository'` 返回空 `Map`（同时继续检查 cron 任务并在 cron 损坏/存在 unreadable 状态文件时 fail-open）；无该 reason 的 `available: false` 保持 fail-open（`undefined`）。
  - `autofix-pr-watches.reason.test.ts`（同步适配既有 `autofix-pr-watches.test.ts` 与 `validation-perf` 的 memo/`git init` 断言以匹配 `reason`）：确认非 Git 工作区返回 `reason: 'not-a-repository'`；含损坏 `.git` 的目录保持 fail-open 且不返回该 reason。
  - `session-pr-bindings.test.ts`：双工作区去重序列（A 失败两次 → 1 条告警，B 失败 → 2 条，A 恢复后再次失败 → 3 条）固定按工作区加锁与恢复重武装；空绑定序列（告警、移除绑定、重新加回、再次失败 → 2 条）固定锁存清除；无绑定工作区跳过 `collectActivePrWatches()` 且零 stderr。
- 全套质量门禁通过：`npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs`、`process-env-guard.test.ts`、ESLint/Prettier 及相关 Vitest 测试。
- 本地真实环境验证（隔离 `HOME`、预置 42 个绑定：36 个 `merged`、4 个 `closed`、2 个 `open`；真实文件系统/`git`/`gh` stub，以及隔离 `HOME` 真实 `qwen serve`）量化前后对比：
  - 终态 PR listing 每轮写盘次数：`40 -> 0`，listed keys 保持 `42`，`open` PR 重写保持 `2 -> 2`。
  - 六小时窗口内空 `pending` drain 每轮写盘次数：`42 -> 0`；推进六小时后：`42 -> 42`。
  - 两个非 Git 工作区连续五轮扫描 `watch detection unavailable` stderr 告警次数：`10 -> 0`；坏 Git 工作区重复真实故障告警：`5 -> 1`。
  - 真实 `qwen serve`：连续五次 `GET /sessions/pr-bindings` 返回 `HTTP 200`、`partial: false`、`bindingsCount: 1`、`watching: false` 且零告警；`GET /autofix-pr/watches` 返回 `available: false`、`reason: 'not-a-repository'`。
