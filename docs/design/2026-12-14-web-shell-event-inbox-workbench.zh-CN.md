# Web Shell 事件收件箱工作台（事件流 + 右侧就地交互处理）

[English](2026-12-14-web-shell-event-inbox-workbench.md) | [简体中文](2026-12-14-web-shell-event-inbox-workbench.zh-CN.md)

- **状态：** 已实现（Phase 1 前端交互闭环；零 Daemon 协议改动）
- **日期：** 2026-12-14
- **范围：** 仅 `packages/web-shell` 客户端

## 问题

在 Daemon 高并发工作负载下（20+ 受信任工作区、40–50 个活会话、15–20 路并发活跃 prompt、数十个后台任务与 Open PR），静态会话表格丢失了**状态跃迁边沿（Edge）**，用户不得不在会话总览、PR 状态、Daemon Status 和单个聊天窗之间来回切换，才能确认「刚刚发生了什么、现在最该先处理哪一条」。

另一方面，若把每秒约 50 条的原始 ACP 管道消息直接灌进工作台，界面会迅速沦为不可读的流水日志。高强度开发真正需要的是**低噪、可自消解的状态化事件收件箱（Stateful Event Inbox）**，并直接配合**右侧就地交互处理面板**，在不离开工作台、不丢失筛选、滚动位置与实时跃迁历史的前提下逐条闭环处置。

## 目标

1. **独立的事件收件箱工作台入口（`/event-inbox`）**：在桌面侧栏、折叠导航轨与移动端抽屉均作为主导航入口可达，且支持 URL 路由直达（`WebShellPage`）。
2. **纯前端状态跃迁事件引擎（`event-inbox-model.ts`）**：
   - 首屏即基于跨工作区与 standalone 会话摘要、以及 Daemon 运行告警（如 `channel_restore_failed`）合成基线待办事件。
   - 在每次 `live-state` / 目录刷新时比对前后快照，实时捕获**状态跃迁边沿**：长回合 `running -> idle` 刚完成、子会话完成或失败、新进入审批/提问阻塞、新回合报错、PR 状态变迁（如 `pendingCi -> failingCi`、`open -> merged`）。
   - 严格按优先级分级（**P0 阻塞待拍板**、**P1 产出/评审/收尾**、**P2 活动/内存治理**）；按 `(entityKey, kind)` 原地归并并记录触发次数；条件解除后**自动消解**进入有界「已处理」历史环（上限 `200` 条）；支持**基于指纹的持久化确认（Ack）**——状态未变保持静默，一旦发生新跃迁或 PR 信号变化则指纹改变并自动重新浮出。
3. **右侧就地交互处理分栏（`EventInboxSidePane.tsx`）**：
   - 宽容器（`ResizeObserver` 判定 `>= 960px`）：左事件队列 + 右完整可交互 `ChatPane` 并排展示，中间提供可拖拽且支持键盘无障碍调节的分隔条（`role="separator"`，比例钳制 `[0.30, 0.60]` 并持久化到 `localStorage`），左右独立滚动、无双滚动条。
   - 窄屏 / 移动端（`< 960px`）：在工作台内部以全宽覆盖层打开交互会话，底层事件收件箱保持挂载，返回后筛选、滚动位置、Ack 状态与观察到的实时跃迁完整保留。
   - 严格单活 `DaemonSessionProvider`（隔离 `clientId`，切换即卸载并 detach 旧连接），当右侧连接的会话和产品上下文与外层主聊天窗一致时，通过 `useSuspendDaemonSessionEventStream` 挂起外层重复 SSE。
   - 闭环处置顶栏：事件上下文横幅、`上一条 / 下一条`（`Alt+ArrowUp` / `Alt+ArrowDown`）、**`标记已处理并下一条`**（`Alt+E`，确认当前 P1/P2 并自动切到下一条待办）、行内/顶栏就地 `停止回合` / `释放内存` / `归档`（含跨工作区信任、同 ID 歧义与 standalone 隔离守卫）、`在主窗口全屏打开` 与 `关闭`（非输入框/弹窗焦点按 `Escape`）。
   - 不可嵌入目标平滑兜底：Daemon 级告警（如渠道恢复失败）在右侧呈现结构化诊断卡并一键跳转 Daemon Status；实时语音（`qwen-live`）和已移除 worktree 会话展示清晰说明卡并支持一键在主窗口打开。
