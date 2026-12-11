# 会话总览按工作区粒度协同 live-state 与轮询退化修复

[English](2026-12-10-session-overview-live-state-polling.md) | [简体中文](2026-12-10-session-overview-live-state-polling.zh-CN.md)

- **日期：** 2026-12-10
- **状态：** 已实现 —— 于 2026-12-11 随 [#19877](https://github.com/QwenLM/qwen-code/pull/19877)（`bb4f5395556`）合入

## 问题陈述

当前打开 Web Shell 的会话总览页面（`SessionOverviewPanel`）时，即使 `qwen serve` 支持 `workspace_session_live_state` 且已有活跃的 live-state 通道覆盖可见工作区，页面仍会退化为高频全量目录与诊断轮询：

1. **`App.tsx` 传入 `manageLiveState={false}` 导致无条件退化。** `App.tsx` 始终以 `<SessionOverviewPanel manageLiveState={false} />` 挂载总览页，而 `SessionOverviewPanel` 内部以 `liveStateActive = manageLiveState && liveStateEnabled` 判定是否启用 live-state，导致 `liveStateActive` 恒为 `false`。即使 `WebShellSidebar` 或 `App.tsx` 的无侧栏 poller 已经在轮询 `workspace_session_live_state`，总览页依然会启用 `useStatusReport({ autoLoad: true, detail: 'full' })`（挂载即发且每 10 秒轮询一次 `GET /daemon/status?detail=full`），并对主、次工作区目录查询挂上 3 秒（`LIST_POLL_MS`）全量轮询定时器。
2. **全有或全无（all-or-nothing）策略在包含 `kind: 'live'` 的生产 daemon 上全面失效。** `SessionOverviewPanel` 仅在 `visibleWorkspaces.every((entry) => entry.trusted && entry.kind !== 'live')` 为真时才采用 live-state。生产 daemon 广告内置 Conversations runtime（`kind: 'live'`）或任意一个未信任工作区时，所有受信任普通工作区都会被一并拖回 3 秒全量列表轮询与 10 秒 `detail=full` 状态轮询。同时，`daemon-status.ts` 已经明确将内置 live-conversation runtime（`item.internal !== true`）排除在 `detail=full` 之外，为 `kind: 'live'` 轮询 `detail=full` 没有任何收益。
3. **侧栏筛选导致总览中其余工作区失去 live-state 覆盖。** 当 `sidebarOptions.enabled === true` 时，`App.tsx` 传入 `onLiveStateWorkspaceCwdsChange={undefined}` 并完全停用了 App 级 live-state poller。若用户在侧栏筛选了单个工作区或 `standalone`（或宿主传入了自定义 `sessionContent`），总览页展示的其他受信任工作区将完全没有 live-state 覆盖，退回 3 秒全量拉表。
4. **standalone 会话轮询缺少可用性守卫与空闲退避。** `reloadStandalone` 固定每 3 秒执行一次全分页 `listStandaloneSessionsPage` 遍历，不区分是否存在活跃 standalone 会话，也不检查 `useDaemonAvailability()`，daemon 断连期间仍持续发起请求并打印告警。
5. **live-state 已覆盖的工作区仍在 store 内挂起空闲轮询定时器。** `SessionCatalogStore.schedulePollFromNow` 在 `isWorkspaceLiveStateEnabled(workspaceCwd)` 为真时仍会注册定时器，直到到期进入 `requestBackground` 才跳过。

## 目标

- 只要可见的非 `live` 工作区已被 live-state 覆盖（无论由 `WebShellSidebar`、`App.tsx` 还是独立 `SessionOverviewPanel` 驱动），彻底消除多余的 `GET /daemon/status?detail=full` 与 3 秒全量目录轮询。
- 将 live-state 采纳与回退改为严格的**按工作区粒度**判定，确保 `kind: 'live'` 或未信任工作区不再拖累受信任普通工作区。
- 当侧栏启用但仅覆盖总览可轮询工作区子集时，由 `App.tsx` 无缝补齐差集，保证零重复 live-state 请求、零切换抖动与零首帧抢跑请求。
- 为 standalone 会话轮询补齐 daemon 可用性守卫、空闲退避（空闲/空列表 15 秒 `STANDALONE_IDLE_POLL_MS`，活跃/待审批/待回答保持 3 秒 `LIST_POLL_MS`），并在 daemon 恢复可用或标签页重新可见时立即刷新。
- 避免 `SessionCatalogStore` 为已由 live-state retain 的工作区注册空转轮询定时器。

## 非目标与范围边界

- 不改动会话总览返回按钮契约（`AppRuntimeAndPanels.test.tsx` 已有多条用例明确锁定工作区上下文返回触发 `createNewSession`）。
- 不修改 `WebShellSidebar.tsx`（保护其文件行数棘轮余量）。
- 不改变 `useWorkspaceSessionLiveState` 参数对象形状（保持与 `AppComposer.test.tsx` 既有严格断言兼容）。
- 移动端卡片视图、PR 快捷筛选/独立列及批量操作交互打磨留待后续切片实施。

## 方案设计

### 1. `SessionCatalogStore` 增加响应式的 live-state 覆盖追踪

在 `packages/web-shell/client/session-catalog/session-catalog-store.ts` 中：

- 新增 `getWorkspaceLiveStateUserCount(workspaceCwd: string): number`，返回 `liveStateWorkspaceUsers` 中的当前引用计数。
- 新增 `subscribeWorkspaceLiveState(listener: () => void): () => void` 与 `getWorkspaceLiveStateVersion(): number`：
  - 当 `retainWorkspaceLiveState` 增加引用（包含 `0 -> 1` 与 `1 -> 2`，以便另一 owner 接管时补洞方立即放手）时递增版本号并通知监听器。
  - 在 `retainWorkspaceLiveState` `0 -> 1` 时，立即清理该 `workspaceCwd` 下所有目录条目的 `pollTimer` 与 `nextPollAt`，并移除已排队且无 waiter 的后台轮询任务（`PRIORITY.poll`，同步将 `loading` 更新为 `entry.runningRevision !== undefined`），同时保留首次加载任务（`PRIORITY.initial`）避免新挂载订阅方陷入空列表。
  - 在释放时，将覆盖变化通知放入 `queueMicrotask`，避免 React 同一次 commit 内的视图交接产生闪烁；在计数归零（完成既有清理与 `resetPollSchedule` 之后）或多 owner 释放落定时递增版本号并通知监听器。
  - 在 `dispose()` 时同步清空、递增版本号并通知监听器。
- 在 `schedulePollFromNow(entry)` 入口守卫：当 `isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)` 为 `true` 时，清空 `nextPollAt` 并直接返回，不再挂起空转定时器。

### 2. `session-catalog-hooks.ts` 响应式覆盖 hook 与 `useOtherWorkspaceSessions.ts` 按工作区轮询

- 在 `packages/web-shell/client/session-catalog/session-catalog-hooks.ts` 中：
  - 导出 `useWorkspaceLiveStateCoverage(client: DaemonClient)`，基于 `useSyncExternalStore` 订阅 `subscribeWorkspaceLiveState` / `getWorkspaceLiveStateVersion`，返回 `{ version, isEnabled, getUserCount }`。
  - 在 `useSessionCatalogQueries` 中，当 `pollIntervalMs !== undefined` 时根据 `pollQueries` 计算稳定的按 query 掩码字符串 `pollMask` 并纳入 `subscribe` 依赖，使工作区覆盖状态动态变化时能及时重订轮询配置，且无关重渲染不触发重订。
- 在 `packages/web-shell/client/hooks/useOtherWorkspaceSessions.ts` 中：
  - 新增可选第三参数 `shouldPollWorkspace?: (workspaceCwd: string) => boolean`，透传给 `useSessionCatalogQueries` 的 `pollQueries`。

### 3. 在 `App.tsx` 中无缝补齐侧栏未覆盖的总览工作区（零修改 `WebShellSidebar.tsx`）

在 `packages/web-shell/client/App.tsx` 与抽出的纯函数模块 `packages/web-shell/client/session-catalog/app-live-state-workspaces.ts` 中：

- 订阅 `useWorkspaceLiveStateCoverage(workspace.client)`。
- 用紧跟 `useWorkspaceSessionLiveState` 的配对 `useEffect` 将 `App.tsx` 自身当前已 retain 的 cwd 集合同步记录在 `appRetainedLiveStateRef` 中。
- 通过 `resolveAppLiveStateWorkspaceCwds` 计算 `appLiveStateWorkspaceCwds`：
  - `!sidebarOptions.enabled` 时：保持既有无侧栏集合并集（`splitPaneWorkspaces ∪ overviewLiveStateWorkspaceCwds ∪ activeSessionWorkspace`），并在无 `capabilities.workspaces` 数组的旧式单工作区 daemon 上支持位于 `targets` 中且为绝对路径的 `connection.workspaceCwd`。
  - `sidebarOptions.enabled` 时：仅纳入 `overviewLiveStateWorkspaceCwds` 中属于受信任非 `live` 绝对路径工作区（或无 `workspaces` 数组时的旧式绝对路径 `connection.workspaceCwd`）、**且**未被其他 live-state owner 覆盖的项（`liveStateCoverage.getUserCount(cwd) <= selfCount`，其中 `selfCount` 在 `appRetainedLiveStateRef` 针对同一 client 持有该 `cwd` 时为 `1`，否则为 `0`）。
- 始终向 `<SessionOverviewPanel />` 传入 `onLiveStateWorkspaceCwdsChange={reportOverviewLiveStateWorkspaceCwds}` 与 `hostLiveStateWorkspaceCwds={appLiveStateEnabled ? appLiveStateWorkspaceCwds : undefined}`。

避免重复通道与震荡的原理：

- 侧栏已覆盖 `/wsA` 时（`userCount = 1`, `selfCount = 0`），`1 <= 0` 为 `false`，`App.tsx` 跳过 `/wsA`（零重复请求）。
- 侧栏未覆盖 `/wsB`（例如侧栏筛选了 `/wsA`）时，`userCount = 0`, `selfCount = 0`，`App.tsx` 接管 `/wsB`；commit 后 `userCount = 1`, `selfCount = 1`，`1 <= 1` 保持 `true`，稳定无震荡。
- 侧栏随后切回 `all` 并 retain `/wsB` 时，`userCount` 升至 `2` 而 `selfCount` 为 `1`，`2 <= 1` 变为 `false`，`App.tsx` 平滑放手，侧栏保持 `userCount = 1`。

### 4. `SessionOverviewPanel.tsx` 按工作区判定、精确状态报告门控与 standalone 轮询治理

在 `packages/web-shell/client/components/SessionOverviewPanel.tsx` 中：

- 统一可走 live-state 工作区集合 `pollableLiveStateWorkspaceCwds`：
  - 旧式单工作区（`!workspaceCatalogAdvertised`）：`legacyCwd ? [legacyCwd] : []`。
  - 多工作区（`workspaceCatalogAdvertised`）：`visibleWorkspaces.filter((entry) => entry.trusted && entry.kind !== 'live' && isAbsolutePath(entry.cwd)).map((entry) => entry.cwd)`。
- 改用 `useLayoutEffect` 上报 `pollableLiveStateWorkspaceCwds`（卸载时上报 `[]`），使 `App.tsx` 在子组件 `useEffect` 启动 `useStatusReport` 或回退轮询之前同步算好 `hostLiveStateWorkspaceCwds`，彻底消除首帧抢跑请求。
- 当 `manageLiveState` 为 `true` 且支持 `workspace_session_live_state` 时，直接对 `pollableLiveStateWorkspaceCwds` 启用 `useWorkspaceSessionLiveState`，不再因并存 `kind: 'live'` 或未信任工作区而全员退化。
- 定义按工作区覆盖判定：
  `isWorkspaceCoveredByLiveState(cwd)` 在 `(ownLiveStateActive && pollableSet.has(cwd)) || hostLiveStateSet.has(cwd) || liveStateCoverage.isEnabled(cwd)` 时为 `true`。
- 将覆盖判定施加到全部三条回退链路：
  1. `useScopedSessions`：`pollIntervalMs: scopedCoveredByLiveState ? undefined : LIST_POLL_MS`。
  2. `useOtherWorkspaceSessions`：传入 `shouldPollWorkspace = (cwd) => !isWorkspaceCoveredByLiveState(cwd)`。
  3. `useStatusReport({ autoLoad: needsFullStatusReport, detail: 'full' })` 与其 10 秒轮询：`needsFullStatusReport` 仅在 `!visibleWorkspaces ? !scopedCoveredByLiveState : visibleWorkspaces.some((entry) => entry.kind !== 'live' && !isWorkspaceCoveredByLiveState(entry.cwd))` 时为 `true`。混合场景下即使触发了 `needsFullStatusReport`，也过滤掉已覆盖工作区的 `statusReport.full.sessions`，防止 10 秒慢拍旧状态覆盖更新的 live-state。
- standalone 轮询治理：
  - 在 `reloadStandalone` 入口检查 `available` 与 `availability.getSnapshot() === 'available'`，断连期间停止发请求且过滤 `isDaemonUnavailableError` 告警噪声。
  - 在 `available` 恢复或 `document` 从隐藏切回可见时立即刷新。
  - 将初始/可用性加载 `useEffect` 与轮询定时器 `useEffect` 拆开，确保在 `LIST_POLL_MS`（有活跃/待审批/待回答 standalone 会话时 3 秒）与 `STANDALONE_IDLE_POLL_MS`（空闲/空列表时 15 秒）之间切换时不会中断在途分页请求或触发重复首刷。

## 约束与风险

- **单测中 mock 了 live-state hook：** `SessionOverviewPanel.test.tsx` mock 了 `useWorkspaceSessionLiveState`（不会真实调用 `catalogStore.retainWorkspaceLiveState`），因此 `isWorkspaceCoveredByLiveState` 同时检查 `ownLiveStateActive && pollableSet.has(cwd)` 与 `catalogStore`，确保单测与真实运行时行为一致。
- **`manageLiveState={false}` 且宿主未跑 live-state 时绝不静默冻结：** 若外部嵌入方传入 `manageLiveState={false}` 但既无侧栏也无 `hostLiveStateWorkspaceCwds`，`isWorkspaceCoveredByLiveState` 返回 `false`，总览页安全回退到目录与全量状态轮询。
- **文件行数棘轮：** `App.tsx` 当前为 31,411 行，距 31,414 行上限余量 3 行；后续对 `App.tsx` 的迭代应优先抽离独立模块。`WebShellSidebar.tsx` 为保护其行数棘轮上限有意保持零改动，因此侧栏筛选时的补洞协同由 `App.tsx` 协调层承接，而不改变侧栏自身的 retain 范围。

## 验证计划与验收标准

1. **单元测试（`packages/web-shell`）：**
   - `session-catalog-store.test.ts`：覆盖 `subscribeWorkspaceLiveState` / `getWorkspaceLiveStateUserCount`（`0 -> 1`、`1 -> 2`、`2 -> 1`、`1 -> 0`、同 commit 交接、`dispose()`），以及 retain 期间清理并禁止 `schedulePollFromNow` 挂起空转定时器。
   - `useOtherWorkspaceSessions.test.tsx`：覆盖按工作区 `shouldPollWorkspace` 过滤及覆盖集合变化后的动态重订。
   - `SessionOverviewPanel.test.tsx`：覆盖含 `kind: 'live'` / 未信任工作区时的按工作区采纳、`manageLiveState={false}` 在 store 有覆盖与无覆盖下的双路径、`hostLiveStateWorkspaceCwds` 零首帧抢跑、混合工作区下 `statusReport.full.sessions` 过滤不覆盖已覆盖工作区、以及 standalone 可用性守卫 + 15s 空闲 / 3s 活跃自适应轮询 + 可见性刷新。
   - `AppComposer.test.tsx` 与 `AppRuntimeAndPanels.test.tsx`：覆盖侧栏已覆盖时零重复轮询、侧栏筛选缩小后 `App.tsx` 自动补洞并在侧栏恢复覆盖后平滑放手、以及全部既有无侧栏与返回按钮契约。
2. **真实 daemon + 浏览器端到端验证：** 启动真实多工作区 `qwen serve` 实例并在真实浏览器打开会话总览，核查 HTTP 请求日志，确认对已被 live-state 覆盖的工作区零 `GET /daemon/status?detail=full` 且零 3 秒全量目录轮询。
3. **全量构建与静态门禁：** `npm run build`、`npm run typecheck`、ESLint（`--max-warnings=0`）、oxlint、Prettier 及全仓 TS 文件行数棘轮检查全部通过。

## 本地验证结果

- **单元测试（Node 22，已 rebase 到 `c9ed0b90d72`）：** 9 个测试文件共 **649/649** 全部通过（`app-live-state-workspaces.test.ts`、`session-catalog-store.test.ts`、`session-catalog-hooks.test.tsx`、`workspace-session-live-state.test.tsx`、`useOtherWorkspaceSessions.test.tsx`、`SessionOverviewPanel.test.tsx`、`AppComposer.test.tsx`、`AppRuntimeAndPanels.test.tsx`、`App.custom-sidebar.test.tsx`）。
- **真实隔离多工作区 `qwen serve` + Chromium A/B 实测（2 个受信任工作区 + 内置 Conversations runtime、桌面侧栏全工作区模式，打开会话总览并稳定 3 秒后的 20 秒稳态窗口）：**
  - `GET /daemon/status?detail=full`（挂载 + 20 秒稳态）：**3 → 0 次（-100%）**（改动前挂载 1 次 + 稳态 2 次；改动后 0 次）
  - 空闲 `SessionOverviewPanel` standalone 轮询（`GET /standalone/sessions?size=50&archiveState=active`）：**6 → 1 次（-83.3%）**（由 3 秒退避至 15 秒空闲间隔）
  - 20 秒稳态总 daemon HTTP 请求：**28 → 16 次（-42.9%）**
  - `POST /sessions/live-state`：**4 → 4 次**（保持单通道 5 秒批量轮询，零重复通道）
  - `SessionOverviewPanel` 的 `size=1000` 全量目录轮询：全工作区侧栏场景下 **0 → 0 次**（改动前在 `requestBackground` 尾部跳过但仍挂 3 秒空转定时器，改动后连空转定时器一并消除；侧栏单工作区筛选补洞与混合 `kind: 'live'` / 未信任工作区按工作区粒度隔离由单测验证）
  - 浏览器 `pageerror`：**0 → 0**
- **构建与静态门禁：** 全仓 `npm run build`、`npm run typecheck`、`oxlint`、`eslint --max-warnings=0`、`prettier --check` 及 `scripts/ts-file-size-ratchet.mjs`（本分支触碰的所有文件 0 违规，`App.tsx` 在本轮 head 为 31,404 / 31,414 行；本阶段观察到的 `origin/main` 在 `sessionService.ts` 与 `run-qwen-serve.ts` 上的 2 处既有超限已由上游 #19880 修复）。
- **Playwright smoke E2E（Chromium）：** `compact overview distinguishes states and filters checkbox selection @smoke` 与 `details button supports keyboard and Escape restores focus without navigating @smoke` 在隔离重跑下均通过（全套 14 条串行跑批受当时宿主机 ~137 并发负载下 Vite 冷编译超时影响，未在本地跑满 14/14）。

### 评审跟进验证（已合并 `origin/main` `7bdee4b1cb`）

- **单元测试（Node 22）：** 9 个测试文件共 **653/653** 全部通过（补齐 retain 时清理排队 `PRIORITY.poll` 同时保留 `PRIORITY.initial`、跨工作区 retain 定时器隔离、`DaemonUnavailableError` 及在途断连静默告警、`isWaitingForPermission` 与 `isWaitingForUserQuestion` 独立 3 秒快轮询、活跃回落 15 秒空闲衰减、`hostLiveStateWorkspaceCwds` 撤回为 `undefined` 及无 store retainer 时的按工作区隔离，以及 `availability.getSnapshot()` 同步守卫）。
- **变异验证：** **12/12** 单点变异体全部 KILLED（覆盖全部 8 条评审意见、Verify M5/M8 与 `PRIORITY.initial` 首次加载保护，逐文件通过 SHA-256 逐字节还原校验）。
- **真实隔离多工作区 `qwen serve` + Chromium（4 个端到端场景，0 `pageerror`、0 `console.error`）：**
  - 全工作区模式（20 秒稳态）：`detail=full` = **0**、`size=1000` 目录轮询 = **0**、空闲 standalone = **1**、批量 live-state = **4**、总稳态请求 = **16**。
  - 侧栏筛选为 `ws-a` 且打开会话总览（12 秒稳态）：`detail=full` = **0**、`size=1000` 目录轮询 = **0**、`ws-a` live-state = **3**（侧栏）、`ws-b` live-state = **2**（`App.tsx` 自动补洞，零重复 `ws-a`）。
  - 侧栏切回全部工作区（10 秒稳态）：`detail=full` = **0**、live-state = **2**（平滑交回单一批量通道）。
  - 手动点刷新与标签页重回可见：两者均 **0 次** `detail=full` 且立即刷新 standalone。
- **构建与静态门禁：** 全仓 `npm run build`、`npm run typecheck`、`oxlint`、`eslint --max-warnings=0`、`prettier --check` 与 `scripts/ts-file-size-ratchet.mjs`（4,105 个生产文件 0 违规，`App.tsx` 31,406 / 31,414 行）全部通过。

### 第 3 轮：挂载期即声明覆盖（已合并 `origin/main` `ba2942d2881`）

第 2 轮评审（R2-1，已由维护者逐层核实）指出：仅靠布局阶段上报无法阻止挂载期请求——`useDaemonResource` 在被动 effect 中挂载请求（`useDaemonResource.ts:99-102`），而 React 会先执行首次提交的被动 effect，再执行上报所安排的重渲染。当侧栏只覆盖子集时，每次打开总览仍会发出一次 `GET /daemon/status?detail=full`，其结果随后因已被覆盖而被丢弃。

- **已实测否决的替代方案：** 把首次自动加载推迟一个 commit（`handoffSettled`）并不能修复——宿主答复晚于一个 commit 时，第二次提交仍会看到 `autoLoad: true`；为该时序编写的回归用例保持红。若改为一直等到宿主答复，则会让真正未覆盖的宿主永久冻结，因此该推迟方案已撤回。
- **采用的修复：** 由 `App.tsx` 自行声明总览覆盖。`resolveAppLiveStateWorkspaceCwds` 接收 `overviewOpen`（`activePanel === 'sessions'`）与 `lockedWorkspaceCwd`，用与面板一致的判据（宿主锁定、`primary || trusted`、`trusted`、`kind !== 'live'`、绝对路径）派生可轮询范围，并与上报集合求并。因此宿主 prop 在面板**首次提交**即覆盖缺口，不会挂载任何请求。为此把 `activePanel` 与 `initialConnectionsSettingsCategory` 声明上移到协调块之前；`overviewOpen: false` 时行为与改前完全一致。
- **按索引差量重订（P3）：** `useSessionCatalogQueries` 让 `subscribe` 不再依赖 `pollMask`，仅对 poll 位真正翻转的下标重订，未变工作区保留自己的轮询节奏与刷新状态，不再被整体拆除并重新拉取。
- **文档对齐（P3）：** 双语中过期的行数计数已按其实测轮次标注。

本轮 head 的验证：

- **单元测试（Node 22）：** 9 个文件 **660/660** 通过，新增：首次提交即声明缺口覆盖；真正未覆盖工作区仍恰好挂载一次加载；打开总览的范围派生（宿主锁定、trust/kind/绝对路径过滤、旧式 cwd、总览关闭）；无侧栏模式下排除 live/未信任/相对路径；单个 poll 位翻转时未变查询保持自身节奏。
- **变异验证：** **8/8** 单点变异体全部 KILLED，且逐文件 SHA-256 逐字节还原——App 接线、`overviewOpen` 生效、宿主锁定、trust/kind/绝对路径过滤、宿主覆盖集合、「未知 ≠ 已覆盖」、整体扇出重订、关闭差量重订。
- **真实浏览器单变量 A/B**（同一隔离多工作区 `qwen serve` 二进制与夹具，记录从点击总览**之前**开始，仅 R2-1 两个文件不同）：
  - 改前产物：挂载期 `detail=full` = **1**（缺陷复现）。
  - 本轮 head：挂载期与 12 秒窗口内 `detail=full` 均为 **0**。
- **本轮 head 的真实浏览器场景（0 `pageerror`、0 `console.error`）：** 全工作区 20 秒稳态（`detail=full` 0、稳态 `size=1000` 轮询 0、空闲 standalone 1、live-state 4、总计 16）；侧栏筛选 + 打开总览（`detail=full` 0、挂载期 `size=1000` 初始加载 4 次而后稳态轮询 **0**、`ws-a` live-state 4 次来自侧栏、`ws-b` live-state 4 次来自补洞）；切回全部工作区（`detail=full` 0、稳态轮询 0、单一批量通道）；手动刷新与重回可见（`detail=full` 均 0，standalone 均立即刷新）。
- **构建与静态门禁：** 全仓 `npm run build` 与 `npm run typecheck`、`oxlint`、`eslint --max-warnings=0`、`prettier --check`、`scripts/ts-file-size-ratchet.mjs`（4,105 文件 0 违规，`App.tsx` 31,411 / 31,414）全部通过。
