# Web Shell 的 daemon 磁盘空间指示

[English](daemon-disk-space-indicator.md) | [简体中文](daemon-disk-space-indicator.zh-CN.md)

状态：已随 #19842 合入（2026-12-10）；合入后第 1–5 轮评审加固经 #19927 落地，第 6–10 轮经 #20175，第 11–14 轮经携带读数跟进 #20405（squash `31ecc11ae6be`，2026-12-14 合入）。下面第 15 轮是在该次合入前一分钟提出、由本跟进 PR 修复的唯一一条发现。

## 问题

当 daemon 处于 CPU 或事件循环过载状态（`runtime.loadAdmission`）时，Web Shell 已会在左侧栏顶部提示用户并暂停新建会话。相比可自愈的瞬时高负载，磁盘耗尽（`ENOSPC`）的破坏性更强：一旦承载 `~/.qwen`、已注册工作区或 `os.tmpdir()` 的文件系统耗尽字节空间或 inode，会话转录落盘、git worktree、依赖安装与 daemon 日志会同时失败。目前 `qwen serve` 没有主动的磁盘空间监测，Web Shell 侧栏和移动端顶栏也没有任何提醒——最多只在日志写失败后在 Daemon Status 中出现一条隐蔽的 `daemon_log_degraded` 告警。

## 目标

- 在 `qwen serve` 中异步监测 `~/.qwen`、所有已注册本地工作区及 `os.tmpdir()` 的可用字节与可用 inode，并按文件系统设备号（`stat().dev`）去重。
- 采用带滞回的自适应单调双级阈值，兼顾小容量容器盘与多 TB 开发机磁盘，避免大盘误报与边界闪烁。
- 通过 `GET /daemon/status?detail=summary` 加性暴露缓存快照（`runtime.diskSpace`）及对应的 `DaemonStatusReport.issues` 条目（`daemon_disk_low` / `daemon_disk_critical`），复用现有 5 秒 summary 轮询，零额外 HTTP 请求。
- 在 Web Shell 左上方侧栏渲染可点击的磁盘空间警示条（与高负载警示条最多叠两条，折叠态在 rail 顶部展示紧凑图标），并在移动端抽屉收起时为顶栏菜单按钮添加轻量角标圆点。
- 点击磁盘警示条直接打开 `DaemonStatusDialog` 并展示本地化「磁盘空间诊断」卡片（受影响挂载点、目录角色、字节与 inode 余量/总量、阈值与一键复制）。
- 严格保持纯提醒、零阻断：无论 Warning 还是 Critical 都**不阻断**新建会话、新建 worktree、冷会话恢复或发送消息，确保用户随时可以用会话排查和清理磁盘。

## 范围边界

- **不阻断任何操作，也不返回 503 拒绝。** 与 `loadAdmission` 不同，磁盘告警不禁用「新建会话」、不拦截 worktree 创建，也不需要被动 503 退避状态机。
- **不新增轮询定时器。** Web Shell 直接从 `useDaemonOverloadPause` 已有的 5 秒 `summary` 轮询结果中读取 `runtime.diskSpace`（已含隐藏标签页暂停与在途防堆叠保护）。
- **文档导出包体积零增长。** 五语磁盘空间文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）全部放在仅交互态导入的独立模块 `daemon-disk-copy.ts` 中，不进入 HTML 转录导出 bundle。
- **Managed 模式豁免。** 与 `overloadPaused` 保持一致，云端 `managedMode` 下不展示本机 daemon 磁盘提示条与移动端菜单告警角标。
- **向下兼容旧版 daemon。** 旧版 daemon 省略 `runtime.diskSpace` 时，Web Shell 视作未启用且不渲染任何提示。
- **探测 fail-open。** 平台或特定挂载点不支持 `statfs`、调用抛错或上报零容量（`totalBytes <= 0`）时静默跳过，不制造假告警。

## 设计

### 监测范围与采样策略

`packages/cli/src/serve/disk-space-monitor.ts` 实现 `createDiskSpaceMonitor(...)`：

1. **动态目标采集。** 每次采样通过 `getTargets()` 收集目标路径：
   - 全局 Qwen 数据目录（`Storage.getGlobalQwenDir()`，角色 `qwen_home`），覆盖转录、产物、日志、缓存与默认 worktree。
   - `workspaceRegistry.listAll()` 中所有非 internal 的已注册本地工作区 `workspaceCwd`（角色 `workspace`）；在运行时注册表尚未就绪时（如 bootstrap 阶段或单工作区直接嵌入），回退为 `boundWorkspace`。
   - `os.tmpdir()`（角色 `tmpdir`），构建与安装临时目录经常最先写满。
2. **祖先回退与设备去重。** 对归一化后的路径调用异步 `fs.promises.stat`；若末级目录尚不存在则逐级向最近存在的祖先目录回退。共享同一 `String(stat.dev)` 的路径合并为同一个挂载点条目，记录去重后的 `paths` 与有序 `roles`（`qwen_home`、`workspace`、`tmpdir`），每个唯一文件系统仅调一次 `fs.promises.statfs`。
3. **异步周期与单飞保护。** 启动时立即异步采样一次，随后通过 `unref()` 定时器每 `DISK_SPACE_SAMPLE_MS = 30_000` 毫秒采样一次，并加 `inFlight` 守卫防止慢盘导致采样重叠。`snapshot()` 为同步只读，返回最近一次缓存的 `DiskSpaceSnapshot`（绝不在 `/daemon/status` 请求路径上临时执行磁盘 I/O）。`dispose()` 清除定时器并冻结最后快照，确保晚到达的在途采样不会改写已销毁状态。
4. **生命周期归属。**
   - 在 `run-qwen-serve.ts` 中，于 bootstrap app 创建前即建立单个 `diskSpaceMonitor`，同时供 bootstrap `/daemon/status` 与 runtime `createServeApp` 复用；`getTargets` 在 runtime 就绪后动态读取 `workspaceRegistry`，在关闭或重建时统一 `dispose()`。
   - 在未注入 `getDiskSpaceSnapshot` 的直接 `createServeApp` 调用（`server.ts`）中，通过共享的 `server/health-monitors.ts` 辅助模块与 `loadAdmissionMonitor` 对称创建并在 `serveAppLifecycle` 排空时释放。

### 阈值与滞回

每个挂载点按 `deviceKey` 独立维护字节与 inode 两套三态滞回状态机（`ok` | `warning` | `critical`）。每次采样结束后只清理已离开当前目标集合的设备键；路径解析失败、探测抛错或读数被拒绝的设备保留先前状态，并在失败那一轮以保留级别重新发布其上次挂载读数。从未成功读到的设备不会伪造读数；缺少可用 inode 数据也不会自行清除既有 inode 告警，而是同时保留 inode 级别与上次实测的 inode 数值及阈值，避免各展示面退回字节措辞。`sampledAtMs` 只在每个受监测设备都获得真实读数时推进，仅有健康兄弟设备的采样不算完成：

- **字节空间**（`freeBytes = bavail * bsize`，`totalBytes = blocks * bsize`；`totalBytes <= 0` 或非有限数时跳过该挂载点）：
  - `warnEnterBytes = Math.min(5 GiB, totalBytes * 0.10)`
  - `warnExitBytes  = Math.min(6 GiB, totalBytes * 0.12)`
  - `critEnterBytes = Math.min(1 GiB, totalBytes * 0.02)`
  - `critExitBytes  = Math.min(1.5 GiB, totalBytes * 0.03)`
  - 对任意 `totalBytes > 0`，严格满足 `critEnter < critExit < warnEnter < warnExit`。
- **Inode 空间**（`freeInodes = ffree`，`totalInodes = files`；仅在 `totalInodes >= 1_000` 且 `0 <= freeInodes <= totalInodes` 时启用，确保上报 `files === 0` 的 APFS/NTFS/FUSE/虚拟文件系统不误报）：
  - `warnEnterInodes = Math.min(50_000, Math.floor(totalInodes * 0.05))`
  - `warnExitInodes  = Math.min(60_000, Math.floor(totalInodes * 0.06))`
  - `critEnterInodes = Math.min(10_000, Math.floor(totalInodes * 0.01))`
  - `critExitInodes  = Math.min(15_000, Math.floor(totalInodes * 0.015))`
- **单指标状态转移**：
  - 当前 `ok`：`< critEnter` → `critical`；`< warnEnter` → `warning`；否则保持 `ok`。
  - 当前 `warning`：`< critEnter` → `critical`；`>= warnExit` → `ok`；否则保持 `warning`。
  - 当前 `critical`：`>= warnExit` → `ok`；`>= critExit` → `warning`；否则保持 `critical`。
- **单挂载点与整体聚合**：
  - 挂载点 `level` 取 `max(bytesLevel, inodesLevel)`（`critical > warning > ok`）；`reason` 在两者均非 `ok` 时为 `'both'`，单侧触发时为 `'bytes'` 或 `'inodes'`，正常时为 `null`。
  - `mounts` 按严重度降序（`critical` > `warning` > `ok`）、`freeBytes` 升序、`probePath` 字典序稳定排列。
  - 整体 `level` 取所有已测挂载点中的最高级别（无挂载点时为 `ok`）。

### 状态协议契约

- `GET /daemon/status?detail=summary` 与 `?detail=full` 加性返回可选字段 `runtime.diskSpace?: DaemonDiskSpaceSnapshot`（类型定义在 `packages/sdk-typescript/src/daemon/disk-space-types.ts`，并从 `@qwen-code/sdk`、`@qwen-code/sdk/daemon` 与 `@qwen-code/web-shell` 统一转发导出）。
- 当 `diskSpace.enabled && diskSpace.level !== 'ok'` 时，`buildDiskSpaceIssue` 向 `report.issues` 追加条目：
  - `warning`：`{ code: 'daemon_disk_low', severity: 'warning', message }`
  - `critical`：`{ code: 'daemon_disk_critical', severity: 'error', message }`

### 侧栏与移动端指示