4. **零冲突与文件体积棘轮合规**：
   - 零改动 `SessionOverviewPanel.tsx` 与 `components/overview/*`，不与并行工作树冲突。
   - `App.tsx` 与 `WebShellSidebar.tsx` 净增行数严格控制在 diff 级 TS 文件体积棘轮硬上限（`<= +30` 行）以内。
   - 完整接入五语言 i18n（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）并在 `vite.lib.config.ts` 注册空 transcript stub。

## 非目标

- 服务端控制面 SSE（`GET /daemon/events`）留作 Phase 2 演进，本 PR 零跨包、零后端协议改动，优先跑通完整交互闭环。
- 多会话后台常驻 SSE 缓存（明确不做，避免占满浏览器 HTTP/1.1 连接并加重高负载 Daemon 压力）。
- 服务端事件持久化数据库（短期跃迁保存在内存，确认水位线持久化在 `localStorage`）。

## 设计

### 1. 模块划分（`packages/web-shell/client/components/event-inbox/`）

- `event-inbox-types.ts`：事件种类、优先级（`p0` / `p1` / `p2`）、视图标签（`inbox` / `all` / `resolved`）、筛选维度、`EventInboxItem`、`ResolvedInboxItem`、`EventInboxSideSessionHost` 与 `EventInboxDaemonIssue` 类型定义。
- `event-inbox-model.ts`：纯函数状态跃迁引擎（`reconcileEventInbox`）、事件指纹生成、持久化 Ack 读写、筛选、优先级/时间排序与队列上下条导航（`resolveInboxNavigation`）。
- `event-inbox-actions.ts`：单条事件就地控制（`cancel`、`release`、`archive`），内置未受信任工作区、同 ID 跨工作区歧义、实时语音排除与 standalone 刷新分流守卫。
- `event-inbox-messages.ts` 与 `event-inbox-messages.transcript-stub.ts`：五语言独立文案目录与空导出桩。
- `EventInboxSidePane.tsx` 与 `EventInboxSidePane.module.css`：右侧可交互 `ChatPane` 容器、SSE 挂起上报器、终态归档上报器、Daemon 告警诊断视图及不可嵌入会话兜底视图。
- `EventInboxPanel.tsx` 与 `EventInboxPanel.module.css`：左右主从工作台外壳、`ResizeObserver` 宽窄屏自适应、可拖拽键盘分隔条、筛选/标签顶栏、事件决策卡与实时目录/状态报告/Daemon 告警接入。

### 2. 事件分级与生命周期

| 级别 | 事件类型                | 触发条件                                                              | 自动消解条件                        | 可手工确认（Ack）           |
| ---- | ----------------------- | --------------------------------------------------------------------- | ----------------------------------- | --------------------------- |
| P0   | `permission_requested`  | `status === 'needsApproval'`                                          | 审批完成或会话移除                  | 否（须实际审批/停止）       |
| P0   | `question_asked`        | `status === 'askUserQuestion'`                                        | 问题已答复或会话移除                | 否（须实际答复/停止）       |
| P0   | `turn_errored`          | 主会话 `status === 'error'`                                           | 会话恢复运行、清除错误或归档/删除   | 是                          |
| P0   | `sub_session_failed`    | 子会话 `status === 'error'`                                           | 子会话恢复运行、清除错误或归档/删除 | 是                          |
| P0   | `daemon_issue`          | Daemon 状态存在活跃 warning/error                                     | 告警从 Daemon 状态消失              | 是                          |
| P1   | `pr_attention`          | Open PR 需人工介入（冲突、CI 失败、需修改、未解线程、分支落后、阻塞） | PR 恢复健康/合并或会话归档          | 是（PR 信号变更即自动唤醒） |
| P1   | `turn_completed`        | 实时捕获主会话 `running -> idle`（无报错）                            | 会话恢复运行或归档/删除             | 是                          |
| P1   | `sub_session_completed` | 实时捕获子会话 `running -> idle`（无报错）                            | 子会话恢复运行或归档/删除           | 是                          |
| P1   | `pr_merged_cleanup`     | 绑定 PR 已全合并且无开放 PR                                           | 会话归档/删除或新绑开放 PR          | 是                          |
| P2   | `pr_ready_to_merge`     | Open PR `mergeReady`                                                  | PR 合并/关闭或出现阻塞信号          | 是                          |
| P2   | `background_running`    | 运行中后台任务或活跃回合（归入「全部动态」）                          | 后台/前台活任务结束                 | 是                          |
| P2   | `session_idle_resident` | 非当前、空闲、无后台任务但仍常驻内存（归入「全部动态」）              | 释放内存、恢复运行或归档            | 是                          |

