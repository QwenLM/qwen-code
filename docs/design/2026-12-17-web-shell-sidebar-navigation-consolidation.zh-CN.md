# Web Shell 左侧栏导航收敛与信息架构重构

[English](2026-12-17-web-shell-sidebar-navigation-consolidation.md) | [简体中文](2026-12-17-web-shell-sidebar-navigation-consolidation.zh-CN.md)

- **状态：** Phase 1 已实现（Phase 2–3 提案待拍板）
- **日期：** 2026-12-17
- **代码基线：** `origin/main` @ `3745ddcc197a`
- **范围：** `packages/web-shell`（主导航信息架构、路由映射与页面容器），以及少量 `packages/cli/src/serve/web-shell-preauth.ts` 文档路由兼容核对

## 问题陈述

随着 Web Shell 在高并发 Daemon 场景下持续演进，左侧导航栏（桌面 56px `SidebarRail` 与手机 `SidebarNavigationSheet`）逐步累积了 12–13 个平铺的一级入口，其中多个入口在名称、职责和提醒信号上出现明显重叠：

1. **名称与职责混杂**：`Event Inbox`（事件收件箱）、`Channel events`（频道事件）与 `PR watches`（PR 监视）同时占据一级导航，用户在日常使用时很难直觉区分三者分别看什么、该去哪里处理待办。
2. **注意力入口分裂**：回答「现在有什么需要我关注或拍板」的入口目前分散在 3 处——左二栏顶部铃铛 `ActivityView`（`⌥⌘U`，未读/审批/提问/报错）、一级栏 `Event Inbox`（跨工作区待办队列与右侧就地聊天，但侧栏本身无角标）、一级栏 `PR watches`（唯一带红/蓝数字角标的一级按钮）。
3. **域内诊断日志错占一级位**：`ChannelEventsPage` 本质上是 `Channels` 适配器的只读运维诊断日志（`*-channel-events.jsonl`，查看 `inbound`/`outbound`/`task`/`poll` 过滤与轮询记录），却作为一级入口常驻（且仅受 `projectFeaturesEnabled && primaryNavItems.has('channelEvents')` 控制，未配置任何渠道也会显示）；而 `ChannelsManagerPage` 内部反而没有进入日志的入口。
4. **高低频倒挂与 Rail 溢出**：`SidebarRail` 每个槽位高 `46px`（`RAIL_ITEM_HEIGHT = 40` + `RAIL_ITEM_GAP = 6`）。在常见 `720–900px` 视口高度下，12+ 个一级图标会频繁溢出到 `More` 菜单；与此同时，高频的 `Session Overview` 在桌面端反而默认收纳在底部的 `More` 中，低频的排障日志与配置页却排在一级栏前列。

## 现状盘点（基于 `adb04b348954`）

### 1. 当前入口全貌

- **一级导航默认列表**（`DEFAULT_PRIMARY_NAV_ITEMS` in `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`）：
  `newTask`、`liveMonitor`、`eventInbox`、`agents`、`plugins`、`channels`、`channelEvents`、`live`、`scheduledTasks`、`prWatches`、`workflows`、`goals`、`artifacts`、`managed`。
- **桌面底部 `More` 菜单**：收纳溢出的主导航项，以及 `Session Overview`、`Manage Workspaces`、`Split View`、`Daemon Status`、`Theme`、`Local Files`、`Desktop Relay`、`Update`、`Version`。
- **手机导航抽屉**（`SidebarNavigationSheet` in `packages/web-shell/client/sidebar-core/SidebarRail.tsx`）：分为四组双列配对——工作（`home`、`sessions`、`event-inbox`、`monitor`、`goals`、`artifacts`）、自动化（`scheduledTasks`、`prWatches`、`workflows`）、工具/集成（`channels`、`channel-events`、`live`、`plugins`、`agents`）、系统（`daemonStatus`、`settings` 等）。
- **左二栏顶部操作区**：在 `!sectionView` 时提供铃铛按钮 `ActivityView`（`activityEnabled = organizationEnabled && !sectionView`）。
- **已有侧栏显示偏好**（`packages/web-shell/client/settings.ts`）：`ui.sidebar.showPrWatches`（默认 `true`）、`ui.sidebar.showGoals`（默认 `true`）、`ui.sidebar.showArtifacts`（默认 `true`）、`ui.sidebar.showResourceStrip`（默认 `false`）。

