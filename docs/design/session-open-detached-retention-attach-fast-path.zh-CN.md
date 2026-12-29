# 会话打开延迟优化（S2）：Detached 热保活扩容、热 Attach 快路径与写时复制回放脱敏

语言：[English](./session-open-detached-retention-attach-fast-path.md) | 简体中文

## 1. 背景与问题陈述

对线上运行的 `qwen serve` daemon（运行 33.1 小时、`--max-sessions 64`、1,170 次成功 `POST /session/:id/load`）的只读剖析显示，会话打开端到端延迟高达 **P50 1.40 s / P95 4.71 s / P99 8.54 s**，其中三个强耦合的服务端根因贡献了核心耗时：

1. **硬编码 4 个 detached 热保活上限与 90 s 宽限期过短**：
   `packages/acp-bridge/src/session-detached-retention.ts` 将 `MAX_DETACHED_RETAINED_SESSIONS` 硬编码为 `4`，而 `run-qwen-serve.ts` 默认 `DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 90_000`。在多会话高频切换场景下，33 小时内触发 `last_client_detached` 关闭 728 次，92.6% 的 `POST /session/:id/load` 都是 detach 后重开（5 分钟内 221 次、30 分钟内 490 次），导致超过一半的切会话被迫退化为 ~1.16 s 的冷恢复。
2. **热 `attached` 路径过重（线上 P50 245 ms / P95 1,483 ms，`< 50 ms` 为 0 次）**：
   `packages/acp-bridge/src/session-control-plane.ts` 的 `existing` 热附加分支在前端传入 `historyPageSize` 时，每次无条件调用 `refreshedReplayFieldsFor`（发送跨进程 ACP `flushOnly` RPC 并重读/重放磁盘 JSONL），随后又串行 `await` 了 `resolveHistoryAnchorRecordId`、`refreshGeneratedUiStatus`（又一次跨进程 ACP `sessionContext` RPC）与 `existing.artifacts.listRestored()`。
3. **SDK 回包脱敏对 `liveJournal` 无条件全量深拷贝**：
   `packages/cli/src/serve/routes/session.ts` 中的 `redactSdkSurfaceReplay` 每次请求都无条件重建 `compactedReplay`、`lifecycleReplay` 和 `liveJournal`（常见可达 2 MiB）数组与对象（非受信任工作区甚至重建两遍），导致 `session load (attached)` 日志后到 HTTP 返回之间实测耗时 P50 125 ms / P95 306 ms / Max 2,530 ms。

## 2. 目标与非目标

### 目标

- 将 detached 会话热保活上限与 `maxSessions` 解耦为自适应可配置参数（同时支持 `ServeOptions` 与 `BridgeOptions` 显式配置），兼顾裸 bridge 嵌入方既有契约与各类回收机制。
- 将 `runQwenServe` 默认 prompt-settled / detach 宽限期从 90 s 提升至 300 s（5 分钟），并保持内存压力回收、`maxSessions` 准入淘汰、显式 close/delete、冬眠回收与 shutdown 清理完全兼容且不泄漏 ACP 子进程。
- 优化热 `attached` 路径的 `POST /session/:id/load`：对空闲会话引入严格 fail-closed 的回放+分页锚点缓存、并行化只读收尾调用，并为 `refreshGeneratedUiStatus` 引入短 TTL 与事件/重载即时失效缓存。
- 将 `redactSdkSurfaceReplay` 从 `routes/session.ts` 抽离为写时复制（copy-on-write）辅助模块：无命中脱敏规则时零拷贝直接返回原对象与原数组引用，同时在受信任与非受信任工作区均与原两趟实现逐字节等价。

### 非目标

- 冷恢复 `doLoadSession` / `initialWorkingDir` / worktree `changeSessionCwd` 优化（由 S1 覆盖）。
- SDK HTTP `304 Not Modified` 与 Web Shell 打开瀑布去重（由 S3 覆盖）。
- 核心转录索引缓存容量策略与扫描取消（由 S4 覆盖）。
- 不修改 `packages/core/**`、`packages/sdk-typescript/**`、`packages/web-shell/**`、`session-restore.ts`、`acpAgent.ts`、`initial-cwd.ts` 或 `transcript-routes.ts`。

## 3. 架构与核心决策

### 3.1 可配置与自适应 Detached 热保活（`session-attach-tuning.ts`、`session-detached-retention.ts`、`bridgeOptions.ts`、`run-qwen-serve.ts`）

