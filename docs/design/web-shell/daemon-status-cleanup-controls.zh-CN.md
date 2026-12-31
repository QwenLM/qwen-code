# Web Shell Daemon 状态：清理控制与日志新鲜度收口

[English](daemon-status-cleanup-controls.md) | [简体中文](daemon-status-cleanup-controls.zh-CN.md)

状态：已实现（Daemon 状态清理与新鲜度跟进项的 S1）。

## 问题

Daemon 已提供自动清理控制器与手动清理路由（`GET /daemon/cleanup`、`POST /daemon/cleanup`），`GET /daemon/status` 也携带 `runtime.cleanup`，但 Web Shell 既无法展示也无法驱动：

1. **缺少清理可见性与操作入口。** 运维能看到磁盘空间告警，却看不到自动清理是否启用、是否运行中、执行周期以及上次运行删除了什么；也无法在状态界面预览或执行定向清理。
2. **缓存的 `detail=full` 遮蔽了更新的日志健康状态。** Diagnostics 标签页把 `(fullReport ?? report).daemon` 整块传给日志卡片，打开后缓存的旧 full 报告会继续显示 `logHealth: 'ok'`，即使 5 秒一次的 summary 轮询已经发现 `degraded`、`logMode` 或启动耗时的变化。
3. **缺少本地化文案。** `daemon.transport.sseAdmission` 仅在 `zh-CN` 与 `ru` 有译文，`zh-TW` 与 `ar` 会静默回退到英文。

## 目标

- 为 `GET /daemon/cleanup` 与 `POST /daemon/cleanup` 补齐 SDK 类型与客户端方法，并透传 HTTP 错误体（`403 cleanup_connection_unsupported`、`409 cleanup_in_progress`），供界面给出精确指引。
- 在 Overview 标签页新增独立清理区块，并在磁盘空间诊断卡片中展示紧凑的自动清理状态（以及可选的工作树清理快捷入口）；老版本 daemon 省略 `runtime.cleanup` 时平滑降级。
- 提供完整的手动清理闭环：按后端声明的分类勾选（默认全选）、模拟运行预览、展示最近一次预览预计释放结果的明确二次确认、分项结果明细、请求进行中的防重入保护，以及真实执行成功后调用 `refreshAll()`。
- 在复制诊断导出中同步输出脱敏后的清理摘要。
- 通过拆分实时字段与详情字段修复 Diagnostics 日志新鲜度问题，并补齐 `zh-TW` 与 `ar` 的 SSE 准入译文。

## 边界

- 不修改后端协议：本 PR 仅消费既有清理路由与 `runtime.cleanup` 字段。
- 明确留给并行后续项：`/daemon/status` 的 `workspace` 查询参数处理、隔离渠道与 ACP 挂载卡片（S2）；跨标签页问题导航与指标图表改动（S3）。
- 浏览器不持久化任何相关状态：清理状态来自 daemon 快照与 `GET /daemon/cleanup`。

## 设计

### SDK 类型与客户端

- `packages/sdk-typescript/src/daemon/cleanup-types.ts` 定义并导出：
  - `DaemonCleanupCategory`（`'tool-results' | 'updates' | 'agent-worktrees'`）、`DaemonCleanupReason`（`'scheduled' | 'pressure' | 'manual'`）、`DaemonCleanupCategoryReport`、`DaemonCleanupReport`。
  - `DaemonCleanupStatusResponse`（`{ categories, cleanupStatus }`）、`DaemonCleanupRunRequest`（`{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }`）与 `DaemonCleanupRunResponse`（`{ cleanup, cleanupStatus }`）。
- 这些类型同时从 `packages/sdk-typescript/src/daemon/index.ts`、`packages/sdk-typescript/src/index.ts`、`packages/web-shell/client/daemon/index.ts` 与 `packages/web-shell/client/daemon-react-sdk.ts` 再导出。
- `DaemonClient.getDaemonCleanupStatus(signal?)` 通过认证 REST 发起 `GET /daemon/cleanup`；`DaemonClient.runDaemonCleanup(request = {}, signal?)` 以 JSON（无参数时发 `{}`）发起 `POST /daemon/cleanup`。两者复用既有 REST/JSON 错误路径，保持 `DaemonHttpError.status` 与 `body.code` 原样传给调用方。

### Web Shell 界面

