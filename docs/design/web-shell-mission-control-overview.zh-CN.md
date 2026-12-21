# Web Shell 高强度任务调度台（SessionOverviewPanel 升级）

[English](web-shell-mission-control-overview.md) | [简体中文](web-shell-mission-control-overview.zh-CN.md)

## 状态

已随 #20447 合入（squash `667bec1af7d1`，2026-12-14）。同一设计下随后落地两处评审修正：

- **活跃回合判定改为跨来源加性。** 持久化目录投影会硬写 `hasActivePrompt: false`，因此空值回退永远无法让更新的 status report 升级陈旧摘要；运行中的回合会被渲染成空闲且「停止」被禁用。现在两个来源取逻辑或，与 `needsApproval` 既有的合并方式一致。
- **勾选是会话集合，而非可见行集合。** 按渲染行裁剪勾选会让纯视图切换破坏状态：折叠父组会丢掉其子会话的勾选。现在按筛选后的会话集合裁剪，已折叠但仍勾选的子会话继续计数并可被批量操作，与分页的既有语义一致。三处界面共用这同一个集合：表头全选（它还必须能**清除**屏幕外的勾选，因此显式取消选择即整体清空）、页脚比例（有勾选时分母是筛选后的会话数，绝不用渲染行数）、以及重置 effect（归组是视图切换，不再清空批量；只有真正的筛选条件才清空）。

## 问题

当单个 Qwen Code Daemon 作为高并发批处理引擎同时托管 20+ 工作区、数十路并行父/子会话以及数十个 Open PR 时，现有的 `SessionOverviewPanel` 仍停留在扁平四态列表（`needsApproval`、`askUserQuestion`、`running`、`idle`）且仅支持归档与删除清理：

- 上一回合出错的会话（`hasTurnError`）被折叠进 `idle`，分诊时难以第一时间发现失败任务。
- 带有后台运行任务（`hasRunningBackgroundTasks`）或排队提示词（`pendingPromptCount`）的会话在总览表中缺少直接的进展提示。
- PR 关键状态（CI 失败、Changes Requested、分支冲突或落后、未解决评审线程、以及已合并待收尾的 PR）既无法一键筛选，在手机或窄屏下也难以不经悬停直接读出。
- 大量并行的子会话平铺在总览表中，淹没主会话并掩盖父级任务下的子任务异常。
- 运维人员无法在总览行内或批量直接停止失控回合、释放空闲常驻会话（以回收内存与 ACP 子进程槽位）。

## 范围与非目标

本改动为纯前端改进，仅位于 `packages/web-shell/client` 内，复用既有 Daemon 客户端 API 与会话摘要投影，不修改 `packages/cli` 或 `packages/sdk-typescript`。

- 非目标：GitHub API 配额遥测、PR 评审/合并快捷动作面板、Worktree 批量清理及 Split View / 侧栏改动（由其他正交切片承接）。

## 设计

### 1. 模块化拆分

所有新增状态推导、筛选、父子归组、批量控制执行、进展徽章子组件和国际化文案均外提到 `packages/web-shell/client/components/overview/`：

- `overview-model.ts`：纯函数状态推导、PR 关键状态汇总、筛选谓词、常驻态判定与父子归组构建。
- `overview-actions.ts`：纯异步批量执行器，负责 `cancel` 与 `release` 的逐项落定、跨工作区/standalone 刷新分流及错误汇总格式化。
- `OverviewProgressBadges.tsx`：桌面端高密度状态/进展胶囊、窄屏移动端直读摘要条与父节点子会话聚合徽章。
- `overview-messages.ts` 与 `overview-messages.transcript-stub.ts`：独立 i18n 消息模块，完整接入五套发布语料（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并在 `vite.lib.config.ts` 的 `--mode transcript` 中注册空桩，避免膨胀只读导出 HTML 转录包体积。

`SessionOverviewPanel.tsx` 保持为薄协调层，并继续重导出 `SessionCard`、`SessionCardStatus` 与 `deriveSessionCards` 以兼容既有调用方。

### 2. 状态模型与排序优先级

`SessionCardStatus` 扩展为五态，并严格按分诊优先级排序：

1. `needsApproval`（优先级 0）
2. `askUserQuestion`（优先级 1）
3. `error`（优先级 2，源自 `session.hasTurnError === true`）
4. `running`（优先级 3，源自活跃回合或 `activeWorkState === 'active'`）
5. `idle`（优先级 4）

后台任务态（`hasRunningBackgroundTasks === true`）作为 `SessionCard` 上的正交布尔标识保留，不覆盖 `idle` 状态，既保持与既有清理守卫兼容，又支持独立筛选与行内高亮展示。没有活任务且处于 `error` 状态的会话与 `idle` 一样允许归档或删除。

### 3. 一键分诊筛选芯片

状态筛选组在既有选项（`all`、`attention`、`running`、`idle`）基础上新增带实时计数的芯片：