- `useDaemonOverloadPause` 从同一次 `summary` 响应中派生 `diskSpace`（门控在 `enabled && error === undefined && rawDiskSpace?.enabled === true`）。
- 新建 `SidebarHealthStrips.tsx` 封装 `WebShellSidebar` 顶部的健康提示条：
  - 展开态侧栏（「新建会话」行上方）：最多叠放两条提示条——既有过载提示条（`data-web-shell-overload-strip`）与/或磁盘提示条（`data-web-shell-disk-strip`，`data-level="warning"|"critical"`）。Warning 采用琥珀黄警示样式，Critical 采用红色危急样式。
  - 标签展示最严重挂载点的关键余量（如 `磁盘空间不足 · 剩余 2.1 GB`、`磁盘即将耗尽 · 剩余 420 MB` 或 `磁盘 inode 不足 · 剩余 1.2 万`），存在多个告警挂载点时附加 `(+N)`。
  - 紧凑导航 rail（Home 面板隐藏或折叠时）：在 `railPrimary` 顶部最多叠放两个紧凑图标按钮，按实际显示数扣减 `railNavAvailableWithoutExtraMore`（`(overloadInRail ? 38 : 0) + (diskInRail ? 38 : 0)`），鼠标悬停抑制双层悬浮提示而键盘聚焦保留浮层标签。
  - 点击磁盘警示条触发 `onInspectDiskSpace`（关闭移动端抽屉并打开 `DaemonStatusDialog` 的 `overview` 页签）。
- **移动端顶栏角标。** 当 `!managedMode && !mobileDrawerOpen` 且存在磁盘 `warning`/`critical` 或 `overloadPaused` 时，`App.tsx` 中的非托管紧凑汉堡菜单按钮右上角渲染轻量角标圆点（`data-web-shell-mobile-alert-badge="error"|"warning"`，磁盘危急为红色，磁盘偏低或系统过载为琥珀黄），并将告警状态拼入按钮的 `aria-label`。
- **无障碍实时播报。** 复用 `App.tsx` 既有的常驻 `aria-live="polite"` portal 节点，在磁盘进入 `warning` 或 `critical` 时播报稳定起始句子（不含周期波动的字节读数）。

### 诊断卡片与新鲜度仲裁

- `DiskSpaceDiagnosticsCard.tsx` 在 `liveDiskSpace?.enabled && liveDiskSpace.level !== 'ok'` 时渲染于 `DaemonStatusDialog` 页签上方，展示：
  - 标题栏、严重度徽章（`偏低` / `危急`）与一键「复制诊断信息」（复用 `writeClipboardText` + `useCopiedFlash`）。
  - 非阻断说明，提示用户会话仍可正常使用以便排查清理。
  - 逐挂载点明细：关联角色（`~/.qwen`、`工作区`、`临时目录`）、受影响路径（通过 `<MachineText>` / `.diskMountPath` 显式设 `direction: ltr` 做阿拉伯语 RTL 隔离）、字节余量/总量/占比及触发/恢复阈值，以及可用时的 inode 读数与阈值。
- 概览页 `Runtime` 卡片新增 `磁盘空间` 行，显示 `正常（最低余量 X）`、`空间不足（剩余 X）`、`危急（剩余 X）`、`采样中…` 或 `已关闭`。
- 将 `'daemon_disk_low'` 与 `'daemon_disk_critical'` 加入 `SUMMARY_REDERIVED_ISSUE_CODES`，确保较新的 summary 轮询能准确替换或清除缓存 full 报告中的旧磁盘 issue；诊断卡片展示期间抑制下方重复的原始英文 `daemon_disk_*` 行，并让 `effectiveStatus` 同步反映实时磁盘级别（`critical` → `'error'`，`warning` → `'warning'`）。

### 国际化与导出包体积预算

- `daemon-disk-copy.ts` 提供完整五语交互文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），包含阿拉伯语 LTR 隔离（`LRI`…`PDI`）与繁中字形规范。
- 因该模块仅由交互式侧栏与弹窗导入，HTML 转录导出包体积增长为 0 字节。

## 设计决策与理由

- **采用带上限的自适应阈值（`min(absCap, ratio * total)`）而非纯百分比或纯绝对值。** 纯百分比会在 2 TiB 磁盘剩 100 GiB 时持续误报；纯绝对值会在 10 GiB 容器盘剩一半时误报。取最小值在所有容量区间都表现合理，且四条滞回线始终严格单调。
- **危急态也不阻断操作。** 磁盘写满时若禁止新建会话或操作，会锁死用户使用会话来排查和清理 worktree/缓存的路径。
- **复用现有 summary 轮询并独立抽取组件模块。** 复用 5 秒 summary 轮询带来零额外网络开销；将 `SidebarHealthStrips.tsx` 与 `DiskSpaceDiagnosticsCard.tsx` 拆分为独立模块，既清晰易测又稳守大文件 TypeScript 行数棘轮。
- **按设备去重并聚合目录角色。** 单分区主机上 `~/.qwen`、工作区与 `/tmp` 同属 `/`；按 `stat.dev` 去重可避免三条重复告警，同时在明细里完整保留全部受影响目录与角色。

## 约束与风险

- **网络挂载点或卡死 NFS。** 对异常网络盘调用 `fs.promises.statfs` 可能拉长单次采样。通过异步探测、单飞防重入以及 HTTP 请求路径绝不直接 `statfs` 来隔离影响。
- **跨平台 inode 语义差异。** 不提供固定 inode 表的系统（`files === 0` 或 `< 1000`）自动跳过 inode 判定，避免误报。
- **TS 文件行数棘轮。** `server.ts`、`run-qwen-serve.ts`、`types.ts`、`App.tsx` 与 `WebShellSidebar.tsx` 均接近棘轮上限；新增逻辑必须落在独立抽取的模块中。

## 验证计划

- **daemon 监测器单测（`disk-space-monitor.test.ts`）**：小盘（10 GiB）与大盘（2 TiB）的字节与 inode 阈值、完整滞回转移（`ok -> warning -> critical -> warning -> ok`、直跳 `critical -> ok`、滞回带保持）、`dev` 去重与角色/路径聚合、缺失末级目录祖先回退、`statfs` 失败及 `totalBytes === 0` / `files === 0` 的 fail-open、确定性排序、单飞防重叠、陈旧设备清理与 `dispose()` 冻结语义。
- **daemon 状态与接线测试（`daemon-status.test.ts`、`server-default-bridge-wiring.test.ts`、bootstrap/runtime 测试）**：`runtime.diskSpace` 投影、`daemon_disk_low`（`warning`）与 `daemon_disk_critical`（`error`）issue 生成、bootstrap 状态包含与 monitor 释放。
- **SDK 公开类型围栏测试（`daemon-public-surface.test.ts`）**：对 `DaemonDiskSpaceSnapshot`、`DaemonDiskSpaceMountSnapshot`、`DaemonDiskSpaceLevel` 与 `DaemonStatusReport['runtime']['diskSpace']` 建立编译期围栏。
- **Web Shell 单测**：
  - `useDaemonOverloadPause.test.ts`：暴露 `diskSpace`、门控在 `enabled && error === undefined`、轮询失败或禁用时清除。
  - `daemon-disk-copy.test.ts`：五语完整性、`zh-TW` 无简体专用字形、警示条标签格式化（字节/inode/`+N`）与纯文本诊断格式化器。
  - `WebShellSidebar.overload-strip.test.tsx`：磁盘 warning/critical 提示条、与过载条双叠并存、紧凑 rail 图标与悬停/聚焦提示、非阻断验证（仅磁盘告警时「新建会话」保持可用）与点击跳转。
  - `DaemonStatusDialog.test.tsx`：磁盘诊断卡片渲染、纯 HTTP 剪贴板复制、Runtime 卡片行状态、`daemon_disk_*` 抑制去重、summary/full 新鲜度仲裁与工具栏徽章同步。
  - `AppPresentation.test.tsx`：移动端汉堡菜单告警角标（抽屉打开或托管模式隐藏、warning/过载琥珀黄、critical 磁盘红色、无障碍 `aria-label`）与实时播报。
  - `rtl-code-direction.css.test.ts`：`.diskMountPath` 锁定 `direction: ltr`。
- **构建与门禁检查**：`npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs` 及 `packages/web-templates` 导出包体积检查。

## 验收标准

- `qwen serve` 每 30 秒异步采样 `~/.qwen`、所有已注册本地工作区与 `os.tmpdir()`（按文件系统设备去重），并在 `GET /daemon/status` 上返回缓存的 `runtime.diskSpace`。
- 任一受监测文件系统触发自适应 Warning 或 Critical 阈值（字节或 inode）时，Web Shell 在左侧栏上方展示可点击磁盘警示条（折叠态显示 rail 图标），与高负载警示条同时触发时整洁叠放两条，且绝不禁用新建会话或阻断任务。
- 移动端抽屉收起时，顶栏菜单按钮显示琥珀黄或红色角标圆点并附无障碍告警标签；打开抽屉后可看到完整提示条。
- 点击磁盘警示条打开 `DaemonStatusDialog`，展示本地化「磁盘空间诊断」卡片（含各挂载点路径、角色、字节/inode 读数、阈值与兼容纯 HTTP 的一键复制），并抑制重复的原始 `daemon_disk_*` issue 行。
- 清理空间跨过滞回退出线后，警示条、移动端角标、诊断卡片与状态 issue 自动清除；省略 `runtime.diskSpace` 的旧版 daemon 行为不受影响。

## 合入后评审加固（2026-12-11）

原始实现已随 #19842 合入。本跟进处理其 APPROVED 评审中的六条非阻塞项：

- 只有设备离开当前目标集合时才清理其逐设备滞回状态；瞬态 `statfs` 异常与被拒绝的 bsize/block 读数不再重置已建立的 warning/critical 状态。
- bootstrap `/daemon/status` 的错误严重度聚合由专门的 bootstrap app 测试直接覆盖：磁盘危急快照产生 `status: 'error'` 与 `daemon_disk_critical`，健康或缺失快照保持既有仅 warning 启动态。
- summary 更新但其磁盘快照从未完成首次采样（`sampledAtMs === 0`）时，不再清除 full 报告保留的磁盘 issue 或降低徽章等级；`hadStaleDiskIssue` 与 summary 重推导行过滤都要求真实采样证据。
- 磁盘告警继续在侧栏提示条、诊断卡片、Runtime 磁盘行和复制文本间共享同一紧凑格式化器；注释明确区分它与内存图表使用的更高精度 `formatBytes`，避免两种独立展示契约意外漂移。
- 收集目标测试现在覆盖仅带 `live-conversation` provenance 的暂存工作区排除，并断言当 internal runtime 是注册表唯一候选时仍回退绑定工作区。
- 生产侧零阻断契约现在通过真实 `POST /session`（磁盘危急、默认准入路径）直接验证：创建成功且确实调用 bridge 创建会话。

