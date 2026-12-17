# Web Shell Daemon 状态面板：补齐诊断字段与 Overview 信息层级整理

[English](daemon-status-diagnostics-and-hierarchy.md) | [简体中文](daemon-status-diagnostics-and-hierarchy.zh-CN.md)

状态：已实现并验证。基线：`origin/main` `0b8cc44f857`（2026-12-10）。

## 问题

`GET /daemon/status`（`packages/cli/src/serve/daemon-status.ts`）已在 `summary` 与 `full` 响应中计算并返回大量高价值诊断字段，但 `packages/web-shell` 中的 `DaemonStatusDialog` 仍忽略了其中相当一部分信息：

1. **Overview 缺失关键健康与资源信号**：
   - `runtime.memory`（根进程内存压力 `pressure`、ACP 子进程聚合 RSS 与采样覆盖率 `sampled / activeAcpChildren`、子进程 V8 `heap` 高水位）及 `limits.memory`（有效预算与可用内存、`childHeap` 模式/上限/最大并发/拒绝次数、`insufficientMemory`）。
   - `runtime.transport.streamOccupancy` 的按来源面（`bySurface`）与按监听端口（`byListener`）分面明细，以及配对的 `limits.maxSseConnectionsPerListener`，导致 SSE 准入打满时无法定位占用来源。
   - `runtime.nativeScanner` 的原生可用/禁用/退役/JS 回退态，以及 `expectedPackage` 与 `retiredReason`。
   - 多工作区 `report.workspaces` 与分工作区 `runtime.channelWorkers`（现有弹窗仅展示了主工作区的单个 `runtime.channelWorker`）。
   - `runtime.channel`（ACP 子进程通道）与紧邻的 `runtime.channelWorker`（消息通道 Worker）在中文等语言里均含“通道”字样（`ACP 通道` 与 `通道 Worker`），排查时容易混淆。
2. **Diagnostics 页签缺失后端已返回明细**：
   - 当 `daemon_log_degraded` 告警出现时，后端明确提示 `"inspect full status for details."`，但 `FullDetail` 完全未渲染 `daemon.logHealth`、`daemon.logMode`、`daemon.logPath`、`daemon.logDroppedRecords`、`daemon.logDroppedBytes` 与 `daemon.logIssues`。
   - `daemon.startup`（`processToListenMs`、`runQwenServeToListenMs`、`preheat`）未展示。
   - `full.sessions` 忽略了 `workspaceCwd`、`currentModelId`、`currentApprovalMode`、`eventRingBytes`、`eventRingEvictedEvents`、`maxJournalBytes` 与 `lastSeenAt`。
3. **Overview 首屏噪音偏高**：
   - 即使连接完全正常，Overview 首屏左上角仍展开完整的可编辑 `Connections` 表单，同时 `Security`、`Limits`、`Capabilities` 三张静态配置卡片直接与实时健康、负载信息争夺首屏空间。

## 目标

- 在零后端协议破坏的前提下，将 `DaemonStatusReport` 中已下发的高价值诊断字段在 Web Shell 中完整呈现。
- 严格保持对老版本 daemon 缺省增量可选字段的向后兼容，绝不把未采样状态误渲染成具有误导性的 `0 B` 或虚假 `0`。
- 整理 Overview 信息层级：首屏突出实时健康、内存压力、传输与流占用、Daemon 概览及多工作区状态，同时保持切换连接与静态配置一键可达、不删减能力。
- 将格式化工具、Overview 诊断区块与 Diagnostics 详情视图拆分为同目录独立子模块，避免膨胀 `DaemonStatusDialog.tsx`，并与同期并行的轮询/工具栏及图表交互 PR 隔离减少行级冲突。
- 完整覆盖 Web Shell 全部五种语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），保持 RTL 安全与无障碍语义。

## 范围边界

- 仅包含 `packages/web-shell` 纯前端改动与本对中英文设计文档。
- **明确不做**（由并行 PR 负责）：
  - 后端 `/daemon/status` 路由或响应协议变更。
  - 全局轮询逻辑、`App.tsx`、`WebShellSidebar.tsx` 或顶部工具栏的暂停/复制诊断按钮。
  - `SvgLineChart.tsx`、`SvgLineChart.module.css` 或 `MetricsCharts` 的图表联动与触屏交互。

## 设计

### 模块拆分

为保持 `DaemonStatusDialog.tsx` 精简清晰并降低并发冲突：

