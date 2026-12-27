# Managed Web Shell V1–V4 跨模式 P1 对齐设计

[English](2026-12-15-managed-webshell-v1-v4-p1-parity.md) | [简体中文](2026-12-15-managed-webshell-v1-v4-p1-parity.zh-CN.md)

状态：提案中（分支 `fix/managed-webshell-v1-v4-p1-parity-3fe1f3` 实施中）
日期：2026-12-15

## 问题陈述

在共享左边栏（`sidebar-core`）与共享右栏容器（`RightPanelShell`）切片 S1–S8 全部合入 `main` 后，针对 Daemon、统一 Web Shell（Managed 模式）与独立 `ManagedAgentWebShell` 三入口开展的 V1–V4 跨模式验收暴露了 4 组高频日常 P1 体验缺口：

1. **V3 轨迹面板数据完整性与生命周期缺陷**：
   - 同一轮会话在 Daemon 侧完整显示总历时、活跃耗时、模型耗时、请求数与 token（`input → output`），而 Managed 两条腿全部显示 `—`，且概览区提示无起点时间戳无法绘制条带（`trajectory.noStart`）。
   - 仅携带 `title` 而无显式 `name`/`toolName` 的工具调用无法配对执行器实测耗时。
   - 实时工具覆盖层在 Turn 落定且活动测量尚未立即可用时永久卡在「进行中」状态。
   - 查看历史页时后台 Turn 落定会强制刷新并把用户踢回最新页。
   - 切回 Daemon 模式后，隐藏保活的 Managed 轨迹视图仍维持 SSE 订阅并持续刷新 transcript。

2. **V1 侧边栏（左栏）P1 缺口**：
   - 统一壳搜索弹窗将 Managed 列表作为黑盒 DOM 槽位插入，导致只命中 Managed 时同时出现「未找到会话」冲突空态、键盘上下键与回车无法选中 Managed 条目，且统一壳与独立壳搜索均未匹配工作区名称。
   - 归档视图的搜索词与工作区筛选完全绕过 Managed 已归档会话。
   - 侧边栏工作区筛选器缺失 Managed 工作区选项，且选择本地工作区时未隐藏 Managed 工作区造成泄露。
   - 统一壳移动端由于门户（Portal）渲染的 Managed 子树未收到 `ManagedSheetContext`，点击会话操作会弹出桌面右键菜单（`DropdownMenu`）而非移动端操作抽屉（`Drawer`）。
   - 当统一壳停留在 Daemon 模式（`interactive === false`）时，侧边栏 Managed 会话菜单中的 `Rename` 入口消失。

3. **V2 右栏与终端 P1 缺口**：
   - Managed 终端以独立模态 `Dialog` 挂载，切回 Daemon 模式后仍遮盖其他视图；且组件卸载时无条件发送 `{ type: 'release' }`，导致切会话/切标签/收起面板时误杀仍在运行的 PTY。
   - Managed 停靠右栏写死 `420px` 宽度，缺少拖拽调宽手柄、停靠态全屏切换与 `Escape` 退出，且关闭重开或刷新后无法恢复宽度与面板状态。
   - 仅有 transcript 能力（无 `artifacts` 与 `diagnostics` 能力）的会话隐藏了右栏入口，导致轨迹面板完全不可达。

4. **V4 用量与上下文 P1 缺口**：
   - 点击 Managed 输入框底栏用量条仍打开旧的 `ManagedDiagnosticsPanel` 弹窗，而非新的共享右栏 `Usage & Time` 面板。
   - 切走会话、切离标签或切回 Daemon 模式后，`ComposerUsageStats` 与隐藏保活的右栏标签（`ManagedUsageTab`、`ManagedContextUsagePanel`、`ManagedTrajectoryView`）仍在后台持续轮询。
   - Managed 输出速度省略了 `totalOutputSpeedDurationMs`，回退为仅生成窗口速率（`outputTokens / generationMs`），与 Daemon 有效输出速度口径（`outputTokens / (ttftMs + generationMs)`）相差约 60%，并锁死了趋势图的 Effective/Generation 切换按钮。