### 本轮验证计数

- `disk-space-monitor.test.ts`：12 个用例，包括两条瞬态探测滞回用例，以及 provenance-only internal 工作区排除与回退。
- `run-qwen-serve.bootstrap-disk-status.test.ts`：2 个 bootstrap 聚合用例（危急升级与仅 warning 非回归）。
- `server-default-bridge-wiring.test.ts`：21 个用例，包括磁盘危急且走默认准入路径时的真实会话创建。
- `daemon-disk-copy.test.ts`：4 个用例，包括提示条、Runtime 值与复制诊断共用格式化器的一致性断言。
- `DaemonStatusDialog.test.tsx`：81 个用例，包括未采样快照判别用例与更晚且真正完成采样的恢复对照臂。
- 生产变异见证：恢复为仅成功采样记录 attempted 后，两条滞回用例分别以 `warning -> ok` 和 `critical -> warning` 失败；把 bootstrap 严重度退化为仅 runtime 失败后，危急升级用例失败；移除未采样保护后出现假恢复；移除 internal provenance 析取后暂存工作区候选被错误采入。

## 独立验证后的跟进加固（2026-12-11，第 2 轮）

对首个跟进 head 的独立沙箱验证，加上自跑的漂移矩阵，共产生三项，均在本轮处理：

- **解析阶段失败现在同样保留滞回。** 非 `ENOENT`/`ENOTDIR` 的 `stat()` 错误会在建立任何设备分组之前中止路径解析，因此仅靠 `statfs` 阶段守卫，这一轮仍会把该设备清掉。监测器现在记住每个目标路径上次解析到的设备，解析失败时将其标记为 attempted，因此仍在监测中的路径遇到瞬态 `EIO`/`EPERM` 不再清除其 warning/critical 状态。离开目标集合的路径会同时丢弃其状态与记忆设备。
- **磁盘新鲜度覆盖落在其真正触发的位置：缓存的 full 报告与更新的 summary 之间的仲裁。** 所有夹具都保持 issue 与运行时快照可由同一 daemon 载荷产生（同一份报告不可能既带磁盘 issue 又让自己的快照读数为 `ok`，因为生产者由同一份快照生成两者）。第 2 轮的两条 identity-fallback 用例因属于 daemon 不可能发出的合成形状而被移除；此处所述的未采样与已采样两版才是真实覆盖。
- **磁盘新鲜度用例移入聚焦的 sibling 文件** `DaemonStatusDialog.disk-freshness.test.tsx`，使大型对话框套件在 diff-scoped 测试体积门禁下保持上游规模。

第 2 轮时的已知限制（第 3 轮已消除）：探测失败的那一轮会把该文件系统从 `mounts` 中省略，因此提示条与卡片可能在一个 30 秒采样间隔内缺席。该缺口已在第 3 轮消除，见下一节。

### 第 2 轮验证计数

- `disk-space-monitor.test.ts`：17 个用例（新增 `EIO`-warning 与 `EPERM`-critical 两条解析阶段臂，以及连续多轮失败保持、另一路径失败时仍清理已离开目标、换设备重挂载三条）。
- `DaemonStatusDialog.disk-freshness.test.tsx`：5 个用例（新建 sibling 文件，含「磁盘恢复不得洗白 full 报告中其它保留错误」一条）。
- `DaemonStatusDialog.test.tsx`：本 PR 无净增长；跟进的对话框断言都在 sibling 文件中。
- 变异见证：撤掉记忆设备标记后两条解析臂分别以 `ok`≠`warning`、`warning`≠`critical` 失败；在 `hadStaleDiskIssue` 内要求时间戳可解析后，恰好只有 identity-fallback 已采样那条失败。

## 评审后的第 3 轮加固（2026-12-11）

第 3 轮评审（基于 `98941cc11d`）提出 1 条 Critical 与 6 条 Suggestion，本轮全部处理：

- **Critical 已修：探测失败的 tick 不再发布 `ok` 快照。** 第 3 轮时 `sampledAtMs` 曾按 tick 更新（第 4 轮已取代），而此前 `level` 仅由 `mounts` 推导，探测失败可能在 `/daemon/status` 和对话框中静默降级或抹掉真实危急设备。监测器现在把每个 attempted 设备保留的级别**及其上次 mount 读数**一并带入发布快照（`lastMounts` 与状态一样按 attempted 设备清理）。从未成功采样过的设备没有可顺延的内容。失败那一轮因此仍报告保留级别、仍点名该设备，而 `sampledAtMs === 0` 保留其「首轮采样尚未完成」的既定语义。
- **负载准入与磁盘遵循相同的未采样规则。** `hadStaleOverloadIssue` 额外要求 `enabled === false || sampledAtMs > 0`，因此 daemon 重启后的首个 summary 不会抹掉保留的 `system_overloaded` 行，而 `DISABLED_LOAD_ADMISSION_SNAPSHOT` 仍可清除（三条臂分别覆盖未采样保留、已采样清除、禁用清除）。
- **bootstrap 覆盖拆分健康与缺失两种形状**：显式健康快照必须被回显且不得提升严重度，缺失快照独立成臂。
- **生产侧零阻断用例现在先证明前提。** 同一 app 先请求 `GET /daemon/status?detail=summary`，必须看到 `runtime.diskSpace.level === 'critical'` 与 `daemon_disk_critical` issue（以及由注入的非过载快照带来的 `loadAdmission.enabled === true`），随后 `POST /session` 返回 200。因此删掉快照透传必定让该用例变红。
- **CLI 字节格式补齐 TB 档**，使 daemon issue 文案与 Web Shell 各展示面在 1 TiB 以上同样一致；`buildDiskSpaceIssue` 新增 20 TiB 总量用例并断言 `20.0 TB`。
- **离开目标集合的用例现在真正可分**：返回读数改为 5.5 GiB（落在 `[warnEnter, warnExit)`）并断言 `ok`；此前的 2 GiB 低于 warnEnter，无法区分复活与重新告警。
- **记忆设备清理（第 5 轮复查修正）。** 第 3 轮在单设备全体离开场景下曾将 `lastDeviceByPath` 清理视作行为惰性的内存卫生，因为 `deviceStates` 与 `lastMounts` 都已按 attempted 设备清理；第 5 轮证明在共享设备部分路径离开后又以失败 `stat()` 重入时，该清理本身也独立承重。
- **不可达的合成新鲜度载荷已删除**，见上方第 2 轮更正。

### 第 3 轮验证计数

- `disk-space-monitor.test.ts`：20 个用例（新增双设备部分探测失败臂、记忆设备清理臂、20 TiB 文案用例，并断言失败那一轮本身）。
- `run-qwen-serve.bootstrap-disk-status.test.ts`：3 个用例（危急升级、健康回显、缺失快照）。
- `server-default-bridge-wiring.test.ts`：21 个用例，其中会话创建前先断言状态上的危急前提，并注入启用但非过载的负载快照。
- `DaemonStatusDialog.freshness.test.tsx`：6 个用例（sibling 改名；三条磁盘臂加三条负载准入臂）。
- 生产变异见证：移除保留读数折进后，失败 tick 断言以 `ok`≠`warning`、`ok`≠`critical` 变红；移除负载未采样合取后恰好只有未采样臂失败；移除记忆清理循环为行为惰性（见上文）。

## 第 4 轮评审加固（2026-12-12）

第 4 轮评审（基于 `e0282236580`）提出 1 条 Critical 与 6 条 Suggestion。本轮从生产者、SDK、诊断输出和测试夹具四处闭环：

- **时间戳哨兵现在只表示完整采样。** 只有每个受监测设备都获得真实读数时才推进 `sampledAtMs`；仅有健康兄弟设备成功采样或整轮探测失败都不能推进时间并以此证明恢复。包括 daemon 重启在内，从未成功读到的设备仍保持哨兵 `0` 且没有挂载条目。新增部分采样臂与完全未读到臂分别钉住两侧，并新增对抗审计发现的「既有危急设备在 `stat()` 阶段失败、尚无设备分组」的用例：即使兄弟设备读数健康，哨兵也不得推进。
- **携带读数现在能正确表示其实际读取时间与当前目标归属。** 每个挂载点增加可选 `sampledAtMs`，携带条目保留其原始读取时刻；`probePath` 继续点名设备，而 `paths` 与 `roles` 按本轮目标路径重建，离开的 workspace 路径不再出现在归属里。第 4 轮初版的复制诊断按 `mount.sampledAtMs < snapshot.sampledAtMs` 比较（第 5 轮已取代，改为与同快照中最新的挂载点读数比较，使 `last real reading: <ISO 时间戳>` 在不完整 tick 上真正生效）。该可选字段以加性方式进入 TypeScript SDK 公开类型围栏。
- **缺少可用 inode 数据不再自动降低既有 inode 告警。** `files`/`ffree` 不可读时保留既有 inode 级别而不是写成 `ok`；真正恢复的健康 inode 读数仍可按规则恢复。
- **规范文档和 PR 正文的风险说明不再错误声称失败 tick 会省略上次读数。** 实际规则是：保留并重发布级别及上次真实读数、重建目标归属、只在完整采样时推进时间；同时仍区分这套语义与记忆设备映射的内存卫生清理。
- **对话框新鲜度测试现在共享带类型的基础夹具与徽章 helper。** `daemon-status-test-fixtures.ts` 提供 `DaemonStatusReport` 形状和带覆盖项的工厂，已迁入大对话框 suite、metrics-sync suite 与 freshness suite；`unknown` 形状的 hook 载荷仅保留既有兼容性边界。这消除了又一份复制而不是新增第三份。