- `packages/web-shell/client/components/dialogs/daemon-status-format.ts`：纯格式化与数据提取工具（`formatUptime`、`formatDurationMs`、`formatBytes`、`formatMegabytes`、`formatCount`、`formatPercent`、`formatPressureRatio`、`formatPathTail`、`resolveRelativeAnchorMs`、`formatRelativeAge`、`channelWorkerState`、`extractProblemCells`）。
- `packages/web-shell/client/components/dialogs/daemon-status-ui.tsx`：三个视图共用的唯一展示外壳——`Card`、`Row`、`InfoHint`、唯一的 `levelClass` 级别→徽章映射，以及后端枚举文案的 `enumLabel`。共享它是同一报告级别不会在两个标签页呈现两种颜色的前提。
- `packages/web-shell/client/components/dialogs/daemon-status-messages.ts`：五个 `DAEMON_STATUS_MESSAGES_*` 文案包（`EN`、`ZH`、`ZH_TW`、`RU`、`AR`），由各语言目录 spread 引入。**新增 `daemon.*` 文案应写在这里**——直接改 `i18n-*.ts` 会绕过文案包与下面的 stub。
- `packages/web-shell/client/components/dialogs/daemon-status-messages.transcript-stub.ts`：同名空导出，通过 `packages/web-shell/vite.lib.config.ts` 中的 `TRANSCRIPT_STUBS` 映射在 transcript 构建时替换文案包，使导出的会话 HTML 不携带交互文案。两者导出集合必须保持同步；`daemon-status-contracts.test.ts` 钉住 `TRANSCRIPT_STUBS` 映射，`i18n.test.ts` 钉住导出集合一致性与各语言键覆盖。
- `packages/web-shell/client/components/dialogs/DaemonStatusOverviewSections.tsx`：Overview 新增诊断卡片与静态配置折叠分区（`MemoryPressureCard`、`StreamOccupancyBreakdown`、`NativeScannerRow`、`WorkspacesCard`、`ChannelWorkersCard`、`StaticConfigCollapsibleSection`）。
- `packages/web-shell/client/components/dialogs/DaemonStatusDiagnosticsDetail.tsx`：拆分并增强后的 `FullDetail` 视图，覆盖「日志与启动」、增强后的「活跃会话」、「工作区诊断」与「认证」。`LogsAndStartupCard` 按新鲜度拆分取值：实时 `logHealth`/`logMode`/`startup` 取自与过载卡片相同的仲裁侧（若该侧缺少这些字段则回退 `fullReport` 的 daemon，避免时间戳相等的旧 summary 把卡片清空），`logPath`/`logIssues`/`logDroppedRecords`/`logDroppedBytes` 则始终取自缓存 `detail=full` 的 daemon 报告。
- `packages/web-shell/client/components/dialogs/DaemonStatusDialog.tsx`：集成连接表单折叠/自动展开逻辑、首屏优先排序，并将诊断内容委托给上述子组件，保持顶部工具栏、过载卡片、轮询逻辑、`InfoHint` 与 `MetricsCharts` 原样不动。

### 1. Overview 诊断字段补齐

#### 内存压力与 ACP 子进程内存画像（`MemoryPressureCard`）

- 当 `runtime.memory` 存在或 `limits.memory` 非空时渲染独立「内存与压力」卡片；两者皆缺省（老版本 daemon）时平滑退回 Runtime 卡片内原有的 `runtime.process.rss / heapUsed` 行，不额外渲染空卡片。
- **根进程内存压力（`runtime.memory.pressure`）**：
  - 按 `pressure.level` 渲染徽章样式（`normal` 正常绿色、`soft`/`hard` 警告黄色、`critical` 错误红色；若 `source === 'unknown'` 且 `level === 'normal'` 则使用中性/不可用样式）。
  - 占比保留 1 位小数（`(ratio * 100).toFixed(1)%`）并附带判定依据（`rss` / `heap`）及观测模式（`observe` / `off`），与后端取整口径一致；当 `source === 'unknown'` 时不显示伪造百分比，明确标注依据未知。
- **主进程内存**：始终展示 `runtime.process.rss` / `runtime.process.heapUsed`。
- **ACP 子进程聚合内存（`runtime.memory.children`）**：
  - 当 `activeAcpChildren === 0` 且 `(children?.sampled ?? 0) === 0` 时展示“无活跃子进程”，不显示误导性 `0 B`。
  - 当 `activeAcpChildren > 0` 且 `(!children || children.sampled === 0)` 时，明确提示“未采样（`0 / N`）”，避免将未采样误读为 `0 B`。
  - 当 `children.sampled > 0` 时展示 `formatBytes(children.rssBytes)` 并附带采样覆盖率（`sampled / activeAcpChildren`）。
