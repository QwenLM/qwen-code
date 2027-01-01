# 移动端会话 PR 决策视图

[English](2026-12-10-mobile-session-pr-decision-view.md) | [简体中文](2026-12-10-mobile-session-pr-decision-view.zh-CN.md)

**状态：** 已实现（#19820）
**日期：** 2026-12-10

## 问题与现状

用户在手机上打开 Daemon Web UI 查看会话产出的 PR。daemon 所在机器访问 GitHub 较快，而手机打开 GitHub 较慢。因此，Web Shell 需要成为可以自足判断的只读视图，而不只是一个 GitHub 链接。

现有 PR 关注快照已经暴露生命周期、冲突、检查聚合、失败检查名称、评审结论、未解决评审线程、评论、head SHA、合并门禁状态和观察时间。共享的 `SessionDetailsContent` 同时服务桌面浮层与移动端 `SessionActionSheet`，但仍有三个缺口：

1. `checks: pending` 只是聚合标记。用户看不到哪些检查尚未完成；只要存在失败检查，详情列表还会完全隐藏待完成信息。
2. 只有尚未确认的远端更新才展示短 head SHA，因此普通快照无法直接说明这些状态对应哪个提交。
3. 完整详情通常随五分钟轮询刷新。用户无法通过 daemon 主动刷新一个已经绑定的 PR；在 Web Shell 中刷新会话目录只会重读旧 sidecar。

现有聚合规则仍然有用：任一失败检查使聚合状态为 `failing`，否则任一未完成检查使其为 `pending`。这条规则必须继续作为 `ready_to_merge` 的门禁，但它本身并不是完整的展示模型。

## 目标

1. 让手机用户能够回答：当前主要阻断是什么、下一步能做什么、哪些检查失败或尚未完成、这些状态对应哪个提交、数据有多旧。
2. 在详细视图中同时展示失败与未完成检查，同时保留现有聚合和可合并判断语义。
3. 利用现有 GitHub view 增加待完成检查名称与精确去重总数，不增加 GitHub API 请求。
4. 支持通过 daemon 显式刷新一个已绑定 GitHub PR，并通过现有会话目录发布成功落盘的快照。
5. 复用桌面/移动共享详情组件，以及既有 watch 所有权、host 白名单、workspace runtime、sidecar 和缓存失效协议。

## 非目标

- 不做 rerun、retry、approve、merge、autofix、prompt admission 或其他 GitHub 修改操作。
- 不做内嵌 CI 日志、通用 GitHub 浏览器、任意仓库或 URL 抓取代理，本切片也不做可见期间自动轮询。
- 不改变默认五分钟轮询、GitLab/Aone 观察、未读评论确认或 PR watch 提示词投递语义。
- 不建立第二套可合并或 PR 状态判定引擎。
- 配置中的 session-PR 刷新总开关关闭本功能时，不启用自动或手动刷新。

## 方案

### 1. 移动端决策详情

保留紧凑徽章的现有辨识度，包括失败优先于 pending 的紧凑展示。完整决策信息放在桌面与移动共享的 `SessionDetailsContent` 中。

- 仅在 `variant="sheet"` 中，在每个 PR 标题与完整关注详情列表之间放置一条主要结论。一个小型 selector 按以下展示优先级从已生成的详情项中选择：冲突、CI 失败、需要修改、未解决线程、落后目标分支、合并规则阻断、检查待完成、待评审、可合并、已批准。它不重新计算任何状态或合并门禁。桌面浮层不额外插入主卡片，两种变体都保留全部次级详情。
- 只有待完成检查的典型视图显示「检查待完成（3）」，并列出最多五项名称。
- 混合视图以「CI 失败（2）」为主要结论，同时显示「检查待完成（3）」及名称。用户可以一边修失败项，一边等其余检查完成。
- 只要存在 `activity.headSha`，详情元信息就始终展示短 PR head SHA。复用现有远端提交标签；独立的「远端有新提交」信号仍按确认基线工作，不因每个普通快照而出现。
- 将 `observedAt` 与 head 元信息放在相邻位置。它表示快照新鲜度，不表示渲染时 CI 仍在实时运行。评论新鲜度仍单独处理。
- 打开 GitHub 仅作为可选的完整详情后备，不是完成基本判断的前提。