### 第 4 轮验证计数

- `disk-space-monitor.test.ts`：25 个用例（新增完整采样哨兵、完全未读到哨兵、携带归属与读取时间、inode 保留，以及本次对抗审计中新发现的分组前 `stat()` 失败用例）。
- `daemon-disk-copy.test.ts`：5 个用例（新增携带读数的原始时间戳标记）。
- `DaemonStatusDialog.freshness.test.tsx`：6 个用例（三条磁盘臂与三条负载准入臂），使用共享的带类型夹具。
- bootstrap 磁盘状态：3 个用例；生产侧会话创建接线：21 个用例；两处夹具迁移的对话框套件：138 个用例；SDK 公开类型围栏：35 个用例（含携带挂载点可选时间戳类型断言）。
- 生产变异见证：总是推进 tick 时间会让两条未采样哨兵用例失败；携带旧路径/角色并重新盖章读取时间会让离开路径用例失败；inode 数据不可用时重置状态会让专用断言按 `critical -> ok` 失败。三处均已立即还原并复验。

## 第 5 轮评审加固与 `#19883` 导出对齐（2026-12-12）

第 5 轮评审（基于 `31092d3f39a`）、沙箱验证发现 F-1…F-4 以及与 `#19883`（统一 daemon 状态轮询与剪贴板诊断导出）的合并，共闭合以下七类契约与夹具缺口：

- **携带读数的时间注解现在能在真实 monitor 载荷上触发（R5-1 / F-1）。** 因为 `snapshot.sampledAtMs` 只在完整采样时推进，单调时钟下 `mount.sampledAtMs < snapshot.sampledAtMs` 永不成立。`formatDiskDiagnosticsText` 改为取同一快照中的最新读数 `newestReading = Math.max(snapshot.sampledAtMs, ...mounts.map(m => m.sampledAtMs ?? 0))`，对 `mount.sampledAtMs < newestReading` 的携带挂载点标注 `[last real reading: ...]`（第 5 轮规则，第 6 轮已改为与尝试时钟 `tickAtMs` 比较——全部设备被携带时只有它才可能成立），并在部分采样时于顶部 `Sampled at:` 行标注 `(last complete: ...)` 或 `(partial sample)`。
- **保留 inode 告警时同步携带上次实测的 inode 数值与阈值（R5-3）。** 既有 inode 告警的设备在下一拍返回有效字节但无可用 inode 数据时（`hasInodes` 要求 `files` 与 `ffree` 均为有限数、`files >= 1_000` 且 `0 <= ffree <= files`，因此非有限读数或 `ffree > files` 同样走该分支），监测器同步携带上次实测的 `freeInodes`/`totalInodes`/`freeInodeRatio` 与 inode 阈值，避免 daemon issue、侧栏提示条、Runtime 行与诊断卡片退回字节措辞（把剩余一半空间的磁盘说成字节不足）。`ok` 状态挂载点在无可用 inode 数据时仍保持 `null`。
- **Runtime 概览行在冷启动部分采样且 `level === 'ok'` 时不再宣称「健康」（F-4）。** `formatDiskRuntimeValue` 在 `level === 'ok'` 且 `sampledAtMs === 0 || mounts.length === 0` 时统一返回 `Sampling…`，消除与保留的危急 issue 行和错误徽章的矛盾，同时部分采样已检出 `critical`/`warning` 时仍正常显示告警级别。
- **剪贴板诊断导出（`#19883`）对齐未采样与部分采样规则。** `DaemonStatusDialog` 的 `exportIssues` 在更新的 summary 本拍尚未完整采样时保留缓存 full 报告中的 `daemon_disk_*` 与 `system_overloaded` 行（第 5 轮用的是 `enabled === true && sampledAtMs === 0`；第 6–7 轮把已删除的 `!showDiskSpaceCard` 合取项换成严重度比较，并把该判断改为按本拍判定）；`daemon-status-export.ts` 在 `sampledAtMs === 0 && mounts.length > 0` 时展示挂载点并标注 `(partial sample)`，不再被 `Level: not yet sampled` 隐藏（第 11–12 轮已把该裸限定词换成由分类状态推导：本拍已 stamped 的部分拍现在还会打印 `sampled <iso>`，只有无时间戳的旧版形态保留裸 `(partial sample)`）。
- **两条清理环路（`lastDeviceByPath` 与 `lastMounts`）均被独立观测且各自承重（R6-2）。** 仅删 `lastDeviceByPath` 清理会在共享设备一条路径先离开、兄弟路径随后离开且先离开路径以失败 `stat()` 重入时复活危急态；仅删 `lastMounts` 清理会在新路径解析到已离开设备且 `statfs()` 失败时复活旧挂载点。
- **夹具保真与断言收紧（R5-2、R5-4、R5-5 / F-2、R4-7 / F-3）。** 删除 `DaemonStatusDialog.test.tsx` 中遮蔽共享导入的本地 `topBadgeText`；把 rate-limit 拒绝数断言改为精准读取 `Rate-limit rejects` 行的数值 `<span>`（`'29'`，不再被 `http://localhost:4170` 误满足）；将 `DaemonStatusDialog.freshness.test.tsx` 中强改标签的恢复夹具替换为真实 20 GiB 恢复读数并在工厂中强制校验 `warnExitBytes <= freeBytes`；补上一条磁盘监控清除臂（其 `enabled: false` 载荷已在第 6 轮改为生产者真正会发出的「省略 `diskSpace`」形状）；中英文设计文档同步标注第 3 轮已被第 4 轮取代的 `sampledAtMs` 规则。

### 第 5 轮验证计数

- `disk-space-monitor.test.ts`：26 个用例（补齐携带 inode 数值/文案/健康态不携带断言、第 3 拍不复活断言，以及 `lastDeviceByPath` 与 `lastMounts` 两条独立清理杀手用例）。
- `daemon-disk-copy.test.ts`：5 个用例（用真实 monitor 形态的双挂载不完整 tick 验证 `[last real reading: ...]` 与部分采样头部，并新增部分采样 `formatDiskRuntimeValue` 臂）。
- `DaemonStatusDialog.freshness.test.tsx`：8 个用例（真实 20 GiB 恢复夹具与阈值不变量、一条磁盘监控清除臂——第 6 轮重塑其形状、以及 `#19883` 剪贴板导出未采样保留与部分危急去重臂）。
- `daemon-status-export.test.ts`：12 个用例（新增冷启动部分采样危急磁盘导出臂）。
- `DaemonStatusDialog.test.tsx`：128 个用例（启用共享 `topBadgeText` 导入并按行断言 rate-limit 求和）。
- 生产变异矩阵：13/13 守卫全部击杀且逐行字节级还原（R5-1 `newestReading`、R5-2 单层 rate-limit、R5-3 `carryInodes`、R6-2 仅删 `lastDeviceByPath`/仅删 `lastMounts`/双删、F-4 部分采样 `ok` 文案、磁盘监控清除臂、`#19883` 导出未采样磁盘/未采样负载/部分去重/部分挂载点渲染，以及部分采样头部）。

## 第 6 轮评审加固：携带读数的身份与新鲜度（2026-12-12）

第 6 轮评审（基于 `8ca90d2d0c7`）提出七条建议，它们共享同一根因：携带读数沿用了上一拍的**身份**与**新鲜度**字段，而对话框的抑制规则只看级别。每条都先用真实生产者复现再修：

- **携带挂载不再指向已离开的路径（R5-1）。** issue 文案与复制诊断打印的是 `probePath`，因此折进循环改为按本轮仍在监测的路径重建它。已复现：同一设备上的 `/data/old` 与 `/data/keep`，前者离开而后者 `statfs` 失败时，每个失败轮次都会为已不监测的路径报出 `Disk space critically low on /data/old`。
- **携带轮次的角色归属不再收窄（R5-1）。** `rolesByPath` 改为按路径保存角色集合而非后写覆盖，因此同一路径被两个角色命中（`--workspace /tmp`）时，采样轮与携带轮都报告两个角色。已复现：`['workspace','tmpdir']` 曾塌缩为 `['workspace']`。
- **携带的 inode 数值带有自己的读取时间（R5-2）。** 新增可选 `inodesSampledAtMs`：当某轮重读字节但携带 inode 计数时，它停留在原始 inode 读取时刻，两个复制面都会标注。携带条件的 warning 半边现在也有见证：把 `carryInodes` 收窄为 `critical` 会让 warning 用例变红。
- **全携带轮次可与全新采样区分（R5-3）。** 新增可选 `tickSampledAtMs` 记录最近一次尝试（即使全部探测失败）；卡片的复制文本与工具栏导出都会打印 `no reading since … last attempt …`，并按该时钟标注携带行（第 7 轮把同样的证据补给了屏幕上渲染的卡片与 Runtime 行）。已复现：全部探测失败六小时后，复制文本与一次全新完整采样逐字节相同。
- **不完整的告警轮次不能挤掉未复验的危急行（R5-4）。** 抑制规则改为按严重度判定：完整采样重新推导所有磁盘行，不完整采样只能挤掉不高于自身严重度的缓存行。已复现：部分 `warning` 读数曾挤掉缓存的 `daemon_disk_critical` 并把徽章从 Error 降为 Warning。`isDiskIssueCode` 与负载 `enabled === true` 两个合取项现在各有专用用例。
- **夹具与生产者实际输出一致（R5-5）。** 与 `daemon_disk_low` 行配对的陈旧 full 报告改为 warning 级快照；「无磁盘监控」用例改为完全省略 `runtime.diskSpace`，不再臆造 `enabled: false`；monitor 套件两处注释改为与其夹具相符。
- **格式化器声称收窄并钉住（R5-6）。** 紧凑格式化器覆盖提示条、卡片、Runtime 行与卡片复制——不包括工具栏导出，后者有意使用 IEC 二进制单位。新增跨界面用例钉住该差异，把导出改回紧凑单位即变红。
- **文档证据自洽（R5-7）。** 第 3 轮变异说明限定于其自身夹具；状态行覆盖第 2–6 轮；inode 携带条件按 `hasInodes` 实际判定书写；删除「闭合第 4 轮延后项」的说法；恢复中文机制子句。
- **延后探针项已闭合。** 注入 bridge 的用例不再声称准入负载检查会执行（注入 bridge 会绕过总准入）；新增用例捕获 `createServeApp` 在内部创建 bridge 上安装的准入谓词，并在同一危急磁盘快照下真正运行它。