### 2. 三个焦点入口的真实边界与特殊耦合

| 入口                                   | 真实承载组件与数据                                                                                                                                                                                                                         | 关键交互约束                                                                                        | 与其他入口的真实关系                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Event Inbox** (`/event-inbox`)       | `EventInboxPanel` + `event-inbox-model.ts`（跨工作区会话跃迁 P0/P1/P2 + Daemon issues；在途 PR #21057 新增重启恢复、PR Watch 告警与只读 Inbox Agent）                                                                                      | 宽屏左右分栏（左队列 + 右可交互 `ChatPane`）；窄屏工作台内覆盖层                                    | 与 `ActivityView` 在待处理会话上重合；与 `PR watches` 在「PR 待处理 / Watch 需人工」上重合                                           |
| **Channel events** (`/channel-events`) | `ChannelEventsPage`（调用 `useChannelEvents` 读取最近 200 条只读 `inbound/outbound/task/poll` 记录，复用 `channel_management` 能力位）                                                                                                     | 纯只读筛选页；目前点进该页会退出 `channelView`，左二栏切回普通会话列表                              | 完全隶属于 `Channels` 域，但未挂在 `ChannelsManagerPage` 内；名字与 `Event Inbox` 混淆                                               |
| **PR watches** (`/pr-watches`)         | `AutofixPrWatchesDialog` + `AutofixPrFleetBar`（聚合所有工作区 Open PR、决策分桶 `Ready to Merge / Needs Human / Auditing / Fixing / Queued / Watching / Unwatched`、批量 `Watch all`、`Pause/Resume all`、Post-fix Audit 与 Verify 控制） | 已演进为以 **PR 为主轴的高频机群控制面**，且为移动端 44px 触控优先设计；当前唯一带侧栏红/蓝计数角标 | 虽复用部分 `ScheduledTasks` 与 `AutofixPrWatchSummary` 组件，但心智与使用频率已远超定时任务；与 `Event Inbox` 共享「待人工介入」信号 |

### 3. 并行演进与硬约束

- **PR #20879** 已将 `Live Monitor` 收纳进 `Session Overview` 的视图切换，合入后一级栏可自然退场 `liveMonitor`。
- **PR #21057** 正在 `EventInboxPanel` 中落地重启恢复、PR Watch 告警与只读 Inbox Agent；**Session Supervisor** 正在 `SessionOverviewPanel` 中落地会话主管分诊。
- **文件体积棘轮**：`packages/web-shell/client/App.tsx` 与 `WebShellSidebar.tsx` 受仓库 diff 级 TS 文件体积棘轮限制（净增须严格受控），任何导航改造都必须把新容器逻辑独立到专用模块中。
- **公共契约面**：`WebShellSidebarPrimaryNavItem`、嵌入式宿主 `sidebar.primaryNav.items`、`WEB_SHELL_PAGES`（`navigationUrl.ts`）、`WEB_SHELL_PAGE_PATHS`（`packages/cli/src/serve/web-shell-preauth.ts`，当前注：`/event-inbox` 尚未补录进该数组，冷启动文档直访存在 401 缺口）、以及 `ui.sidebar.*` 设置键均属于兼容契约。

## 目标

1. **建立清晰的侧栏分层准入原则**：一级 Rail 仅保留「高频工作台」与「独立会话域」；域内排障日志和低频配置项沉淀到所属域的二级 Tab 或显式折叠区域，阻止后续每新增功能就堆砌一级图标。
2. **消除 `Event Inbox` / `Channel events` / `PR watches` 的概念重复与入口分裂**：
   - 将 `Channel events` 移出一级导航，收纳进 `Channels` 域的「运行日志」Tab，并保留 `channelView` 左二栏上下文与深链兼容；
   - 确立 `Event Inbox` 为**唯一的全局待办与异常提醒入口**（配统一侧栏角标），并理清它与顶部铃铛 `ActivityView` 的分工；
   - 保持 `PR watches` 为独立的 **PR 机群控制面**（不降级进 `Scheduled Tasks`、不硬塞进 `Event Inbox` 破坏左右分栏），同时优化其命名定位与按需显隐策略，做到无 PR/Watch 场景零占位。