### 2. 待完成检查观察

扩展现有只读 activity 契约：

- `pendingChecks?: string[]`：有界展示名称，复用失败检查的清洗与 watch/sidecar 最多五条上限；
- `pendingChecksTotal?: number`：存在时表示最新有效 rollup entry 中尚未完成的精确去重数量，包括无名称项以及超出名称上限的项；与展示名称数量相等时省略。读取方取展示名称数量与该字段的较大值，不能把缺失的 total 视为零。

在 `parseGhPrView()` 中，使用生成 `checks`、`failingChecks`、`failingChecksTotal` 的同一份 `latestRollupEntries()` 结果生成这些字段。不得重新扫描原始 rollup，否则会重复计算 rerun，并可能把旧 attempt 当成当前状态。保留现有标签顺序、标签去重、无名项计入 total 以及原始 view 最多 20 个名称的规则。

pending 字段独立于聚合 `checks` 持久化。因此，新观察可以在 `checks` 保持 `failing` 的同时，同时包含失败与待完成详情。后续完整观察没有待完成项时清除这两个字段。通过、失败、终态 PR、旧快照及部分/失败观察的其他行为沿用失败检查规则。

将字段传播到 watch state 校验与投影、sidecar activity 校验与相等性比较、目录投影、ACP 类型、SDK 类型与运行时守卫，以及 Web Shell `PrAttentionState`。只有 pending 字段变化也必须视为 activity 变化并推进目录；旧 watch 投影不得覆盖更新的 sidecar。

前端区分两个概念：

- `hasPendingCi` 仍是聚合门禁（`activity.checks === 'pending'`），用于可合并判断和紧凑展示；
- 待完成详情是否可见使用 `hasPendingCi || pendingChecksCount > 0`，因此失败与待完成混合的快照会同时展示两行。没有计数的旧快照仍显示现有通用 pending 行。

### 3. 单个已绑定 PR 刷新

新增 workspace 限定的 mutation：

`POST /workspaces/:workspace/session/:id/prs/:number/refresh`

该路由属于 selected-runtime scope，并使用 strict mutation 鉴权。它不接受 URL 或环境覆盖，只从选定的可信 runtime 及其当前持久化/live 绑定解析会话与 PR；不存在或不属于该绑定的 number 不会成为网络目标。未知、不受信任、draining、removed、generation 已替换或归属不明的 runtime 必须 fail closed，绝不回退到 primary runtime。

路由通过 app-locals 晚绑定委托给现有 session-PR 刷新协调器，保持 pre-listen 打包边界。观察与发布由协调器完成，而不是由 HTTP handler 直接完成：

1. 从选定 runtime 解析当前 watch 依赖与允许的 hosts。host 被拒绝时不启动 `gh`。
2. 进入与周期观察相同的 watch owner 生命周期。owner 被占用、协调器不可用或刷新总开关关闭时返回可重试的 unavailable；不得直接回退调用 `gh`。
3. 合并同一选定 runtime、会话和已绑定 PR 的并发手动刷新，并与正在执行的周期 tick 串行；其他绑定以及逐会话提交边界保持独立，不增加多 PR 扇出。
4. 复用 `observeWorkspacePrBindings()`、逐 PR mutex、规范化 host/number 校验和慢观察防回滚守卫。只对这一个 PR 请求新的完整详情；不触发全局轮询、其他绑定或提示词变迁投递。
5. 复用 `watchProjectionForBinding()`，在现有 archive shared lane 中通过 `updateSessionPrStates()` 只提交所选会话的 state/activity。提交前重新核对 runtime generation 与规范化绑定。
6. 仅在 sidecar 成功提交后失效 active/archived 会话列表缓存并调用 `markSessionCatalogChanged()`。重新读取 sidecar 并返回已提交的 `DaemonSessionPrInfo`；不得把内存中的或旧 view 标为已刷新。
   完整终态观察通过显式 `null` 投影清除遗留的 open PR activity；只更新生命周期且省略 activity 的调用仍会保留它。

