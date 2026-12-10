# Daemon 自动清理与磁盘压力监测

> 语言：[English](./2026-12-10-daemon-auto-cleanup.md) | 简体中文

## 背景与动机

长驻运行的 `qwen serve` Daemon 会在多个存储面上持续累积磁盘容量与 inode，但缺少统一的后台回收机制：

1. **既有 Housekeeping 仅接入交互式 CLI**：`startBackgroundHousekeeping`（`packages/cli/src/services/housekeeping/scheduler.ts`）仅在交互式 TUI 启动时执行，纯 `qwen serve` / Web Shell / ACP 主机从不清理 `file-history`、会话 `debug` 日志、多工作区 `subagents` 以及 `~/.qwen/projects/*` 空壳目录。
2. **托管 npm 自更新旧版本无回收**：`~/.qwen/updates/npm/<launcherId>/versions/*` 永久保留每一次下载的版本目录，频繁自更新的 Daemon 很容易累积数 GB 占用。
3. **过期临时 Agent Worktree 清理滞后**：`cleanupStaleAgentWorktrees` 仅在 `Config.initialize()` 时按 30 天阈值触发，Daemon 自身不会跨已注册工作区周期回收。
4. **缺少磁盘与 Inode 压力观测**：`/daemon/status` 已具备内存压力模型（`daemon_memory_pressure`），但没有通过 `statfs` 采集磁盘空间与 inode 余量，导致问题直到撞上 `ENOSPC` 才暴露。

本设计覆盖第一阶段（P1）：零数据损失的安全自动清理、磁盘/inode 压力监测、托管自更新旧版本 GC，以及支持 `dryRun` 预览的 API 与 CLI 入口。

## 范围与非目标

### 本期范围（Phase 1）

- 磁盘空间与 inode 压力监测（`daemon-disk-pressure.ts`），同时接入完整运行时与冷启动 bootstrap 两条 `GET /daemon/status` 构造路径，并在超阈值时上报 `daemon_disk_pressure` 告警。
- 统一 Daemon Housekeeping 调度控制器（`daemon-housekeeping.ts`），支持周期调度与磁盘压力提前触发，覆盖 7 类安全清理：`empty-projects`、`file-history`、`debug-logs`、`subagents`、`tool-results`、`updates`、`agent-worktrees`。
- 带锁与多重保护的托管 npm 自更新旧版本 GC（`pruneManagedNpmUpdateVersions`）。
- 进程级运维路由 `GET /daemon/cleanup` 与 `POST /daemon/cleanup`（支持 `dryRun` 预览与按类筛选）以及 CLI 子命令 `qwen daemon cleanup`。
- 用户/系统级配置项 `serve.cleanup`（工作区配置不可覆盖 Daemon 级保留策略）。

### 非目标（留待后续阶段）

- 自动删除普通用户对话转录（`chats/*.jsonl`）、用户命名 worktree 或 worktree 快照。
- 空闲 worktree 可重建构建产物瘦身（`node_modules`/`dist`）与冷转录无损压缩。
- `critical` 磁盘压力下的 `ENOSPC` 写入准入拒绝。

## 架构与关键决策

### 1. 磁盘与 Inode 压力监测

`packages/cli/src/serve/daemon-disk-pressure.ts` 与 `daemon-memory-pressure.ts` 保持同构：

- 采集 `Storage.getGlobalQwenDir()` 与全部已注册工作区目录，按文件系统设备号 `stat().dev` 去重（目标路径尚未创建时向上回溯至最近存在祖先目录），同一挂载点上的多个工作区只调用一次 `statfs`。
- 统计非 root 可用空间（`bavail * bsize`）与可用 inode（`ffree / files`，当 `files === 0` 时优雅跳过 inode 维度）。
- 将每个挂载点划分为 `normal`、`soft`、`hard`、`critical` 四级：结合使用率阈值（容量 `85%` / `92%` / `97%`；inode `85%` / `90%` / `95%`）与绝对余量下限（`10 GiB` / `5 GiB` / `2 GiB`），且绝对余量下限仅在总容量大于下限 2 倍的卷上生效，避免在小容量容器盘上误报。
- 对用户传入的阈值做单调归一化（使用率满足 `soft <= hard <= critical`，绝对余量满足 `soft >= hard >= critical`）。
- 在 `buildDaemonStatusResponse` 与 `run-qwen-serve.ts` 的冷启动 bootstrap `/daemon/status` 响应中统一透出 `runtime.disk` 与 `daemon_disk_pressure`（`severity: 'warning'`），并同步更新 `DaemonStatusDialog.tsx` 中的 `SUMMARY_REDERIVED_ISSUE_CODES`，确保恢复健康后 summary 轮询能自动清除告警。