3. **分阶段、零冲突地演进**：每一阶段都可独立交付、独立验证，并与 #20879、#21057 错峰实施，避免大规模合并冲突。

## 非目标

- 本设计阶段（Phase 0）**不修改任何生产代码或测试代码**。
- 不修改 Daemon 频道事件日志格式、`/autofix-pr/watches` / `/autofix-pr/fleet` 后端 API，也不改动现有 `PluginManagerPage` 的多 Tab 结构。
- 不删除任何既有页面功能或破坏既有深链 URL（`/channel-events`、`/pr-watches`、`/event-inbox`、`/channels`）。
- 不破坏外部嵌入宿主显式传入 `sidebar.primaryNav.items` 与 `sidebar.footer.items` 的向后兼容行为。

## 终态信息架构

### 1. 一级导航分层模型（Target Rail Taxonomy）

未来桌面 `SidebarRail` 与手机 `SidebarNavigationSheet` 按四个清晰层级组织，任何新增入口必须归入其中之一并通过准入检查：

| 层级                                        | 职责定义                                                            | 终态一级入口                                                                                                                                   | 备注 / 变化                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1：日常工作台**（高频核心）              | 跨工作区会话浏览、总览监控、统一待办处理、PR 机群批控               | `Home`、`Session Overview`（含 Live Monitor）、`Event Inbox`（唯一全局待办角标）、`PR Fleet`（原 `PR watches`，按需显示）                      | `Live Monitor` 由 #20879 收进 `Session Overview`；桌面端将 `Session Overview` 从 `More` 提升回一级位；`Event Inbox` 承接统一待办角标                          |
| **L2：独立会话域**（`sectionView`）         | 拥有独立左二栏会话来源与右侧专属管理页的独立交互域                  | `Channels`（右侧含 `配置` \| `运行日志` Tab）、`Live`                                                                                          | `Channel events` 迁入 `Channels` 右侧第二 Tab，不再占一级位                                                                                                   |
| **L3：扩展与自动化**（中低频配置）          | 规则、工作流、扩展与目标管理                                        | `Plugins`（已含 Extensions/MCP/Skills/Agents）、`Scheduled Tasks`、`Workflows`（保留）；`Goals`、`Artifacts`（继续由 `ui.sidebar.*` 开关控制） | `Agents` 仅在启用 `collaborationAvailable` 时出现；未来视使用率可进一步评估将 `Scheduled Tasks` 与 `Workflows` 收敛为 `Automation` 壳页（不在本次前两期强绑） |
| **L4：系统与全局操作**（底部固定 / `More`） | 设置、Daemon 状态、工作区管理、分屏、主题、更新、本地文件、桌面中继 | `Settings`、`More`、收起/展开                                                                                                                  | 保持既有 Rail 底部规范与 `webshell-minimal-navigation` 约束                                                                                                   |

**准入守则（供后续新功能评审使用）**：

- 只读运维/诊断日志**不得**申请独立一级图标，必须归属到其领域页的子 Tab 或诊断面板；
- 已有统一提醒入口（`Event Inbox`）时，子模块不得再在侧栏新增第二套平行待办计数角标（对象级运行态轻指示除外）；
- 仅在特定工作流生效的专项机群入口（如 `PR watches`），默认应对非该工作流用户做到**零常驻占位**（有数据时浮现或通过设置固定）。

### 2. 三个焦点域的具体终态边界

#### A. `Channels` 域：收纳 `Channel events` 为「运行日志」Tab

- **容器结构**：新增轻量壳组件 `ChannelsHubPage`（置于 `packages/web-shell/client/components/channels/`），参照 `PluginManagerPage` 的 `Tabs` 模式，承载两个子视图：
  1. `settings`（默认）：渲染现有 `ChannelsManagerPage`（渠道配置与生命周期管理）；
  2. `logs`：渲染现有 `ChannelEventsPage`（只读运行日志，标题/Tab 标签统一为「运行日志 / Activity logs」，不再使用易与 Event Inbox 混淆的「频道事件 / Channel events」）。
