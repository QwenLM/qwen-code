# Daemon 清理：托管更新 GC、工具结果与 Agent 工作树

> 语言：[English](./2026-12-10-daemon-auto-cleanup.md) | 简体中文

## 背景与动机

长期运行的 `qwen serve` Daemon 会在若干存储面上持续累积占用，而此前没有任何后台 pass 回收它们：

1. **托管 npm 更新版本无上界**：`~/.qwen/updates/npm/<launcherId>/versions/*` 无限保留每个下载过的发行版，频繁自动更新的 Daemon 会累积数 GB。
2. **过期的临时 Agent 工作树**：交互式清扫只在 `Config.initialize()` 期间按 30 天阈值触发，从不跨受信任的 Daemon 工作区周期性执行。
3. **过期的工具结果载荷**：`~/.qwen/tmp/<projectHash>/tool-results/*` 在 Daemon 侧没有回收。
4. **没有压力驱动的回收**：`/daemon/status` 早已暴露带滞回的文件系统指标（`runtime.diskSpace`，由 `disk-space-monitor.ts` 采样，#19842 合入），但没有任何机制把该信号转成清理动作。

### 与 Daemon housekeeping 引擎（#19848）的关系

会话相关的清扫——`file-history`、会话 `debug` 日志、`subagents`、空的 `~/.qwen/projects/*` 以及 OpenAI 日志——连同 LRU 空闲会话淘汰，均归属 #19848 落地的 housekeeping 引擎（`packages/cli/src/serve/daemon-housekeeping.ts`，由 `run-qwen-serve.ts` 装配；见[其设计文档](./2026-12-10-daemon-housekeeping-and-idle-eviction.zh-CN.md)）。本次改动**不重复实现它们**，只补齐该引擎未覆盖的三个类别及其运维控制面。两个控制器绝不清扫同一目录，各自保留自己的节流 marker。

## 范围与非目标

### 范围内

- 清理控制器（`packages/cli/src/serve/daemon-cleanup.ts`），按定时与磁盘压力触发，只覆盖三个类别：`tool-results`、`updates`、`agent-worktrees`，并以不跟随符号链接的方式统计字节。
- 由锁与跨进程 PID 租约保护的托管 npm 更新版本 GC（`pruneManagedNpmUpdateVersions`）。
- 进程级路由 `GET /daemon/cleanup`、`POST /daemon/cleanup`（支持 `dryRun` 预览与按类别过滤）与 CLI 命令 `qwen daemon cleanup`。
- `serve.cleanup` 下的用户/系统级设置（工作区设置不能覆盖 Daemon 级策略；配置读取失败时 fail-closed 关闭自动删除）。
- 单一来源的共享默认值（`packages/settings/src/config/serve-cleanup-defaults.ts`），由设置 schema、清理控制器与托管更新 GC 共同消费。
- 磁盘压力触发**复用已落地的 `disk-space-monitor.ts`** 作为唯一 `statfs` 采样器与唯一面向运维的磁盘指标，不新增第二个采样器、状态字段、告警族或 Overview 行。

### 非目标

- 任何已归属 #19848 引擎的清扫（见上），包括其活跃会话排除机制。
- 自动删除用户对话转录（`chats/*.jsonl`）、用户命名工作树或工作树快照。
- 空闲工作树的可丢弃产物剥离（`node_modules`/`dist`）与冷转录压缩。
- 磁盘临界时的 `ENOSPC` 写入准入拒绝。
- 可配置的百分比压力梯度；已落地监控器的滞回阈值仍是唯一策略。

## 架构与关键决策

### 1. 磁盘压力触发（唯一已落地采样器）

`disk-space-monitor.ts`（#19842）仍是唯一的 `statfs` 采样器与唯一磁盘状态面（`runtime.diskSpace`、`daemon_disk_low` / `daemon_disk_critical`）。`registerDaemonControlRoutes`（`daemon-maintenance.ts`）按监控器 cadence（`DISK_SPACE_SAMPLE_MS`）轮询 `getDiskSpaceSnapshot()` 并喂给 `cleanupController.notifyDiskPressure(snapshot)`。当快照 `enabled` 且等级为 `warning` 或 `critical` 时，控制器在启动延迟窗口与 30 分钟冷却约束下立即触发一次强制 pass。冷却时间戳在**强制读取设置之前**落定，因此关闭清理的 Daemon 不会在每次压力事件都重读并重新解析设置文件——而那正是磁盘已经吃紧的时刻。由于触发消费的就是运维看到的同一份快照，清理策略与展示结论不可能互相矛盾。

### 2. 托管 npm 更新版本 GC 与跨进程 PID 租约