### 第 6 轮验证计数

- `disk-space-monitor.test.ts`：30 个用例（新增携带 `probePath` 改名、多角色保留、warning 与 critical 两级的 inode 时间戳、全失败轮的尝试时钟）。
- `daemon-disk-copy.test.ts`：7 个用例（新增全携带轮的表头/行标注与携带 inode 标注）。
- `daemon-status-export.test.ts`：14 个用例（新增携带/停摆标注与 IEC 对紧凑的跨界面钉桩）。
- `DaemonStatusDialog.freshness.test.tsx`：11 个用例（新增不完整 warning 保留、非磁盘行去重、禁用负载时导出丢弃）。
- `server-default-bridge-wiring.test.ts`：22 个用例（新增真实准入谓词用例）。
- CLI 5 文件合计 132 个用例；Web Shell 10 文件合计 236 个用例；SDK 公开类型围栏 35 个用例。全量 workspace 构建、全仓 typecheck、Prettier、ESLint、oxlint 与 TS 行数棘轮全部通过；diff 级测试体积门禁无 RED。
- 生产变异矩阵：15/15 守卫全部击杀且字节级还原（携带 `probePath`、角色累积、inode 时间戳、`carryInodes` warning 半边、尝试时钟发布、卡片表头/行/inode 标注、导出携带/停摆/inode 标注、导出 IEC 单位、按严重度保留、`isDiskIssueCode` 合取、导出保留严重度、负载 `enabled` 合取）。

## 第 7 轮评审加固：所有展示面共用同一条新鲜度规则（2026-12-13）

第 7 轮评审（基于 `280e1fd29a9`）提出十条建议，另有两条沙箱验证发现。它们形态一致：第 6 轮引入了尝试时钟与严重度规则，但只有部分消费方读取它们，且 `probePath` 的两处构造仍不一致。每条都先复现再修。

- **携带轮与采样轮命名同一路径（R1-1）。** `resolveStatTarget` 会越过缺失的叶子上溯，因此采样轮发布已解析的父目录，而第 6 轮的携带折进发布原始目标——告警名称每个轮询周期来回跳，还可能指向不存在的路径。新增 `probePathByPath` 记忆 `stat()` 成功的路径，折进时命名同一个已解析探测路径。
- **仍受监测的兄弟路径在新读挂载上也保留归属（verify F1）。** 某目标自身 `stat()` 失败、但其记忆设备通过兄弟路径被读到时，新读挂载此前会丢掉该路径及其角色。现在把「未解析但仍被记忆」的目标折回其设备分组，两处构造一致。
- **屏幕上渲染的面也读取尝试时钟（R1-2）。** 当尝试时钟领先于所有读数时，`formatDiskRuntimeValue` 返回停摆文案而非 `Healthy`；`DiskSpaceDiagnosticsCard` 渲染与其复制文本相同的 `Sampled at:` 行与逐行最后读数标注。告警级别仍优先于停摆文案。
- **表头分支保留其本应提供的证据（R1-3）。** 启动即坏的监控现在打印 `pending (last attempt …)` 而非裸 `pending`；从未完成过完整采样的机器在停摆时保留 `partial sample` 限定词，不再与「曾完整采样后才变旧」同形。两个复制面同步。
- **同一份粘贴不再自相矛盾（R1-4）。** 导出保留缓存 critical 行时，丢弃更新 summary 中同一文件系统的更弱磁盘行，与屏幕上卡片背后的列表行为一致。
- **「完整」指本拍（R1-8）。** `sampledAtMs` 是生命周期哨兵，从第二拍起第 6 轮的判断恒为完整，严重度规则永远没有决定权。三处判断现在都比较尝试时钟与完整采样时间戳，并保留旧 daemon 回退。
- **两版文档标注取代关系（R1-5）。** 第 5 轮的 `< newestReading` 判定、已删除的 `!showDiskSpaceCard` 合取项，以及「卡片会打印」的说法，都标注了取代它们的轮次。
- **补齐覆盖缺口（R1-6、R1-7、verify F2）。** 导出的 `(last complete …)` 分支、严重度边界的等号情形，以及导出自身的保留子句，现在都有「删守卫即变红」的用例。
- **测试文件拆分而非继续膨胀（R1-9）。** 携带读数用例移入 `disk-space-monitor.carried.test.ts`，导出新鲜度用例移入 `daemon-status-export.freshness.test.ts`，磁盘准入用例移入 `server-default-bridge-wiring.disk-admission.test.ts`（`makeBridge` 提取为共享测试辅助），消除仓库的大测试文件告警。
- **注释与夹具一致（R1-10）。** 不完整 warning 用例钉住的是「同一挂载点更新、更轻的读数不能挤掉缓存 critical 行」，而非挂载点顺序无关性。

### 第 7 轮验证计数

- CLI：7 文件合计 135 个用例（`disk-space-monitor` 26、`disk-space-monitor.carried` 6、`daemon-status` 72、`run-qwen-serve.bootstrap-disk-status` 3、`daemon-status-metrics-query` 5、`server-default-bridge-wiring` 21、`server-default-bridge-wiring.disk-admission` 2）。
- Web Shell：13 文件合计 383 个用例。（第 7 轮曾声称 i18n 套件覆盖三个新增文案键，实则不然——`i18n.test.ts` 覆盖的是 `Messages` 目录；第 8 轮已把该钉子补进 `daemon-disk-copy.test.ts`。）
- SDK 公开类型围栏：35 个用例。
- 全量 workspace 构建与全仓 typecheck 通过；Prettier、ESLint、oxlint 与 TS 行数棘轮通过；diff 级测试体积门禁无 RED、无 YELLOW。
- 生产变异矩阵：15/15 守卫全部击杀且字节级还原（已解析探测路径查表、新读兄弟折回、Runtime 停摆分支、pending 尝试时钟、停摆保留 partial 限定词、卡片新鲜度行与逐行标注、导出 pending/停摆 partial/last complete 三分支、严重度等号、本拍完整判定、导出 summary 去重、导出保留严重度、按本拍判定的未采样门）。其中两行起初存活或锚点失配，已通过补卡片用例与把驱动指向拆分后的文件闭合。
- 独立真实环境：在重编产物上 20/20 项通过——真实字节耗尽、真实 OS inode 耗尽、两个方向恢复、危急态会话创建 HTTP 200、真实 `ELOOP` 探测失败，以及真实 Chromium 中卡片渲染出 `data-disk-freshness` 与携带行标注。

## 第 8 轮：RTL 时间戳隔离与两处描述更正（2026-12-13）

第 8 轮沙箱验证（基于 `d99a78435c4`，一次机械的 `main` 合并）报出一条本 PR 归属的发现，以及两处对本 PR 自述的更正。

- **阿语卡片新鲜度行把读数时间戳拆断。** `freshnessLine` 在六个状态中的五个里裸插 `state.at`，而本文件其他时间戳在阿语下都用 U+2066/U+2069 隔离。Shell 对该语言以 `dir="rtl"` 排版，bidi 算法因此重排裸时间戳，把日期半段放到时间半段右侧。现在 `FreshnessLabels` 带 `at` 投影（四个 LTR 语言恒等、阿语用 `ltr`），五处插值全部走它。
- **缺失的多语言钉子正是它逃逸的原因。** 第 7 轮计数声称 i18n 套件覆盖三个新增文案键，实则不然。`daemon-disk-copy.test.ts` 新增用例遍历五种语言的 `runtimeStalled`、`mountLastReading` 与 `cardFreshness` 的每个新鲜度状态，断言阿语输出中每个 ISO 时间戳都被隔离符包裹、LTR 输出不含隔离符、且三个键确实被本地化。把阿语投影退回恒等即变红。
- **更正：继承红披露已不复现。** 按 CI 的方式运行（`npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/hosted-process-ci.test.js`），`hosted-process-ci` 在本 head 通过 103/103。此前的本机失败源于用错配置路径调用该套件，且合并已移动它断言的文件。PR 描述已相应更正。
- **CI 归因：Managed Agent gate 红是上游 flake，且已修复。** `EventTransportBrokerGate.thePostCommitPathDoesNotRegress` 在同一时间窗于本分支与多个无关分支同样失败；本 PR 零 Java 文件。上游 #20255（`a5b2faf1a35a`，「isolate journal traffic and cap OS preemption stalls in post-commit gate」）即该 deflake 修复，已随本轮合并 `main` 带入。

- **卡片也标注携带的 inode 数值（R2-2）。** 逐行标记此前只比较字节时间戳，于是「字节重读、inode 沿用」的一拍会在新表头下显示旧 inode 数字，而同一卡片的复制文本却带年龄标注。新增独立的 `data-disk-mount-inodes-stale` 行，判断与复制文本一致。
- **issue 消息带上 inode 读取时间（R2-3）。** `buildDiskSpaceIssue` 是 SDK、轮询脚本与对话框 issue 列表读到的内容；现在在携带 inode 的一拍追加 `inodes last read <iso>`，使该时间戳在两个复制文本之外也有消费方。
- **Runtime 行先分类再提前返回，并修饰携带的最小值（R2-4）。** 停摆的部分采样主机不再显示 `Sampling…`；当最低文件系统那一读数是携带的，该行改为点明其年龄，而不是当作实时最小值。
- **携带探测名不再在兄弟路径间翻转（R2-5）。** 折返优先沿用上一挂载使用的 probe（只要仍有受监测路径解析到它），而非第一个存活 probe。
- **按拍清除规则既被钉住也被放宽（R2-6、R2-10）。** 新增用例在哨兵判定退回生命周期形式时变红；又因聚合哨兵还要求每个**目标**都能解析，一个永久不可解析的目标会让缓存告警永远滞留——现在「本拍每个挂载都被新读」也算已复核，而携带挂载仍不算。
- **全语言扫描覆盖新增文案（R2-7）。** 手工列表现在包含 `runtimeStalled`、`mountLastReading`、`mountInodesLastReading` 与 `cardFreshness` 的每个状态，未翻译或混入简体字即变红。
- **共享夹具守卫改用生产者的进入阈值（R2-8）。** 从未告警的挂载只要越过 `warnEnter` 就是 `ok`，要求 `warnExit` 会拒绝真实读数；新增带 inode 的健康挂载让守卫的 inode 分支可达。
- **英文停摆子句点明其指向（R2-11）。** `no reading since` 原为裸片段，而导出会打印时间；现在五种语言都渲染自足子句。
- **两版状态行覆盖第 2–8 轮（R2-9）。**

