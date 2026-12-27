# Inbox Agent 第二阶段：TypeScript SDK 与 Web Shell 学习/管理工作台（S12-UI/SDK）

[English](inbox-agent-phase2-ui-sdk.md) | [简体中文](inbox-agent-phase2-ui-sdk.zh-CN.md)

2026-12-23 · 对齐 Inbox Agent 第二阶段 HTTP 与配置契约。本文档说明第二阶段 TypeScript SDK 客户端（`packages/sdk-typescript`）与 Web Shell 原位学习及管理工作台（`packages/web-shell`）的实现设计。

## 问题与范围

Inbox Agent 第二阶段契约在 `/daemon/inbox/agent/learning/*` 与 `/daemon/inbox/agent/manage*` 下定义了 13 个守护进程 HTTP 接口，并在 `serve.inboxAgent` 中新增可选 `learning` 配置块。本切片在严守写边界（不修改 `packages/cli`、`packages/serve`、`packages/settings`、`packages/acp-bridge`）且不新增 Web Shell 一级导航入口的前提下，交付强类型、严格响应校验的 SDK 客户端以及原位扩展的 Web Shell 学习与管理工作台。

## TypeScript SDK 设计

### 模块拆分与 `DaemonClient.ts` 行数门禁

`packages/sdk-typescript/src/daemon/DaemonClient.ts` 已超过 `scripts/ts-file-size-ratchet.mjs` 的 5,000 行硬上限（净增预算为 +30 行）。因此 13 个第二阶段方法全部下沉至两个独立聚焦的兄弟模块：

- `packages/sdk-typescript/src/daemon/inbox-learning.ts`：定义全部第二阶段实体、查询、请求、响应与 `DaemonInboxLearningClient` 的显式公开类型，以及严格运行时响应校验器（`learningValidators()`）与路径 ID 校验助手（`learningItemPath()`）。
- `packages/sdk-typescript/src/daemon/inbox-learning-requests.ts`：实现全部 13 个接口的请求构造与发送（内部工厂 `makeInboxLearning(send)` 与对外导出工厂 `createInboxLearningClient(client)`）。
- `packages/sdk-typescript/src/daemon/inbox-scheduler.ts`：在 `settings` 校验中增量支持可选 `learning` 配置块（`enabled`、`maxEpisodes` `1..10000`、`retentionDays` `1..365`、`minPatternSupport` `>= 3`、`minAgreementRate` `0.5..1.0`），并共享内部 `isPolicy` / `isView` 校验器，保持对省略 `learning` 的第一阶段守护进程 100% 兼容。
- `packages/sdk-typescript/src/daemon/DaemonClient.ts`：仅新增 2 行（导入 `makeInboxLearning` 与 1 行只读属性 `readonly inboxLearning = makeInboxLearning(this.jsonRequest.bind(this));`），远低于 +30 行门禁上限。
- `packages/sdk-typescript/src/daemon/index.ts`：仅导出 `createInboxLearningClient` 与显式公开的 `type` 声明，确保内部校验助手与组合子类型（`learningValidators`、`learningItemPath`、`makeInboxLearning`、`InboxSchedulerJsonRequest` 等）绝不泄漏到 `dist/index.d.ts` 或 `dist/daemon/index.d.ts`。

### 全部 13 个 SDK 方法

第二阶段最初包含以下 13 个方法。后续 Inbox 知识偏好方法位于 `inbox-knowledge-client.ts`，见 [Inbox 知识客户端](inbox-knowledge-client.zh-CN.md)。每个方法末尾均接受可选 `AbortSignal`，沿用守护进程 REST 鉴权头，错误标签剥离查询参数，非法路径 ID（`''`、`'.'`、`'..'` 或含控制字符）在发起 `fetch` 前异步拒绝，并对响应执行严格校验（拒绝未知字段、越界指标、非法枚举以及提案 ID 不匹配）：

