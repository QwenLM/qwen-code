# ACP `newSession` 共享 Bootstrap 缓存与空闲会话内存冬眠

[English](daemon-acp-bootstrap-cache-and-idle-hibernation.md) | [简体中文](daemon-acp-bootstrap-cache-and-idle-hibernation.zh-CN.md)

状态：已实现（0.30.0 Daemon 性能优化切片 D）
日期：2026-12-14

## 问题背景

`qwen serve` 0.30.0 线上连续运行 7.24 小时的实测剖析暴露了 ACP 子进程内的两大核心瓶颈：

1. **`POST /session`（`newSession`）新建会话延迟高（均 `7.84s`、p50 `8.16s`、max `11.95s`）**，伴随主事件循环长阻塞（`1.5s–2.6s` 同步卡死）及重复打印 `Warning: Loaded always-on context`：
   - 在隔离 `HOME` 中基于真实 `qwen-code` 仓库 + 1,762 个 auto-memory 文件 + 60 KiB 全局 `QWEN.md` 进行分阶段打点与 V8 CPU Profiler 采样，定位出 `Config.initialize()` 内的两项决定性开销：
     - **`LlmClient.getCachedGitStatus()` 同步调用 `execFileSync('git', ...)`**：每次 `startChat()` 都在主线程同步执行 `git status --short --branch`（干净树约 605 ms，I/O 竞争下可达 2.6 s+）与 `git log --oneline -n 5`（约 55 ms），冻结整个 ACP 子进程事件循环并阻塞同进程内其他并发会话。
     - **重复全量扫描 auto-memory 与层次上下文文件**：在结构化记忆召回模式（`enableStructuredRecall: true`）下，`scanMemoryMetadataCorpusStatus()` 每次新建会话都串行读取全部 1,762 个记忆文件、解析 YAML frontmatter 并逐个计算 SHA-256（每次 `session/new` 耗时 `1,042–1,461 ms`）；`loadServerHierarchicalMemory()` 也重复遍历父目录、展开 `@import` 并加载 `.qwen/rules/`，同时在 V8 堆中产生多份独立字符串副本。
     - **启动告警重复求值与慢建会话缺少分阶段诊断**：`runAcpAgent()` 丢弃了引导阶段 `emitAcpConfigWarnings(config)` 返回的已发集合，导致首次 `newSession` 重复求值 `this.config.getWarnings()`；同时 `createAcpSessionStartProfiler` 在耗时超过 1 s 时未输出分阶段诊断摘要。
2. **ACP 子进程内存占用高（7 个进程占 `6.11 GiB` RSS / `5.32 GiB` `Private_Dirty`，均值 `872 MiB`/进程）及 `1,049` 次 Major GC（累计 `59.9s` STW）**：
   - 7 个 ACP 子进程承载的 40 个活跃会话中，有 23 个长期处于空闲态，却仍在老生代持有完整会话历史与记录镜像。
   - 真实 V8 HeapSnapshot 剖析定位出**三层叠加的内存滞留根因**：
     1. **`LlmClient.startChat()` 的 V8 闭包上下文泄漏**：`profiler.timeSync('gemini_chat_construct', () => new LlmChat(..., history, ...))` 将可变的 `history` 数组（以及 `extraHistory`、`snapshotEntries`、`systemInstruction`）提升至 `startChat()` 的共享 V8 词法 `Context`；紧随其后的长寿命闭包 `chat.setSystemInstructionResolver((model) => this.getMainSessionSystemInstruction(model))` 与之共享同一 `Context`，导致即使执行 `/compress`、`/clear` 或 `chat.setHistory([])`，原始数十 MB 的 `history` 数组在 `LlmChat` 存活期间永远无法被 GC 回收（实测修复前仅释放 `0.8%`，修复后释放 `104.4%`）。
     2. **`ChatRecordingService.activeBranchRecords` 无界镜像**：每条 `ChatRecord`（完整用户/助手消息及大体积工具输出）都会持续追加至 `activeBranchRecords` 且在整个会话生命周期内永不释放，即便会话已空闲并刷盘到 `.jsonl`。
     3. **ACP 子进程内 `SessionTranscriptReader` `indexCache` 上限过大**：每个 ACP 子进程均继承独立进程的 `64 MiB` 常规 + `256 MiB` 超大（合计 `320 MiB`）索引缓存上限，7 个子进程合计上限高达 `2.24 GiB`。