### 第 8 轮验证计数

- CLI：7 文件合计 137 个用例；Web Shell：13 文件合计 392 个用例；SDK 公开类型围栏 35 个用例。
- 生产变异矩阵：12/12 守卫全部击杀且字节级还原（阿语隔离、卡片 inode 标注、issue inode 年龄、Runtime 先分类、Runtime 携带最小值、携带探测名稳定、按拍哨兵、本拍全新鲜析取、停摆子句指向、夹具进入阈值，另含两条反向检验证明语言扫描确实覆盖 `ru.runtimeStalled` 与 `zh-TW.mountLastReading`）。
- 独立真实环境：23/23 项通过，新增在真实 Chromium 中对 `en-US` 与 `ar` 两种语言渲染出的新鲜度行做实测。阿语为 `direction: rtl` 且读数时间戳连续（`date.right === time.left === 1035`），而修复前该行会被拆断。
- 构建说明：本 head 上 `packages/cli` 的 `npm run build` 因 `src/serve/routes/session.ts`（`Cannot find name 'errorMessage'`）而红。该文件与 `origin/main` 逐字节相同且本 PR 未触碰；该值由 `../server/error-response.js` 导出但未被导入。web-shell 构建与三个受影响包的测试均绿，真实环境所用 daemon 由本 PR 的生产者代码构建（rig 断言产物中存在 `probePathByPath` 与 `tickSampledAtMs`）。

## 第 9 轮：issue 文案点明被整体携带的读数（2026-12-13）

本轮再次合并 `main`——带入了上游修复缺失错误文案导入的 #20290——并对整个 diff 重跑无方向与对抗审计。发现并修复一条新缺陷；另有三个候选项经实测后排除，而非靠推理。

- **整体被携带的告警在 issue 文案中与实时告警逐字节相同。** `buildDiskSpaceIssue` 只在 inode 数值比字节数值更旧时追加年龄。当某一拍携带了**整个**挂载时，两个时间戳一起移动，差值判定保持沉默，文案与实时告警完全一致——尽管其上方注释声明「只读该消息的客户端必须看到与复制诊断相同的年龄」。用真实生产者实测：实时危急与携带六小时的危急产出同一字符串。现在只要主挂载的读数早于最近一次尝试，文案就追加 `last real reading <iso>`，用词与卡片和导出一致。两个从句是叠加而非互相遮蔽：被携带挂载的 inode 若比它自己的字节读数更旧，两个年龄都会点明。
- **排除：Runtime 行出现 epoch-zero 的「最后读数」。** 把停摆分类移到未采样返回之前，看起来会对「自举以来一直坏」的监视器打印 `Stale (last reading 1970-01-01…)`。对真实分类器实测表明它到不了该分支：更早的 `sampledAtMs === 0 && mounts.length === 0` 返回遮蔽了这一形，该行显示 `Sampling…`。
- **排除：部分采样长期显示 `Sampling…`。** 永久不可解析的目标会让哨兵停在 0，于是 Runtime 行一直是 `Sampling…`，而卡片显示真实的部分读数。既有用例刻意钉住这一行为（「必须停留在 Sampling…，而不是在保留的危急 issue 旁声称 Healthy」）；卡片与复制文本仍带读数及其时间戳，信息没有丢失。
- **排除：屏上/导出去重不对称。** 导出在保留缓存行时丢弃 summary 的磁盘行，而屏上列表是把它丢在卡片之后。两者只在「实时级别为 ok 且同一报告仍带磁盘行」时不同；生产者从同一快照派生两者，因此该形不可发出。
- **继承的构建断链已消失。** `packages/cli/src/serve/routes/session.ts` 现已导入错误文案 helper（#20290），因此本 head 上完整构建与类型检查在**没有任何临时补丁**的情况下通过。上面第 8 轮的构建说明描述的是那个更早的 head，作为历史保留。

### 第 9 轮验证计数

- CLI：7 文件合计 138 个用例；Web Shell：15 文件合计 583 个用例；SDK 公开类型围栏 35 个用例；TS 行数棘轮 9 个用例。
- 完整 `npm run build` 与完整 `npm run typecheck` 全绿且未打任何源码补丁；每个改动文件的 Prettier、ESLint 与 oxlint 均干净。
- 生产变异矩阵：3/3 全部击杀且字节级还原——删掉携带年龄从句、令其在实时拍也触发的反向对照（`<` → `<=`）、以及用携带从句遮蔽 inode 从句（后者同时打红第 8 轮的 inode 年龄用例）。
- 真实 Chromium 加载打包后的生产组件：6/6 项通过。携带快照渲染出 `data-disk-freshness="stalled"`，字节与 inode 两个年龄标记都渲染，且两种语言下读数时间戳都连续（`ar`：`direction: rtl`、`date.right === time.left === 568`；`en`：`ltr`、`166`）。这同时确认合入的上游侧栏/i18n 改动没有扰动磁盘卡片。
- 独立真实环境：在私有 user + mount 命名空间内、对重建后的 daemon 与三块真实 tmpfs 跑过 12/12 项。真实字节耗尽把工作区设备压到剩余 9 MB 并触发危急；该压力下 `POST /session` 返回 HTTP 200；把受监测路径替换为自指软链制造出真实 `ELOOP` 探测失败、整个挂载被携带，issue 文案随即点明 `last real reading <上次读数的 ISO>` 且与实时文案不同；两个方向都恢复到 `ok`；真实 OS inode 耗尽达到 `ffree=0` 而字节仍健康。一条负向对照确认坏工作区的会话拒绝属 `ELOOP` 路径校验而非磁盘准入，因此「非阻断」这一主张仅由字节耗尽那一臂承重。

## 第 10 轮：批准人的三条意见与继承的 E2E 红（2026-12-13）

批准本 PR 的专家评审留下三条非阻塞意见，本轮全部处理；并再次合并 `main`（零文件重叠，本 PR 净增量未变）。

- **「本拍全新鲜」判定里的 inode 那一半没有用例（R3-1）。** 把它换成 `true` 后所有对话框套件仍全绿。可达的生产者形态是 `carryInodes`：字节本拍重读、inode 数值沿用并带更旧的时间戳，同时一个不可解析的兄弟目标冻住聚合哨兵——于是只有该合取项挡在「仅重读字节」与「清除缓存的 inode 危急行」之间。新增两条仲裁用例双向钉住：携带 inode 的那一拍保留缓存危急行与 Error 徽章；把 inode 时间戳移到本拍则清除它们。
- **两个粘贴面对同一年龄用了不同拼写（R3-2）。** 导出打印 `[inodes last read X]`，而卡片复制文本打印 `[inodes last read: X]`。两个从句现在都来自复制模块里的同一个共享 helper，措辞与谓词只存一处；拼写采用导出与 cli 侧 issue 文案已在用的那种。新增跨面用例从同一快照的两份渲染中提取方括号从句并要求相等。
- **无时间戳的旧版冷启动一拍在卡片上读作 `pending`、在导出里却是 `partial sample`（R3-3）。** 带数值的挂载意味着采样确实发生过，因此分类器现在对该形态返回无时间戳的 `partial`，两个面由构造一致。全语言扫描覆盖该新状态。

### 第 10 轮验证计数

- CLI：7 文件合计 138 个用例；Web Shell：15 文件合计 588 个用例（合并 `main` 为这些文件带入 1 条上游用例）；SDK 公开类型围栏 35 个用例；TS 行数棘轮 9 个用例。
- 合并后完整 `npm run build` 与完整 `npm run typecheck` 全绿；每个改动文件的 Prettier、ESLint 与 oxlint 均干净。
- 生产变异矩阵：3/3 全部击杀且字节级还原——把 inode 合取项换成 `true`、让导出重新手写冒号拼写、以及删掉无时间戳 partial 分类。
- 在重建后的 daemon 上重跑独立真实环境：12/12 项通过（真实字节耗尽至剩余 9 MB、该危急压力下会话准入 HTTP 200、真实 `ELOOP` 探测失败携带整个告警挂载并令 issue 文案点明其读数年龄、两个方向的恢复、真实 OS inode 耗尽至 `ffree=0`）。
- 真实 Chromium 加载打包后的生产组件：7/7 项通过，新增一条跨面检查——把同一快照分别经卡片复制文本与工具栏导出渲染，要求方括号读数年龄从句完全相同，从而在**出厂代码**而非仅单测夹具中见证统一拼写。

### 本 head 的 CI 归因

- **`web-shell E2E Smoke` 是继承红，不是回归。** 四条失败全在同一个关于转录/输入框对齐与时间线居中的 spec，断言以 strict-mode violation 失败：导航 rail 的 `action` 属性是两个带 title 按钮（「Conversation outline」与「Search this conversation」）的 fragment，故 `:scope > button[title]` 匹配到两个。三条证据：该 spec、导航组件、传入该 fragment 的 viewport、应用外壳及其样式表在本 PR 的 base 与 head 之间**全部逐字节相同**；本机双臂跑该 spec，在 head 与「把本 PR 触碰的每个文件还原成 base 提交」两种情形下都复现同一 strict-mode violation，且 base 臂失败的正是 CI 失败的那四条；本 PR 的 diff 不在该渲染路径上。首次本机尝试被丢弃而非计入：两臂都因缺共享库而未能启动浏览器，那是环境失败、不是复现。
- **Java 车道的失败属基础设施，且由上游跟踪。** 不同运行上出现两种签名：`Hosted failover E2E` 报 Spring 服务从未就绪而其自身日志显示已启动并绑定端口（伴随 Maven 校验和验证失败）；以及 `HostedProcessCrashIT.harnessIngestResumesPublicSseAfterAdmittingJavaDiesAndAckIsLostOnMySql` 期望 `["RESTART_", "OK"]` 却只收到 `["RESTART_"]`。后者由 issue #20213 跟踪，而该 issue 是从一次 **main** CI 运行开出的；失败测试文件的 blob 在本 PR 的 base 与 head 之间逐字节相同。本 PR 不改任何 Java 或 managed-agent 文件，整个模块 diff 为空。
- **watcher 可能计为红的三行其实是 cancelled，不是失败。** `PR lifecycle review / publish-review`、`PR lifecycle review / review-pr` 与 `pr-self-report-label / label` 被同一并发组中更新的运行取代。只有按 conclusion 过滤 `check-runs` 才能把它们与真失败区分开。

