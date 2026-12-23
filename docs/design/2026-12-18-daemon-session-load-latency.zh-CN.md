# 通过并行恢复检查、有界查找缓存与慢加载诊断降低 `POST /session/:id/load` 延迟

[English](2026-12-18-daemon-session-load-latency.md) | [简体中文](2026-12-18-daemon-session-load-latency.zh-CN.md)

状态：已实现并完成本地验证（基线 `812d5fc9092e`，切片提交 `cf28f0a32e9e`，集成 A/B `05ab03514824`）。

## 问题背景

线上 `v0.30.6` Daemon 4.9 小时内 172 次 `POST /session/:id/load` 累计耗时 **143s**，P50 **747ms**、P95 **2,247ms**、Max **7,335ms**（64% >=500ms，26% >=1,000ms）。

核实了三处具体开销来源：

1. `packages/cli/src/serve/server/session-restore.ts` 的 `restoreSessionCore` 在进入 ACP load 前串行执行三项无副作用只读检查（`assertSessionRestorable`、creation/live 元数据读取与 `readWorktreeSessionStrict`），恢复后又串行执行显示名回填与近期 prompt terminal 读取。
2. `packages/cli/src/acp-integration/acpAgent.ts` 每次冷 `loadSession` / `resumeSession` 即使在 `daemonRoot === loadDir` 场景下也重复调用 `realpathSync.native`，并在 `resolvePersistedSessionIdForRestore` 中对 `chats/`（`qwen-code` 含 12,752 文件）与 `chats/archive/` 做全目录 `readdir`。
3. `acp-session-start-profiler.ts` 默认阈值为 1,000ms 且 `resumeSession` 遗漏 `profiler.finish()`，导致 500–999ms 慢恢复缺乏阶段拆解日志。

## 目标与非目标

### 目标

- 在 `restoreSessionCore` 中并行化无副作用只读检查与恢复后回填，同时 100% 保持原错误优先级、ownership 锁、archive 协调围栏及 channel/live-conversation 语义。
- 通过带严格失效围栏的有界目录查找与同目录快路径，消除 ACP 冷 `loadSession` / `resumeSession` 的冗余 `realpathSync.native` 与全目录 `readdir`，不破坏每请求 settings 新鲜度与多工作区信任隔离。
- 为 `load` 与 `resume` 补齐 `>=500ms` 单行不含 prompt/工具内容与凭据的阶段拆解日志（仅含阶段耗时、状态与 `sessionId`，低于阈值静默），同时使 `acpAgent.ts` 净减行数。

### 非目标

- 不变更 ACP 协议结构或会话所有权/归档锁顺序。
- 不跨 settings/`.env` 修改缓存可变 `LoadedSettings`，也不跳过 `getSessionLocation` 项目归属校验。

## 方案设计

### 1. Daemon 侧并行只读检查与恢复后回填（`session-restore.ts`）

- 确定 `restoredStorageSessionId` 后，通过 `Promise.allSettled` 并行发起 `assertSessionRestorable`、creation/live 元数据加载及（非 live 运行时的）`readWorktreeSessionStrict`，再严格按原顺序校验并抛出错误。
- 恢复收尾阶段并行执行 `hydrateSessionDisplayName` 与 `readRecentPromptTerminals`，保持 `assertRuntimeGenerationOpen` 清理和错误顺序不变。

### 2. ACP 侧有界恢复辅助模块（`packages/cli/src/acp-integration/session-load-helpers.ts`、`acpAgent.ts`）

