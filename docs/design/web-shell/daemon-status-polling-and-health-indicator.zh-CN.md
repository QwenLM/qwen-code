# Web Shell Daemon 状态轻量化轮询、侧栏健康指示器与诊断工具栏控件

[English](daemon-status-polling-and-health-indicator.md) | [简体中文](daemon-status-polling-and-health-indicator.zh-CN.md)

状态：已实现（Web Shell Daemon 状态面板改进 PR 1）。

## 问题背景

Web Shell 围绕 `GET /daemon/status` 存在三处运维与开销缺口：

1. **重复且偏重的 5 秒轮询。** `App.tsx` 中的 `useDaemonOverloadPause` 在页面可见时每 5 秒请求一次 `GET /daemon/status?detail=summary`，实际只消费 `runtime.loadAdmission.overloaded`，而服务端默认 `summary` 响应会拷贝并序列化最多 180 个时间桶的 `runtime.metrics.series` 及慢路由汇总。打开 `DaemonStatusDialog` 后，弹窗又启动第二条独立的 5 秒 `summary` 轮询，导致双份 5 秒请求并存；此外弹窗打开时会无条件调用 `loadUsageDashboard({ range: 'today' })` 预热用量，即便 Daemon 已处于过载或错误状态仍会叠加转录扫描负载。
2. **侧栏缺乏 Daemon 健康可见性。** 侧栏底部的 Daemon 状态入口一直是静态图标，除过载外的警告或错误（如日志降级、待处理权限、频道恢复失败、原生扫描器退化等）在用户主动点开弹窗前完全不可见。
3. **状态弹窗工具栏缺少运维操作控件。** 查看实时跳动的指标或图表时无法暂停 5 秒自动刷新；复制诊断摘要也仅存在于过载卡片内部，非过载场景下无法一键复制完整诊断信息。

## 目标

- 为 `GET /daemon/status` 增加向后兼容的 `?metrics=0`（`0 | 1 | false | true`）查询参数，使常驻健康轮询跳过 `runtime.metrics`（`series` 与 `slowRoutes`）的采集与序列化；省略参数时保持 100% 既有行为不变。
- 统一协调 `App` 层常驻轻量健康轮询与 `DaemonStatusDialog` 的完整 `summary` 轮询，确保打开弹窗时不再并行发出两份 5 秒请求，同时保留 `document.hidden` 暂停、in-flight 去重和失败新鲜度边界。
- 当 Daemon 过载、直接打开 `metrics` 标签页或状态为 `error` 时，打开 `DaemonStatusDialog` 不再自动预热 `loadUsageDashboard({ range: 'today' })`（用户主动切换到 Usage 标签页时仍照常按需加载）。
- 复用 `App` 层单一轻量健康轮询的 `status` 与 `issues.length`，在侧栏 `daemonStatus` 按钮上展示告警/错误角标或状态点以及本地化无障碍摘要。
- 在 `DaemonStatusDialog` 顶部工具栏新增常驻的「暂停刷新 / 恢复刷新」控件（带明确的已暂停提示，且不影响手动刷新）和「复制诊断」控件（格式化输出当前 `report` 与已加载 `fullReport` 的完整、严格脱敏的纯文本摘要）。

## 范围边界

- **本 PR 不包含（留给并行 PR 2 与 PR 3）：**
  - 重构 Overview 卡片折叠层级或新增多工作区、内存、日志详情卡片（PR 2）。
  - `SvgLineChart.tsx` / `MetricsCharts` 的跨图光标联动、共享时间轴或移动端触屏手势改造（PR 3）。
- **老版本 Daemon 向后兼容：** 省略 `metrics` 参数的 `GET /daemon/status` 与旧版行为完全一致；忽略 `?metrics=0` 的旧版 Daemon 仍返回完整 `summary`，前端轻量消费方正常兼容。
- **路由归属：** `GET /daemon/status` 在运行时 Express 应用（`packages/cli/src/serve/routes/daemon-status.ts`）与冷启动 bootstrap Express 应用（`packages/cli/src/serve/run-qwen-serve.ts`）中均属于**进程全局（process-global）**路由，遵循既有 `bearerAuth`、Host 白名单与 CORS 策略；两条路径共享 `parseDaemonStatusQuery`，确保启动窗口与稳态下的查询校验语义一致。

## 设计方案

### 1. 轻量化 `GET /daemon/status` 查询选项