- **零依赖调优模块**：纯数值常量与校验函数（`deriveAdaptiveMaxDetachedRetainedSessions`、`resolveMaxDetachedRetainedSessions`、`DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS`、`resolveGeneratedUiRefreshCacheTtlMs`）收拢在零运行时导入的 `packages/acp-bridge/src/session-attach-tuning.ts`（子路径导出 `@qwen-code/acp-bridge/sessionAttachTuning`），避免 `qwen serve` 启动与参数校验路径拉入 `@qwen-code/qwen-code-core` 或 `node:child_process`。
- **自适应推导**：导出 `deriveAdaptiveMaxDetachedRetainedSessions(maxSessions)`，按 `clamp(Math.floor(maxSessions / 4), 4, 16)` 计算上限（`0` / `Infinity` 无限哨兵映射到上限 `16`，其他非有限值安全回落到 `4`）。在 `--max-sessions 64` 或默认 `128` 下为 `16`，`32` 下为 `8`，`<= 16` 下为 `4`。
- **Fail-closed 解析**：导出 `resolveMaxDetachedRetainedSessions(explicit, options)`：
  - 显式传入非负整数（`0` 表示关闭 detached 热保活）或 `Infinity` 时原样校验返回；负数、小数、`NaN` 或 `-Infinity` 抛出 `TypeError`（在 daemon 启动期由 `validateServeTuningBounds` 与 `createPromptSettledCloseController` 严格拦截）。通过 `ServeOptions` 与 `BridgeOptions` 暴露编程接口（不额外新增 CLI flag，运维侧通过 `--max-sessions` 自动缩放）。
  - 省略 `explicit` 时：显式配置了 `maxSessions` 或启用 `adaptiveWhenUnset: true`（`runQwenServe`）的调用方走自适应上限；两者皆未传的裸 `createAcpSessionBridge` 嵌入方沿用历史默认值 `MAX_DETACHED_RETAINED_SESSIONS = 4`，确保既有单测与嵌入方契约零破坏。
- **宽限期提升**：`run-qwen-serve.ts` 中 `DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS` 从 `90_000` 调整为 `300_000`（5 分钟），覆盖线上 5 分钟内高频重开区间，同时完整保留以下立即绕过宽限期的回收通道：
  - `maxSessions` 准入淘汰（`reclaimForCapacity`，`ignoreCloseGrace: true`）；
  - 硬/危急内存压力回收（`reclaimForPressure`，`ignoreCloseGrace: true`）；
  - 显式 close/kill、worktree reset、隔离通道 drain 与 daemon `shutdown()`（清理全部定时器，零 ACP 子进程残留）。

### 3.2 热 Attach 快路径（`packages/acp-bridge/src/session-attach-fast-path.ts`）

新建基于 `WeakMap` 的独立模块 `createSessionAttachFastPath`，使 `session-control-plane.ts` 仅保留薄接线（严格满足文件体积棘轮约束），且关闭/淘汰后的会话随 GC 自动释放缓存内存。

1. **空闲会话回放 + 分页锚点缓存（`resolveReplay`）**：
   - **准入条件**：仅针对空闲会话（`!promptActive && goalTurnActive !== true && !backgroundTurn && pendingInteractions.size === 0 && !closing && !activeWorkCloseInFlight`）、已接入本地读取器（`opts.readLocalTranscriptPage !== undefined`）且本地 `.jsonl` 文件可 `stat` 的场景。
   - **缓存键**：`(historyPageSize, liveReplayMode, lastEventId, eventEpoch, replayProjectionWatermark, turnErrorEvent, rewindGeneration)` **联合**由 `fs.stat(path, { bigint: true })` 采集的高精度文件戳 `TranscriptFileStamp { dev, ino, size, mtimeNs, ctimeNs }`（同时校验 `stats.isFile()`）。
   - **Fail-closed 失效不变量**：
     - 文件缺失、不可读、非普通文件或无本地读取器（SSH 远端 / 纯 mock 通道）均返回 `null` 文件戳，直接绕过并删除缓存。
     - 借助对 `statusCache.onEvent` 与 `statusCache.delete` 的观测，会话只要发布任意新事件或销毁，立即主动删除该会话回放缓存。
     - 含 `page.partial === true`、`page.replayError !== undefined` 或降级回内存回放的结果均不标记可缓存（通过内部 `WeakSet` 经 `markCacheableReplay` 精确标记）。
     - **TOCTOU 围栏**：读盘前采集 `stampBefore`，读盘与锚点解析完成后采集 `stampAfter`；仅当两戳完全一致且会话期间始终存活、空闲且状态键未变时才写入缓存。
   - **命中收益**：直接复用 `replayFields` 与 `historyAnchorRecordId`，跳过跨进程 ACP `flushOnly` RPC、磁盘 JSONL 重读/重放与重复锚点回填。

2. **并行化只读收尾（`finishAttachTail`）**：
   - 在客户端注册及可选 `approvalMode` / `source` 写入之后，使用 `Promise.all` 并行执行 `refreshGeneratedUi`、`existing.artifacts.listRestored()` 以及（在未传 `historyPageSize` 且 `action === 'load'` 时）`resolveHistoryAnchorRecordId`，并在其后维持原有的 `assertAttachableSessionEntry` 校验与回滚语义。