## 目标

- 将启动期 git 快照采集改为异步非阻塞、并行执行（`status` + `log`）、单飞合并（single-flight）且按工作区 `cwd` 短 TTL 缓存，彻底消除 `session/new` 对事件循环的同步阻塞。
- 引入不可变、基于 `stat` 指纹校验且严格隔离信任与工作区边界的进程内 bootstrap 共享缓存，大幅压低 1,762+ 记忆文件与多级上下文树下的 `newSession` 耗时，同时保持 `InstructionsLoaded` 钩子回放与 W5 技能发现契约（`reuseDiscovery = false`）不变。
- 修复 `LlmClient.startChat()` 的 V8 闭包上下文泄漏，使 `/compress`、`/clear` 与空闲冬眠真正释放旧历史数组。
- 实现安全可控、对外 100% 透明的 **ACP 空闲会话内存冬眠（Idle Session Hibernation）**：在确认会话彻底空闲且 `.jsonl` 完整落盘后，释放 `LlmChat.history`、`ChatRecordingService.activeBranchRecords` 与按模型缓存的生成器；当会话再次收到需要历史状态的请求时透明按需水合，保持外部 API 与 LLM KV-cache 前缀完全等价。
- 调优 ACP 子进程默认的 `SessionTranscriptReader` `indexCache` 堆上限（`16 MiB` 常规 / `64 MiB` 超大），在不影响热恢复分页的前提下压缩多子进程冗余堆占用。
- 为耗时 `>= 1000 ms` 的慢建会话输出分阶段诊断摘要，并避免重复求值引导告警。

## 范围边界与正交约束

本切片与其他并行 0.30.0 Daemon 性能优化切片严格正交，**禁止修改**：

- `session-list*`、`session-catalog.ts` 或 `acp-bridge` live timestamp 排序逻辑（切片 A）。
- `packages/core/vendor/session-scan/`（切片 B）。
- `session-restart-recovery*`（切片 C）。
- `autofix-pr-watches.ts`、`workspace-git.ts` 或 `generation/start` 日志级别（切片 E）。
- `packages/web-shell/`。
- W5 技能发现缓存（`packages/core/src/skills/workspace-discovery-cache.ts` 与 `skill-manager.ts`）。

为严格遵守 `scripts/ts-file-size-ratchet.mjs` 文件体积棘轮，所有新增缓存、剖析与冬眠逻辑均外提至独立 `kebab-case.ts` 模块，保证既有的超大固定文件（`config.ts`、`client.ts`、`chatRecordingService.ts`、`acpAgent.ts`、`Session.ts`）净增行数为 0 或负值。

## 详细设计方案

### 1. 异步短 TTL Git 状态缓存（`packages/core/src/utils/git-status-cache.ts`）

- 提供 `getRecentGitStatusAsync(cwd, options)`，基于非阻塞 `child_process.execFile` 并行运行 `git status --short --branch` 与 `git log --oneline -n 5`，复用 `gitUtils.ts` 中的格式化逻辑保证输出字节级一致。
- 维护有界 LRU（最多 32 个规范化 `cwd`），默认短 TTL 为 `DEFAULT_GIT_STATUS_CACHE_TTL_MS = 5_000` ms，并按 `cwd` 做单飞合并（single-flight），同一工作区并发新建多会话仅触发一次异步 git 探测。
- `bypassCache: true`（用于 `LlmClient.resetChat()` 与 `addWorkingDirectoryChangedContext()`）强制异步刷新最新状态且不阻塞事件循环。
- `ClientGitStatusState.invalidate()` 递增 generation 计数并在每次探测 await 之后校验，防止失效前的旧探测晚返回时覆盖强制刷新得到的新快照。
- 保留同步 `getRecentGitStatus()` 与 `LlmClient.getCachedGitStatus()` 语义不变，兼容既有调用方与测试。

### 2. 基于 mtime 校验的记忆与上下文 Bootstrap 缓存（`packages/core/src/memory/memory-bootstrap-cache.ts`）

提供两套有界进程内 LRU 缓存，均内置**同 tick 写竞争防护（racy-mtime 保护，`MIN_RACY_FILE_AGE_MS = 50` ms）**——与 Git 的 racy-clean 规则一致，凡距当前不足 50 ms 内被修改的文件/目录绝不单靠 mtime 命中缓存，从根源杜绝同毫秒等长改写读到旧值：