| HTTP 路由                                                  | SDK 方法（`client.inboxLearning.*` / `createInboxLearningClient(client).*`） | 说明                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `GET /daemon/inbox/agent/learning/episodes`                | `listInboxEpisodes(query?, signal?)`                                         | 支持可选 `workspaceId`、`eventKind`、`cursor`、`limit`     |
| `POST /daemon/inbox/agent/learning/backfill`               | `backfillInboxEpisodes(request, signal?)`                                    | `{workspaceIds, sinceDays, maxSessions}`                   |
| `DELETE /daemon/inbox/agent/learning/episodes`             | `clearInboxEpisodes(request?, signal?)`                                      | 可选 `workspaceId` 通过 `?workspaceId=...` 传递            |
| `GET /daemon/inbox/agent/learning/experience`              | `listInboxExperience(query?, signal?)`                                       | 支持可选 `workspaceId`、`status`                           |
| `POST /daemon/inbox/agent/learning/experience`             | `upsertInboxExperience(entry, signal?)`                                      | 新建或更新经验条目                                         |
| `DELETE /daemon/inbox/agent/learning/experience/:id`       | `deleteInboxExperience(id, signal?)`                                         | URL 编码 `:id`，严格校验 `{deleted: true}`                 |
| `GET /daemon/inbox/agent/learning/proposals`               | `listInboxProposals(query?, signal?)`                                        | 支持可选 `workspaceId`、`status`                           |
| `POST /daemon/inbox/agent/learning/proposals/mine`         | `mineInboxProposals(request?, signal?)`                                      | 支持可选 `{workspaceIds?}`                                 |
| `POST /daemon/inbox/agent/learning/proposals/:id/decide`   | `decideInboxProposal(id, request, signal?)`                                  | 校验 `proposal.id === id` 与可选 `settingsView`            |
| `POST /daemon/inbox/agent/learning/proposals/:id/rollback` | `rollbackInboxProposal(id, request, signal?)`                                | 校验 `proposal.id === id` 与必填 `settingsView`            |
| `POST /daemon/inbox/agent/learning/replay`                 | `replayInboxPolicy(request, signal?)`                                        | 校验完整 `DaemonInboxReplayReport`（样本 `<= 50`）         |
| `POST /daemon/inbox/agent/manage`                          | `askInboxAgentManager(request, signal?)`                                     | 区分带引用 `answer` 与需二次确认的 `proposal`              |
| `POST /daemon/inbox/agent/manage/apply`                    | `applyInboxAgentProposal(request, signal?)`                                  | `{proposalId, settingsRevision}` -> `{applied: true, ...}` |

## Web Shell 工作台设计

全部 UI 扩展收拢在 `packages/web-shell/client/components/event-inbox/` 内，不新增一级导航入口，并补齐 6 种语言词条（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）：

1. **旧版守护进程 `404` 优雅降级（`InboxScheduler.tsx`）**：在 `getInboxAgentSettings` 成功后探测 `client.inboxLearning.listInboxProposals({ status: 'pending' }, signal)`。若第一阶段守护进程返回 `404` 或客户端未挂载 `inboxLearning`，则静默隐藏 `Learning` 标签页与底部 `InboxManageBar`，保证第一阶段调度器与手动 Copilot 100% 兼容。
2. **`Learning` 标签页（`InboxLearningPanel.tsx`、`inbox-learning-messages.ts`）**：
   - **策略提案列表**：按工作区和状态筛选；展示支持样本数、一致率、反例数、`falsePositiveCount > 0` 醒目警示徽章、可折叠证据案例列表、内嵌 S11 回放摘要与按需 `Run S11 replay` 逐样本对比，以及 `Accept` / `Edit & accept` / `Dismiss` / `Snooze` / `Rollback`。回放结果与候选策略、配置修订号及提案回放摘要版本（语料摘要、计算时间、样本数、误触发数）绑定：新语料刷新提案后旧详细报告失效，恢复最新摘要；取消编辑或冲突刷新后也不会覆盖原提案摘要。`experience_candidate` 提案在采纳前展示待写入经验的标题、指导内容、适用范围与事件类型。遇 `409` 修订号冲突时刷新最新配置与提案列表，绝不静默重放过期变更。
   - **经验知识列表**：按状态筛选、限定已授权工作区新建/编辑条目、展示来源 `evidenceEpisodeIds`、支持 `Active` / `Stale` / `Disable` 状态切换与两步确认删除。条目处于编辑状态时禁用其卡片上的状态切换与删除动作；删除条目后会关闭绑定到该条目的表单；列表刷新独立加载经验数据（不受提案/样本请求失败影响），并把不可编辑的状态与证据字段同步到打开的表单；经验列表重新加载成功前、当前列表中找不到被编辑条目时，或服务端已修改任一可编辑字段（与表单基线比较，并提示重新编辑）时禁用保存，列表过期时也禁用卡片上的编辑/状态/删除动作，避免旧表单或旧卡片操作重新启用或覆盖已禁用/更新的条目。
   - **显式历史回溯与样本清空**：提供已授权工作区多选、`sinceDays`（`1..90`）与 `maxSessions`（`1..200`）边界校验、显式 `Backfill history` 触发及扫描/新增/跳过统计、分页样本浏览与两步确认清空样本。清空确认绑定首次点击时的工作区范围并在按钮旁展示，筛选或授权范围变化时撤销确认。
