# Daemon 自动清理与磁盘压力监测

> 语言：[English](./2026-12-10-daemon-auto-cleanup.md) | 简体中文

## 背景与动机

长驻运行的 `qwen serve` Daemon 会在多个存储面上持续累积磁盘容量与 inode，但缺少统一的后台回收机制：

1. **既有 Housekeeping 仅接入交互式 CLI**：`startBackgroundHousekeeping`（`packages/cli/src/services/housekeeping/scheduler.ts`）仅在交互式 TUI 启动时执行，纯 `qwen serve` / Web Shell / ACP 主机从不清理 `file-history`、会话 `debug` 日志、多工作区 `subagents` 以及 `~/.qwen/projects/*` 空壳目录。
2. **托管 npm 自更新旧版本无回收**：`~/.qwen/updates/npm/<launcherId>/versions/*` 永久保留每一次下载的版本目录，频繁自更新的 Daemon 很容易累积数 GB 占用。
3. **过期临时 Agent Worktree 清理滞后**：`cleanupStaleAgentWorktrees` 仅在 `Config.initialize()` 时按 30 天阈值触发，Daemon 自身不会跨已注册工作区周期回收。本设计新增的 Daemon 清理使用独立的可配置保留窗口（`serve.cleanup.staleAgentWorktreeDays`，默认 **7 天**），与交互式 30 天阈值互不影响。
4. **缺少压力驱动的回收**：`/daemon/status` 已经通过 `disk-space-monitor.ts`（#19842 合入）以 `statfs` 采集并透出带迟滞的磁盘指标（`runtime.diskSpace` 与 `daemon_disk_low` / `daemon_disk_critical`），但没有任何机制把该信号转化为后台清理，Daemon 可能长期处于低磁盘状态直到人工介入。

本设计覆盖第一阶段（P1）：按保守保留期限与 fail-closed 规则执行的自动清理、由既有磁盘指标驱动的压力清理、托管自更新旧版本 GC，以及支持 `dryRun` 预览的 API 与 CLI 入口。

## 范围与非目标

### 本期范围（Phase 1）

- 磁盘压力触发的清理**复用既有的 `disk-space-monitor.ts`** 作为唯一 `statfs` 采样器与唯一面向操作者的磁盘指标（`runtime.diskSpace`、`daemon_disk_low` / `daemon_disk_critical`）。不新增第二个采样器、状态字段、告警族或 Overview 行；Housekeeping 控制器轮询共享快照，在其报告 `warning` 或 `critical` 时触发清理。
- 统一 Daemon Housekeeping 调度控制器（`daemon-housekeeping.ts`），支持周期调度与磁盘压力提前触发，覆盖 7 类安全清理：`empty-projects`、`file-history`、`debug-logs`、`subagents`、`tool-results`、`updates`、`agent-worktrees`（均准确统计不跟随软链的回收字节数）。
- 带激活锁与跨进程 PID 租约保护的托管 npm 自更新旧版本 GC（`pruneManagedNpmUpdateVersions`）。
- 进程级运维路由 `GET /daemon/cleanup` 与 `POST /daemon/cleanup`（支持 `dryRun` 预览与按类筛选）以及 CLI 子命令 `qwen daemon cleanup`。
- 用户/系统级配置项 `serve.cleanup`（工作区配置不可覆盖 Daemon 级保留策略；配置读取或解析失败时按 fail-closed 禁用自动删除）。
- 单点共享默认值模块（`packages/serve/src/support/config/serve-cleanup-defaults.ts`），供配置 schema、清理控制器与更新 GC 统一引用。

### 非目标（留待后续阶段）

- 自动删除普通用户对话转录（`chats/*.jsonl`）、用户命名 worktree 或 worktree 快照。
- 空闲 worktree 可重建构建产物瘦身（`node_modules`/`dist`）与冷转录无损压缩。
- `critical` 磁盘压力下的 `ENOSPC` 写入准入拒绝。
- 可配置的使用率压力分级。既有 disk-space 监控器的迟滞余量/inode 阈值是唯一策略；本次不引入与之竞争的第二套分级。

## 架构与关键决策

### 1. 磁盘压力触发（复用唯一既有采样器）

`disk-space-monitor.ts`（#19842）仍是唯一的 `statfs` 采样器与唯一的磁盘状态面。它按文件系统设备号去重目标，统计非 root 可用空间与 inode，并以迟滞方式将每个挂载点分级为 `ok` / `warning` / `critical`，通过 `buildDaemonStatusResponse` 与冷启动 bootstrap `/daemon/status` 两条路径透出 `runtime.diskSpace` 与 `daemon_disk_low` / `daemon_disk_critical`，并由 Web Shell `DaemonStatusDialog`（Overview 行 + `DiskSpaceDiagnosticsCard`）渲染。