## 范围边界

以下内容不在本切片范围内（由并行 Dogfooding 切片负责）：

- `ManagedSessionsPage.tsx` 中的停止按钮 / `Esc` 取消、审批/提问态 0px 布局、移动端键盘避让与 `.chatPane` 双重抬升（归 P1-4）。
- Local→Managed 工作区一键导入（归 P2-1）。
- 调度台 / PR 机群聚合（归 P3-2）。
- Fork to Managed（归 P3-3）。
- 持久化 `managed-hosted-model-usage-v2` 存储结构修改（本切片所有修复均保持现有 wire 与持久化契约 100% 向后兼容）。

## 总体方案

### 1. V3 轨迹数据完整性与生命周期修复

- **补齐工具实测起点时间戳**：从 `diagnostics.listActivity({ kind: 'tools' })` 读取 `item.requestedAt`（若缺失则回退至 transcript 中该 `callId` 最早记录的 `event.at`），写入 tool timing 帧的 `startedAt`，使 `summarizeTrajectory` 与 `buildTimeline` 计算真实的总历时、活跃耗时并绘制时间轴条带。
- **修复仅 `title` 工具耗时配对**：当 transcript 工具条目仅有 `title` 而无独立 `name`/`toolName` 时，将匹配到的 activity 调用权威 `toolName` 回填至投影帧，使 `buildTrajectory` 正常完成耗时配对。
- **接入 `session-stats/query` 模型请求与 token 汇总**：
  抽出独立模块 `managed-trajectory-stats.ts`，与 transcript 分页协同读取 `diagnostics.getStatistics`：
  - 将已记录且 `source === 'main'` 的 `statistics.recent[]` 样本投影为标准 `request` timing 帧（`startedAt = Math.max(0, sample.at - sample.durationMs)`、`durationMs`、`ttftMs`、通过 `statistics.models` 解析的 `model`、`status`）；仅当会话只有一条 main 请求且 prompt/candidates token 计数均已知时附加行级 usage。请求按开始时间跨页分区：旧页使用上一次读取缓存的新一页首个计时事件下界拥有 `[pageMin, newerPageMinAt)`，最新页拥有 `[pageMin, +inf)`，无缓存的历史冷页退化为 `[pageMin, pageMax]`，使页间边界请求既不落入时间缝隙丢失也不跨页重复。
  - 当当前窗口完整覆盖会话（`mode === 'latest' && !truncated`）时，传递经过校验的会话级 `summarySupplement`（来自 `sources.main` / `totals` 的真实 `tokens`：含 input/output/cached 汇总及由 `usageKnown` 派生的上报计数，以及 `mainRequestMs`、`requestCount`、`requestFailures`），并在 `statistics` 可用（且 `schemaVersion === 1`）时将 `requestRecordsAvailable` 设为 `true`。
- **修复实时落定卡死、历史页保持与模式隔离**：
  - 在 `createManagedTrajectoryLiveFeed` 的 Turn 落定流程中，对已观测到的启动工具进行完整收口：有活动实测耗时时发射标准 `phase: 'ended'` 帧；若存在无活动测量即落定的调用，通过 `onTurnSettled({ resetLiveOverlays: true })` 通知 `ManagedTrajectoryView` 重置 live store 运行覆盖层，既不伪造耗时，又杜绝永久卡在「进行中」。
  - 在 `TrajectoryPanel` 中，当 `windowMode === 'history'` 时忽略自动 `refreshRevision` 重载，不再将阅读历史页的用户踢回最新页。
  - 将 `ManagedTrajectoryView` 的 SSE 订阅与自动刷新受控于 `active`，切离标签或切回 Daemon 模式时立即断开连接。

### 2. V1 侧边栏（左栏）对齐

