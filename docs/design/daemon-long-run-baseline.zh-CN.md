# Daemon 长跑稳定性基线（S1–S4）

[English](daemon-long-run-baseline.md) | [简体中文](daemon-long-run-baseline.zh-CN.md)

状态：已实现（本地集成分支；待发布验证）
日期：2026-12-17

## 问题陈述

在高并发长跑场景（20+ 注册工作区、几十路并发会话/子会话）下，`qwen serve` daemon 存在四类静默退化问题，常导致运行 1–3 天内发生非计划中断或宿主机资源耗尽：

1. **非 loopback 监听 URL 下的日志自毒刷屏**：启用 Live Host discovery 且对外宣告的监听 URL 非 loopback（如 `--hostname 0.0.0.0`，HTTPS 或 HTTP 均会触发）时，`writeLiveDiscoveryFile` 会将其拒绝为永久性配置错误，但 `packages/cli/src/serve/run-qwen-serve.ts` 中的 `publishLiveDiscovery` 仍每 5 秒无限重试（24 小时产出 11,000+ 条重复 `WARN`），淹没真实故障日志。
2. **大盘磁盘水位盲区与 worktree 失控克隆**：`packages/cli/src/serve/disk-space-monitor.ts` 的 `computeByteThresholds` 将字节阈值死封顶在 `Math.min(5 GiB, 10%)` / `Math.min(1 GiB, 2%)`。在 2 TB 磁盘上，剩余空间跌至 <2%（约 18–28 GB）时 `diskSpace.level` 仍报 `ok`，既不告警也不触发压力清理；同时 `create_sub_session`（`isolation: "worktree"`）在磁盘临界状态下仍会持续新建数 GB 的隔离 worktree。
3. **运行时残留漏清与存储黑盒**：`daemon-housekeeping.ts` 未覆盖死 PID 的 `daemon-*.json` 发现文件、过期 `updates/npm/*/leases/*.json` 租约及陈旧 `logs/runs/*` 目录；运维侧也缺少只读接口快速定位大体积 worktree、可重建构建缓存（`node_modules`/`dist`）、超大 transcript 与备份文件。
4. **内核资源与 RPC 劣化下的 `/daemon/status` 假绿**：`inotify` watch 耗尽（如 `max_user_watches=8192`）、进程 FD 使用率、daemon 进程树总 RSS 以及 ACP 控制面 RPC 超时率未纳入 `/daemon/status` `issues[]`。

## 目标与范围边界

### 本批范围（第一批：S1–S4）

- **S1**：遇到永久性 Live Host discovery 配置错误时立即终止 5 秒重试循环，单进程仅告警一次；保留瞬时 I/O 错误与 `LiveDiscoveryOwnerActiveError` 的既有重试语义。
- **S2**：在保持小盘比例门槛不变的前提下，让大盘字节阈值平滑上浮到合理封顶；并在 `diskSpace.level === 'critical'` 时拒绝 `isolation: "worktree"` 的子会话创建（`code: 'disk_space_critical'`）。
- **S3**：新增具备 symlink 防护的运行时卫生清扫（过期发现文件、死 PID 更新租约、陈旧运行日志目录）并接入 `daemon-housekeeping.ts`；新增有界只读接口 `GET /daemon/storage/inventory`。
- **S4**：新增异步宿主机资源上限监控（`fd`、`inotify`、`processTree` RSS、`acpControlRpc` 超时率），完成 `/daemon/status`、`packages/acp-bridge`、`packages/sdk-typescript` 与 Web Shell `SUMMARY_REDERIVED_ISSUE_CODES` 全链路接线。

### 明确不在范围内

- 普通 `POST /session` 与非 worktree `create_sub_session` 在磁盘 critical 下继续保持 advisory（保证用户仍可打开普通会话执行清理，由 `server-default-bridge-wiring.disk-admission.test.ts` 钉死）。
- 不修改 `DAEMON_CLEANUP_CATEGORIES` 既有三元联合类型（`tool-results`、`updates`、`agent-worktrees`），避免破坏既有 SDK/Web Shell 清理契约。
- 第二批能力（ACP 子进程主动轮换、工具子进程 cgroup/进程组隔离、回合无进展 stall watchdog、`POST /daemon/drain`、systemd/launchd 服务安装器）留待后续批次。

## 方案与设计决策