3. **底部自然语言管理栏（`InboxManageBar.tsx`）**：在检测到第二阶段端点时固定在底部，可随可用高度收缩并保留操作行。确认卡片保留最小可读高度并在详情区内部滚动；当视口过矮无法同时容纳卡片与输入表单时，管理栏整体可纵向滚动，使详情、警示与操作按钮保持可达且不互相遮挡。提交到 `POST /daemon/inbox/agent/manage`，分别渲染带真实 `caseIds` / `episodeIds` / `policyIds` 引用的纯文本只读答复，或展示 `operation`、`summary`、`diffPreview`、内嵌 S11 回放影响（含误触发警示）与过期时间的两步确认卡片，经操作者显式点击确认后携带提案绑定的 `settingsRevision` 调用 `POST /daemon/inbox/agent/manage/apply`（遇 `409` 刷新不重放）；顶栏模式采用已提交配置。
4. **`InboxSchedulerSettings.tsx` 可选学习配置块**：仅当第二阶段守护进程返回 `view.settings.learning` 时展示可折叠学习参数编辑与范围校验；第一阶段守护进程省略该字段时行为完全不变。
5. **响应式零溢出**：统一使用 `min-w-0`、`max-w-full`、`flex-wrap` 与局部 `overflow-x-auto` 容器，确保桌面端（`1360x900`）与移动端（`390x844`）均为 `0px` 横向溢出。

## V2-P2 守护进程接线说明

在 V2-P2 联调 S8–S12 守护进程路由时需对齐以下约定：

- `DELETE /daemon/inbox/agent/learning/episodes` 通过查询参数 `?workspaceId=...` 传递可选工作区范围。
- `proposal.replaySummary` 兼容紧凑摘要与完整 `InboxReplayReport`（均需提供全部 S11 统计指标与 `corpusDigest`）；`POST /learning/replay` 必须返回含 `id`、`workspaceIds` 与 `samples`（`<= 50`）的完整报告。
- `proposal.previousPolicy` 可省略、为 `null`（新建策略）或合法的 `InboxAgentPolicy`。
- Web Shell 以 `GET /daemon/inbox/agent/learning/proposals?status=pending` 作为第二阶段能力探测点；未启用第二阶段时返回 `404` 即可保持第一阶段界面完整无报错。
- 过期 `settingsRevision` 或已消费管理提案返回 `409`；Web Shell 会自动刷新配置与提案视图并终止当前变更，不会自动重放。

## 验证说明

通过全仓构建与类型检查（`npm run build && npm run typecheck`）、SDK CI 套件（`npm --workspace=@qwen-code/sdk run test:ci`，含 `typecheck:public-surface` 与 `DaemonClient.inbox-learning.test.ts`）、Web Shell `event-inbox/` 全量单测（含 6 语言 `event-inbox-i18n.test.ts` 与 `InboxLearningPanel.test.tsx`）、桌面（`1360x900`）与手机（`390x844`）Chromium E2E（`web-shell.event-inbox.spec.ts` 与 `web-shell.event-inbox-phase2.spec.ts`）、`prettier`/`oxlint`/`eslint` 以及相对 `main` 的 `ts-file-size-ratchet` 检查验证。
