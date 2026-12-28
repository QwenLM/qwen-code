# Daemon 资源余量监控与分层透出设计

[English](daemon-resource-headroom.md) | [简体中文](daemon-resource-headroom.zh-CN.md)

状态：已实现（2026-12-16，[#20820](https://github.com/QwenLM/qwen-code/pull/20820)）

## 问题背景

当本机 `qwen serve` Daemon 作为高强度批处理引擎运行（几十路并发会话/子会话、并行构建与单测、大量 linked worktree）时，现有仅在越线后现身的警示条（`overloadPaused` 与 `diskSpace.level !== 'ok'`）存在三处明显滞后：

1. **宿主机/容器内存盲区**：`daemon-memory-pressure.ts` 只评估 Daemon 主进程自身的 RSS 和 V8 heap。几十路 ACP 子进程以及工具派生的子进程（`vitest`、`tsc`、`git`、`java`）把整机或容器内存推向 OOM 时，Daemon 主进程仍可能报 `normal`。
2. **撞线前缺少余量感知**：`loadAdmission` 直到持续过载并返回 `503 system_overloaded` 才在侧栏提示；`diskSpace` 直到跌破 `min(5 GiB, 10%)` 才告警，且 `GET /daemon/status?detail=health` 在 `level === 'ok'` 时过滤掉了所有挂载点数值。
3. **机群调度台缺少实时水位**：`SessionOverviewPanel`（会话总览）是高强度批量停止、归档与调度并发会话的主界面，但当前无法在不点开 `DaemonStatusDialog` 的情况下看到当前负载、内存与磁盘余量。

同时，对所有用户默认在侧栏左上方常驻每秒/每 5 秒跳动的 `CPU / MEM / DSK` 计数会给单会话常规用户造成持续视觉噪音，且跨平台精确采集宿主机 CPU% 与 macOS 可用内存维护成本高。

## 目标

- **P0 — 后端健康契约最小增量**：
  - 新增异步 `host-memory-monitor.ts`，按优先级采集真实内存水位：Linux cgroup v2（`memory.max` / `memory.current` 扣除可回收 `inactive_file`）→ Linux cgroup v1（`memory.limit_in_bytes` / `memory.usage_in_bytes` 扣除 `inactive_file`）→ Linux `/proc/meminfo`（`MemAvailable` / `MemTotal`）→ 诚实降级为 `daemon_tree`（Daemon 主进程 + 活跃 ACP 子进程 RSS 相对内存预算，绝不用 `os.freemem()` 伪造宿主机内存告警）。
  - 仅在 `scope` 为 `'cgroup'` 或 `'host'` 时启用带滞回的 `daemon_host_memory_high`（`warning`，85% 进 / 80% 出）和 `daemon_host_memory_critical`（`error`，92% 进 / 88% 出）告警。
  - 为 `DaemonDiskSpaceSnapshot` 增加轻量 `headroom` 摘要（`minFreeBytes`、`minFreeTotalBytes`、`minFreeRatio` 及可选 `minFreeInodeRatio`、`minFreeInodes`），使 `GET /daemon/status?detail=health` 在 `ok` 态也携带约 95 字节的磁盘余量摘要，同时保持 `mounts` 仅包含告警挂载点（守住 `< 1.5 KB` 体积预算与路径最小化原则）。
  - 负载维度直接复用既有 `loadAdmission`（`loadRatio` 与 `eventLoopLagP99Ms`），不新增独立的跨平台宿主机 CPU% 采样器。
- **P1 — 低噪分层 Web Shell 展示**（复用现有单一 5 秒 `useAppDaemonHealth` 轮询，零新增 HTTP 请求）：
  - **会话总览（`SessionOverviewPanel`）顶栏**：本机 Daemon 模式下默认展示紧凑 `负载 · 内存 · 磁盘` 胶囊（Managed 云端模式隐藏），点击直达 `DaemonStatusDialog`（点负载跳 `metrics`，点内存/磁盘跳 `overview`）。
  - **侧栏底部 `DaemonStatusFooterButton`**：在原生 hover 提示（`title`）中附加实时资源读数，与既有健康状态并存。
  - **侧栏左上方 `SidebarHealthStrips`**：正常态默认不占位；宿主机/容器内存进入 `warning` 或 `critical` 时显示内存高压警示条；未触发硬告警但任一维度进入提前一档 `elevated` 区间（负载 ≥ 阈值 75%、宿主机/容器内存 ≥ 80%、磁盘可用 < 15%、≥ 40 GiB 大盘可用 < 20 GiB、或可用 inode < 25%）时显示一条柔和的提前预警条。
  - **Daemon 状态弹窗与诊断导出**：在「内存与压力」概览卡片与纯文本诊断导出中补充 `hostMemory`，并在 `SUMMARY_REDERIVED_ISSUE_CODES` 中登记新问题码。
- **P2 — 可选侧栏常驻开关**：
  - 新增设置项 `ui.sidebar.showResourceStrip`（`boolean`，默认 `false`，`requiresRestart: false`，公开别名 `'setting:sidebar-resource-strip'`）。
  - 本机 Daemon 模式下开启后，在侧栏左上方（品牌行下、新建任务上）常态固定紧凑 `负载 · 内存 · 磁盘` 胶囊，并与硬告警条自然衔接、不重复渲染柔和预告条。

## 非目标

- 不对所有用户默认在侧栏左上方常驻数字仪表盘。
- 不新造跨平台宿主机 CPU% 采样器，也不在 macOS 上派发 `vm_stat` 子进程。
- 不做自动杀进程或自动清理磁盘操作。
- 不在 Managed 云端模式（`managedMode`）中展示本机宿主资源。

## 架构与协议设计

### 后端与 SDK（`packages/cli`、`packages/sdk-typescript`）

1. **`DaemonHostMemorySnapshot`**（`packages/sdk-typescript/src/daemon/host-memory-types.ts`）：
   - `enabled: boolean`
   - `level: 'ok' | 'warning' | 'critical'`
   - `source: 'cgroup_v2' | 'cgroup_v1' | 'meminfo' | 'daemon_tree'`
   - `scope: 'cgroup' | 'host' | 'daemon_tree'`
   - `usedBytes`、`availableBytes`、`totalBytes`、`usedRatio`（`[0, 1]`）、`sampledAtMs`
   - 可选 `warnEnterRatio` / `critEnterRatio`（仅 `'cgroup'` / `'host'` 提供）。
2. **`DaemonDiskHeadroomSummary`**（`packages/sdk-typescript/src/daemon/disk-space-types.ts`）：
   - 作为 `diskSpace.headroom?: DaemonDiskHeadroomSummary` 附着在磁盘快照上。
   - 最紧字节挂载点按字节自身严重级别优先（`critical > warning > ok`，不受仅 inode 告警影响）、同级别按距 `warnEnterBytes` 告警门槛的倍数（`freeBytes / warnEnterBytes`）最小排序，避免小型空闲 `tmpfs` 或仅 inode 告警遮蔽已逼近红线的字节余量。
   - `compactDiskSpaceForHealth` 保持 `diskSpace.mounts` 只留非 `ok` 挂载点，同时只要存在已采样挂载点，便从完整列表推导并保留 `diskSpace.headroom`。
3. **`GET /daemon/status?detail=health`**：
   - 在 `runtime` 下新增 `hostMemory?: DaemonHostMemorySnapshot`，与 `loadAdmission`、`diskSpace` 并列。
   - 正常态整体响应体保持在 `1,500` 字节预算内（Linux 稳态约 1.45 KB；线上浮点按精度收窄：`loadRatio` 保留 3 位小数、`eventLoopLagP99Ms` 保留 1 位小数、磁盘余量占比保留 4 位小数，避免采样浮点噪声撑大响应体）。
   - 通过 `createManagedHostMemorySource` 同时接入运行时与 bootstrap 状态路由，在应用排空阶段统一 `dispose()`。

### Web Shell（`packages/web-shell`）

1. **纯归一化模块（`components/sidebar/daemon-resource-headroom.ts`）**：
   - 将 `{ loadAdmission, hostMemory, diskSpace }` 统一归一化为负载、内存、磁盘三项读数及 `normal | elevated | warning | critical` 分级。
   - 面对旧版 Daemon 缺失字段时优雅跳过。
2. **紧凑胶囊组件（`components/sidebar/DaemonResourcePills.tsx`）**：
   - 支持 `variant="toolbar"`（会话总览顶栏）与 `variant="sidebar"`（侧栏左上方常驻）。
   - 使用 `tabular-nums` 等宽数字；正常态低对比度弱展示，`elevated`/`warning` 呈琥珀色，`critical` 呈警示红。
   - 独立 5 语文案模块 `components/dialogs/daemon-resource-copy.ts`（覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`），不进入 transcript 导出包。
3. **设置项（`packages/settings`、`packages/web-shell/client/settings.ts`）**：
   - `ui.sidebar.showResourceStrip` 默认 `false`，以公开别名 `'setting:sidebar-resource-strip'` 发布，同步 5 语文案与 VS Code schema。

## 约束与风险

- **文件行数棘轮**：既有大文件（`App.tsx`、`WebShellSidebar.tsx`、`SessionOverviewPanel.tsx`、`run-qwen-serve.ts`、`daemon-status.ts`、`types.ts`）均将新增监控、归一化、文案与胶囊渲染逻辑拆入独立小模块，确保改动严守棘轮余量。
- **旧版 Daemon 兼容**：连接不返回 `hostMemory` 或 `diskSpace.headroom` 的旧版 Daemon 时，前端只展示已有维度，全缺时不渲染占位。
- **macOS 零误报**：非 Linux 宿主降级为 `scope: 'daemon_tree'` 且 `level: 'ok'`，在提示中明确标示为 Daemon 进程树内存，绝不使用 `os.freemem()`。

## 验证计划与验收标准

- `host-memory-monitor.ts` 单元测试覆盖 cgroup v2（扣减 `inactive_file`）、cgroup v1、`/proc/meminfo`（`MemAvailable`）、`daemon_tree` 降级、滞回升降级转换以及 `dispose()` 清理。
- `disk-space-monitor.ts` 与 `daemon-status-metrics-query.test.ts` 验证 `ok`/`warning` 态下的 `diskSpace.headroom`、`daemon_host_memory_high` / `daemon_host_memory_critical` 问题汇总，以及 `detail=health` 低于 `1,500` 字节体积门禁。
- `daemon-public-surface.test.ts` 锁定 SDK 新增公共类型导出。
- 设置项 schema、baseline 与 alias-drift 单测覆盖 `ui.sidebar.showResourceStrip`。
- Web Shell 单元测试覆盖 `daemon-resource-headroom.ts`、`DaemonResourcePills.tsx`、`DaemonHealthIndicator.tsx`、`SidebarHealthStrips.tsx`、`useDaemonHealthSummary.ts`、`SessionOverviewPanel.tsx` 与 `DaemonStatusDialog.tsx` 的多语言与降级场景。
- 相关 workspace 构建、类型检查、行数棘轮、lint 与格式化门禁全绿。