### S1：Live Host Discovery 永久配置错误熔断

- `packages/cli/src/serve/live/discovery.ts` 导出 `LiveDiscoveryPermanentError`（并保留 `LiveDiscoveryConfigurationError` 兼容别名），承载永久性校验失败（非 loopback HTTP URL、非法字段/协议版本、超长记录）；读取落盘记录仍包装为 `LiveDiscoveryStateError`。
- `packages/cli/src/serve/run-qwen-serve.ts` 通过 `recordLiveDiscoveryPublishFailure` 分类发布失败：永久错误会回滚本轮部分发布、清空 `pendingLiveDiscoveryBaseDirs` 终止 5 秒重试，并保证单进程只记一条降级 WARN。

### S2：大盘磁盘阈值校准与临界 Worktree 熔断

- `packages/cli/src/serve/disk-space-monitor.ts` 的 `computeByteThresholds(totalBytes)` 保留小盘比例，并将大盘门槛连续平滑上浮至封顶（`warnEnter` 最高 50 GiB / `warnExit` 60 GiB；`critEnter` 最高 20 GiB / `critExit` 25 GiB）：

| 磁盘总容量 | `warnEnter` | `warnExit` | `critEnter` | `critExit` |
| ---------- | ----------: | ---------: | ----------: | ---------: |
| 20 GiB     |       2 GiB |    2.4 GiB |     400 MiB |    600 MiB |
| 100 GiB    |       5 GiB |      6 GiB |       2 GiB |      3 GiB |
| 500 GiB    |      25 GiB |     30 GiB |      10 GiB |     15 GiB |
| 2 TiB      |      50 GiB |     60 GiB |      20 GiB |     25 GiB |
| 10 TiB     |      50 GiB |     60 GiB |      20 GiB |     25 GiB |

- `packages/cli/src/serve/create-sub-session.ts` 仅在 `info.isolation === 'worktree'` 且磁盘快照为 `enabled && level === 'critical'` 时拒绝启动，抛出 `SubSessionLaunchRefusal`（`code: 'disk_space_critical'`）。该拒绝经由子会话启动路径（ACP 工具与本地子会话路由）透出；daemon-link 启动请求不携带 `isolation` 且会更早拒绝远端 worktree 隔离，因此 daemon-link 不为该 code 定义 HTTP 状态映射。

### S3：运行时卫生清扫与有界存储盘点

- `packages/cli/src/serve/daemon-runtime-hygiene.ts` 提供三项支持 `AbortSignal` 与 `dryRun`、内置 symlink 与 `fs-safety` 祖先校验的安全清扫函数：
  - `cleanupStaleDaemonDiscoveryFiles`：跳过 symlink 的 `daemonDir`；仅在 `daemon-<port>.json` 记录的 PID 非当前进程、已死亡（`ESRCH`，`EPERM` 视作存活）、mtime 超宽限期且记录的 `pidNamespace`（若有）与本进程命名空间一致时删除。
  - `cleanupStaleUpdateLeases`：用 `fs-safety` 对受管 qwen 根目录校验 `updatesDir` 根与祖先，跳过 symlink 的 `updates/npm` 或 `updates` 路径；仅清理确认 PID 已死的 `updates/npm/*/leases/*.json`，绝不触碰 `active.json` 与 `versions/`。
  - `cleanupOldRunLogDirs`：清理超期的 `logs/runs/*` 目录，同时保护 `logs/latest` 软链指向目标、跳过 symlink，并保护名称带 `-p<pid>` 后缀且对应进程仍存活的运行目录。
- 通过独立 `runIsolatedSweep` + `runThrottledOnce` 接入 `packages/cli/src/serve/daemon-housekeeping.ts`（marker：`.daemon-runtime-hygiene-{discovery,leases,run-logs}`）。
- `packages/cli/src/serve/daemon-storage-inventory.ts` 与 `packages/cli/src/serve/routes/daemon-storage-inventory.ts` 暴露进程级只读路由 `GET /daemon/storage/inventory`（仅限 primary listener + runtime credential，`Cache-Control: no-store`，`hosted-harness` 下不注册）。扫描严格受限于 `maxDurationMs`（1–60000，默认 3000）、最大条目数（100,000）与深度（8），排序输出分别截断为 `topN`（1–100，默认 10）；触发扫描预算时返回部分结果并标记 `truncated: true`。