`packages/cli/src/utils/managed-npm-update.ts` 的 `pruneManagedNpmUpdateVersions` 强制以下 fail-closed 不变量：

- 始终保留 `active.json` 指向的版本、被 pin 的运行版本（`QWEN_CODE_MANAGED_NPM_PIN`）、被活跃跨进程 PID 租约引用的版本、最新的 `keepVersions` 个 semver 版本（钳到 `>= 1`，默认 `2`），以及在 `minAgeMs`（默认 `24h`）内被修改过的版本目录。
- 长驻进程在 `<updateRoot>/<launcherId>/leases/<pid>[-<8hex>].json` 原子写入 version、PID、`pidNs`、`procStart`，退出时移除自身租约。**每个**托管版本 CLI 进程都会发布一份：npm wrapper 重新 stamp `QWEN_CODE_MANAGED_NPM_PIN` 之后，`runCliEntry` 调用一次 `ensureProcessManagedNpmVersionLease()`，因此运行旧版本的交互式会话与 Daemon（在 `daemon-maintenance.ts` 自行获取租约）受到同等保护。缺少这条接线时只有 `qwen serve` 持有租约，自动升级两次的 Daemon 可能删掉仍在运行的会话下一次懒加载 `import()` 要读的目录。该调用以「pin 的 version 非空」为门，普通 npm 安装绝不为此加载更新模块。只有同 PID namespace、同 boot 且进程已退出或启动令牌变化的记录才可证明已死；外国、缺失或不可读身份继续保护其版本。裸 PID 文件名仅在身份匹配时复用，否则用随机 8 位十六进制后缀避免覆盖。发布使用同目录原子硬链接，在不支持硬链接的文件系统（`EPERM`/`EOPNOTSUPP`/`ENOTSUP`/`ENOSYS`/`EXDEV`）回退为原子独占 `writeFile`（`wx`），并在回退中途失败时清理半写目标。发布与候选删除共享按版本隔离的锁（`leases/.prune-<version>`）：发布前复核目录身份，删除前复读 `active.json` 与租约。非 dry-run 清扫会回收超过 5 分钟的 `leases/.tmp-<pid>-<8hex>`。
- 与 `activateManagedNpmUpdate` 共用 `active.json` 上的 `proper-lockfile` 锁。争用（`ELOCKED`）、不可读 `active.json`/租约或锁失效会中止受影响删除并上报 `incomplete: true`。**任何**条目级失败——launcher 根或其 `versions` 目录无法检查、`versions` 路径不是真实目录（常规文件或软链）、launcher 或 `versions` 的 realpath 逃出包含性根，或版本目录、staging 目录、临时激活文件无法检查或删除——同样上报 `incomplete: true`（无法检查的 launcher 用 `managed_updates_unreadable`，删除失败用 `managed_updates_removal_failed`），使部分失败的清扫在下一个 tick 重试，而不会被 marker 封存一整个间隔。launcher 或 `versions` 目录已消失（`ENOENT`）仍是普通跳过。
- 不可解析或不可读的租约继续保护其版本（属主无法证明，且可能由外 namespace 进程持有），这会让该 launcher 的 pass 在文件存在期间一直未完成。由于树内没有任何机制能安全删除这种文件，pruner 会点名该租约路径与原因（`unparseable record`、`cannot read`、`resolves outside leases/` 等），使运维能修复或移除它，而不是看着一个永久被跳过却找不到原因的类别。该诊断走注入的 `onWarning` _sink_，由控制器接到 Daemon 日志：模块自身的 `debugLogger` 在没有活动会话时是空操作，而那正是 Daemon 清理所处的上下文，只写在那里会让该状况完全不可见。
- 每次删除前校验 `realpath` 严格位于 `updateRoot`、`versionsDir`、`leasesDir` 之内，并拒绝非真实目录的 `leases/`。每个新建 staging 目录写入 `.qwen-owner.json`（version、PID、`pidNs`、`procStart`）；立即回收要求该创建者在读取方 namespace/boot 下证明已死且文件名 PID 与 version 匹配。无法证伪的 staging 目录与临时激活文件（`active.json.<pid>[-<8hex>]`），包括跨重启、外 namespace 与早于属主机制的旧残留，在新鲜期内继续保留，超过 `max(minAgeMs, 24h)` 后回收。激活载荷只在临时阶段携带写入者身份，提升前重写回原四字段格式，最终 `active.json` 格式不变。

### 3. 清理控制器与信任边界

`createDaemonCleanupController` 在 `registerDaemonControlRoutes` 内运行（`hosted-harness` 模式跳过）：