- **子进程堆高水位摘要（`children.heap`）**：
  - 仅在非空时展示 `peakOldGenerationBytes`、`peakLiveSetBytes`（当 `majorGcCount === 0 && peakLiveSetBytes === 0` 时标注尚未观测到 Major GC，避免误读为实测 0）；若 `unclassifiedSpaceNames` 非空则给出不完整提示。
  - 当 `heap.reported !== children.sampled` 时，峰值行追加 `(reported/sampled)` 标注——分母是 `sampled` 而非 `activeAcpChildren`——避免把单个子进程的高水位当成整个池子的。
  - `majorGcCount` 与 `majorGcMs` 是两个**独立**最大值（先按配对引擎、再按工作区取最大），因此该行标签为「子进程 Major GC（最大次数 / 最大耗时）」并渲染 `次数 / 耗时`，不再融合成 `次数 (耗时)`。
- **枚举本地化**：压力依据/模式、`budgetSource`（`flag`/`derived`）、`availableMemorySource`（`constrained`/`host`）与 `childHeap.mode`（`off`/`observe`/`admit`/`enforce`）统一走 `enumLabel`，当更新的 daemon 上报本构建尚无文案的取值时回落原文。
- **内存预算与子进程准入策略（`limits.memory`）**：
  - `insufficientMemory === true` 时给出醒目告警提示。
  - 展示 `effectiveBudgetMb / availableMemoryMb` 及来源标识（`budgetSource`、`availableMemorySource`）。
  - `childHeap` 非空时展示 `mode`、`maxConcurrentChildren`（`off` 模式下 `null` 明确标注“未建模”而非“无限制”，与计算结果为 `0` 区分）、`perChildCeilingMb`（`null` 标注“未建模”）及 `refusals`（`> 0` 时高亮警告）。

#### 长连接流占用分面明细（`StreamOccupancyBreakdown`）

- 完整保留原有 `SSE admission (used / cap)` 行的展示契约（存在 `streamOccupancy` 时显示 `total / cap`，老 daemon 缺省时仅显示 `cap`）。
- 当 `bySurface` 含非零项、`byListener` 含非零项或 `limits.maxSseConnectionsPerListener` 非空时，在 Transport 卡片内渲染紧凑且可展开的分面明细：
  - 当存在活跃流（`total > 0` 或存在非零 surface/listener）时默认展开；空闲且仅有监听上限时默认折叠。
  - 列出活跃的非零 surface 计数（按数量降序）及各 listener 的占用/上限（`listener: count / cap`；缺少上限时仅展示计数；上限为 `null` 时展示无限制）。

#### Native Scanner 健康态（`NativeScannerRow`）

- 仅当 `runtime.nativeScanner` 存在时在 Runtime 卡片内展示。
- 区分五种状态：`disabled`（已禁用，中性）、`available`（原生可用，正常）、`retired`（已退役并回退 JS，警告）、`!available && sessionScanShipped`（回退 JS，警告），以及 `!available && !sessionScanShipped`（该平台未随包提供原生扫描器，使用 JS 扫描器，中性样式，遵循 SDK 对仅 ripgrep 平台的契约）。
- 附带展示 `expectedPackage` 与 `retiredReason`（存在时）。

#### 多 Workspace 与分 Workspace Channel Workers（`WorkspacesCard`、`ChannelWorkersCard`）

- `WorkspacesCard` 在 `report.workspaces` 非空时渲染，展示工作区总数、名称/路径尾部、`主工作区`/`已信任`/`未信任` 徽章以及前端截断的完整路径（hover 显示全路径）。
- `ChannelWorkersCard` 在 `runtime.channelWorkers` 非空时渲染，逐工作区展示 Worker 状态（含退出码/信号）、已连接通道（部分连接时显示 `已连接/请求数`）、重启次数（`> 0` 时）与错误信息。当 `runtime.channelWorkers` 缺失或为空时，Runtime 卡片继续保留单工作区 `runtime.channelWorker` 行（并在存在已连接通道时补充展示）。

#### 消除 `runtime.channel` 与 `runtime.channelWorker` 的术语混淆