- **工作区与渠道上下文贯通**：
  - `ChannelsHubPage` 持有共享的 `selectedWorkspaceCwd` 状态，在「配置」与「运行日志」Tab 之间切换时自动保持同一工作区，避免切 Tab 后重新选工作区；
  - 在 `ChannelsManagerPage` 的每个已配置渠道卡片上增加轻量「查看日志」快捷操作（`onInspectChannelLogs(channelName, workspaceCwd)`），点击直接切到 `logs` Tab 并预选该渠道过滤（`ChannelEventsPage` 新增可选 `initialChannelFilter` / `workspaceCwd` 受控或同步属性）；
  - 保留 `Channels` 的 `sectionView` 行为：桌面 Rail 下点击 `Channels` 时，左二栏保持频道会话列表、右侧为 `ChannelsHubPage`（支持在「配置」和「运行日志」间切换而不丢失左侧频道会话上下文）；在日志条目中点击「打开会话」仍按现有逻辑打开对应会话。
- **窄屏与单栏适配**：
  - 手机抽屉（`phoneNav`）下点击 `Channels` 打开 `ChannelsHubPage`（或从频道会话列表顶栏进入 `ChannelsHubPage`），页面内顶部直接提供「配置 | 运行日志」Tab，避免移动端找不到日志；
  - 桌面单栏模式（`!railLayout`）与 `channelNavigationEnabled === false` 时，点击 `Channels` 直接打开完整 `ChannelsHubPage`，两 Tab 均可用，且保留返回按钮。
- **路由与宿主向后兼容**：
  - `DEFAULT_PRIMARY_NAV_ITEMS` 移除 `'channelEvents'` 的默认展示（或由独立 Web Shell 默认列表移除）；
  - URL 路由 `/channel-events` 继续保留在 `WEB_SHELL_PAGES` 与 `WEB_SHELL_PAGE_PATHS` 中：直接访问 `/channel-events` 时自动打开 `Channels` 页面并定位到 `logs` Tab（不 404，不破坏书签与旧链接）；
  - 嵌入宿主若显式在 `sidebar.primaryNav.items` 中传入 `'channelEvents'`，为保证零破坏，保留该回调并映射为打开 `Channels` 的 `logs` Tab（可在后续大版本再评估废弃）。

#### B. `Event Inbox` 与 `ActivityView`（顶栏铃铛）：统一全局注意力入口

- **唯一待办中枢定位**：
  - `Event Inbox` 负责承接全部跨工作区待办与异常边沿：审批请求、用户提问、主/子会话报错、刚完成回合、PR 需人工介入、PR 已合并待清理、PR Watch 需人工/逾期（#21057 S4）、重启恢复待办（#21057 S4）与 Daemon 告警。
- **侧栏待办角标（轻量化，遵循占屏与告警色约束）**：
  - 为一级栏 `Event Inbox` 增加轻量角标，仅统计**需要人工决策或阻塞**的条目（P0 + PR Watch `needsHuman` + 未确认异常），正常态 / 零待办时不渲染任何角标或占位；
  - 计数复用已有轻量摘要（目录 live-state 阻塞计数 + Daemon issues + `prWatchSummary.needsHumanCount`），不在侧栏挂载完整 `EventInboxPanel` 或新增轮询请求；
  - 桌面 Rail 窄图标仅放小圆点（区分紧急红点与常规提醒点），展开列表与手机抽屉放数字胶囊，无障碍名称携带具体数量。
- **顶栏铃铛 `ActivityView` 的边界收口**：
  - 当 `Event Inbox` 在当前宿主可用时，铃铛 `ActivityView` 与 `Event Inbox` 在「审批 / 提问 / 报错 / 未读」上高度重叠；
  - 方案提供两条收敛路径（留待 Phase 2 前拍板）：
    - **推荐路径（收敛）**：当 `eventInbox` 主导航启用时，隐藏左二栏顶部冗余铃铛，或将 `⌥⌘U` 快捷键映射为打开 `Event Inbox`；未启用 `eventInbox` 的精简嵌入宿主继续保留 `ActivityView` 铃铛。
    - **保守路径（降级）**：保留铃铛，但明确收缩为「当前工作区会话列表的未读/活跃快速筛选器」，不再维护独立的「待处理优先级清单」心智。