- `packages/cli/src/serve/daemon-status.ts` 新增 `parseDaemonStatusIncludeMetrics`（`undefined | '1' | 'true'` → `true`；`'0' | 'false'` → `false`；其余值非法）与 `parseDaemonStatusQuery`（统一校验 `detail` 与 `metrics`，非法时返回 `400` 及 `code: 'invalid_detail'` 或 `code: 'invalid_metrics'`）。
- `BuildDaemonStatusOptions` 新增可选字段 `includeMetrics?: boolean`（默认 `true`）。当 `includeMetrics === false` 时，`buildDaemonStatusResponse` 直接跳过 `getMetricsSeries()` 与 `getSlowRoutes()` 的调用且不输出 `runtime.metrics`，同时保留 `status`、`issues`、`runtime.loadAdmission` 及全部轻量计数器。
- `registerDaemonStatusRoutes`（运行时）与 `createBootstrapServeApp`（冷启动）统一通过 `parseDaemonStatusQuery` 校验参数。
- `packages/sdk-typescript` 新增 `DaemonStatusRequestOptions`（`{ includeMetrics?: boolean }`），并在 `query-suffixes.ts` 中新增 `daemonStatusQuerySuffix`，确保 `DaemonClient.ts` 严格满足行数棘轮上限（`<= 11149` 行）。调用 `client.daemonStatus('summary', { includeMetrics: false })` 发送 `GET /daemon/status?metrics=0`；省略参数或传 `includeMetrics: true` 时保持原有 URL 不变。

### 2. 前端共享轮询生命周期与用量预热守卫

- 新增 `packages/web-shell/client/daemon/workspace/hooks/useDaemonHealthSummary.ts`，负责 `App` 层常驻轻量健康轮询（每 5 秒调用 `actions.loadDaemonStatus('summary', { includeMetrics: false })`），保留 `document.hidden` 监听、挂载与定时请求的 in-flight 去重、禁用/出错时的新鲜度清除边界（覆盖 `status`/`issueCount`/`diskSpace`/`pollOverloaded`），并提供 `suspended` 开关和 `syncSummary` 回灌回调。
- `useDaemonOverloadPause` 将底层轮询委托给 `useDaemonHealthSummary`，透传 `suspended`，并在保留原有过载输出的同时暴露 `healthStatus`、`issueCount`、`diskSpace` 与 `syncSummary`。
- `App.tsx` 通过 `onPollingActiveChange` 跟踪 `DaemonStatusDialog` 是否处于实际轮询态（仅当 `activePanel === 'status'` 且弹窗内部轮询未暂停、未被 ErrorBoundary 卸载时挂起外层轮询），在 `managedMode` 下与其他本地 Daemon 告警保持一致地门控侧栏健康状态，并将 `syncDaemonSummary` 作为 `onSummarySync` 传入 `DaemonStatusDialog`。弹窗自身轮询运行时，外层轻量轮询完全停止，弹窗的 5 秒完整 `summary` 轮询结果（含失败错误）实时回灌外层，使侧栏健康角标、磁盘告警与过载状态保持同步且全场只有一条 5 秒轮询；关闭弹窗、在弹窗内点击暂停刷新，或弹窗渲染异常进入 ErrorBoundary 后，外层轻量轮询自动恢复，避免健康与过载监测冻结。
- `DaemonStatusDialog` 内的后台 `loadUsageDashboard({ range: 'today' })` 预热按目标 Daemon 源至多决策一次：当存在 `overloadHint`、`initialTab === 'metrics'`、`liveLoadAdmission?.overloaded === true` 或 `report.status === 'error'` 时跳过自动预热；用户主动切换到 Usage 标签页时仍由 `UsageDashboardTab` 按需加载。

### 3. 侧栏健康指示器