7. view 失败或无法生成新观察时，沿用可重试错误映射与当前 `observedAt`，不推进新鲜度。显式手动刷新不受周期失败退避抑制，以便上游恢复后立即可用，并在成功后清除该 PR 的退避计数。仅在评论/线程查询缺失或失败时保留旧评论字段；权威的空评论/线程观察即使发生在同一毫秒内也必须清除旧值。绝不把旧 CI 或待完成字段拼入新的 view。
8. 回读并验证已提交的绑定。已经关闭且没有 activity 的快照属于幂等 no-op，不是提交失败，也不使目录失效。计时器销毁后拒绝新的手动刷新并报告 unavailable，但不改变原有 tick/drain 和优雅 `stopWatch()` 生命周期。

刷新协调器必须参与 `stopWatch()`、runtime-generation 销毁和现有 owner-record 生命周期。在本切片中，`QWEN_SESSION_PR_REFRESH_MINUTES=0` 同时关闭周期与手动刷新；不得因此暗中启动计时器。

### 4. Web Shell 刷新交互

在现有 workspace 限定的会话元数据方法附近增加 `WorkspaceDaemonClient.refreshSessionPr(sessionId, number)`。它调用新路由，并用 SDK 运行时守卫校验返回的 PR。

`SessionDetailsContent` 增加逐 PR 刷新回调和刷新状态，`SessionDetailsTooltip` 与 `SessionActionSheet` 共用同一实现。共享的刷新动作工厂将该回调接入全部三处 Web Shell 详情入口——侧栏（桌面悬停浮层与移动端操作表）、会话页头部详情浮层以及会话总览详情浮层，各自使用所属宿主选定的 workspace client 与目录控制器：

- 仅对属于可信 workspace 且 daemon 声明专用能力 `session_pr_refresh`（独立于 `workspace_qualified_rest_core`，仅在 daemon 实际装配刷新协调器时动态广播）的会话调用 `workspaceByCwd(session.workspaceCwd).refreshSessionPr(...)`；standalone 行、不受信任/未注册 workspace、只读面板、关闭 PR 刷新的 daemon，以及仅广播 `workspace_qualified_rest_core` 但缺少 `session_pr_refresh` 的旧 daemon 均不提供该操作；
- 请求进行期间禁用该 PR 的刷新控件，并提供可读 busy 标签；
- 刷新成功后将 daemon 返回的已提交 PR 立即应用到已打开的详情视图，并同步重协调所属 workspace 会话目录（待目录追平或前进后自动交回目录驱动），避免目录重载慢或独立失败时视图仍停在旧快照；
- 失败时保持 Sheet/浮层打开，保留旧快照与原时间戳，并通过现有通知方式展示简短错误。

浏览器不接触 GitHub 凭据，也不直接调用 GitHub。按钮不引入自动重试或后台轮询。

## 主要集成点

| 层               | 现有扩展点                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub 解析      | `packages/core/src/utils/github-prs.ts`：`latestRollupEntries()`、`parseGhPrView()`、`rollupEntryLabel()`                                                                                                             |
| Sidecar 契约     | `packages/core/src/services/session-pr-service.ts`：activity 校验、`sameActivity()`、`toSessionPrInfo()`                                                                                                              |
| Watch 观察与存储 | `packages/cli/src/serve/server/pr-watch-observation.ts`、`pr-watch-store.ts`                                                                                                                                          |
| 刷新协调器       | `packages/cli/src/serve/server/session-pr-refresh.ts`、`pr-watch-deps.ts`，以及 `run-qwen-serve.ts` 的 app-locals 晚绑定                                                                                              |
| HTTP 路由        | `packages/cli/src/serve/routes/session-pr-refresh-route.ts`（由 `session.ts` 注册），复用 `resolveWorkspaceRuntimeFromParam()`、可信 runtime helper 和 strict mutation 鉴权                                           |
| SDK              | `packages/sdk-typescript/src/daemon/types.ts`、`session-pr.ts`、`DaemonClient.ts`                                                                                                                                     |
| ACP/live 目录    | `packages/acp-bridge/src/bridgeTypes.ts`、`session-control-plane.ts`；activity 仍由服务端派生，不加入 volatile live-state                                                                                             |
| Web Shell        | `prAttention.ts`、`SessionPrBadge.tsx`、`pr-attention-messages.ts`、`session-pr-refresh.ts`、`SessionDetailsTooltip.tsx`、`SessionActionSheet.tsx`、`WebShellSidebar.tsx`、`ChatPane.tsx`、`SessionOverviewPanel.tsx` |
| 测试             | core/CLI/SDK/Web Shell 的 colocated 单测、`web-shell.pr-attention-signals.spec.ts`，以及聚焦的路由/协调器测试                                                                                                         |