#### C. `PR watches`：保留独立机群控制面，解决命名混淆与零数据占位

- **明确不合入 `Scheduled Tasks`，也不强塞进 `Event Inbox` 二级 Tab**（详见下方「设计决策与权衡」）。
- **解决重复感的两项改动**：
  1. **信号解耦**：需要人工拍板的 Watch 告警统一同步进 `Event Inbox` 及其角标；`PR watches` 自身在侧栏定位为「PR 机群控制台」（文案可同步评估调整为「PR 监视 / PR 机群」或保持技术术语兼容，避免与“事件流”混淆）。
  2. **默认按需显隐（解决非 PR 用户白占一级位）**：
     - 将 `ui.sidebar.showPrWatches` 的默认行为演进为三态或智能显隐（向后兼容布尔值）：
       - 显式 `false`：始终隐藏（仅从会话 PR 菜单、`Event Inbox` Watch 卡片、`/pr-watches` URL 访问）；
       - 显式 `true`：始终显示；
       - 默认未显式配置（`'auto'`，或新默认值）：**仅在检测到至少 1 个活跃/待人工 Watch 或至少 1 个 Open PR 绑定时自动显示在左侧栏**，否则零占位隐藏。
     - 这样重度 PR 用户（只要有 Open PR 或活跃 Watch）依然保持 **1-click 直达 + 手机 44px 机群操作**，零额外点击；而普通非 PR 会话用户的一级栏直接少掉 1 个无关入口。
- **补齐 `/event-inbox` 的服务端预鉴权白名单**：
  - 将 `'/event-inbox'` 补入 `packages/cli/src/serve/web-shell-preauth.ts` 的 `WEB_SHELL_PAGE_PATHS`（与 `/channels`、`/channel-events`、`/pr-watches` 对齐），确保直接刷新或冷启动访问 `/event-inbox` 走一致的 SPA 文档放行路径。

## 设计决策与权衡

### 决策 1：为什么不把 `PR watches` 合并进 `Scheduled Tasks` 的子 Tab？

- **心智模型不同**：`AutofixPrWatchesDialog` 在 Slice 4 后已包含跨工作区 Open PR 决策分桶（含未监视的 `Unwatched` PR）、一键 `Watch all`、`Pause/Resume all`、Post-fix Audit 与 Verify 生命周期，本质是 **PR 机群作战台**而非 cron 调度表。
- **点击成本与移动体验**：重度用户在手机端高频打开该页面决定合并/介入，放进 `Scheduled Tasks` 二级 Tab 会强迫每次多点一次，且在语义上反直觉。
- **架构耦合**：`ScheduledTasksDialog` 与 `AutofixPrWatchesDialog` 是两套独立状态流与轮询周期，合并壳层会带来复杂的卸载/保留策略。

### 决策 2：为什么不把 `PR watches` 作为 `Event Inbox` 的第二个 Tab？

- **布局形态冲突**：`EventInboxPanel` 是全高零内边距的「左队列 + 右 `ChatPane` 实时分栏」工作台（`App.module.css` 专门用 `:has([data-web-shell-event-inbox="true"])` 切换全高 flex 容器）；`AutofixPrWatchesDialog` 是带 `AutofixPrFleetBar` 的多卡片清单页。两页做成同壳 Tab 会导致切换时布局剧烈跳动，且移动端顶部叠加「页面 Tab + 机群操控条 + 决策筛选药丸」会严重挤压首屏可视区。
- **主轴与生命周期冲突**：`Event Inbox` 是“清零型”事件队列（处理完就消解，且面向 Inbox Agent 对话分诊）；`PR watches` 是“常驻型”对象全貌看板（哪怕所有 PR 都绿、无任何待办事件，用户仍要查看和批控 20 个 Open PR）。
- **结论**：保留两者为独立工作台，通过「提醒信号收口到 Event Inbox + PR watches 智能按需显隐」消除重复感，是兼顾高并发效率与界面简洁的最优解。