- 通过 `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` 读取 `serve.cleanup`，使不受信任的工作区设置无法改动 Daemon 级策略。`serve.cleanup` 同时注册进 `WORKSPACE_RESTRICTED_SETTINGS`，因此设置它的工作区文件在合并期被剥离，并由与其他受限 `serve.*` 键相同的「已忽略」警告上报，Daemon 的工作区设置写入路由也拒绝它。设置无法加载或解析时，`resolveDaemonCleanupSettings` fail-closed 返回 `enabled: false`。
- `intervalHours` 必须是 `[1, 596]` 内的整数；`keepUpdateVersions` 与 `staleAgentWorktreeDays` 必须是 `>= 1` 的整数。小数、越界或非数值一律回落到内置默认值。596 是派生 `intervalMs` 仍低于 Node 32 位定时器上限（`2_147_483_647`）的最大整小时，因此配置的间隔绝不会溢出成 1 ms 忙循环。越界值现在回落到默认值，而此前是钳到该上限（约 24.8 天），因此用超大值近似「几乎不清理」的运维会得到默认 6 小时节奏。设置套件枚举了整个可接受区间，证明无需事后钳制。
- 定时 pass **从每次完成时刻**用 `setTimeout` 重新计时，使下一次落在上一次完成后的整间隔；若用等于节流新鲜期的固定周期，完成后的那一 tick 永远会被跳过。re-arm 用例同时钉住该间隔的下限与上限以及设置读取次数，使忙重试循环无法冒充已落地形态。
- `tool-results` 按运行时根划分：逐个清扫每个不同的工作区运行时根（`advanced.runtimeOutputDir` / `QWEN_RUNTIME_DIR`）与 Daemon 自身根，固定 24 小时阈值。扫描链路上任何非 `ENOENT` 失败——根目录、项目目录，或 `tool-results`/legacy-output 子目录——都计入 `errors` 并标记 `enumeration_incomplete`。可读子树内删除失败同样判为未完成，因为 `completed` 只描述根扫描。只回收 `tool-results/` 的直接文件子项，嵌套目录不动——这与当前所有写入方的扁平布局一致。
- `agent-worktrees` 仅在**受信任**工作区执行，并把每次清扫锚定在**仓库顶层**（`findGitRoot(workspaceCwd) ?? workspaceCwd`）——与工作树创建方（`enter_worktree`、`agent isolation:'worktree'`）及交互式清扫已采用的锚点一致。注册在 monorepo 子目录的工作区否则会去扫 `<subdir>/.qwen/worktrees/`（一个从未存在的路径）并认证一次完整 pass，而真实工作树持续堆积。它经运行时作用域读取器解析各自 `worktree.root`，并传入 `protectedWorkspaceCwds`（所有已注册工作区根，含非 `active` 条目）。每个受保护 cwd 用 `realpathNearestExistingAsync` 规范化——realpath 最深的已存在前缀再拼回缺失尾段——因此 agent 刚删掉叶子的 cwd 在软链前缀下仍能与 realpath 过的工作树基准比较相等；在那里回退字面量路径会判成「未受保护」并回收活跃工作区的检出。采用 `serve.cleanup.staleAgentWorktreeDays`（默认 **7 天**，独立于交互式 30 天阈值），保留既有 fail-closed 的脏工作区/未合并提交守卫。被运行时作用域读取器判为不可用的 `worktree.root` 会拒绝该工作区的清扫并计入 `errors`，因此本次 pass 不被认证。清扫器在**完全无法枚举**时（非法 root 值、包含性不安全、worktrees 目录不可读，或枚举前 `fs.access` 探测的非 `ENOENT` 失败——网络家目录上的 `EIO`/`ESTALE`），**以及在枚举成功之后单个条目失败时**——某个工作树的非 `ENOENT` `stat`/`realpath` 失败，`removeUserWorktree` 返回 `success: false`（例如 worktrees 目录可读可搜索但不可写，`git worktree remove` 无法 unlink 该条目），或保留下来的过期条目不可验证——缺少 `.git` 链接（失败移除留下的残留），或链接存在但不指向本仓库已注册的工作树（`.git` 文件指向已删除的 gitdir、被清理的 admin 目录、悬空软链），`worktreeHasWork` 会永久保留且回收器会拒绝，认证该次 pass 会无限期报告「干净清扫」。这些原本返回与「没有过期条目」逐字节同形的零计数，从而认证本次 pass 并写入 marker；控制器把该标志（以及任何抛出的失败）转成 `errors` 与 `skipped: enumeration_incomplete`，使静默的枚举失败绝不会认证本次 pass 或写入 marker。该探测上的 `ENOENT` 仍是普通的「不带 completed」结果。
- 跨进程节流使用按 Daemon 隔离的 `.daemon-cleanup-<workspaceHash>` marker（`runThrottledOnce`，默认启动 60s 后每 6h 一次）。按绑定的主工作区哈希取键，使共享同一 `$QWEN_HOME` 的两个 Daemon 不会互相饿死，而同一 Daemon 的多个进程共享该键与其单飞语义。任一类别被跳过的 pass **不**写 marker（节流分支与强制分支同规则），被跳过的工作在下一个 tick 重试。手动与压力触发立即执行并具单飞互斥（`DaemonCleanupInProgressError`）；变更 pass 进行中仍可做 dry-run 预览。
- 通过 `serveAppLifecycle.addAppDrain` 干净停机，同时释放本进程的托管版本租约。