## 约束与失败语义

- 检查名称和返回 URL 都是不可信输入；保留现有清洗与规范化绑定校验。
- 保留 regular-file/ownership 检查和 watch/sidecar 原子写入。
- 旧请求或失败请求不得让旧观察显得新鲜、回滚 head、清除 pending 字段或撤销其他 watcher 的 owner record。
- 只有 pending 变化必须能使目录失效；任何字段都不得被响应构造器、相等性比较或运行时守卫静默丢弃。
- 服务跨 workspace 与 host 边界始终 fail-closed，不提供 legacy-primary 回退。
- pending 图标保持静态。进行中的刷新控件可以表示请求进度，但不表示 GitHub 检查正在实时推进。
- 保留 Web Shell scoped portal root、移动 Sheet 滚动、触摸命中区域、键盘操作和 aria 标签。

## 验证计划

1. core/watch/sidecar/SDK 测试覆盖 rerun 去重、失败与待完成组合、无名项、名称上限、清除、旧快照、非法字段，以及只有 pending 变化时的相等性。
2. 路由/协调器测试覆盖选定可信 runtime 成功、显式 primary 选择、未知/不受信任/draining/已替换 runtime、未绑定或跨仓 number、host 拒绝、owner 占用、单飞请求、慢 view 回滚、先提交后失效、响应时间戳新鲜度，以及刷新总开关。
3. Web Shell 测试覆盖主详情顺序、失败与待完成同显、始终展示的 head 元信息、长名称与省略计数、刷新 busy/error 状态、移动 Sheet 滚动与键盘/触摸操作，以及 closed/merged 抑制。
4. 在桌面与移动视口运行 PR 关注信号 Playwright 场景。用生产构建采集 Chromium 与 WebKit 移动端证据，包括失败与待完成混合快照，以及一次成功手动刷新。
5. 实现前在隔离 rig 中对全局安装的 `qwen` CLI 做 dry-run，记录详情缺口与不存在的刷新路由；实现后对有界假 `gh` 夹具运行本地 `dist/cli.js`。无需真实 PR，也不修改 GitHub。
6. 运行聚焦包测试、`npm run build`、`npm run typecheck`、`npm run bundle`、格式/lint 检查与完整 diff 自审。

## 验收标准

- 混合观察能够如实显示两项失败与另外三项未完成检查，不重复计算 rerun，也不改变聚合失败结果。
- 在手机视口中，主要结论、两类检查、待完成名称/数量、短 head SHA 和快照时间均无需 GitHub 即可使用，且页面没有横向溢出。
- 成功手动刷新能把夹具从 pending 变为 failing、推进 `observedAt`、只更新所选绑定，并通过普通目录路径显示出来。
- 失败、过期、拒绝、未绑定、不可用或已禁用的刷新不声称成功、不覆盖新信息，也不产生提示词/autofix/GitHub 修改副作用。
- 现有可合并判断、评论确认、终态 PR 抑制、watch 变迁投递、GitLab/Aone 行为和默认刷新周期保持不变。

## 待决问题

本切片没有未决的产品决策。可见期间自动轮询、更细的 running/queued/expected 分类、CI 日志查看和远端 GitHub 操作均明确延后，直到出现独立需求。