### 决策 3：为什么优先把 `Channel events` 收进 `Channels` 而不是并进 `Event Inbox`？

- `ChannelEventsPage` 展示的是适配器底层流水（`poll` 耗时、`reason_filter` 跳过、API 预算、去重丢弃），信噪比与消费对象（排障运维）完全不同于 `Event Inbox`（人类/模型待办决策）。强行混入 `Event Inbox` 会重新制造 Event Inbox 设计文档中明确禁止的「原始流水日志淹没待办」问题。
- 相反，将其作为 `Channels` 域的第二 Tab，与左侧 `channelView` 频道会话列表、右侧渠道配置页形成天然闭环，用户查某个渠道为什么没回复时，从该渠道卡片一键跳转「运行日志」并预填过滤，路径比原来更短。

## 分阶段实施路线（与并行 PR 错峰）

| 阶段                | 范围                                                                                                                                                                      | 依赖 / 时机                                                                                                    | 改动体量与冲突面                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Phase 0（当前）** | 输出并确认本双语设计文档，冻结分层规则与兼容契约                                                                                                                          | 无依赖                                                                                                         | 仅 `docs/design/` 文档，0 业务冲突                                                                                 |
| **Phase 1**         | **收口 `Channel events` 进 `Channels`（`ChannelsHubPage`：`配置 \| 运行日志` Tab + 渠道卡片直达 + `/channel-events` 深链映射）** + 顺手补齐 `/event-inbox` preauth 白名单 | 可随时基于最新 `main` 独立开工                                                                                 | **中小**；主要集中在 `components/channels/`，对 `App.tsx` / `WebShellSidebar.tsx` 增量严格 ≤ 25 行（合规体积棘轮） |
| **Phase 2**         | **注意力入口收口**：`Event Inbox` 侧栏待办角标 + `ActivityView` 顶栏铃铛去重/边界定型 + 桌面端 `Session Overview` 提升至一级 Rail                                         | 等 **PR #20879**（Live Monitor 收进总览）与 **PR #21057**（Event Inbox S1–S5 + Inbox Agent）合入 `main` 后启动 | **中**；避免与两热 PR 在 `WebShellSidebar.tsx`、`SidebarRail.tsx`、`App.tsx` 反复解冲突                            |
| **Phase 3**         | **`PR watches` 按需显隐（`auto` 策略）与 Rail 三层精简**（含手机抽屉分组微调、设置项文案同步、视觉快照更新）                                                              | Phase 2 之后                                                                                                   | **中**；涉及 `settings`、`AppPresentation.test.tsx`、`pr-watches*.spec.ts` 与 5 语种 i18n                          |

## 约束、风险与缓解措施

1. **TS 文件体积棘轮约束**：`App.tsx` 与 `WebShellSidebar.tsx` 已有高行基线。**缓解**：Phase 1 的 Tab 状态、工作区同步与通道过滤封装在新建的 `ChannelsHubPage.tsx` 内；Phase 2 的 Inbox 角标聚合逻辑封装在独立 hook（如 `use-event-inbox-attention-count.ts`），确保主文件净增受控。
2. **手机端 `Channels` 可达性风险**：手机抽屉（`phoneNav`）下点击 `Channels` 时的导航顺序必须保证用户无需来回切换即可触达「配置」与「运行日志」。**缓解**：Phase 1 实施前单独核对 `mobileOpen` + `channelView` 的交互流，并在 390×844 Chromium E2E 中实测从抽屉打开「运行日志」与从单渠道卡片直达过滤态。
3. **跨布局与嵌入宿主回归风险**：桌面双栏 Rail、桌面单栏、`webshell-minimal-navigation`（仅首页宿主）、显式传入 `primaryNav.items: ['channelEvents']` 的旧宿主。**缓解**：全部纳入针对性单元测试（`AppPresentation.test.tsx`、`SidebarRail.test.tsx`、`WebShellSidebar` 测试套件），显式配置 `channelEvents` 的旧宿主保持可点击且导向 `ChannelsHubPage` 的 `logs` Tab。
4. **PR Watches 按需隐藏时的闪烁/误藏风险**：冷启动尚未拉回 Watch 列表或目录前，入口不应从有变无再变有造成导航栏跳动。**缓解**：Phase 3 采用稳定占位或单向浮现策略（初始加载未完成不误判为活跃，一旦当前会话周期发现活跃 Watch 或 Open PR 即稳定显示），并允许用户在 Settings 中显式设为始终显示或始终隐藏。
5. **多语种与文档/快照同步**：涉及侧栏标签、Tab 名称或设置描述的改动须同步更新 5 语种（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）及 `transcript-stub`，并同步刷新 `visuals/screenshots.spec.ts` 中依赖旧侧栏入口的用例。

