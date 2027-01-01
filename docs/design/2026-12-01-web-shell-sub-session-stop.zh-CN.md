# 从 Web Shell 任务面板停止子会话

[English](2026-12-01-web-shell-sub-session-stop.md) | [简体中文](2026-12-01-web-shell-sub-session-stop.zh-CN.md)

状态：2026-12-01 已实现并通过聚焦单元测试和 mock-daemon Chromium 验收；更广范围检查记录在 PR 的验证部分。

## 问题

右侧任务面板可以显示 `create_sub_session` 启动的运行中子会话，却没有可见的停止控件。页面级 Escape 处理器只取消父会话，因此 Escape 无法可靠停止显示在父对话旁的子会话；触屏用户则没有等价按键。

## 当前状态

- `useEnvironmentSubSessions` 暴露当前 `DaemonSessionSubSessionTaskStatus` 快照，包含 `running`、终态和 `waitingForInput`。
- 右侧 `session` 标签页已经保存目标 session id，并通过独立 provider 挂载 `SessionPanel` 及其 transcript。
- `DaemonClient.cancel(sessionId)` 已调用 `POST /session/:id/cancel`。现有路由取消该会话，但不删除会话。
- App 层的 `sessionActions.cancel()` 属于父会话，不能复用于子会话。
- 面板是只读的。既有 `/send --session-id` 和 `create_sub_session` 可以向同一子会话发送后续任务，无需在面板中新增 composer。其状态行通常会显示 Esc 取消提示，因此只读面板需要隐藏该提示，页面级 Escape 仍继续作用于父会话。

## 目标与非目标

目标：

- 当显示的子会话具有运行中任务时，在面板头部显示 Stop 按钮；`waitingForInput` 为 true 时也保留。
- 只取消显示的子会话，父会话和其他子会话继续独立运行。
- 保持标签页和 transcript 挂载。既有任务事件与轮询路径更新运行状态，并保留既有后续任务流程。

非目标：

- 不新增 daemon route、SDK 方法、capability、协议字段或任务类型。
- 不取消父会话，也不遍历取消兄弟任务。
- 不在只读面板中加入内联回复 composer，不改变 transcript 持久化。
- 不乐观写入终态，daemon 快照仍是权威状态。

## 设计

`App.tsx` 通过 `artifactPanelSharedProps` 传递保留的 `subSessions.tasks` 快照以及共享的 `subSessions.props.onCancelSubSession` 处理器和 `subSessions.props.cancellingSubSessionIds` 等待集合，而不是刷新请求在飞时为 `undefined` 的 `currentTasks`（那会卸载 Stop 按钮）。`ArtifactPanel.tsx` 使用 `useSubSessionStop` 只按 `sessionId` 匹配本地 `session` 标签页（`kind === 'session'` 且没有 `remote` 目标），而不是按完成通知的 task id 匹配，因为同一子会话可以具有多个后续任务 id。带 `daemonLink` 的任务会被跳过，因为其 `sessionId` 属于所链接的 daemon，而不属于当前页面 client。

当匹配任务的 `status === 'running'` 且 `onCancelSubSession` 可用时，头部显示使用既有 `tasks.action.stop` 文案的共享 `Button`。等待权限或问题不会隐藏按钮，因为任务仍在运行。

点击 Stop 会调用来自 `useEnvironmentSubSessions` 的共享 `onCancelSubSession(activeTask)`，发送 `client.cancel(sessionId, undefined, { cancelReason: 'user' })`。处理器不调用父会话的 `sessionActions.cancel()`，也不关闭标签页。与底部 composer 任务条和环境面板复用同一套 `cancellingSubSessionIds` 与 `onCancelSubSession`，可使所有入口的 pending 状态保持同步、按 session 去重而不影响兄弟子会话、成功后立即通过 `cancelRefreshNonce` 刷新任务快照、失败时通过统一的 `subSessionFleet.stopFailed` toast 报错并保留 transcript 以允许重试。

`ChatPane` 向 `StreamingStatus` 传入 `cancelHint={!readOnly}`，因此只读子会话面板即使存在活动 prompt 也不显示 `esc to cancel` 提示；父 composer 的提示和两次 Escape 取消行为保持不变。

取消后，`cancelRefreshNonce`、`sub_session_task_changed` 与既有慢轮询共同刷新快照。终态或缺失的运行任务会移除按钮，客户端不虚构本地终态。

## 排队后续任务的契约

`/send --session-id` 与带 `sessionId` 的 `create_sub_session` 在后续任务进入队列后即返回，从那一刻起任务快照就把它报告为 running，即使它仍排在目标会话当前轮之后。Stop 是 session 粒度的：它通过 `POST /session/:id/cancel` 结束所显示子会话的当前轮。如果记录的任务仍在排队，该取消不会撤回它，后续任务会在当前轮结束后执行。

任务快照不携带 prompt id，因此面板目前无法区分「这次启动就是当前轮」与「这次启动仍在排队」。要做到 prompt 粒度的 Stop（先比对当前轮的 prompt id 再提供 Stop，并在排队时通过 prompt 级删除路由撤回），需要在启动响应里加入任务级 prompt id；那是另一项契约改动。在此之前，本文档即约定行为：Stop 停止的是会话此刻正在跑的轮次，不一定是打开面板的那条排队后续任务。

## 约束与风险

- 取消是 session 粒度，虽然显示快照含有 task id，因此必须按 session id 匹配。
- cancel 路由接受请求时，子会话终态快照未必已经到达。短时间仍显示 running 是合法状态，客户端不得改写。
- 请求失败不能证明子会话未被取消，下一份权威快照决定显示状态。
- Stop 是 session 粒度的，取消当前轮不会撤回排队的后续任务。上面的契约已写明这一点，客户端不回退到 prompt 级取消。
- 后续任务支持指既有 `/send --session-id` 和 `create_sub_session` 路径继续可用；本改动不给 `SessionPanel` 增加内联编辑。

## 验证

- 组件回归：只取消目标、兄弟独立、两个结算次序下的按 session pending 隔离、`waitingForInput`、防重复点击、终态与缺失快照、remote 与 linked daemon 排除、携带相同 `sessionId` 的非 session 标签页、失败报告、可重试、transcript 保留，以及只读面板隐藏 Escape 提示。
- App 接线：真实 `subSessions` 快照传到右侧面板，chip 打开 `session:<child-id>`，且不调用父会话取消。
- 既有 `ArtifactPanel` 覆盖保持通过。终版运行 TypeScript、生产构建和 Web Shell 聚焦检查。
- 手工浏览器计划在 `.qwen/e2e-tests/2026-12-01-web-shell-sub-session-stop.md`，使用两个子会话验证只停止选中的目标。

## 验收标准

- 本地运行中的子会话显示头部 Stop；终态、未知、remote 或 linked daemon 子会话不显示。
- 只读子会话面板不显示属于父会话的 Esc 取消提示。
- Stop 仅通过现有 client 请求 `POST /session/<displayed-child>/cancel`。
- 父会话和兄弟子会话不收到 cancel 调用。
- 成功或失败后子会话标签页和 transcript 均保留，既有后续任务路径仍可指向同一会话。
- 后续权威终态快照移除运行控件，不依赖客户端虚构的状态迁移。