- 新增 `packages/web-shell/client/components/sidebar/DaemonHealthIndicator.tsx` 及 `DaemonHealthIndicator.module.css` 承载 `footerItems.has('daemonStatus')` 入口按钮，避免 `WebShellSidebar.tsx` 突破行数棘轮上限（`12124` 行）。
- `healthStatus` 为 `undefined` 或 `'ok'` 时，按钮保持与既有实现一致的简洁外观（无角标，无 `data-daemon-health`，`title`/`aria-label` 为 `sidebar.daemonStatus`）。
- 徽标只反映 `detail=summary` 的汇总结果。仅在 full 下产生的问题码（`preflight_error`、`mcp_budget_exhausted`、`mcp_budget_warning`、`workspace_status_unavailable`）由 `pushFullIssues` 在 `detail === 'full'` 时生成，需要查询八个 workspace 状态段；若按 5 秒频率计算就会恢复本 PR 消除的开销。因此仅有 full-only 问题的 Daemon 即便打开面板并拿到 `full` 之后，侧栏徽标仍保持简洁——full-only 问题仅显示在弹窗内的 Issues 卡片中，因为只有 `summary` 轮询会回灌侧栏。这是轻量轮询的已披露限制，不代表「完全健康」。
- `healthStatus` 为 `'warning'` 或 `'error'` 时，通过 `sidebar.daemonStatusSummary` / `sidebar.daemonStatusLevelOnly` 更新 `title` 与 `aria-label`，标记 `data-daemon-health`，并渲染装饰性 `<small aria-hidden="true">` 计数徽章（超过 9 显示 `9+`）或状态点，基于 `--warning-color` / `--error-color` 与 `--sidebar-background` 混色保证明暗主题对比度。使用 `<small>` 元素可避免被 Rail 溢出菜单的 `.moreMenu .collapseButton > span` 规则误拉伸，并全程使用逻辑 CSS 属性兼容 RTL 布局。

### 4. 弹窗工具栏暂停/恢复刷新与脱敏诊断复制