## 第 11 轮：导出不再丢弃它已持有的读数时间（2026-12-13）

在本 head 上重新做的「仅 Critical」复审**批准**了该增量、未发现阻断合入的缺陷，并独立得出关于 E2E smoke 红的相同结论，还点名了跟踪该用例的开放 issue。最新一轮沙箱验证同样通过，并记录三条非阻塞观察。其中一条是当前 daemon 就会产生的形态上的真实信息丢失，本轮修复；另两条在下方披露，而不扩成新的表面。

- **已修：导出丢弃了「有时间戳的首个部分拍」已知的读数时间。** 尚无完整采样落地时聚合哨兵为 0，但本拍 stamped 的挂载带有客户端已持有的读数时间。卡片打印 `Sampled at: <iso> (partial sample)`，而导出的 `sampledAtMs === 0` 兜底排在分类器时间戳之前，只打印裸的 `(partial sample)`。现在该后缀由分类状态推导，有时间戳就保留，因此无时间戳的旧版形态保留裸限定词，有时间戳的形态不再丢失证据。
- **披露：Runtime 行对「level 为 ok 的每一种部分采样」都读作 `Sampling…`，不只是旧版形态。** `formatDiskRuntimeValue` 只要 `sampledAtMs === 0 || mounts.length === 0` 就返回 `runtimeSampling`，且排在 critical/warning 与 stalled 分支之后，因此该分歧同时覆盖当前 daemon 产生的「本拍已 stamped 的部分拍」与旧 daemon 产生的无时间戳形态。实测：有时间戳形态下卡片为 `Sampled at: <iso> (partial sample)`、导出为 `(partial sample; sampled <iso>)`，而两种形态的 Runtime 行都读 `Sampling…`。这是第三个磁盘面，在本 PR 之前就已分歧，且不打印时间戳也不打印过期数值。既有用例刻意钉住「部分冷启动采样不得在保留的危急 issue 旁声称 Healthy」，故 critical/warning 分支必须继续优先；对齐该行需为五种语言新增复制键并给出不声称健康的限定词，因此留作已知边界而不在此扩展。
- **披露：`reason: 'both'` 的 issue 文案不点明 inode 年龄，`(+N more)` 折叠不点明次级挂载的年龄。** 两者都是完整性缺口而非错误陈述——`both` 文案只打印字节数值，因此绝不会把过期 inode 数值当作新鲜值呈现。

### 第 11 轮验证计数

- 实测于 `fda251fef2b9`（本改动 cherry-pick 前的 base）：CLI 7 文件合计 138 个用例；Web Shell 589 个用例；SDK 公开类型围栏 35 个用例。完整 `npm run build` 与完整 `npm run typecheck` 全绿。该 Web Shell 数字是 15 文件的 daemon-status/overload 选择集，不是整包总数：`client/components/dialogs` 下的十一个套件 `daemon-disk-copy`、`DaemonStatusDialog.freshness`、`DaemonStatusDialog.freshness.export`、`daemon-status-export.freshness`、`daemon-status-export`、`daemon-status-format`、`DaemonStatusDialog`、`DaemonStatusDialog.toolbar`、`DaemonStatusDialog.metrics-sync`、`daemon-status-contracts`、`daemon-overload-copy`，外加 `client/components/sidebar/WebShellSidebar.overload-strip`、`client/i18n`、`client/AppPresentation` 与 `client/daemon/workspace/hooks/useDaemonOverloadPause`。第 12 轮在 cherry-pick 后的 head 上重测同一选择集。
- 「再次丢弃时间戳」的生产变异被新用例击杀，且字节级还原。
- 重跑独立真实环境：12/12 项通过。真实 Chromium 加载打包后的生产组件：7/7，含跨面从句比对。
- 每个改动文件的 Prettier、ESLint 与 oxlint 均干净。

## 第 12 轮：完整采样之后被重读的读数适用同一证据规则（2026-12-14）

对 cherry-pick 后分支的首轮评审发现：第 11 轮所修分支的紧邻下一个分支仍在丢弃最新读数时间，且第 11 轮记录里的两处交叉引用已与出厂代码不符。三条本轮全部处理。

- **已修：`partialAfterComplete` 丢弃最新读数时间。** 完整采样落在 T1、随后某一拍把其中一个挂载重读为 T2 而聚合哨兵仍为 T1 时，分类器返回 `partialAfterComplete { at: T2, lastComplete: T1 }`。卡片打印 `Sampled at: <T2> (last complete: <T1>)`，导出却只打印 `(last complete <T1>)`，且被重读挂载自身那一行因其时间戳等于本拍而拿不到年龄从句——于是 T2 在导出里完全不出现。修前实测：头部 `Level: warning | mounts=2 (last complete 2026-12-10T09:59:59.000Z)`，被重读行 `- /tmp [ok]: free=2.00 GiB / 100.00 GiB`。现在后缀为 `(sampled <T2>; last complete <T1>)`，两个值都与卡片一样取自分类状态。原先钉住旧头部的用例改为钉住新头部，并额外断言最新读数确实出现。
- **已更正：Runtime 行披露的范围写窄了。** 原文只点名无时间戳的旧版形态、并称对齐它是仅旧版的收益，而 `formatDiskRuntimeValue` 对 level 为 `ok` 的每一种部分采样都返回 `Sampling…`，包含本拍已 stamped 的当前 daemon 形态。披露现在写明真实判据与两种形态的实测输出，不再与本文件前面记录的第 5 轮规则自相矛盾。
- **已更正：第 5 轮导出规则标注为被取代，第 11 轮计数标注其实测 head 与选择集。** 第 11 轮的数字测于 cherry-pick 前的 base；第 12 轮在 cherry-pick 后的 head 上重测同一具名 15 文件选择集，使设计记录与 PR 描述可以对齐，而不是各引一个未标注的数字。

### 第 12 轮验证计数

- 在 cherry-pick 后的 head 上、按上面第 11 轮具名的选择集实测：Web Shell 该 15 文件合计 591 个用例；CLI 7 文件合计 138 个用例；SDK 公开类型围栏 35 个用例；本改动直接触及的四个导出/复制套件——`daemon-disk-copy`、`daemon-status-export`、`daemon-status-export.freshness`、`DaemonStatusDialog.freshness.export`——合计 37 个用例通过（把其中之一换成 `daemon-status-format` 会得 38，故具名而非泛称）。
- 完整 `npm run build` 与完整 `npm run typecheck` 全绿；每个改动文件的 Prettier、ESLint 与 oxlint 均干净。
- 两条生产变异被击杀且字节级还原：删掉新的 `partialAfterComplete` 从句，以及删掉第 11 轮 `partial` 从句的反向对照——两个分支各由自己的用例钉住。
- 在重建后的 daemon 上重跑独立真实环境：12/12 项通过。真实 Chromium 加载打包后的生产组件：8/8，新增一条检查——完整采样之后被重读的读数在卡片与导出两侧都保留其读数时间，而被重读行自身不带年龄从句。

## 第 13 轮：导出的新鲜度渲染改为穷尽（2026-12-14）

本分支合并了 `main`，带入 #20394（闭合 #20220 的合入后评审跟进）——打红本 PR 构建车道的继承 `TS5055` 断链已消失，且合并后本 PR 的四个文件逐字节未变。随后第 2 轮评审提出一条结构性建议，本轮处理。