1. **结构化自动记忆文件校验缓存**（接入 `packages/core/src/memory/metadata-migration.ts` 的 `scanMemoryMetadataCorpusStatus()`）：
   - 有界 LRU（最多 8,192 条，按 `resolvedPath` 键控），缓存 `{ dev, ino, size, mtimeNs, ctimeNs, relativePath, sourceHash, legacy }`。
   - 将原串行读文件循环改为有界并发（32 路）的 `fs.stat(path, { bigint: true })` 探测。当文件 `(dev, ino, size, mtimeNs, ctimeNs, relativePath)` 未变化且年龄 `>= 50 ms` 时，直接复用校验结果，跳过 `fs.readFile`、YAML 解析与 SHA-256；任何新增、删除、重命名或原地编辑均在下次调用瞬间感知。
2. **层次上下文快照缓存**（接入 `packages/core/src/memory/memoryDiscovery.ts` 的 `loadServerHierarchicalMemory()`）：
   - 有界 LRU（最多 32 条），缓存键覆盖**全部隔离维度**：
     - 规范化 `currentWorkingDirectory`、有序规范化 `includeDirectories`、`explicitOnly`（`bareMode`）、`folderTrust`（严格隔离受信任与未受信任工作区）、`importFormat`、`extensionContextFilePaths`、`extensionRuleSources`、`contextRuleExcludes`、配置的记忆文件名列表、`Storage.getGlobalQwenDir()` 与 `homedir()`。
   - 记录所有已读文件（含 `@import` 目标与规则文件）及所有探测过的父目录/全局目录/包含目录/规则目录的 `watchedPaths`（上限 128 条）及其 `(exists, dev, ino, size, mtimeNs, ctimeNs)` 指纹。
   - 命中时并行复核全部 `watchedPaths`，按原序回放 `options.onInstructionsLoaded` 回调（保证 `InstructionsLoaded` 钩子行为完全一致），并返回共享同一不可变 `memoryContent` 字符串引用的新响应对象（消除多会话重复分配大字符串）。
   - 含 racy 路径（`age < 50 ms`）、任一观测路径的 mtime/ctime 位于其粒度感知一致性窗口内（至少 50 ms，或由时间戳与 1 秒的最大公约数推导出的亚秒量化量子；整秒时间戳为 2 s——同时防止文件系统粗粒度时钟与 FAT/exFAT/SMB/NFS 时间戳量化）、或观测路径超过 128 条的快照不入缓存。

### 3. 慢建会话分阶段诊断与引导告警去重（`packages/cli/src/acp-integration/acp-session-start-profiler.ts`）

- 将 `createAcpSessionStartProfiler` 从 `acpAgent.ts` 外提至 `acp-session-start-profiler.ts`。
- 当 `finish()` 统计总耗时 `>= 1000 ms` 时，通过 `debugLogger.warn` 输出包含 `settings_load`、`config_setup`、`auth`、`file_system_setup`、`session_register`、`response_build` 等各阶段耗时的结构化诊断摘要。
- 将 `runAcpAgent()` 引导阶段 `emitAcpConfigWarnings(config)` 返回的已发 `Set<string>` 直接传入 `QwenAgent`，避免首次 `newSession` 重复求值 `this.config.getWarnings()` 及重复输出相同告警。

### 4. 修复 `LlmClient.startChat()` 的 V8 闭包上下文泄漏（`packages/core/src/core/client.ts`）

- 将 `resolveMainSessionSystemInstruction` 定义在 `startChat()` 词法作用域之外的类属性上并传给 `chat.setSystemInstructionResolver(...)`，使长寿命解析闭包仅捕获 `this`（`LlmClient`），彻底断开对 `startChat()` 共享 V8 `Context` 中 `history`、`extraHistory`、`snapshotEntries` 与 `systemInstruction` 的强引用。

### 5. `ChatRecordingService` 安全空闲分支镜像释放（`packages/core/src/services/chatRecordingService.ts`、`packages/core/src/services/chat-recording-idle-trim.ts`）