- **统一搜索结果与工作区名匹配**：
  - 扩展 `ManagedWorkspaceNavigation` 搜索匹配条件，将工作区显示名（`name`、`cwdRelative`、`workspaceId`）纳入匹配，命中工作区名时自动展开该工作区会话（统一壳与独立壳同步生效）。
  - 通过独立桥接模块 `managed-sidebar-bridge.ts` 将结构化 Managed 导航元数据从 `ManagedSessionsPage` 上报给 `App` / `WebShellSidebar`，使命中的 Managed 会话作为一等 `role="option"` 进入 `SessionSearchDialog` 的 `listbox`，完整支持 `ArrowUp`/`ArrowDown`/`Enter` 键盘导航、联合空态判断以及选中即关闭弹窗。
- **归档视图搜索与工作区筛选**：
  - 向 `ManagedArchivedSessions` 透传 `searchQuery`、`workspaceFilter` 与工作区名称映射，按搜索词与工作区（`all` 或 `managed:<workspaceId>`；选中本地工作区时隐藏）严格过滤，并将 Managed 归档工作区加入 `archivedWorkspaceOptions`。
- **侧边栏工作区筛选**：
  - 在 `SessionSortMenu` 工作区选项中加入 Managed 工作区（`managed:<workspaceId>`）。选择本地工作区时隐藏 Managed 工作区；选择 Managed 工作区时隐藏本地工作区并将 `ManagedWorkspaceNavigation` 精确过滤至该工作区。
- **移动端操作抽屉**：
  - 在 `ManagedSessionsPage` 内部以 `ManagedSheetContext.Provider` 包装导航与归档内容（与宿主的 `useTouchSidebarActions` 状态保持一致），使门户渲染到统一壳侧栏的 Managed 会话在移动端弹出操作抽屉（`Drawer`）而非桌面 `DropdownMenu`。
- **补齐 Managed Rename 入口**：
  - `useManagedSessionRename` 改为仅按 `provider.renameSession` 与单会话能力门控，不再绑定 `interactive`，确保停留在 Daemon 模式时侧边栏 Managed 会话菜单仍提供 `Rename` 入口；`SessionRenameDialog` 通过 `useWebShellPortalRoot()` 门户渲染并调用 `/api/agent/web-shell/v1/sessions/rename`。

### 3. V2 右栏与终端对齐

- **终端接入右栏标签并区分 detach 与显式 release**：
  - 为 `ManagedTerminalPanel` 增加 `embedded` 嵌入态与显式释放接口。组件被动卸载（切模式、切会话、切标签、收起右栏）仅关闭 WebSocket（detach），绝不发送 `{ type: 'release' }`，保留后端活 PTY 并在重开同 `terminalId` 时恢复原会话终端。
  - 在 `ManagedRightPanel` 中将 `terminal` 注册为右栏 contribution；仅当用户显式关闭 Terminal 标签页时发送 `{ type: 'release' }` 并清理该会话缓存的 `terminalId`。
  - 顶部 Terminal 按钮改为打开/聚焦右栏中的 `terminal` 标签页，彻底消除跨模式遮盖其他视图的模态弹窗问题。
- **停靠态拖拽调宽、全屏切换与状态持久化**：
  - 抽出独立模块 `use-managed-right-panel-layout.ts`，提供最小 `320px`、默认 `500px`、按聊天区最小 `500px` 动态限幅的 `role="separator"` 拖拽/键盘调宽、宽度 `localStorage` 记忆、停靠态全屏切换与 `Escape` 退出（`!interactive` 时自动退出防止跨模式遮盖），以及按会话 LRU-20 记忆的打开态与标签页跨重开/刷新恢复。
- **仅 transcript 会话轨迹可达**：
  - 将 `typeof provider.getTranscript === 'function'` 与终端能力纳入 `rightPanelAvailable`，移除因缺少 `artifacts`/`diagnostics` 强行清空 `outputTarget` 的副作用；未指定初始 tab 类型或目标类型不可用时自动回退打开首个可用 contribution。

### 4. V4 用量入口、停轮询与输出速度口径统一

- **底栏用量入口统一**：
  - 将 `ComposerUsageStats` 的 `onOpen` 改为调用 `openRightPanel({ sessionId, kind: 'usage' })`，打开共享右栏 `Usage & Time` 面板，不再弹出旧诊断弹窗。