- **结构性修复：导出的新鲜度后缀现在对状态联合穷尽。** 原后缀是以 `: ''` 收尾的三元链，因此它没有命中的 `DiskFreshnessState` kind 能编译通过，并**静默**导出没有任何新鲜度限定词的 `Level: … | mounts=N`。卡片侧 `freshnessLine` 对同一联合做无 `default` 的 switch，故新增 kind 在那里已是编译错误、在这里却不是。正是这一不对称使该链在第 5–7、11、12 轮被反复手工补丁。现在改为 `diskFreshnessSuffix` helper，用无 `default` 的穷尽 `switch`，并把 `complete` 与 `pending` 保留为显式的「无后缀」分支。
- **验收检查用编译器当裁判，而非靠读代码。** 完整树：`tsc -p packages/web-shell/tsconfig.json --noEmit` 干净、零 `TS2366`。给联合加第七种 kind：**两条** `TS2366`，一条在卡片 `freshnessLine`、一条在新的 `diskFreshnessSuffix`——改动前只有卡片侧报错。把联合还原为六种后重新 typecheck 干净，两个文件均字节级还原。四个导出/复制套件仍 37 项通过，故该重构保持行为不变。
- **披露：`complete` 快照在导出里仍不打印读数时间**，而卡片打印。这是既有形态、在 base 上同样如此。该界是**有条件的、不是普适的**：它只对携带 `tickSampledAtMs` 的载荷成立——此时 `complete` 意味着尝试时钟未超过最新读数，而监测每 30 秒采样一次，故读数至多比导出自身的 `Generated at:` 行旧一个采样间隔。**省略**尝试时钟的载荷会让 `tickAtMs` 回退为最新读数，于是无论读数多旧 `stalled` 都为假、状态仍是 `complete`。实测：一个 347 天前、无尝试时钟的读数被判为 `complete`，导出为 `Level: ok | mounts=1`，任何位置都没有读数时间。评审自己建议的形状也把 `complete` 保留为显式无后缀分支，且既有断言钉住该裸头部，故留作已知边界而不在此闭合。
- **披露：一个等价类变异存活，落在生产者发不出的两种形态上。** 把 `partial` 分支的 `state.at` 换成尝试时钟的 ISO 串，只会改变「显式 `tickSampledAtMs: 0」与「挂载时间戳晚于尝试时钟」这两种快照。监测在一拍开始时取尝试时钟并用同一值给每个挂载打戳，故所有生产形态上两者相等；旧 daemon 是省略该字段而非发 0。要钉住它就得断言一个自相矛盾的夹具，因此记为覆盖缺口，而不用合成用例去闭合。
- **已更正：第 12 轮「四个导出/复制套件」的标签现已具名。** 把其中之一换成 `daemon-status-format` 会得 38 而非 37，故记录改为具名选择集而非泛称。

### 第 13 轮验证计数

- 重构后四个具名导出/复制套件 37 项通过；上面的编译器裁判即穷尽性的验收证据。
- 合并后的 head 上完整 `npm run build` 与完整 `npm run typecheck` 全绿；每个改动文件的 Prettier、ESLint 与 oxlint 干净。
- 该具名 15 文件过滤列表在本 head 上实际选中 **16** 个文件、通过 **598** 项：vitest 位置过滤器是子串匹配，故 `client/i18n.test.ts` 也会选中 `client/components/overview/overview-i18n.test.ts`（3 项）。预期的 15 个文件合计 595 项。CLI 7 文件合计 138 项；SDK 公开类型围栏 35 项。
- 在重建后的 daemon 上重跑独立真实环境：12/12 项通过。真实 Chromium 加载打包后的生产组件：8/8。

## 第 14 轮：分类只有一个权威，措辞只有一个来源（2026-12-14）

下一轮评审针对上一轮引入的 helper 提了两条结构性建议，另有两条延后项。四条本轮全部处理。

- **已修：导出改为从分类器的时刻与共享措辞渲染。** `diskFreshnessSuffix` 原先重算 `new Date(newestReading|tickAtMs).toISOString()`，尽管 `state.at` / `state.attempt` 已携带这些时刻；它还重新拼装了卡片标签表里已有的措辞。分歧已可见：导出打印 `last complete <iso>`，共享标签打印 `last complete: <iso>`，两者各被不同套件钉住。现在 helper 只接收 `state`，每个措辞都取自为此导出的 `ENGLISH_FRESHNESS_LABELS`，导出只保留顺序与标点。唯一有意的拼写变化是 `last complete:` 补上冒号，其断言同步移动。见证：改动共享的 `lastComplete` 措辞会**同时**打红两个面的套件——这正是单一来源的含义。
- **已修：`pending` 判定只有一个权威。** 导出原先在调用 helper 之前就把 `sampledAtMs === 0 && mounts.length === 0` 分流为 `Level: not yet sampled`——正是分类器自己的 `pending` 判据——于是该判定存在于两处，而 helper 的 `pending` 分支不可达、落在穷尽性保证之外。现在该分支以 `getDiskFreshness(...).state.kind === 'pending'` 为条件，并用 `state.attempt` 拼文案，保留被钉住的措辞。helper 的 `pending` 分支注明本调用点会先行拦截。见证：把分类器 pending 的尝试时刻平移一秒会打红导出的 pending 断言，证明导出跟随分类器而非自留一份拷贝。
- **已修（延后项）：`stalledPartial` 分支的两个时刻现已钉住。** 该分支原先只断言 `(partial sample; no reading since` 前缀，因此交换读数与尝试两处插值能在全部四个套件下照常通过。现在断言具名两个不同时刻，该交换被击杀。
- **已更正（延后项）：`complete` 的年龄界是有条件的、不是普适的。** 上一轮披露称读数至多旧一个采样间隔。这只对携带 `tickSampledAtMs` 的载荷成立；省略它的载荷会回退为最新读数，于是无论读数多旧 `stalled` 都为假。用一个 347 天前、无尝试时钟的读数实测：状态 `complete`、导出 `Level: ok | mounts=1`、任何位置都无读数时间。披露现在写明该条件与该实测。

### 第 14 轮验证计数

- 改动后四个具名导出/复制套件 37 项通过。
- 三条生产变异被击杀且字节级还原：交换 `stalledPartial` 两时刻；改动共享 `lastComplete` 措辞（打红两个面，证明单一来源）；平移分类器 pending 的尝试时刻（打红导出 pending 断言，证明单一权威）。
- 完整 `npm run build` 与完整 `npm run typecheck` 全绿、零 TS 错误；每个改动文件的 Prettier、ESLint 与 oxlint 干净。具名 15 路径过滤列表选中 16 个文件、通过 598 项；CLI 7 文件 138 项；SDK 公开类型围栏 35 项。
- 在重建后的 daemon 上重跑独立真实环境：12/12 项通过。真实 Chromium 加载打包后的生产组件：8/8。
- 有一次套件运行被丢弃而非计入：它与全量构建并发，构建正在重写 `packages/core/dist`，导致六个文件解析不到 `@qwen-code/qwen-code-core/utils/input-history.js`。构建结束后重跑，16 个文件全部通过。

## 第 15 轮：最后一处手抄的共享措辞（2026-12-14）

批准评审在 #20405 合入前一分钟落了一条 P2，因此它随其余改动一起进入了 `main`。在当前 `main` tip 上核实仍成立：导出的 `not yet sampled` 行手写 `last attempt ${state.attempt}`，而同文件的 `stalled` / `stalledPartial` 分支已取自 `ENGLISH_FRESHNESS_LABELS.lastAttempt`，卡片的 pending 分支则取自当前语言的 `lastAttempt`——英语下即同一张表。今日输出逐字节相同，但将来改动共享措辞会更新其余英文站点、却静默落下这一处——正是第 14 轮闭合的那类漂移。

- **已修：该行也改为取自共享措辞。** 在 `packages/**` 全量扫这些标签表措辞，没有别的磁盘新鲜度站点手抄其中任何一条；Load admission 段自带的 `Sampled at:` 行属另一个既有域，不读这张表。两处导出专用字面量刻意保持字面量：`not yet sampled`，因为卡片按设计把该状态拼作 `pending`；以及 `partial` / `partialAfterComplete` 分支里的 `sampled <iso>`，因为卡片把同一证据印成自己的 `Sampled at:` 头部——两者都没有可取用的共享对应项。
- **见证：两臂实测，而非推断。** 改动共享 `lastAttempt` 措辞，在两臂上都打红 `daemon-status-export.freshness` 与 `daemon-disk-copy` 里**同样的四个用例**；差别在于**哪条断言**失败。在本 head 上，pending 用例失败于它的导出断言，实收 `Level: not yet sampled (LASTATTEMPT ...)`。把导出还原成修前版本、施加同一变异后，该用例改为失败于它的 `stalledPartial` 断言，而 pending 的导出断言通过——也就是说修前没有任何断言抓得住导出自己那份抄写。两个文件均字节级还原，随后四个具名套件重新全绿（当时 37 项，尚未加入下面那条接线用例）。
- **修正状态行的溯源（评审 R1-1）。** 原句把第 11–14 轮记到 #19927/#20175 名下，但 `git show <squash> -- <本文件>` 显示那四个标题是 `31ecc11ae6be`（#20405）加入的；第 1–5 轮随 `c99523fa3a`（#19927）、第 6–10 轮随 `da6c8287cb`（#20175）。它对第 15 轮的表述也与上方正文相反：状态行说「该次合入之后才落地」，正文说「合入前一分钟提出」。两版现统一为「合入前提出、由本跟进 PR 修复」。后一轮评审又指出首次修正仍从第 2 轮起算，把 `c99523fa3a` 加入的无编号章节 `Post-merge Review Hardening`（即第 1 轮）漏在归属之外；现映射从第 1 轮起算。
- **补上这套接线原本缺的 CI 守卫（验证 S1），随后两次扩宽（评审 R2-1 与 R3-1/R3-2）。** 独立沙箱验证观察到：把那一行生产代码还原后，四个具名套件仍 37/37、整个 `dialogs` 目录全绿——两种写法输出相同，既有断言看不见「改回字面量」。新增 `reads every shared freshness phrase in the export from the table, not a local literal`：临时替换导出读取的**全部四条**措辞——`lastAttempt`、`noReadingSince`、`partial`、`lastComplete`——在**同一个变异窗口内**渲染六个快照（pending、stalled、stalledPartial、带时间戳的 partial、无时间戳的 partial、partialAfterComplete），逐个断言渲染行带上替换词，并在 `finally` 中全部还原。首版只覆盖 pending 分支；下一轮评审实测出另两条 `lastAttempt` 分支仍无守卫，再下一轮又实测出另外三条措辞同样如此。渲染输入标注为 `DaemonDiskSpaceSnapshot`，挂载改用类型化的共享夹具 `healthyMount` 而非手写字面量；`tsconfig.type-tests.json` 把该测试与既有类型漂移守卫一起编译，因此快照类型字段被改名或新增必填项时这里也会让 `npm run typecheck` 报错。把导出中**九处读表点任意一处**改回字面量，都恰好只打红这一条用例，其余 37 条保持绿。
- 四个具名导出/复制套件 38 项通过——既有 37 项计数不变，加上上面那条接线用例——故生产修复本身保持输出不变。完整 `npm run build` 与完整 `npm run typecheck` 全绿、零 TS 错误；Prettier 与 oxlint 干净，ESLint 亦 exit 0（本仓把 `no-any` / `no-require` 交给 oxlint，故单看 ESLint 不构成这两类规则的证据）。具名 15 路径过滤列表在本 head 选中 17 个文件、通过 613 项（`main` 新增的 event-inbox i18n 套件现在也命中 `client/i18n.test.ts` 的子串过滤）。CLI 7 文件 138 项与 SDK 公开类型围栏 35 项测于 `39a6ec26f199`，其中 `daemon-status-export.ts` 的字节与本 head 相同。
- 在重建后的 daemon 上重跑独立真实环境：12/12 项通过。真实 Chromium 加载打包后的生产组件：8/8。

## 开放问题

- 无。阈值、非阻断策略、监测范围与移动端角标规则均已敲定。