- 在 `ChatRecordingIdleTrimState` 中增量维护两项极轻量元数据：每条压缩记录的链式锚点（仅保留 `summaryPrefixLength` 与 `compressedHistory` 的摘要前缀切片）以及 `hookLifecycleExecutions`（`{ promptId, executionId }` 列表）；既确保在释放 `activeBranchRecords` 后（包括释放后由 rewind 剪掉最新压缩再由更早压缩续链）`recordChatCompression()` 与 `rewindRecording()` 语义 100% 等价，又让被取代的历史尾部仍可被回收。
- 新增 `getIdleHibernationInfo()` 与 `releaseIdleBranchRecords()`：
  - 凡存在 `writeFailure`、`state !== 'active'`、`topologyFence`、`managedSink`、未决 `pendingBranchToolCalls`、`lastRecordUuid === null` 或无落盘会话文件（`binding?.lease.transcriptPath ?? cachedConversationFile`）时返回 `canHibernate: false` 并拒绝释放。
  - 释放时置 `activeBranchRecords = []`、锚定 `activeBranchBaseUuid = this.lastRecordUuid`、标记已有压缩记录在 base 之前并重置 `externalRecordIndex`（与既有 `restoreProjectedState()` 不变量一致）。

### 6. ACP 空闲会话内存冬眠（`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`）

- 为每个 `Session` 挂载 `SessionHibernationController`，并在 `QwenAgent` 上挂载使用 `.unref()` 定时器的进程级 `IdleSessionHibernationManager`。
- 默认空闲阈值 `5 * 60_000` ms（支持环境变量 `QWEN_ACP_HIBERNATE_IDLE_MS`，`0` 关闭自动巡检），巡检间隔 `60_000` ms。
- **严格冬眠资格守卫（在 `flush()` 前检查，并在 `flush()` 完成后同步复核，彻底杜绝 TOCTOU 竞态）**：
  - 会话存活、未关闭/未释放、未处于冬眠或水合态，且连续空闲时长 `>= idleThresholdMs`。
  - `session.isIdle()` 为真，且 `session.collectActiveWorkHolds({ includeScheduledTasks: true }).length === 0`、`!session.hasRunningBackgroundTasks()`、`!session.hasPendingPermission()`、`!session.hasPendingDeletedMessages()`、`!session.shouldHintAskUserQuestionRestore()`、`!session.isWaitingForManagedConversationBinding()`、`!session.hasPendingExternalAgentContext()`、`!session.hasPendingRecovery()`。
  - `recording.getIdleHibernationInfo().canHibernate` 为真，且经 `fs.stat()` 确认磁盘 `.jsonl` 文件存在且 `size > 0`。
  - 会话确实持有可释放的重型状态（`history.length > startupPreludeLength || activeBranchRecords.length > 0`）。
- **冬眠动作**：
  - 保存极小的启动前导消息（`history.slice(0, getStartupContextLength(history))`，保住原始日期/git 快照与 LLM KV-cache 前缀）及 `completedToolCallIds`。
  - 执行 `chat.setHistory([])`、`recording.releaseIdleBranchRecords()` 与 `baseLlmClient.clearPerModelGeneratorCache()`。
  - 保留 `Session` 在 `this.sessions` 中的控制面句柄，继续持有 `SessionWriterLease`、`Config`、`FileReadCache`、`FileHistoryService`、`uiTelemetryService` 指标与 `cumulativeUsage`。
- **按需透明水合（`ensureHydrated()`）**：
  - 非冬眠态走同步 O(1) 快路径；冬眠态并发请求通过单飞 `Promise` 合并为一次磁盘读取。
  - 通过 `recording.readActiveTranscriptChain()` 读取活动链，经 `buildSessionHistoryFromConversation()` 无损重建 `apiHistory` 与 `completedToolCallIds`，仅当重建历史未以启动上下文开头时才拼回保存的启动前导（`getStartupContextLength(rebuilt) === 0`），并恢复 `llmClient.setHistory(...)` 与 `memoryManager.restoreMemoryBodiesPresentInHistory(...)`。
  - 若持久化文件不可读则 fail-closed（保持 `hibernated = true` 并向上抛错，绝不静默以空历史继续）。
  - 外部 agent 记录写入前会先唤醒（`sessionExternalRecord` 扩展路由位于水合集合中，且 `#writeExternalRecord` 也会 await `ensureHydrated()` 覆盖延迟队列排空），保证 transcript 回放与活的 `pendingExternalAgentContext` 注入永不重复。
  - 所有依赖会话历史的路径均自动触发 `ensureHydrated()`（`prompt`、cron/通知/goal 排空、`sessionContextUsage`、`sessionRewindSnapshots`、`sessionRewind`、`sessionMessagesDelete`、`sessionBranch`、`sessionSideTask`、`sessionForkAgent`、`sessionBtw`、`sessionGenerationStart`、`sessionContinue`、`sessionChapterTitle`、`sessionRecap`、`sessionTitleSuggest`、`sessionLiveTranscript`、`sessionCd`、`sessionShellHistory`、`sessionExternalRecord` 及命中已存活会话的 `loadSession`）；轻量只读状态查询（`sessionStats`、`sessionContext`、`sessionTurnStatus`、`sessionTasks`、`sessionAgents`、`sessionHooks`、`activeWorkReporter`）**不会**唤醒冬眠会话。