`registerDaemonControlRoutes`（`daemon-maintenance.ts`）按监控器采样周期（`DISK_SPACE_SAMPLE_MS`）轮询 `getDiskSpaceSnapshot()` 并喂给 `housekeeping.notifyDiskPressure(snapshot)`。当快照 `enabled` 且等级为 `warning` 或 `critical` 时，控制器在启动宽限期与 30 分钟冷却约束下立即触发一次（强制）清理。由于触发消费的是操作者所见的同一份快照，清理策略与展示结论对同一挂载点绝不可能相互矛盾。

### 2. 共享 Housekeeping 原语（`@qwen-code/serve`）

将 `cleanup.ts` 与 `throttledOnce.ts` 从 `packages/cli/src/utils/housekeeping/` 迁移至 `packages/serve/src/support/utils/housekeeping/`，原路径保留纯透传 re-export，严格遵守 `scripts/check-serve-boundary.mjs` 且不扩增白名单。`getCutoffDate` 对非有限 `nowMs` 输入做防御，同时保留对超大保留天数的 `MIN_DATE_MS` 下限钳制。core 的三个清理器（`cleanupEmptyProjectDirs`、`cleanupOldToolResults`、`cleanupStaleAgentWorktreesWithStats`）与 serve-support 清理器均补充向后兼容的 `dryRun`（以及按需启用且绝不跟随软链的 `measureBytes`），原有默认返回值结构保持不变。调试日志清理谓词（`isDebugLogSessionStem`，与交互式调度器共享）在内部会话 UUID 之外还接受固定的 `transcript-replay` / `workspace-mcp-discovery` / `daemon-transcript-replay` / `mcp-reconnect` 词干，使这些只追加日志在 Daemon 主机上同样被回收。

### 3. 托管 npm 自更新旧版本 GC 与跨进程 PID 租约

`packages/cli/src/utils/managed-npm-update.ts` 中的 `pruneManagedNpmUpdateVersions` 坚持 fail-closed 原则：

- 始终保留 `active.json` 指向版本、当前进程固定版本（`QWEN_CODE_MANAGED_NPM_PIN`）、所有存活跨进程 PID 租约引用的版本、最新的 `keepVersions` 个 semver 版本（下限钳制为 `>= 1`，默认 `2`），以及修改时间在 `minAgeMs`（默认 24 小时宽限期）内的版本目录。
- 长驻进程（Daemon、交互式 CLI、非交互式 ACP Agent）在 `<updateRoot>/<launcherId>/leases/<pid>[-<8hex>].json` 原子写入版本、PID、`pidNs` 与 `procStart`，退出时移除自身的租约。只有同 PID namespace、同 boot 且进程已退出或启动令牌已变化的记录才可证明旧属主已死；其它 namespace、boot、缺失身份字段或读取失败的记录一律继续保护对应版本，不提前按本机 PID 删除文件。仅在原裸文件名记录身份与当前进程一致时复用；其它情况另写后缀文件，以同目录原子 hard link 发布，并在不支持硬链接的文件系统（`EPERM`/`EOPNOTSUPP`/`ENOTSUP`/`ENOSYS`/`EXDEV`）上自动回退为原子独占写入（`writeFile(..., { flag: 'wx' })`），保留 `EEXIST` 后缀重试语义而不覆盖竞争者。租约发布与候选版本删除共享按版本隔离的锁（`leases/.prune-<version>`）：发布前复核目录身份，删除前复读 `active.json` 与 `leases/`。超过 5 分钟的遗留租约临时文件 `leases/.tmp-<pid>-<8hex>` 在非 dry-run 清理中被自动回收。
- 与 `activateManagedNpmUpdate` 共用同一把 `active.json` 的 `proper-lockfile` 锁。遇 `ELOCKED` 争用、不可读 `active.json`/租约或锁失效时中止受影响删除并上报 `incomplete: true`，由 Daemon 标记该类跳过且不写入节流 marker。任一条目级失败（版本目录、staging 目录或临时激活文件无法检查或删除）同样以 `managed_updates_removal_failed` 上报 `incomplete: true`，使部分失败的清扫在下一个 tick 重试，而不会被 marker 封存一整个间隔。
- 每次删除前均校验 `realpath` 严格位于 `updateRoot`、`versionsDir` 与 `leasesDir` 之内。每个新创建的 staging 目录均写入 `.qwen-owner.json` 创作者记录，包含 version、PID、`pidNs` 与 `procStart`。只有目录内记录与文件名 PID/版本一致，且能证明创作者在读取方的 namespace/boot 下已死，才允许立即回收；确认存活的本地属主绝不删除，且别处同 PID 租约不能替代目录自身归属。无法本地证伪的 staging 目录与激活临时文件 `active.json.<pid>[-<8hex>]`（含跨重启旧 boot、外 PID namespace 或早于属主记录机制的旧版残留）在新鲜期内继续保留，超过保守年龄界（`>= max(minAgeMs, 24h)`，远超 `npm install` 的 10 分钟硬超时）后自动回收。激活临时文件在临时阶段携带写入者身份，并在提升为正式 `active.json` 前恢复原有四字段内容，保证最终指针格式不变。