### 2. 共享 Housekeeping 原语（`@qwen-code/serve`）

将 `cleanup.ts` 与 `throttledOnce.ts` 从 `packages/cli/src/utils/housekeeping/` 迁移至 `packages/serve/src/support/utils/housekeeping/`，原路径保留纯透传 re-export，严格遵守 `scripts/check-serve-boundary.mjs` 且不扩增白名单。core 的三个清理器（`cleanupEmptyProjectDirs`、`cleanupOldToolResults`、`cleanupStaleAgentWorktrees`）与 serve-support 清理器均补充向后兼容的 `dryRun`（以及按需启用的 `measureBytes`），原有默认返回值结构保持不变。

### 3. 托管 npm 自更新旧版本 GC

`packages/cli/src/utils/managed-npm-update.ts` 中的 `pruneManagedNpmUpdateVersions` 坚持 fail-closed 原则：

- 始终保留 `active.json` 指向版本、当前进程固定版本（`QWEN_CODE_MANAGED_NPM_PIN`）、最新的 `keepVersions` 个 semver 版本（下限钳制为 `>= 1`，默认 `2`），以及修改时间在 `minAgeMs`（默认 24 小时宽限期）内的版本目录，保护近期启动仍在运行的旧会话进程。
- 若磁盘上存在 `active.json` 但无法读取或 JSON 损坏，直接跳过该 launcher，避免误删当前活跃版本。
- 与 `activateManagedNpmUpdate` 共用同一把 `active.json` 的 `proper-lockfile` 锁（遇 `ELOCKED` 争用直接跳过，锁失效时中止后续删除）。
- 每次删除前均校验 `realpath` 严格位于 `updateRoot` 与 `versionsDir` 之内，并顺带清理死 PID 遗留的孤儿 `.staging` 目录。

### 4. Daemon Housekeeping 控制器与信任边界

`packages/cli/src/serve/daemon-housekeeping.ts` 由 `registerDaemonControlRoutes` 装配（在 `hosted-harness` 模式下跳过）：

- 通过 `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` 读取 `serve.cleanup` 与 `general.cleanupPeriodDays`，确保未受信任工作区配置无法篡改 Daemon 级保留策略。
- 在 `file-history`、`debug-logs`、`subagents` 清理中自动排除全部已注册工作区的活跃 sessionId；在 `empty-projects` 清理中排除全部已注册工作区及其派生项目目录。
- `agent-worktrees` 仅扫描**受信任**工作区并使用各自解析的 `worktree.root`，沿用 fail-closed 的脏工作区/未合并提交保护。
- 定时任务（启动延迟 60 秒，默认每 6 小时）通过 `.daemon-housekeeping` marker（`runThrottledOnce`）跨进程节流；手动清理与磁盘压力触发（30 分钟冷却）立即执行，并通过单飞互斥锁（`DaemonCleanupInProgressError`）防止并发写清理重叠。
- 停机时通过 `serveAppLifecycle.addAppDrain` 与 `app.locals['cleanupDaemonMaintenance']` 双路优雅排空。

### 5. 运维路由与 CLI 子命令

- **路由归属**：`GET /daemon/cleanup` 与 `POST /daemon/cleanup` 均为 **process-global** 路由，仅允许 primary listener + runtime credential 访问（与 `/daemon/update` 对齐），`POST` 额外经过 `mutate({ strict: true })`。
- `POST /daemon/cleanup` 严格校验 `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }`（未知字段、非法类型、空数组或未知类别返回 `400`，并发执行返回 `409 cleanup_in_progress`），并在非 `dryRun` 清理后立即刷新磁盘采样。
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` 自动发现本地 Daemon，在读取持久化 bearer token 前校验监听进程身份，调用 `POST /daemon/cleanup` 并输出表格摘要或 JSON 结果。

## 验收标准

1. `GET /daemon/status` 返回 `runtime.disk` 与 `runtime.housekeeping`，且仅当磁盘容量或 inode 超阈值时发出 `daemon_disk_pressure` 告警。
2. 定时与磁盘压力触发的清理覆盖全部 7 个类别，同时完整保护活跃会话、已注册工作区、活跃/固定/宽限期内的更新版本以及未受信任工作区。
3. `POST /daemon/cleanup` 在 `dryRun: true` 下准确统计可清理数量与字节数，不删除任何文件且不改写 `lastRun`。
4. `qwen daemon cleanup` 在鉴权与免鉴权本地 Daemon 下均正常工作，且拒绝向未校验身份的监听者发送持久化令牌。
5. 受影响包全部构建、类型检查、`check-serve-boundary.mjs`、`ts-file-size-ratchet` 与配套单元测试均通过。