- `attention`：匹配 `needsApproval`、`askUserQuestion` 或 `error`。
- `error`：匹配 `card.status === 'error'`。
- `background`：匹配 `card.hasRunningBackgroundTasks === true`。
- `prAttention`：匹配至少包含一个开放 PR 且经 `derivePrAttention` 判定存在 CI 失败、`changes_requested`、合并冲突、分支落后、合并阻塞或未解决评审线程（`> 0`）的会话。
- `prMerged`：匹配至少包含一个 `state === 'merged'` 的 PR 且不存在任何仍处于开放态（`state === 'open'` 或状态未标明）PR 的会话，精准筛出待收尾会话，避免误命中已开启后续 PR 的会话。

### 4. 父/子会话归组切换

- 默认保持扁平模式（`groupByParent = false`），确保既有总览交互与测试行为不变。
- 点击「父子归组」开关（状态持久化到 `localStorage`）后，按 `parentSessionId` 在**同一工作区作用域内**将子会话折叠归组到其祖先会话下（严禁跨工作区或跨 standalone 误拼接同名 ID）。
- 祖先链遍历内置环路检测，防止异常数据死循环。
- 若子会话命中当前搜索或筛选条件，但其父会话不在结果集中（如父会话已归档或未命中 `error` 筛选），该子会话仍以顶层行展示并标记子会话标识，绝不隐藏报错或待审批子会话。
- 归组模式下父行默认折叠，直接展示子会话数量与异常/活跃聚合徽章（待处理、报错、运行中、后台任务、PR 需处理）。
- 归组模式下父行按整组（父+子）最高紧急度参与排序；按时间排序时采用受控排序逻辑，保证已展开的子行始终紧随父行下方。

### 5. 高密度进展列与窄屏/移动端直读

- 保持桌面端既有表格列宽契约（`minWidth: 720px`、左右固定列与普通空闲行静态高度不变）。
- 状态列首行展示主状态图标与文案，当存在排队提示词（`pendingPromptCount > 0`）、后台任务（`hasRunningBackgroundTasks`）或 PR 关键状态（冲突、CI 失败、需修改、未解线程、分支落后、阻塞、可合并、CI 运行中、已合并）时，在次行紧凑呈现直读胶囊。
- 在窄屏/手机视口（`< 768px`）下，固定标题列内自动展示紧凑的移动端直读摘要条，直接给出运行状态、排队数、后台任务态、PR 关键状态文案与相对时间，无需悬停浮层或横向滚动即可完成判断。
- 触屏粗指针设备（`pointer: coarse`）下，新增筛选芯片、归组开关及批量/行内控制按钮满足 `>= 44px` 触控热区要求。

### 6. 行内与批量停止/释放控制

行内与选中批量操作共同支持两项运行时控制：

- **停止回合（`cancel`）**：面向非 `qwen-live` 的活跃会话（`running`、`needsApproval`、`askUserQuestion`）。当前会话优先复用 `actions.cancel()`（缺失时回退 `client.cancel(sessionId, clientId)`），其余活跃会话复用 `client.cancel(sessionId)`（对应 `POST /session/:id/cancel`，由服务端 `resolveOwnerSessionRuntime` 在主工作区、受信任副工作区及 standalone 运行时之间路由）。
- **释放空闲会话（`release`）**：面向非当前会话、非 `qwen-live`、已常驻 Daemon 内存（`isLive`）且处于空闲/报错、无前台及后台活任务的会话。复用 `actions.releaseSession`（缺失时回退 `client.closeSession`，对应 `DELETE /session/:id`）卸载内存与 ACP 槽位，同时保留磁盘持久化历史。
- **跨工作区安全与错误处理**：
  - 未受信任的非主工作区禁用停止与释放控制。
  - 由于 `POST /session/:id/cancel` 与 `DELETE /session/:id` 仅凭 `sessionId` 路由活运行时，若两个不同工作区同时存在同 ID 的活跃会话，UI 会显式禁用对应控制（与 `canOpenSelection` 一致），且服务端返回的 409/403/500 错误均会被捕获并汇总展示，绝不静默吞错。
  - standalone 会话操作后仅刷新 standalone 列表（`reloadStandalone`），绝不对内部 standalone 目录误调 `sessionCatalogController.refreshWorkspace`。
  - 单条与批量操作均通过 `AlertDialog` 二次确认，执行期间进入忙碌态禁用并发点击，使用 `Promise.allSettled` 跑完全部目标并仅清除成功项勾选（保留失败项便于重试），发生部分失败时展示包含成功数、失败数及逐项原因的错误汇总。

## 验收标准

1. `SessionCardStatus` 严格按 `needsApproval` -> `askUserQuestion` -> `error` -> `running` -> `idle` 排序；`hasRunningBackgroundTasks` 独立呈现且不破坏既有清理守卫。
2. `error`、`background`、`prAttention`、`prMerged` 四个一键筛选芯片准确过滤并实时更新计数。
3. 父/子会话归组按工作区作用域隔离折叠，父行显示子会话数与异常/活跃/PR 聚合徽章，父节点缺失时不隐藏命中的子会话，展开时子行紧跟父行。
4. 高密度进展胶囊与窄屏直读摘要条无须悬停即可清晰读出状态、排队数、后台任务态、PR 关键状态与相对时间。
5. 行内与批量停止/释放具备资格与跨工作区安全守卫、二次确认、忙碌态、standalone 正确刷新分流及部分失败错误汇总。
6. 独立 i18n 文件覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五套语料并在 `vite.lib.config.ts` 中注册空 transcript stub。