### 4. Daemon Housekeeping 控制器与信任边界

`packages/cli/src/serve/daemon-housekeeping.ts` 由 `registerDaemonControlRoutes` 装配（在 `hosted-harness` 模式下跳过）：

- 通过 `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` 读取 `serve.cleanup` 与 `general.cleanupPeriodDays`，确保未受信任工作区配置无法篡改 Daemon 级保留策略。若配置无法加载或解析，`resolveDaemonCleanupSettings` 按 fail-closed 返回 `enabled: false`，绝不退化为默认开启删除。
- `intervalHours` 校验范围为 `[1, 596]`，派生的 `intervalMs` 钳制到 Node 32 位定时器上限（`2_147_483_647`），确保再大的配置间隔也不会让 `setInterval`/`setTimeout` 溢出成 1 毫秒忙循环。
- 定时任务在每次清理完成后用 `setTimeout` 重新计时（而非固定 `setInterval`），使下一次清理落在上一次完成后的整整一个间隔。若固定周期恰好等于跨进程节流的新鲜度窗口，完成后的下一个 tick 必然被跳过，实际频率会减半。
- 在 `file-history`、`debug-logs`、`subagents` 清理中自动排除全部已注册工作区的活跃 sessionId；在 `empty-projects` 清理中排除全部已注册工作区及其派生项目目录。若任一已注册工作区无法枚举其活跃会话，或任一工作区条目处于非 `active` 状态（`draining`、`transitioning` 或保留了旧运行时的 `blocked`），这三类会话相关清理整体跳过（`session_enumeration_unavailable`），每次进入不可枚举状态记录一条去重 warn 日志（恢复正常后重置），绝不带着不完整的排除集执行删除。由于存储根跨进程共享，排除集同时并入：（1）机器级 `$QWEN_HOME/sessions/` 注册表中的活跃会话（遇不可读或未知高版本 schema 时 fail-closed），（2）本 Daemon 各运行时根下 `tmp/session-writer-locks/<sid>.lock` 中的存活写锁，以及（3）面向全局 `file-history` 时额外并入默认 `$QWEN_HOME` 写锁与兄弟 Daemon 发布在 `$QWEN_HOME/tmp/daemon-runtime-bases/` 的外部运行时根（遇损坏记录或外 namespace 不可见本地路径时 fail-closed）。写锁检查复用 `SessionWriterLease` 的 canonical 路径、完整 schema 校验、文件名与 `session_id` 绑定、host/PID namespace 隔离与进程启动身份核对；畸形或不可读锁通过 `SessionWriterUnavailableError` 触发 fail-closed，跳过受影响的会话清理且不写入完成 marker。sealed 锁不再保护旧产物。配置保留期小于 1 天时，三类会话清理全部以 `session_retention_too_short` 跳过且不写 marker。`file-history`、`debug-logs`、`subagents` 与 `tool-results` 在根目录 `readdir` 遇非 `ENOENT` 错误时计入 `errors` 并标记未完成，防止误盖节流 marker。空项目目录与 tool results 另有独立固定的 24 小时清理阈值，不受 `general.cleanupPeriodDays` 调控。
- `debug-logs` 与 `tool-results` 按运行时根目录划分：控制器逐个清理每个不同的工作区运行时根（`advanced.runtimeOutputDir` / `QWEN_RUNTIME_DIR`）以及 Daemon 自身的根目录，使配置了独立运行时根的工作区也被回收，而不是静默报告 `removed: 0`。`file-history` 保持单一全局清理（它读取 `Storage.getGlobalQwenDir()`，而非运行时根）。
- `agent-worktrees` 仅扫描**受信任**工作区并使用各自解析的 `worktree.root`，传入所有已注册工作区路径 `protectedWorkspaceCwds`（经 `realpath` 规范化）以保护位于 worktree 内的活跃工作区且不豁免其过期兄弟副本，按 `serve.cleanup.staleAgentWorktreeDays`（默认 **7 天**）保留窗口清理，沿用 fail-closed 的脏工作区/未合并提交保护，并通过 `cleanupStaleAgentWorktreesWithStats({ measureBytes: true })` 准确报告回收/可回收字节数。清扫抛错的工作区计入 `errors` 并上报 `skipped: enumeration_incomplete`，使失败的 worktree 清扫绝不写入节流 marker。dry-run 预览记录 `would remove N`，绝不声称发生了并未执行的删除。
- 定时任务（启动延迟 60 秒，默认每 6 小时）通过按 daemon 区分的 `.daemon-housekeeping-<workspaceHash>` marker（`runThrottledOnce`）跨进程节流。marker 以绑定主工作区的哈希命名，使多个共享同一 `$QWEN_HOME` 的 daemon 不会互相饿死对方的计划清理——若使用全机唯一 marker 并按完成时刻重臂，后来的 daemon 会永久 `throttled_fresh`。同一 daemon 的进程共享该键，保留跨进程单飞与新鲜度窗口。任一类别被跳过（含项目根枚举失败，或任一非 `active` 工作区条目——`draining`、`transitioning` 或 `blocked`）的定时清理会返回未完成结果，从而**不**写入 marker，被跳过的类别在下一个 tick 重试；强制（手动/压力）分支在写入 marker 前应用同一规则。手动清理与磁盘压力触发（30 分钟冷却且遵守启动宽限期）立即执行，并通过单飞互斥锁（`DaemonCleanupInProgressError`）防止并发写清理重叠。
- 停机时通过 `serveAppLifecycle.addAppDrain` 优雅排空并释放本进程的更新版本租约。