3. **短 TTL `generatedUi` 刷新缓存（`refreshGeneratedUi`）**：
   - 通过 `BridgeOptions.generatedUiRefreshCacheTtlMs` 控制：裸 bridge 嵌入方默认 `0`（100% 保持 `generated-ui.test.ts` 中每次 attach 实时回查契约），`runQwenServe` 默认开启 `DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS = 15_000`（15 s）。
   - **即时失效**：观测 `statusCache.invalidate`（凡涉及 `'context'` 或全量失效——涵盖含 `generatedUiOnly: true` 在内的 `workspaceReload`、MCP 变更、扩展/技能/模型重载、权限规则更新与 prompt 生命周期）、`statusCache.delete` 及 `statusCache.onEvent`（设置/MCP/扩展/配置/生命周期事件），立即递增会话 `contextSeq` 并清除缓存。
   - **Fail-closed 与并发竞态守卫**：从不缓存 `undefined`/失败/已清空的回执；校验 `refreshGeneratedUiStatus` 两次 `setGeneratedUiStatus`（RPC 前清空、RPC 后写回有效回执）对应的净增量 `seqAfterEnd === seqBefore + 2`，同时要求回执非 `undefined` 且 `generatedUiRefreshGeneration` 未漂移，凡 RPC 期间出现任何外部并发失效均放弃入缓存。

### 3.3 写时复制 SDK 响应脱敏（`packages/cli/src/serve/server/session-replay-redaction.ts`）

- 将 `redactSdkSurfaceReplay` 从 `packages/cli/src/serve/routes/session.ts` 抽离至独立 helper（使 `routes/session.ts` 净减行）。
- 对每条回放数组（`compactedReplay`、`lifecycleReplay`、`liveJournal`）执行单趟扫描：
  - 非 `session_update` 或无关 `sessionUpdate` 类型零分配直接返回原引用。
  - 仅对 `available_commands_update`（以及 `!workspaceTrusted` 下的 `config_option_update`）委托调用权威单事件脱敏器（`omitSkillDetailsForSdkSurface`、`redactWorkflowsFromAvailableCommandsEvent`），保证与旧两趟组合输出逐字节一致。
  - 仅在某数组首次命中需脱敏事件时才分配浅拷贝数组（`events.slice(0, index)`），未命中的其余通道与兄弟事件均保留原对象引用。
  - 若 `state` 与全部三条回放通道均未发生修改，直接返回原始 `session` 对象本身（零拷贝）。

## 4. 兼容性与安全边界

- **裸 Bridge 向后兼容**：未传 `maxSessions` 与 `maxDetachedRetainedSessions` 的直接调用方保持上限 `4`；未传 `generatedUiRefreshCacheTtlMs` 的直接调用方保持 TTL `0`。
- **非受信任工作区安全边界**：`redactSdkSurfaceReplay(session, false)` 对 `workflow_mode`、`workflows` 命令与 `availableSkillDetails` 施加与原实现完全一致的脱敏规则，绝不泄露内部技能正文或工作流入口。
- **零 ACP 子进程泄漏**：detached 保活受 `maxDetachedRetainedSessions` 与 `maxSessions - 1` 双重约束，且在压力回收、准入淘汰、显式关闭/删除及 `shutdown()` 时即时释放。
- **文件体积棘轮纪律**：`session-control-plane.ts` 净增严格 ≤ +25 行，`run-qwen-serve.ts` ≤ +20 行，`routes/session.ts` 净减行，所有新增测试文件均 < 1,000 行。

## 5. 验证与验收标准

1. **Detached 热保活容量与生命周期**：
   - 覆盖自适应公式全边界（`maxSessions` `1..128`、`0`、`Infinity`）、显式覆盖（`0`、`6`、`Infinity`）及非法值 `TypeError` fail-closed 拦截。
   - 验证 `maxSessions: 64` 下可保活 16 个、第 17 个即时关闭；显式关闭、重连、300 s 到期、内存压力回收、准入淘汰及 `shutdown()` 均正确释放槽位且杀掉 ACP 通道。
2. **热 Attach 快路径**：
   - 基于真实临时磁盘 `.jsonl` 文件验证回放+锚点缓存命中跳过 `readLocalTranscriptPage` 与 `flushOnly` RPC；对抗验证 `historyPageSize`/`liveReplayMode` 变化、新事件、活跃 prompt、文件追加、等长重写改 mtime、等长同 mtime 的 `rename` 换 inode、删文件 `ENOENT`、读中并发修改 TOCTOU、partial/error 页以及无本地读取器场景全部 fail-closed 失效。
   - 并发栅栏测试证明 `refreshGeneratedUi`、`artifacts.listRestored()` 与 `resolveHistoryAnchorRecordId` 通过 `Promise.all` 真并发执行。
   - `generatedUi` TTL 测试覆盖 15 s 命中、到期重查、`workspaceReload` / `mcp_server_changed` / `settings_changed` 即时失效、失败/undefined 不入缓存及 RPC 飞行中并发失效竞态。
3. **写时复制脱敏**：
   - 2 MiB 干净受信任载荷返回原 `session` 与原数组引用（`===`）。
   - 部分命中仅拷贝命中通道与命中事件，其余通道与原输入完全不变。
   - 矩阵测试对照旧两趟预言机，验证受信任/非受信任及畸形输入下输出 JSON 逐字节一致。
4. **仓库门禁**：
   - `acp-bridge` 与 `cli` 构建与 `typecheck` 通过，聚焦 vitest（既有 + 新增）全绿，ESLint/Oxlint/Prettier 通过，且 `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5` 退出码 `0`。