- `DaemonStatusDialog` 在 `.toolbarActions` 中新增 `autoRefreshPaused` 切换按钮（带 `aria-pressed`）：暂停后停止 5 秒 `setInterval` 并在工具栏显示已暂停提示（`daemon.autoRefreshPaused`），手动点击「刷新」仍可立即拉取一次 `summary` 与 `full`；点击「恢复刷新」后重启定时器并在页面可见且无在途请求时立即补拉一次最新状态。
- 工具栏常驻「复制诊断」按钮调用独立模块 `packages/web-shell/client/components/dialogs/daemon-status-export.ts` 中的 `formatDaemonDiagnosticsSummary`，汇总时间、版本、PID、模式、运行时长、工作区路径、Daemon 身份标识（`daemonId`/`runId`）、日志模式与健康态、有效状态（含原始 summary/full 读数）、全部活跃 issues（包含因卡片展示而在行内折叠的实时过载/磁盘问题，同时排除已恢复的过期问题）、runtime（会话/活动/ACP 通道/频道 worker/原生扫描器）、loadAdmission、内存、磁盘空间、传输/限流、慢路由、安全与配额上限（Security & limits）及已加载的 `full` 概览，并通过既有 `writeClipboardText` + `useCopiedFlash` + `warnClipboardWriteFailure` 写入剪贴板。
- 实时读数（load admission、磁盘空间、日志 mode/health）一律取 `report`/`fullReport` 中 `generatedAt` 更新的一方，而不是因为 full 存在就优先取 full。有效时间戳严格更新者胜出；时间戳相同或 summary 时间戳不可解析时保留实时 summary，除非该次 summary 轮询失败——此时 full 报告是最后一次可信读数。导出与弹窗过载卡片共用同一个比较器（`isFullReportFresher`），且弹窗会把 summary 轮询失败标志传给导出，因此剪贴板不会显示比卡片更健康的读数。
- `sampledAtMs === 0` 是 load admission 与磁盘空间共用的「尚未采样」哨兵：导出打印 `not yet sampled`，不把占位零值当作已测量结果。
- `redactDiagnosticText` 由统一密钥词表与统一取值器驱动，而非逐入口规则，因此 `key: value`、`key=value`、`"key":"value"` 三种形式对 HTTP 头名、JSON 字段与环境/赋值键都由构造覆盖。键名按「类别」而非无穷拼写表匹配：显式名称表、`<前缀>_<后缀>` 复合规则，以及对本仓库自身权威 `SECRET_ENV_NAME_RE`（`scripts/verify-pr-bwrap-host.mjs`）的**整段**镜像。该镜像执行权威的 `(?:^|_)WORD(?:_|$)` 判据，因此凭据词可以是整个名称，也可以是任意下划线分隔段（前后各至多八段）：`JWT`、`MY_APP_JWT`、`CI_BOT_PAT`、`SERVICE_APP_CREDENTIAL`、`FOO_BAR_CREDENTIAL`、`TOKEN_A_B_C_D_E`、`…_AUTH`、`…_KEY`，另加该权威的无分隔符例外（`PGPASSWORD`、`MYSQL_PWD`）、整条连接串名（`DATABASE_URL`、`REDIS_URI`、`MONGO_URL`、`MONGODB_URI`、`POSTGRES_URL`、`MYSQL_URI`、`PG_URI`）与连字符拼写的 `access-key`。镜像使用与其他规则相同的赋值分隔符，因此 `NAME=value`、`NAME: value` 与 `{"NAME":"value"}` 脱敏行为完全一致——服务商错误 dump 会用其中任一种拼写同一个环境变量赋值，只作用于 `=` 的镜像会漏掉冒号与 JSON 两个入口。权威的两处细节被精确镜像：复数形式的凭据词不构成整段，因此 `TOKENS_LIMIT=100000` 与 `CREDENTIALS_SUPPORTED=2` 保持可读；`AUTH`/`KEY` 只在名称**末尾**才算凭据，因此 `SORT_KEY_PREFIX` 保持可读。分隔符平权的代价是刻意的：权威判为机密的冒号形式键（`pass: 12`、`pat: 3`、`AUTH_SOCK: /tmp/daemon.sock`、`AUTH_CONFIG: /etc/daemon/config`）同样会被脱敏；本模块自身格式化器产出的全部 242 个标签形状经实测逐字节不变，因此不会丢失任何诊断字段。scheme 词后面没有取值时（`Authorization: Bearer`）保留该 scheme 词；已被前序 pass 部分脱敏的取值按一个整体消费，因此不会再产生第二个标记或多余的 `]`。悬空引号在行尾终止，因此被截断且后面还有日志行的取值仍会脱敏。Digest/AWS4/OAuth 的尾随参数只在锚定于真实认证头键的子句内脱敏，绝不对仅出现 scheme 字样的行生效；该子句会跨越 obs-fold 续行，因此折行的 Digest/SigV4 头无法把 `response=`/`Signature=` 留在下一行，而未缩进的顶格行仍会终止子句。保护折行日志散文的兜底只适用于 header 冒号折行，绝不适用于赋值分隔折行（`AUTHORIZATION=<凭据>\n rest of dump`）——后者的 scheme 位就是凭据本身。它保留非机密的认证 scheme 词，脱敏任意 URL scheme 的 userinfo，覆盖查询串签名参数、JWT 与常见服务商令牌前缀（`ghp_`、`github_pat_`、`glpat-`、`npm_`、`AKIA`/`ASIA`、`sk-`、`xox*-`），并让 `Basic authentication failed` 这类普通文案逐字节不变。导出过程不序列化原始 `full.workspace.<section>.data`，并对命中敏感键名的字符串型 summary 项进行过滤，同时保留非敏感布尔/数值字段（如 `tokenConfigured`）。残余边界：键名完全不含凭据词、或位于无标记自由散文中的密钥无法启发式识别；凭据词两侧超过八段的名称也在镜像之外——前缀会在每个起始位置被尝试，只有有界的段数才能让该开销保持常数（实测：在 60–120 kB 敌意输入上八段上限与四段上限耗时相同，而四段上限会漏掉 360 个「权威判机密名 × 入口」组合中的 174 个）。整体丢弃 issue 正文会抹掉本导出赖以分享的诊断文本，故保留正文并按形状脱敏。显式/复合词表还在一处刻意宽于权威——复数的 `<前缀>_KEYS`、`<前缀>_TOKENS` 名称即使权威的整段判据不判机密也会被脱敏——这只损失一个取值，绝不泄漏。
- 全部 7 个新增 i18n 键（`daemon.pauseRefresh`、`daemon.resumeRefresh`、`daemon.autoRefreshPaused`、`daemon.copyDiagnostics`、`daemon.diagnosticsCopied`、`sidebar.daemonStatusSummary`、`sidebar.daemonStatusLevelOnly`）在全部 5 套语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中完整补齐，并通过 `daemon-status-controls-messages.{ts,transcript-stub.ts}` 在 `vite.lib.config.ts` 中对 `--mode transcript` 做空桩替换，避免增加 HTML 导出包体积。

## 设计决策与权衡