- **切离即停后台轮询**：
  - 为 `ComposerUsageStats` 增加 `active` 开关并传入 `active={interactive}`，非激活态立即清除定时器并中止在途请求。
  - `ManagedRightPanel` 向全部 contribution 传递 `active: interactive && isActive`，确保切会话、切标签或切回 Daemon 模式后 `ManagedUsageTab`、`ManagedContextUsagePanel` 与 `ManagedTrajectoryView` 零无效请求。
- **统一有效输出速度口径**：
  - 在 `managed-usage-stats.ts` 中对齐 Daemon（`uiTelemetry.ts` / `tokenUsageTotals.ts`）口径：
    1. 当 `!statistics.samplesTruncated` 时，按与 Daemon 完全一致的规则从 `statistics.recent[]` 逐条累加 `totalOutputSpeedTokens` 与 `totalOutputSpeedDurationMs`（`outputTokens > 0` 时累加 `ttftMs + generationMs`），同时覆盖分模型与总计。
    2. 当 `samplesTruncated` 为 `true`（或无 `recent`）且桶内 `ttftCount > 0 && ttftCount === generationCount`、`throughputOutputTokens > 0`、`totalGenerationMs > 0` 时，精确计算 `totalOutputSpeedTokens = throughputOutputTokens` 与 `totalOutputSpeedDurationMs = totalTtftMs + totalGenerationMs`。
    3. 仅当截断样本且 `ttftCount !== generationCount` 时才回退为旧的 generation-only 口径。
  - `ManagedDiagnosticsPanel` 内的速度展示同步采用同一规则。

## 约束与风险

- **文件体积棘轮**：`App.tsx`（>3.1 万行）、`WebShellSidebar.tsx`（>1.1 万行）与 `ManagedSessionsPage.tsx`（>4 千行）必须通过外提独立模块（`managed-trajectory-stats.ts`、`use-managed-right-panel-layout.ts`、`managed-sidebar-bridge.ts`）保持极小净增，严格满足 `ts-file-size-ratchet` 门禁。
- **React 18/19 与 Portal 隔离**：涉及 Radix/Portal 的封装须保留 `React.forwardRef` 与 `useWebShellPortalRoot()`。
- **多语言同步**：所有新增用户可见文案须同步覆盖全部翻译目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
- **兼容性**：独立直接渲染 `<ManagedTerminalPanel>` 的消费方与既有测试须保持兼容，仅针对先前锁定旧口径的用例按新对齐行为更新。

## 验证计划与验收标准

1. **构建与静态检查**：`npm run build`、`npm run typecheck`、`scripts/ts-file-size-ratchet.mjs` 及定向 ESLint 检查全部通过。
2. **单元测试（Node 22）**：新增与既有 Vitest 套件全面覆盖：
   - V3：工具 `startedAt`、仅 `title` 工具耗时配对、`recent[]` 请求注入、会话级 token/模型耗时补齐、无测量落定不卡死、历史页不被后台刷新踢回、非 active 断开 SSE。
   - V1：工作区名搜索、统一 listbox 搜索（键盘导航 + 无冲突空态）、归档搜索与工作区筛选隔离、侧边栏工作区筛选包含与隔离、移动端 ActionSheet 上下文、Daemon 模式下 Managed Rename 可用。
   - V2：嵌入式右栏终端（detach 保留 PTY vs 显式关闭标签发 release）、停靠态拖拽调宽 + 全屏 + `Escape` + `localStorage` 恢复、仅 transcript 会话轨迹可达。
   - V4：底栏用量打开共享右栏面板、切离后零后台请求、与 Daemon 完全一致的有效输出速度（`62.5 tok/s` / `63 tok/s` + 趋势图 Effective/Generation 切换）。
3. **真实浏览器 E2E 验证**：使用 Playwright headless Chromium 对独立端口 Vite 隔离环境 + 本地模拟控制面进行实测，覆盖 Daemon、统一壳 Managed 与独立 Managed 三入口，采集修复前后对比截图并上传至 PR 正文。