### 5. 运维路由与 CLI 子命令

- **路由归属**：`GET /daemon/cleanup` 与 `POST /daemon/cleanup` 均为 **process-global** 路由，通过共享的 `createPrimaryRuntimeCredentialGate` 谓词限制在 primary listener + runtime credential 访问（与 `/daemon/update` 对齐），`POST` 额外经过 `mutate({ strict: true })`。`hosted-harness` 模式只注册 update/status 路由，不注册两个 cleanup 端点。
- `POST /daemon/cleanup` 严格校验 `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }`（非对象请求体、未知字段、非法类型、空数组或未知类别返回 `400`，未解析的非 JSON 请求体返回 `415`，并发执行返回 `409 cleanup_in_progress`）。磁盘读数统一位于 `/daemon/status`（`runtime.diskSpace`）；清理响应只携带清理报告与 housekeeping 状态。
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` 自动发现本地 Daemon，输出不可读发现记录的原因，在联系端点前探测监听存活性（发现记录删除与令牌 sidecar 删除分别捕获报错），配置 `headersTimeout`/`bodyTimeout` 超过 10 分钟客户端截止时间的显式 undici dispatcher，并且仅向身份已校验的 `auth: 'bearer'` 记录发送环境令牌 `QWEN_SERVER_TOKEN`（或持久化 sidecar 令牌）——绝不向 `auth: 'none'` 记录或未校验身份的监听者发送。Daemon 返回的清理字段在使用前校验、字符串与路径打印前净化；当 `totalErrors > 0` 时，普通文本与 `--json` 模式均以退出码 `1` 结束。显式传入但没有有效类别的参数（裸 `--category`、空展开值或只含空项的数组）在发现 Daemon 之前即被拒绝，绝不会退化成全部类别的真实清理。

## 验收标准

1. `GET /daemon/status` 在冷启动 bootstrap 与运行时就绪两条响应上均返回唯一的既有磁盘指标 `runtime.diskSpace`，并在运行时就绪后补充 `runtime.housekeeping`（bootstrap 响应早于控制器创建），由共享监控器发出 `daemon_disk_low` / `daemon_disk_critical`；不引入第二个磁盘字段或告警族。
2. 定时与磁盘压力触发的清理覆盖全部 7 个类别，同时按上述 registry 与 writer lease 边界保护可证明存活的会话，保留活跃、固定、近期版本及无法证明已死的租约版本，并保护已注册和未受信任工作区；配置读取失败时禁用自动删除；存在跳过类别的清理不写入节流 marker。
3. `POST /daemon/cleanup` 在 `dryRun: true` 下准确统计可清理数量与字节数（包含 `agent-worktrees`），不删除任何文件且不改写 `lastRun`。
4. `qwen daemon cleanup` 在鉴权与免鉴权本地 Daemon 下均正常工作，拒绝向未校验身份的监听者或 `auth: 'none'` 记录发送环境/持久化令牌，报告陈旧/不可达目标，并净化 Daemon 返回的输出。
5. 受影响包全部构建、类型检查、`check-serve-boundary.mjs`、serve fast-path bundle 闭包检查、`ts-file-size-ratchet` 与配套单元测试均通过。