- 在全部语言包中保持 `daemon.runtime.channel` 明确表述为 `ACP channel` / `ACP 通道`，并将中文等语言包中的 `daemon.runtime.channelWorker` 明确为 `消息通道 Worker`（`zh-TW` 为 `訊息通道 Worker`），彻底消除相邻两行的术语混淆。

### 2. Diagnostics 页签补齐

#### 日志健康与启动耗时卡片

- 当 `daemon` 包含任意日志字段（`logHealth`、`logMode`、`logPath`、`logIssues`、`logDroppedRecords`、`logDroppedBytes`）或非空 `daemon.startup` 时，在 Diagnostics 页签顶部渲染对应卡片；老版本 daemon 两者皆缺省时不渲染。
- 取值来自 `(fullReport ?? report).daemon`，并渲染在 `fullReport?.full` 门控**之外**：`logHealth`/`logMode` 属 summary 字段，而 daemon 降级恰恰是 `detail=full` 请求最容易超时的场景。仅 `detail=full` 才有的行继续保留各自的 `!== undefined` 守卫。
- 补齐 `daemon_log_degraded` 提示 `"inspect full status for details."` 的前端契约缺口：展示日志健康徽章（正常/已降级）、日志模式、前端省略路径（hover 查看全路径）、丢弃记录数与字节数（`> 0` 时警告高亮）及 `logIssues` 问题代码列表。
- 若 `daemon.startup` 存在，一并展示 `processToListenMs`、`runQwenServeToListenMs` 以及 `preheat` 状态徽章、耗时与错误信息。

#### 活跃 Sessions 列表信息增强

- 为 `full.sessions` 每条记录补齐：
  - 前端省略的 `workspaceCwd`（尾部可见，hover 查看完整路径）。
  - `lastSeenAt` 以相对时间展示（以 `report.generatedAt` 为基准时间，若 `lastSeenAt` 晚于基准则回退到 `Date.now()`），hover 的 `title` 展示本地完整时间。
  - 当后端返回对应字段时展示：`currentModelId`、`currentApprovalMode`、`eventRingBytes`（当 `eventRingEvictedEvents > 0` 时高亮展示驱逐事件数）及 `maxJournalBytes`。

### 3. Overview 信息层级整理

- **首屏优先级**：优先排列实时运行与健康卡片（`Runtime`、`内存与压力`、`Transport`、`Daemon 概览`、`多工作区`、`消息通道 Workers`）。
- **Connection 卡片默认收起与故障自动展开**：
  - 在非 `connectionsOnly` 且当前连接正常（`!connectionFailed`）时，Connection 卡片置于主网格后方，仅紧凑展示当前目标地址、连接状态与带 `aria-expanded` 的「切换连接」按钮；点击展开已保存连接列表与目标/令牌表单；收起时主动中止未完成的同目标探测请求并清除已显示的校验错误。
  - **展开态是「锁定」而非推导。** 强制展开条件（离线、轮询失败、输入错误）会写入 `connectionExpanded`，条件消失后仍保持展开，只有 `Hide` 能关闭。若仅由 `connectionFailed` 推导可见性，恢复边沿会在输入中途卸载表单，导致焦点与后续 token 字符丢失。
  - **单一 DOM 槽位 + CSS 前置。** 卡片始终是网格最后一个子节点，故障时附加 `.connectionCardFirst`（`order: -1`）。该样式类限定作用于 Overview 网格：弹窗外壳同样是 flex 列容器，若不限定，`order` 会在 Connections 设置页把该卡片提到远程访问设置之上。若把它渲染在两个互斥槽位，轮询翻转会重挂载所有未加 key 的兄弟节点，丢失焦点、已输入内容、卡片展开态与滚动位置。
  - 当断连/报错（`connectionFailed`，含离线、加载失败、轮询失败）或 `connectionsOnly`（`DaemonConnectionsSettings`）模式下**默认保持展开**；Overview 处于 `connectionFailed` 状态时将 Connection 卡片前置到网格首位以便立即修复连接。
  - 非 `StandaloneContext` 嵌入式场景下依然不渲染切换按钮与表单。
- **静态配置折叠分区**：
  - 将 `Security`、`Limits`、`Capabilities` 三张静态卡片收纳在底部的整宽可折叠区块（「配置与能力」），默认折叠减少首屏视觉噪音。
  - 折叠头部（`aria-expanded` / `aria-controls`）内置精简摘要（鉴权状态与能力数量），不展开即可一眼扫读；点击一键展开全部三张完整卡片。

## 约束与风险

