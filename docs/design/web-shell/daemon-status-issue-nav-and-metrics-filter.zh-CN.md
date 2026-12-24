# Daemon 状态 Issue 可操作导航、更新状态行与指标图表分组

[English](daemon-status-issue-nav-and-metrics-filter.md) | [简体中文](daemon-status-issue-nav-and-metrics-filter.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-17
- **范围**：`packages/web-shell`（Daemon 状态对话框 UI、可访问的区块锚点、诊断会话筛选、指标图表分组、概览更新状态行、i18n 文案目录）

## 问题描述

Daemon 状态对话框把后端问题展示为原始英文汇总行，缺少通往可解决问题的界面的路径。运维人员看到待审批权限警告、日志降级、工作区预检失败、连接容量压力或 ACP 通道中断时，只能自行猜测应查看哪个 Tab 和卡片。

另外三处相邻缺口在移动端尤其拖慢排障：

1. Issue 行只是只读诊断文本；只有通道 Worker 问题带操作按钮，其余问题代码都是死胡同。
2. 概览「Daemon」卡片只显示运行版本，不显示是否有可用更新、是否已暂存或不支持自动更新，尽管 workspace client 已经暴露了更新状态 API。
3. 指标 Tab 一次性渲染全部 12 张联动图表。窄屏或故障排查时，要找到内存、延迟或连接图表必须在无关图表中滚动。

## 目标

1. 把每个可操作的后端问题代码映射为精准的站内导航目标，附带紧凑的本地化操作按钮，同时保留原始问题消息以便 grep/复制导出。
2. 在概览 Daemon 卡片中增加一次性更新的状态行，展示已是最新、有可用更新、准备中、已就绪、重启中、需手动更新与不支持更新等状态，且不新增后台轮询。
3. 在指标 Tab 增加轻量且互斥的图表分组筛选（全部、延迟与过载、资源与内存、连接与吞吐），同时完整保留共享联动游标、触屏锁点与时间戳对齐。
4. 全部新 UI 文案覆盖 5 套 locale，并保持 transcript 构建使用空 stub。

## 非目标（范围边界）

为避免与并行 Daemon 状态工作冲突：

- 不修改 `/daemon/status` 后端路由或协议类型。
- 不触碰磁盘清理、日志/启动卡片内部、SSE 准入文案、工作区诊断选择器或多工作区诊断路由。
- 不改变 `SvgLineChart` 的非受控行为与 `UsageDashboardTab`。
- 不为更新状态增加新的轮询循环；侧栏 `UpdateControl` 仍是唯一的重启入口。

## 方案设计

### 1. Issue 导航映射与区块锚点

- 新增纯映射模块，把已知问题代码映射到目标 Tab、稳定的 `data-daemon-section` 锚点、可选的诊断会话筛选、可选的指标分组，以及本地化动作文案键。
  - `pending_permissions` → 诊断 Tab、会话卡片、`pending_permissions` 筛选。
  - `session_capacity_high` / `total_session_capacity_high` → 诊断 Tab、会话卡片、`all` 筛选。
  - `daemon_log_degraded` → 诊断 Tab、日志与启动卡片。
  - `preflight_error` / `mcp_budget_exhausted` / `mcp_budget_warning` / `workspace_status_unavailable` → 诊断 Tab、工作区诊断卡片。
  - `connection_capacity_high` / `rate_limit_hits` → 指标 Tab、`connections` 分组。
  - `system_overloaded` → 指标 Tab、`latency` 分组。
  - `daemon_memory_pressure` / `daemon_host_memory_high` / `daemon_host_memory_critical` → 概览 Tab、内存卡片。
  - `acp_channel_down` / `acp_channel_quarantined` / `native_scanner_unavailable` / `daemon_runtime_failed` / `daemon_runtime_starting` → 概览 Tab、运行时卡片。
  - 通道 Worker 代码（`channel_worker_exited`、`channel_worker_partial_connect`、`channel_restore_failed`）继续映射到现有 `ChannelRecoveryAction` 重试按钮，不渲染导航按钮。
  - 未知代码不渲染操作，保持对新版 daemon 的前向兼容。
- 为共享卡片基元增加可选的区块锚点属性，并在运行时、内存、日志与启动、会话、工作区诊断与指标面板上挂载锚点。
- 新增 `pending_permissions` 诊断会话筛选（`pendingPermissionCount > 0`），带计数与本地化筛选芯片文案。`DiagnosticsSessionControls` 接受带 key 的外部筛选请求 prop，使 Issue 跳转能预选筛选，同时不破坏用户手动点击筛选芯片的行为。
- 点击 Issue 动作时先切换 Tab 并排队筛选/分组请求，在目标 Tab 提交后按锚点定位并平滑 `scrollIntoView`。若诊断卡片仍在等待 full 报告，待滚动请求会等该加载落定后再定位锚点；确认锚点缺失时静默丢弃。待滚动完成或被丢弃后，已消费的筛选/分组请求会被清除，使面板之后重新挂载时从用户手动选择的状态开始，而不是重放跳转请求。

### 2. 概览更新状态行

- 新增独立状态行组件，挂载在概览 Daemon 版本行下方。仅在非 `connectionsOnly` 模式且 workspace client 同时暴露 `daemonUpdateStatus` 与 `prepareDaemonUpdate` 时启用。
- 仅在挂载（使用 daemon 缓存的检查结果）与显式点击「检查更新」时查询一次（传入 `refresh=true` 绕过路由缓存）；不安装任何定时器或后台轮询，并防止 StrictMode 重复调用 effect 导致挂载时发出重复请求。
- 展示本地化紧凑状态：检查中、已是最新（含版本）、有可用更新（含版本；可安装时提供「准备更新」）、需手动更新、正在准备/安装、已就绪（提示在侧栏重启）、重启中、不支持自动更新与检查失败。
- 调用 `prepareDaemonUpdate` 时防止并发重复点击与过期代际结果回写。检查失败或不支持的 daemon 降级为静默弱化文本，不升级成页面级告警。
- 所有异步回调都对照卸载状态与客户端变更做守卫，避免组件卸载后仍 setState。

### 3. 指标图表分组

- 新增纯分组配置模块，包含 4 个分组：`all`（12 张图）、`latency`（并发、事件循环延迟、API 延迟、提示延迟、LLM API 延迟）、`resources`（CPU、内存、Token 消耗）、`connections`（请求、模型 API 健康度、连接、IPC 管道）。
- 在同步时间条旁渲染紧凑、可横向滚动的芯片栏，并显示每组图数。芯片不折行；粗指针触控目标最小高度 44px。
- 只筛选当前渲染的图表卡片。底层时间桶、`series` memo、共享同步索引、tooltip 来源与触屏锁点时间戳逻辑保持不变。
- 当切换分组隐藏了持有当前选中态（`sourceId`）的图表时，通过现有 `clearSelection` 路径清除选中态；当来源图表仍可见时，保留当前悬停对比或触屏锁点；分组芯片栏位于外部点击豁免区域内，因此点击芯片不会丢失触屏锁点。

## 设计决策与理由

- 导航元数据放在纯模块中，测试无需挂载对话框即可钉死每个代码到目标的映射。
- 锚点作为现有卡片 DOM 的属性而非新增包裹节点，避免影响网格布局、焦点与滚动行为。
- 外部会话筛选与指标分组请求使用单调递增的 `key`，使初次挂载即可应用请求值，后续请求只生效一次，且不会与手动操作打架。
- 更新状态行只负责检查与准备；重启仍留在侧栏控件中，那里已有 daemon 不可达与超时的完整处理。
- 分组筛选清除被隐藏的选中态，而不是保留不可见的来源，避免图表卸载后出现卡住的「对比中」状态条或悬空 tooltip。

## 约束与风险

- 新增到 daemon 状态与 daemon ops 目录的文案必须同时存在于英语、简体中文、繁体中文、俄语与阿拉伯语，且 zh-TW 不含简体专用字形。
- 由于目录模块已在 `TRANSCRIPT_STUBS` 中替换为空 stub，transcript 包体仍需保持隔离。
- 缺少更新路由的旧 daemon 可能返回错误或 unavailable 状态；状态行必须保持紧凑且不阻塞。
- 不得引入后台更新轮询，因此已暂存的更新会在状态行重新挂载或用户点击检查后显示。

## 验证计划

- 纯单测覆盖 Issue 导航映射与指标分组划分（精确覆盖 12 张图、无重复无遗漏）。
- 更新状态行组件测试：挂载单次查询、无轮询、重复点击守卫、手动与不支持降级、卸载安全。
- 对话框测试覆盖 Issue 跳转（Tab、会话筛选、锚点与滚动）、指标分组芯片、图表筛选、选中态保留/清除与更新行挂载。
- 既有测试套件覆盖诊断会话筛选、daemon 状态契约、i18n 一致性、RTL 代码方向，以及构建、typecheck、Prettier、lint 与测试文件体积门禁。
- 真实浏览器桌面端与 390px 移动端截图覆盖 Issue 按钮、更新状态行、分组芯片与同步游标。

## 验收标准

- 每个可操作的 Issue 代码都渲染本地化跳转按钮，并落到正确的 Tab、卡片与筛选/分组；原始消息与通道恢复动作保持不变。
- 概览 Daemon 卡片通过单次按需查询展示更新状态，绝不后台轮询。
- 指标 Tab 暴露全部/延迟/资源/连接芯片及 12/5/3/4 计数，只渲染匹配的图表，同时保持游标对齐并仅清除被隐藏的选中态。
- 5 套 locale 完整、双语设计文档互链、测试通过，且 transcript 构建继续由空 stub 支撑。