### S4：宿主机资源上限与 ACP 控制面超时率监控

- `packages/cli/src/serve/host-resource-limits.ts` 采用默认 30 秒异步后台采样（`/proc` 扫描限时 1 秒；同 UID inotify 与进程树扫描逐 tick 交替优先顺序，避免固定顺序导致其中一项被确定性饿死；非 Linux 平台优雅降级为 `null`；瞬时 procfs 读失败保留上次读数，不清空已建立告警）：
  - `fd`：进程打开 FD 数占软限比例（warning 75%/65%，critical 90%/80%）。
  - `inotify`：daemon 自身与同 UID watch 数占 `max_user_watches` 比例（warning 75%/65%，critical 90%/80%）。
  - `processTree`：daemon 进程树总 RSS 占宿主总内存容量（`MemTotal`，并受 `memory.max` 封顶——按 `/proc/self/cgroup` 中本进程自身 cgroup v2 路径及根 cgroup 回退取最小有效限制；无有效 v2 限制时回退 cgroup v1 `memory/memory.limit_in_bytes` 并忽略其无限制哨兵值）比例（warning 70%/65%，critical 85%/80%）。
  - `acpControlRpc`：60 秒滑窗内 ACP 控制面 RPC 超时率（样本 >= 5；warning 20%/15%，critical 40%/30%），由 `packages/acp-bridge/src/session-status-read-cache.ts` 的 `requestSessionStatus` 单点上报。
- 全链路接入 `health-monitors.ts`、`server.ts`、`run-qwen-serve.ts`、`routes/daemon-status.ts`、`daemon-status.ts`、`daemon-status-health.ts`、`packages/sdk-typescript` 与 Web Shell `DaemonStatusDialog.tsx` 的 `SUMMARY_REDERIVED_ISSUE_CODES`。
- 告警码：`daemon_fd_high`、`daemon_fd_critical`、`daemon_inotify_high`、`daemon_inotify_critical`、`daemon_process_tree_memory_high`、`daemon_process_tree_memory_critical`、`daemon_acp_rpc_timeouts_high`。

## 约束与风险

- `/proc` 遍历严禁进入 HTTP 请求同步路径，且必须受 1 秒预算限制，以保证 `/daemon/status` 维持亚毫秒响应。
- `storage/inventory` 面临大仓库与数百 worktree 扫描风险，靠时长、条目数、深度三重预算与客户端断连 abort 防止阻塞事件循环或拖垮 I/O。
- `packages/qwen-live/src/host/discovery.ts` 存在另一份独立的 discovery 校验逻辑，不在本批改动边界内，如后续存在同类重试循环需单独跟进。

## 验证计划与验收标准

1. `packages/acp-bridge`、`packages/cli`、`packages/sdk-typescript` 与 `packages/web-shell` 相关单测与契约测试全部通过（覆盖 `discovery`、`run-qwen-serve.live-discovery-retry`、`disk-space-monitor*`、`create-sub-session.disk-guard`、`server-default-bridge-wiring.disk-admission`、`daemon-runtime-hygiene`、`daemon-housekeeping*`、`daemon-storage-inventory`、`routes/daemon-storage-inventory`、`daemon-maintenance`、`telemetry`、`host-resource-limits`、`daemon-status*`、`daemon-public-surface`）。
2. `npm run build && npm run bundle` 及相关包 TypeScript 类型检查零错误通过。
3. 使用隔离打包产物 `dist/cli.js serve` 执行真实环境验证（不触碰本机常驻 daemon），确认：
   - 非 loopback 监听（HTTPS 或 HTTP）+ Live Voice 启动后跨多个重试周期仅记录 1 条 Live Host discovery 告警；
   - `GET /daemon/status?detail=full` 与 `?detail=health` 返回校准后的大盘磁盘阈值与真实 Linux `/proc` 采集的 `runtime.hostResources`；
   - `GET /daemon/storage/inventory` 正确执行参数校验与鉴权，准确盘点预置 worktree、超大 transcript 与 backups；
   - 运行时卫生清扫准确回收死 PID 发现文件（尊重外部 PID 命名空间）、过期 lease 与陈旧 run logs，且不误删活 PID 与 `-p<pid>` 运行目录、`logs/latest` 及 symlink 根目录。