- `loadSessionSettingsForRestore`：当 `path.resolve(daemonRoot) === path.resolve(loadDir)` 时跳过 `isDaemonOwnWorkspace` 的重复 `realpathSync.native`，直通 `loadSettingsCached`（仍按 settings/`.env` 的 mtime/size/ino 与 trust 状态即时失效）；跨目录/worktree 仍走完整 `loadSessionSettings`。
- `resolvePersistedSessionIdForRestoreCached`：为 `chats/` 与 `chats/archive/` 维护有界 LRU（全局上限 32 目录）的小写文件名索引，配 `mtimeMs:ctimeMs:ino` 校验、50ms racily-clean 窗口，以及 **fill 时间围栏**：仅当目录最近一次 mtime/ctime 变化早于缓存 fill 时间超过一个粗刻度（`CHATS_DIR_TIMESTAMP_TICK_MS = 1000`）才信任缓存——粗刻度卷上 fill 之后的变更可能报告同一刻度而使 sig 不变；否则重读并以新 fill 时间重新入缓存。保留字节按两个互不挤占的 LRU 类预算（镜像转录索引模式）：≤`CHATS_DIR_INDEX_CACHE_MAX_BYTES = 16 MiB` 的条目共享该预算，更大条目使用 `CHATS_DIR_INDEX_CACHE_OVERSIZED_MAX_BYTES = 64 MiB`，单目录估算超 64 MiB 不缓存（估算 = Σ 小写键长度×2 + 136 B/文件 + 512 B/条目）。单候选命中时跳过全量 `readdir` 直接经 `getSessionLocation` 校验可读性与项目归属。miss、多候选冲突、新鲜变更目录、异常或局部 mock 一律回退权威 `resolvePersistedSessionIdForRestore`。
- `createSessionRestoreDiagnosticProfiler`：复用 `createAcpSessionRestoreProfiler` 并将默认阈值设为 **500ms**，超阈值时向 `debugLogger.warn` 与 `stderr` 输出单行阶段拆解（`[ACP] Slow session_restore[load|resume] ...`），低于阈值完全静默；同步为 `resumeSession` 补齐 `profiler.finish()`。

## 设计决策、约束与风险

- **严格保持错误优先级**：采用 `Promise.allSettled` 加按原顺序检查，避免后续检查报错掩盖前置标准错误（如 `SessionNotFoundError` 与 worktree 校验错误）。
- **查找缓存作用范围**：`chats/` 目录索引缓存加速 ACP 冷 `loadSession` / `resumeSession` 恢复路径；Daemon 暖加载 `POST /session/:id/load` 在 daemon 层仍会各自执行两次 `readdir`，不在本切片范围内。
- **棘轮合规**：将 `resolvePersistedSessionIdForRestore` 迁入 `session-load-helpers.ts` 后，`acpAgent.ts` 实现净减 **-6 行**。

## 验证计划与验收标准

- 单元测试（`packages/cli`）：恢复/辅助套件含 `session-restore.parallel.test.ts`、`session-load-helpers.test.ts`（20/20）、新增 `session-load-helpers.byte-budget-classes.test.ts`（2/2：字节预算类隔离、>64 MiB 不缓存规则保留已缓存超尺寸条目）与新增 `acp-session-start-profiler.test.ts`（3/3：`summaryLabel` 合成）+ `acpAgent.test.ts` load/resume 套件（`env -u QWEN_CODE_SERVE` 下 133/133 通过）。辅助套件同时固定了同路径 settings 快路径（零次 `realpathSync.native`）、非 `ENOENT` chats 索引缓存淘汰、粗刻度 fill 围栏、字节预算 LRU 淘汰以及 `resumeSession` 慢恢复诊断接线。
- 单 PR 切片真机 A/B（合并基点 `8b2e45df` vs head `fc201892`，打包 Daemon，12,002 个 chat 文件，每臂 25 次暖加载，独立验证方实测）：暖加载中位 `26.29ms → 25.55ms`（**快 2.8%**；均值 2.1%），0 文件对照组 `22.31ms → 21.15ms`（**快 5.2%**），第 2 次冷加载持平（`132.4ms → 131.7ms`）。新的 `chats/` 索引 helper 在重复查找下为 `1.024ms` / 0 次 `readdir`，基线等价实现为 `9.928ms` / 每次 `readdir` 2 次（100 次查找共 200 次）。
- 此前的首启冷加载 `827.0ms → 781.5ms`、暖后段加载 `69.6–70.1ms → 50.4–52.4ms`（降约 25%）数据来自 6 切片合集分支 `05ab03514824` 对比旧基线 `812d5fc9092e`，其中还包含 S4 内置 generated-ui 懒启动改动（混杂因素），并非单 PR 切片的实测结果。

## 后续工作

- 依托新增的 `>=500ms` `[ACP] Slow session_restore` 阶段耗时线上日志，按实际主耗时阶段（`config_setup` 或 `history_replay`）开展后续定向优化。
- 将 `chats/` 索引查找缓存扩展到 Daemon 暖加载 `POST /session/:id/load` 路径（目前每次加载仍两次未缓存 `readdir`），留作独立切片；本切片刻意不扩界以控制 diff。
- 收口头变异见证：关闭同路径 settings 快路径、移除 chats 索引非 `ENOENT` 淘汰、移除 `resumeSession` 的 `profiler.finish()`、合并两个字节预算类、禁用 >64 MiB 不缓存守卫，均使已提交的 helper/profiler 夹具变红。