- **采用查询参数 `?metrics=0` 而非新增独立路由：** 保持单一状态契约，直接复用既有鉴权与遥测排除逻辑（`GET /daemon/status`），且对忽略未知查询参数的旧版 Daemon 天然兼容。
- **通过 `suspended` + `onSummarySync` 协调而非引入新的全局状态 Context：** 让 `DaemonStatusDialog` 在单元测试和外部嵌入场景中继续保持独立可用，同时在 `App` 内彻底消除双份 5 秒轮询。
- **用量预热延后至首份状态报告落定后再判定（若已有 `overloadHint` 或 `initialTab === 'metrics'` 则立即跳过）：** 防止在 `liveLoadAdmission?.overloaded` 或 `report.status === 'error'` 尚未返回前的窗口期误触发重型用量扫描。
- **拆分独立小模块（`useDaemonHealthSummary.ts`、`useAppDaemonHealth.ts`、`DaemonHealthIndicator.tsx`、`daemon-status-export.ts`）：** 让 `App.tsx`、`WebShellSidebar.tsx`、`DaemonClient.ts`、`types.ts`、`run-qwen-serve.ts` 全部保持在 TS 文件行数棘轮上限以内，且便于对格式化与脱敏逻辑做独立单测。

## 约束与风险

- **TS 行数棘轮限制：** `DaemonClient.ts`（`11149` 行）、`WebShellSidebar.tsx`（`12124`）、`types.ts`（`6991`）、`App.tsx`（`31354`）与 `run-qwen-serve.ts`（`11878`）余量很小或为零，因此将查询拼接、App 健康协调与新增 UI/逻辑独立成模块，使本 PR 触及的文件均保持在上限之内。
- **旧版 Daemon 兼容：** 不支持 `?metrics=0` 的旧版 Daemon 会忽略该参数并返回常规 `summary`；由于 `runtime.metrics` 在类型上为可选字段，前端轻量调用方完全兼容。
- **正则脱敏边界：** 脱敏逻辑覆盖常见请求头、查询串、键值对、URL 凭据、JWT 与常见服务商令牌，且绝不读取前端存储的令牌（`getDaemonToken` / `connectionToken`），但对于无特征标记的任意自由文本密钥无法启发式识别。

## 验证计划

- **后端单测与路由测试：** `packages/cli/src/serve/daemon-status-metrics-query.test.ts` 与 `packages/cli/src/serve/run-qwen-serve.test.ts` 覆盖 `metrics` 严格解析、`metrics=0|false` 在 `summary` 与 `full` 下跳过 `getMetricsSeries`/`getSlowRoutes` 回调、健康态与 `loadAdmission`/`diskSpace`/`perf`/`logMode` 保留、默认向后兼容、`400 invalid_metrics` 以及冷启动 bootstrap 路由一致性。
- **SDK 单测：** `packages/sdk-typescript/test/unit/DaemonClient.test.ts` 与 `daemon-public-surface.test.ts` 覆盖查询串生成与公开类型导出。
- **Web Shell 单测：** `useDaemonOverloadPause.test.ts`、`DaemonHealthIndicator.test.tsx`、`WebShellSidebar.overload-strip.test.tsx`、`daemon-status-export.test.ts`、`DaemonStatusDialog.toolbar.test.tsx`、`AppDaemonHealthWiring.test.tsx` 与 `i18n.test.ts` 覆盖轻量轮询、暂停与回灌协调、用量预热跳过条件、侧栏角标与无障碍标签、弹窗暂停/恢复刷新、脱敏复制与 5 语种 i18n 一致性。
- **仓库门禁：** `scripts/tests/ts-file-size-ratchet.test.js`、`.github/scripts/check-test-file-size.mjs`、`npm run build`、`npm run typecheck`、`npm run lint` 与 Prettier 格式检查。

## 验收标准

- Web Shell 常驻轮询请求 `GET /daemon/status?metrics=0`，服务端跳过 `getMetricsSeries()` 与 `getSlowRoutes()` 的执行与序列化。
- 打开 `DaemonStatusDialog` 时外层轻量轮询挂起、弹窗 `summary` 结果回灌外层，任意时刻至多存在一条 5 秒状态轮询。
- 在 `overloadHint`、`liveLoadAdmission.overloaded === true`、`initialTab === 'metrics'` 或 `report.status === 'error'` 条件下打开弹窗时，不触发 `loadUsageDashboard` 预热；切换到 Usage 标签页仍正常按需加载。
- 侧栏 `daemonStatus` 按钮在 `ok`/未加载时保持简洁无装饰，在 `warning`/`error` 时显示告警角标与本地化无障碍摘要且不引入新轮询。
- `DaemonStatusDialog` 顶部工具栏支持暂停/恢复自动刷新（暂停时手动刷新可用）及常驻脱敏复制完整诊断，且 5 套语言包词条完整一致。
- 全部改动通过 TS 行数棘轮、构建、类型检查、Lint、格式化检查及受影响单测。