### 3. 实时状态复用与宿主接线

- `use-app-workspace-live-state.ts` 将 `activePanel === 'event-inbox'` 与 `activePanel === 'sessions'` 同等纳入 `overviewOpen`，直接复用应用级批量 `POST /sessions/live-state` 轮询，零重复请求。
- `App.module.css` 通过 `.panelBody:has([data-web-shell-event-inbox="true"])` 将当前面板体切换为零内边距、全高 flex 容器，保证左右独立滚动且对其他面板零影响。
- `App.tsx` 传入紧凑的 `sideSessionHost`（对齐 `SplitView` 宿主能力），并严控净增行数在 `+30` 硬上限内。

## 验证计划

1. **单元与模型测试（`event-inbox-model.test.ts`、`event-inbox-actions.test.ts`、`event-inbox-i18n.test.ts`）**：
   - 覆盖 P0/P1/P2 基线合成、实时状态跃迁（`running -> idle`、子会话完成/失败、PR 信号变迁）、归并计数、自动消解进有界历史环、指纹化 Ack 唤醒、排序、筛选、上下条导航、动作安全守卫与五语言 + stub 门禁。
2. **组件测试（`EventInboxPanel.test.tsx`）**：
   - 点击事件右侧直接挂载可交互会话且不卸载收件箱；切换事件卸载旧 provider；同会话同上下文挂起外层 SSE；`标记已处理并下一条` 确认并前进；`Alt+↑/↓`/`Alt+E`/`Escape` 快捷键；审批/报错消除后左侧自动消解且不强行抢走当前右侧会话焦点；窄屏 `< 960px` 覆盖层保留筛选状态；Daemon 告警与语音会话兜底；行内归档控制（停止/释放/归档守卫与路由由 `event-inbox-actions.test.ts` 覆盖）；持久化 Ack 重新挂载保持静默、PR 信号变化立即唤醒；损坏的持久化 Ack JSON 被忽略。
3. **静态与构建门禁**：
   - `npm run build`、`npm run typecheck`、`scripts/ts-file-size-ratchet.mjs`、Prettier、oxlint、ESLint 及既有 `navigation.test.tsx`、`WebShellSidebar`、`build-artifact.test.ts` 套件。
4. **真实浏览器 E2E（`web-shell.event-inbox.spec.ts`）**：
   - 基于构建后的真实 Web Shell 在 Chromium Playwright 中验证桌面侧栏导航与 `/event-inbox` 路由、宽屏并排布局几何、真实 `live-state` 跃迁自动浮出 `turn_completed` 事件、`标记已处理并下一条`、已处理标签、搜索框/输入框草稿/分隔条的 Escape 行为，以及窄屏移动端面板内覆盖层。改前/改后截图作为外部证据附在 PR 描述中；spec 本身不断言截图或已发送消息。

## 验收标准

- 用户可在桌面侧栏、导航轨与移动端入口打开 `/event-inbox` 事件收件箱工作台。
- P0/P1/P2 待办事件首屏立即可见，运行期状态跃迁（回合完成、子会话完成/失败、审批、报错、PR 变红/合并）无需刷新即自动浮出，解除后自动消解。
- 点击任意事件在右侧（窄屏为面板内覆盖层）直接处理完整会话，左侧队列、筛选、滚动位置与跃迁记录全程保留。
- `标记已处理并下一条`、`上一条 / 下一条` 与行内停止/释放/归档在单页内闭环完成。
- 五语言文案、transcript stub、文件体积棘轮、单测与真实 Chromium E2E 全部通过。