### 7. ACP 子进程 `indexCache` 堆上限调优（`packages/core/src/services/session-transcript-reader.ts`）

- 新增 `configureSessionTranscriptIndexCacheLimits(limits)`（测试覆写仍保持最高优先级），在 `runAcpAgent()` 启动时将其配置为 `{ maxBytes: 16 * 1024 * 1024, oversizedMaxBytes: 64 * 1024 * 1024 }`。

## 约束与风险

- **信任与工作区隔离**：层次上下文缓存键涵盖规范化 `cwd`、`folderTrust`、`explicitOnly`、`includeDirectories`、`Storage.getGlobalQwenDir()` 与 `homedir()`，未信任目录绝不会复用已信任快照，不同 worktree 绝不会串用。
- **同 tick 与粗粒度文件系统修改**：50 ms 的 racy-mtime 防护叠加粒度感知的载入起始分离窗口（整秒时间戳最高 2 s，或时间戳自身的亚秒量化量子）保证同时间戳量子内的极速修改绕过缓存重读，绝不返回脏内容。
- **零数据丢失**：无持久化本地 `.jsonl` 的会话（关闭 `chatRecording`、写失败、存在未决工具调用或纯 managed sink）绝不冬眠。
- **水合延迟**：唤醒冬眠会话仅增加一次本地 `.jsonl` 读取（通常 5–40 ms），相对 LLM 首字延迟可忽略不计。

## 验证计划与验收标准

1. **独立主题单测**：
   - `git-status-cache.test.ts`：异步非阻塞、短 TTL 复用、单飞合并、`bypassCache`、多 `cwd` 隔离、非 git 目录处理。
   - `memory-bootstrap-cache.test.ts`：层次上下文缓存命中/失效、mtime/size/内容变更失效、`@import` 与 `.qwen/rules/` 变更失效、`folderTrust` / `bareMode` / worktree `cwd` / `HOME` 隔离、命中时 `InstructionsLoaded` 回调完整回放、结构化自动记忆文件校验缓存命中与增删改即时失效。
   - `client-closure-leak.test.ts`：基于 `--expose-gc` + `WeakRef` 证明修复 `startChat()` 后被 `setHistory([])` 替换的历史数组可被真实 GC 回收。
   - `idle-session-hibernation.test.ts`：完整资格守卫矩阵（运行中 prompt、pending permission、后台 agent/shell/monitor/workflow、计划 cron、写失败、未决工具调用、缺失文件、flush 期间 TOCTOU 活动）、冬眠内存释放、单飞透明水合与前导/压缩历史等价性、只读状态查询不唤醒以及底层文件缺失时 fail-closed。
2. **真实隔离 A/B 基准实测与变异见证**：
   - 在隔离 `HOME`（真实 `qwen-code` 仓库 + 1,762 个 auto-memory 文件）下交错对比基线 `d5c5d3df4627` 与本分支：`session/new` 冷/热与 legacy/structured 耗时、事件循环最大阻塞时长，以及 15 会话空闲后进程 RSS / V8 `heapUsed` / Major GC 次数。
   - 执行变异见证，验证单测能有效击杀关闭缓存、破坏隔离键、回退闭包修复与放宽冬眠守卫的变异体。
3. **全量仓库门禁**：
   - `npm run build && npm run typecheck`、相关 vitest 套件、`node scripts/ts-file-size-ratchet.mjs`、`eslint` 与 `prettier` 全部通过。