### 4. 运维路由与 CLI 命令

- **路由归属**：`GET /daemon/cleanup` 与 `POST /daemon/cleanup` 均为**进程级**，经共享 `createPrimaryRuntimeCredentialGate` 限制在 primary listener + runtime credential（与 `/daemon/update` 一致），`POST` 额外经 `mutate({ strict: true })`。`hosted-harness` 模式只注册 update/status 路由。
- `POST /daemon/cleanup` 严格校验 `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }`（数组体、未知字段/类别、空数组返回 `400 invalid_cleanup_request`；标量 JSON 更早被 Daemon 的严格 body parser 以普通 `400` 拒绝；未解析的非 JSON 体（含 chunked）返回 `415`；并发变更返回 `409 cleanup_in_progress`）。路由测试 harness 挂载生产的 `installJsonBodyParser`，使这些期望匹配已落地的严格模式，而不是 Daemon 从不使用的 `strict: false` 解析器。响应携带 `cleanup`（报告）与 `cleanupStatus`（控制器快照）；磁盘读数仍在 `/daemon/status`（`runtime.diskSpace`），其就绪态投影新增 `runtime.cleanup`。
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` 发现本地目标、暴露不可读的发现记录、在联系端点前探测监听存活性（分别报告发现记录与令牌 sidecar 的删除失败），使用 `headersTimeout`/`bodyTimeout` 超过 10 分钟客户端截止时间的显式 undici dispatcher，并且只向身份已校验的 `auth: 'bearer'` 记录发送环境令牌 `QWEN_SERVER_TOKEN`（或持久化 sidecar 令牌）。Daemon 返回字段先校验后使用（含真实非 dry-run 响应携带的 populated `lastRun` 形状），字符串与路径打印前净化，`totalErrors > 0` **或所有请求类别都被跳过**时退出 `1`——锁争用的 updates 清扫会零错误地跳过，把这种结果报成「completed … 0 error(s)」会让追查磁盘占用的运维误以为回收已经跑过。该情形下文本汇总为 `Daemon cleanup incomplete (every category was skipped)`。响应体读取失败（含客户端自身的中止）报为请求失败，而不是塌缩成空体、把传输截断归咎于 Daemon 版本。产生不了有效类别名的参数在发现阶段之前即被拒绝，绝不退化为全量删除。
- 已落地的开发者文档覆盖该面：`docs/developers/qwen-serve-protocol.md` 记录两条路由、请求/响应形状、错误码、调度与节流契约、`runtime.cleanup` 投影（含其在 bootstrap 投影中的缺席）与 CLI 命令；`docs/developers/daemon-rest-api-reference.md` 在运维状态行索引这两个操作。两条路由不带能力标签——仅由 primary listener 与 runtime credential 把关。

## 验收标准

1. 清理控制器恰好拥有 `tool-results`、`updates`、`agent-worktrees`；它清扫的任何目录都不与 #19848 引擎重叠。
2. 定时与压力触发的 pass 回收过期工具结果、无引用托管发行版与过期干净工作树，同时保护活跃/pin/近期发行版、无法证明已死的租约、已注册工作区根与不受信任工作区；设置读取失败关闭自动删除；跳过类别的 pass 绝不写节流 marker。
3. `POST /daemon/cleanup` 的 `dryRun: true` 准确报告条目数与可回收字节且不删除文件、不改 `lastRun`，并在变更 pass 进行中仍可用。
4. `qwen daemon cleanup` 能在鉴权与开放本地 Daemon 上正常工作，拒绝向未校验监听者或 `auth: 'none'` 记录发送令牌，报告陈旧/不可达目标，并净化 Daemon 输出。
5. 所有改动包可构建、通过 typecheck、通过 `check-serve-boundary.mjs` 与 serve fast-path 闭包检查、不超 `ts-file-size-ratchet.json` 上限，并通过同目录单测。