## 验证计划与验收标准

### Phase 0（本设计文档）

- `docs/design/2026-12-17-web-shell-sidebar-navigation-consolidation.md` 与 `.zh-CN.md` 均存在、互链有效、章节结构与技术标识完全一致。
- Markdown 格式通过检查，不触碰工作区中无关的既有未提交改动。

### Phase 1（`Channel events` 收纳进 `Channels`）

- 桌面 Rail 与手机抽屉默认不再渲染独立的 `Channel events` 一级按钮。
- 打开 `Channels` 可在「配置」与「运行日志」Tab 间切换，切换时保持同一所选工作区且桌面 Rail 左二栏维持 `channelView` 频道会话上下文。
- 点击单渠道卡片的「查看日志」可直接切到「运行日志」Tab 并自动筛选到该渠道。
- 直接访问 `/channel-events`（含冷启动刷新）自动打开 `Channels` 并定位到「运行日志」Tab。
- 直接访问 `/event-inbox` 在预鉴权白名单中正常放行。
- 单元测试（`ChannelsManagerPage`、`ChannelEventsPage`、`ChannelsHubPage`、`SidebarRail`、`AppPresentation`、`navigationUrl`、`web-shell-preauth`）、`npm run build`、`npm run typecheck` 及真实 Chromium 桌面/手机（1280×720 与 390×844）E2E 全部通过。

### Phase 2（注意力收口与 `Session Overview` 提升）

- `Event Inbox` 在有阻塞/待人工待办时展示准确角标，零待办时不渲染占位角标，且不引入额外后台轮询请求。
- `ActivityView` 顶栏铃铛按已确认决策完成去重或职责收窄，桌面与手机均无重复提醒噪音。
- `Session Overview` 在桌面一级 Rail 可一键直达（与 #20879 的视图切换协同）。

### Phase 3（`PR watches` 按需显隐与 Rail 终态收口）

- 无活跃 Watch 且无 Open PR 时，默认配置下左边栏不显示 `PR watches` 占位；存在活跃/待人工 Watch 或 Open PR 时自动出现并可 1-click 直达；`ui.sidebar.showPrWatches` 显式设为 `true`/`false` 时严格服从用户覆盖。
- 全部既有 `pr-watches*.spec.ts` E2E 用例与 5 语种 i18n 门禁全绿。

## 待决问题（供实施前拍板）

1. **顶栏铃铛 `ActivityView` 的最终去留（Phase 2 前确认）**：当 `Event Inbox` 开启时，是直接隐藏左二栏顶部铃铛（`⌥⌘U` 改指向 `Event Inbox`），还是保留铃铛但降级为当前会话列表内的轻量「仅看未读/活跃」筛选器？
2. **`PR watches` 的默认显隐策略与命名（Phase 3 前确认）**：是采用 `auto`（有活跃 Watch 或 Open PR 时自动显示，否则隐藏），还是保持常驻但更名为 `PR 机群` / `Pull Requests` 以和事件类入口彻底区分？
3. **Phase 1 是否立刻独立推进**：Phase 1（将 `Channel events` 收进 `Channels` 的「运行日志」Tab）不依赖 #20879 / #21057，是否批准基于最新 `origin/main` 启动 Phase 1 切片实现？