- **行数棘轮与并行隔离**：将格式化与视图区块抽到同目录子文件后，`DaemonStatusDialog.tsx` 行数下降且远离 `scripts/ts-file-size-ratchet.json` 阈值，并与 PR 1（顶部工具栏/轮询）及 PR 3（`SvgLineChart` / `MetricsCharts`）避免行级冲突。
- **既有测试适配**：原有单测在健康已连接态下直接查询 `#daemon-connection-address` / `#daemon-connection-token`，或直接断言 `Limits` / `Capabilities` 展开内容，需同步更新为先触发显式展开按钮，同时完整保留探测取消/超时/凭证保护与故障自动展开测试。
- **RTL 与繁体中文约束**：新增 CSS 规则统一使用逻辑属性，不修改已钉死的 `.slowRoutes*` RTL 选择器；`zh-TW` 文案需通过 `i18n.test.ts` 的 `SIMPLIFIED_ONLY_GLYPHS` 校验。
- **折叠区 ARIA**：三个开关（配置分区、流占用明细、连接切换）均仅在展开时设置 `aria-controls`；收起状态不得输出指向未挂载面板的 IDREF。
- **数字与宿主 locale 解耦**：`formatCount` 显式分组，不用跟随宿主系统 locale 的 `toLocaleString()`；`formatDurationMs` 对分钟以下截断（四舍五入会把 59_999 ms 显示成 `60.0s`）；`formatMegabytes` 按取整后的值选单位（1023.6 MB 应为 `1.0 GB` 而非 `1024 MB`）。
- **阿拉伯语计数标题**：`featuresCount`、`workspaces.titleCount`、`channelWorkers.titleCount` 统一走仓库既有 `arPlural` CLDR 帮手——真实 daemon 会广播 60–157 项能力，落在要求单数被计数名词的 `many` 类别。
- **监听维度命名**：按监听端的明细是按监听端身份（`primary` / `local-control` / `remote-access`）分组，因此中/繁表头命名监听端而非端口。
- **ErrorBoundary 隔离保持**：`FullDetail` 抽离为 `DaemonStatusDiagnosticsDetail` 后仍位于 Diagnostics 页签专属 `ErrorBoundary` 内部，确保异常 `detail=full` 响应不会拖垮 Overview 摘要卡片。

## 验证计划与验收标准

- **单元测试**（`DaemonStatusDialog.test.tsx`、`i18n.test.ts`、`rtl-code-direction.css.test.ts` 以及 `scripts/tests/ts-file-size-ratchet.test.js`）：
  - 老版本 daemon 降级：缺省 `runtime.memory`、`limits.memory`、`streamOccupancy`、`nativeScanner`、`workspaces`、`channelWorkers`、`daemon.log*`、`daemon.startup` 及会话可选字段时无报错、无误导性 `0 B`。
  - 内存压力卡片：`normal`/`soft`/`hard`/`critical`/`unknown` 压力态、活跃子进程未采样提示（无 `0 B`）、采样覆盖率 `sampled / active`、子进程堆高水位（含零 Major GC 与未分类空间）、预算与 `childHeap` 策略及 `insufficientMemory` 醒目提示。
  - 传输流占用：非零 surface 分面、各 listener 占用/上限配对、空闲折叠态，以及老 daemon 仅上限展示回归。
  - Native Scanner 五态：原生可用、已禁用、已退役附原因、回退 JS 附 `expectedPackage`，以及 `sessionScanShipped: false` 非告警态。
  - 多工作区与分工作区 `channelWorkers`：工作区列表及 primary/trusted 标识、逐工作区 Worker 状态/通道/重启/报错，以及 `ACP 通道` 与 `消息通道 Worker` 术语区分。
  - Diagnostics 页签：日志降级健康/模式/路径/丢弃计数/问题列表、启动耗时与预热状态/报错，以及会话增强字段（`workspaceCwd`、`currentModelId`、`currentApprovalMode`、`eventRingBytes`、`eventRingEvictedEvents`、`maxJournalBytes`、`lastSeenAt`）。
  - Overview 信息层级：健康态 Connection 默认折叠与 `aria-expanded` 切换、故障/离线及 `DaemonConnectionsSettings` 下默认展开，以及「配置与能力」头部概要与折叠展开切换。
  - 五种语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）i18n 完整性与 `zh-TW` 繁体字形校验。
- **仓库门禁**：在隔离 worktree 中 `npm run build`、`npm run typecheck`、`npm run lint`、Prettier 检查与 `scripts/tests/ts-file-size-ratchet.test.js` 全部通过。