- `packages/web-shell/client/components/dialogs/DaemonCleanupSection.tsx` 负责 Overview 卡片以及 `DiskSpaceDiagnosticsCard` 中的紧凑状态块。
  - **状态展示**：展示启用/停用、运行中/空闲、格式化后的 `intervalMs`，以及最近一次 `lastRun`（本地化的触发原因、完成时间、删除数、释放字节数与错误数）。`runtime.cleanup` 不存在时该区块不渲染。
  - **手动操作**：挂载时调用 `GET /daemon/cleanup` 读取后端声明的分类并默认全选。请求进行中或 daemon 快照报告 `running: true` 时，分类勾选框、模拟运行按钮与执行按钮全部禁用；同步的在途标志避免 React 重渲染前重复提交。
  - **二次确认**：点击「执行清理」先打开明确的确认条。确认条展示破坏性操作提示，并在当前选择已有模拟运行结果时优先展示最近一次预计释放的字节数与条目数，之后「确认清理」按钮才真正发起 POST。
  - **结果明细**：模拟运行与真实清理均展示总计摘要以及按分类的明细（删除数、释放字节数、错误数，以及跳过时的 `Skipped: <skipReason>`）。真实清理成功后会清除过期的模拟运行预览、只保留结果，并调用 `onCleanupComplete`（由对话框接到 `refreshAll()`）；更改分类会清除过期的预览与确认状态。
  - **错误提示**：`cleanup_connection_unsupported`（或 HTTP 403）提示需要主 Daemon 连接与运行时凭据；`cleanup_in_progress`（或 HTTP 409）提示已有清理任务正在执行；其余失败展示通用错误文案与错误信息。
- `DiskSpaceDiagnosticsCard` 在传入 `cleanup` 时渲染紧凑清理状态块；仅在父层提供 `onOpenWorktrees` 回调时渲染「清理工作树」快捷按钮（由 `App.tsx` 现有工作树弹窗入口接线）。
- 本地化：所有新增文案位于 `daemon-cleanup-messages.ts` 的 `EN`/`ZH`/`ZH_TW`/`RU`/`AR` 五个文案包，并由 `daemon-cleanup-messages.transcript-stub.ts` 同名空导出镜像、登记进 `TRANSCRIPT_STUBS`，避免交互文案进入导出的会话 HTML。

### 诊断导出

- `formatDaemonDiagnosticsSummary` 增加 `Cleanup:` 行（`enabled`、`running`、`intervalMs`）与 `Cleanup last run:` 行（`reason`、`finishedAt`、格式化时长、删除数、释放字节数、错误数），数据取自更新鲜的一方；无上次运行时输出 `Cleanup last run: none`。老版本 daemon 省略 `runtime.cleanup` 时不输出清理相关行。

### 日志新鲜度与译文修复

- `LogsAndStartupCard` 现接收 `daemon`（新鲜度仲裁侧：与 Overview 过载卡片相同的仲裁报告，且仅当该侧带有 `logHealth`/`logMode`/`startup` 时采用，否则回退 `fullReport?.daemon`）与 `detailDaemon`（`fullReport?.daemon`，拥有 `logPath`/`logIssues`/`logDroppedRecords`/`logDroppedBytes`）。这样缓存的 full 报告不会遮蔽更新的降级 summary，也不会在时间戳相等的旧 summary 缺少日志字段时清空卡片。
- `daemon.transport.sseAdmission` 已补进 `i18n-zh-tw.ts`（`SSE 准入（佔用 / 上限）`）与 `i18n/ar-interactive.ts`（`قبول SSE (المستخدم / الحد)`），目录测试覆盖全部已发布语言。

## 验证

- SDK 单元测试覆盖认证 GET/POST、默认 `{}` 请求体、signal 透传以及 403/409 错误码保留。
- Web Shell 单元测试覆盖清理状态展示、缺失 `runtime.cleanup` 的降级、后端分类默认全选、勾选过滤、模拟运行预览、带最近一次预计结果的二次确认门、结果明细、在途防重入、403/409 提示、磁盘卡片快捷入口回调门、文案包/ stub 一致性、诊断导出清理行，以及双向日志新鲜度回归。
- 使用真实 Chromium 截图验证桌面与移动视口下的清理卡片、磁盘卡片快捷入口与 Diagnostics 日志卡片状态；提交前运行 `npm run build`、类型检查与仓库的 lint/测试体积门禁。

## 验收标准

- 可通过 `DaemonClient` 调用 `GET /daemon/cleanup` 与 `POST /daemon/cleanup`，且公开类型从 SDK 与 Web Shell daemon 入口正确导出。
- 运维可在 Overview 与磁盘告警卡片看到自动清理状态，完成模拟运行预览、二次确认执行清理、查看分项结果，并在之后看到刷新后的清理状态与磁盘数据。
- 不含 `runtime.cleanup` 的老版本 daemon 可正常渲染，不报错也不出现死控件。
- Diagnostics 日志健康状态跟随更新的 summary，同时保留 full 报告的日志详情；全部已发布语言均包含 SSE 准入文案与新增清理文案。
