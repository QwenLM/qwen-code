# Web Shell 机群级 Watch & Fix 操控面设计（Slice 4）

[English](2026-12-15-watch-and-fix-s4-web-shell-fleet-ux.md) | [简体中文](2026-12-15-watch-and-fix-s4-web-shell-fleet-ux.zh-CN.md)

- **状态：** 已实现（Slice 4 — 纯 Web Shell 前端交付）
- **日期：** 2026-12-15
- **范围：** 仅限 `packages/web-shell`（与 Slice 1/2/3 后端及现有并发开放 PR 完全正交）

## 问题陈述

重度用户将本机 Qwen Code Daemon 当作高并发批处理引擎使用，每天跨工作区并行推进 20–40 路会话与 PR，并经常在手机端通过 Web Shell 做合并与介入决策（不依赖 hover，尽量不跳转 GitHub）。

当前 Watch & Fix 交互在机群规模下存在四类痛点：

1. **抢占式单槽启动：** 点击 **Watch and fix** 会强行切换聊天界面并占用 `App.tsx` 中单个全局 `pendingBoundRunRef`，连续点击多个 PR 会导致前序启动被取消。
2. **缺少机群级批量与全局控制：** 缺少一键 **Watch all open PRs**、缺少持久化的 `Auto`（无人值守）与 `Ask`（逐轮询问）模式及 `auditOnStart` 开关，也缺少全局 **Pause / Resume** 暂停恢复入口。
3. **缺少并发队列可观测性：** 用户无法看到当前有多少监视正在占用并发配额以及排队数量（`Running X/Y · Queued Z`）。
4. **决策信噪比偏低：** Open PR 缺乏面向合并与人工介入的决策分桶（`Ready to Merge`、`Needs Human`、`Active`、`Unwatched`），也缺乏不依赖 hover 的语义徽章与移动端友好触摸控件。

## 目标

1. **非抢占直启：** 通过 Slice 1 契约 `POST /workspaces/:ws/sessions/:sid/autofix-pr/start` 发起单条或批量 Watch，不切换当前聊天视图，并按 PR 维护独立 pending 状态，连续点击互不取消。
2. **对旧版 Daemon 优雅降级：** 当 Slice 1 或 Slice 3 路由返回 `404` / `405` / `501`（或未绑定 REST baseUrl）时平滑降级，不刷控制台错误、不崩页：
   - 单条启动自动回退至既有 `startInSession` / `startInNewSession`。
   - 批量启动自动切换为顺序回退投递，并给出清晰的内联降级回执提示，绝不静默丢弃。
   - 当 `GET /autofix-pr/fleet` 不可用时，优雅隐藏并发队列状态与全局暂停/恢复控件。
3. **高信噪比决策分桶：** 基于现有会话 PR 元数据、实时 Watch 快照与可选 `GET /autofix-pr/fleet` 数据，将 Open PR 分类为：
   - `ready_to_merge`（非 draft + `reviewDecision` 已批准 + checks passing + `unresolvedReviewThreads === 0` + `mergeable === 'mergeable'` + 线协议提供 `mergeStateStatus` 时须为 clean/`has_hooks` + 无 `needsHuman`，且未处于修复/排队中）
   - `needs_human`（存在待人工决策项 `needsHuman`、合并冲突、`abandonedFix` 或机群状态 `blocked`/`failed`）
   - `fixing` / `queued` / `watching` / `unwatched`
4. **移动端优先的机群操控条：** 提供独立的 `AutofixPrFleetBar` 组件，交互控件渲染盒高度 ≥ 44px，展示不依赖 hover 的状态徽章（`Auto`、`Queued`、`Ready to Merge`、`Needs Human`）、决策快捷筛选、**Watch all open PRs**、持久化至 `localStorage` 的 **Auto / Ask** 与 **Audit on start** 偏好，以及 **Pause / Resume all**。
5. **完整国际化与最小改动半径：** 新增独立 i18n 模块（`watch-fleet-messages.ts` + transcript stub）同步接入全部 5 种 Web Shell 语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）；`App.tsx` 净增量严格 ≤ 25 行；严禁触碰受限文件（`packages/cli/**`、`packages/core/**`、`SessionOverviewPanel.tsx`、`triage/**`、`SessionPrHeaderStatus.tsx`、`WebShellSidebar.tsx`）。

## 非目标与范围边界

- 不改动 `packages/cli/**` 或 `packages/core/**`；通过版本容错 REST 契约对接后端。
- 不改动 `SessionOverviewPanel.tsx`、`triage/**`、`SessionPrHeaderStatus.tsx` 或 `WebShellSidebar.tsx`。
- 不在浏览器端新增逐 PR 的 GitHub 轮询；分类复用已有 Watch 列表、会话目录缓存、PR 链接快照以及可选的单一 `GET /autofix-pr/fleet` 接口。

## 设计方案

### 1. 机群状态与决策模型（`watch-fleet-model.ts`）

- **用户偏好持久化（`WatchFleetPreferences`）：** 使用 `localStorage` 键 `qwen-web-shell:autofix-pr-fleet-prefs:v1` 持久化 `{ mode: 'auto' | 'ask', auditOnStart: boolean }`（默认 `mode: 'auto'`、`auditOnStart: false`），对不可用存储或损坏 JSON 容错。
- **机群快照解析器（`parseAutofixPrFleetSnapshot`）：** 同时校验并规范化真实 Slice 3 闸门快照（`v: 1`、`paused`、`maxConcurrentRounds`、`centralDriverEnabled`、`running[]`、`queued[]`，条目带 `prKey`/`sessionId`/`workspaceCwd`/`reason`）与 item-list 载荷（`paused`、`running`、`maxConcurrent`、`queued`、`items[]`、`updatedAt`）：将闸门条目规范化为统一 items（从 `prKey` 派生 `prUrl`/`prNumber`、1 起始排队位置、`running`/`queued` 状态），安全忽略未知或异常字段；仅含 `{ ok: true, paused }` 的变更确认响应不当作快照。
- **决策分桶分类器（`classifyPrDecisionBucket` / `classifyOpenPrFleet`）：**
  - 自动排除已合并/已关闭 PR（无论来自 `prState` 还是 Watch 终端阶段）。
  - 对 `reviewDecision`（`approved`/`APPROVED`）、`checks`（`passing`/`PASSING`/`success`）、`mergeable`（`mergeable`/`MERGEABLE`、`conflicting`/`CONFLICTING`）执行大小写兼容规范化，同时适配 `DaemonSessionPrActivity` 与 Slice 3 机群载荷。
  - 严格分类优先级：
    1. `needs_human`：`needsHumanCount > 0`、`fleetItem.needsHuman`、`fleetItem.state` 为 `blocked`/`failed`、`watchPhase === 'abandonedFix'`、`mergeable === 'conflicting'` 或 `mergeStateStatus === 'dirty'`。
    2. `fixing`：`watchPhase === 'fixing'` 或 `fleetItem.state` 为 `fixing`/`running`。
    3. `queued`：`fleetItem.state === 'queued'` 或本地 `pendingStart === true`。
    4. `ready_to_merge`：非 draft（`isDraft !== true` 且 `mergeStateStatus !== 'draft'`）、审批通过、checks 通过、`unresolvedReviewThreads === 0`（且未截断）、`mergeable === 'mergeable'`、线协议提供 `mergeStateStatus` 时须为 `clean` 或 `has_hooks`（`behind`/`blocked`/`unstable` 排除，与 `utils/prAttention.ts` 对齐）且无 `needsHuman`。
    5. `watching`：`watchPhase === 'watching'` 或 `fleetItem.state` 为 `watching`/`paused`。
    6. `unwatched`：其余未监视的 Open PR。
- **批量目标筛选（`selectBatchWatchTargets`）：** 筛出拥有合法 PR URL、未处于活跃监视/排队/启动中且所在工作区允许启动的全部 Open PR。
- **线协议安全的可合并判定：** 未解决评审线程数为 0 时线协议会省略该字段，因此仅在 `commentsObservedAt` 新鲜（`>= observedAt`）时把缺失视为 0；若线协议提供了 `mergeStateStatus` 且不是 `clean`/`has_hooks`，同样排除 `ready_to_merge`，使机群徽章与会话注意力指示保持一致。显式非 0、过期的评论观测或截断标记都保持保守，绝不判为 `ready_to_merge`。

### 2. 非抢占启动与机群控制客户端（`autofix-pr-start-client.ts`）

- 复用 `createDaemonRestRequest`（自动继承 Bearer 鉴权、transport 与超时；HTTP 404/405/501 不会触发 `DaemonAvailability` 误判离线）。
- **Slice 1 启动契约：**
  - `POST /workspaces/:ws/sessions/:sid/autofix-pr/start`
  - JSON body：`{ prUrl, prNumber, mode, autonomous, auditOnStart }`，与 Slice 1 严格 zod 模式一致：`mode` 表示工作区落点策略（`'auto'` → `--auto-workspace --watch`），持久化的 `Auto` / `Ask` 偏好则只控制 `autonomous`（`auto` → `true`，`ask` → `false`，逐轮询问）；前端不再把偏好当作 `mode: 'ask'` 发送（Slice 1 会以 HTTP 400 拒绝）。
  - `2xx` 返回 `{ ok: true, transport: 'rest', queued }`。
  - `404` / `405` / `501` 返回 `{ ok: false, unsupported: true }` 交由调用方平滑回退；响应体指明 `workspace_not_found` 或 `session_not_found` 的 `404` 则按单目标错误处理（`unsupported: false`），不会把整页路由探测 latch 成不支持。
  - 其他 HTTP 或网络错误返回 `{ ok: false, unsupported: false, error }` 并如实提示。
- **Slice 3 机群控制契约：**
  - `GET /autofix-pr/fleet` 兼容真实闸门快照 `{ v: 1, paused, maxConcurrentRounds, centralDriverEnabled, running[], queued[] }` 与 item-list 载荷，返回统一规范化后的 `{ supported: true, snapshot }`；`404` / `405` / `501` 时返回 `{ supported: false }`；`2xx` 但响应体无法解析时按瞬时错误返回（`supported: true, snapshot: null, error`），让轮询继续重试而非永久关闭界面。
  - `POST /autofix-pr/fleet/pause` 与 `POST /autofix-pr/fleet/resume` 在响应附带完整快照时返回 `{ supported: true, snapshot }`；真实后端的 ack-only `{ ok: true, paused }` 响应返回 `{ supported: true, snapshot: null }`（hook 先乐观切换 paused 再重新拉取 `GET /autofix-pr/fleet`）；`404` / `405` / `501` 时返回 `{ supported: false }`。

### 3. 机群控制器 Hook（`use-autofix-pr-fleet.ts`）

- 维护按 PR 独立的 `pendingPrKeys`（`Set<string>`）、`admittedPrKeys`（批量已接纳但尚未派发）与 `queuedPrKeys`（`Set<string>`），完全脱离 `App.tsx` 的单个 `pendingBoundRunRef`。
- 启用且页面可见时轮询 `GET /autofix-pr/fleet`；首次遇到 404 即缓存 `unsupported` 并停止后续轮询，每次成功或瞬时错误都会重排下一次轮询，每个连接至多探测一次，控制台零报错（重排逻辑由假定时器测试固定）。
- **批量启动策略：** 先探测首条目标。若后端支持 Slice 1 REST，剩余条目以有界并发（最多 4 路并发）非抢占启动；若返回 404，立即切换至串行降级队列逐条调用 `startInSession` / `startInNewSession`，避免 `pendingBoundRunRef` 互相取消，并展示清晰的降级完成回执。机群回退请求带 `keepView`（通过 detached 会话客户端派发以保留 PR Watches 视图）与 `surfaceFailure`，使非静默的旧版派发失败计入失败数与逐 PR 通知（静默 drop 与普通 AbortError 保持静默）。
- **能力与失败边界：** 读路由不支持时不写入本地排队标记，并在权威快照返回时裁剪本地标记（刷新转 unsupported 时同时清除本地标记）；Slice 1 直启返回不支持后 `directStartAvailable` 置否并禁用自动/询问与启动时自审控件；读能力与变更能力分离跟踪（`fleetMutationAvailable`），只有变更接口 404 不会关闭轮询或清空快照；暂停/恢复进入时清除轮询定时器、等待突变期间阻塞 fleet 读取，并在应用突变快照前再次递增机群序号，避免突变前或突变中的 GET 覆盖结果；`busyAction` 同步守卫避免批量与暂停/恢复并发交叠。

### 4. 机群操控条与异常分诊 UI（`AutofixPrFleetBar.tsx`、`AutofixPrActionButton.tsx`、`AutofixPrWatchesDialog.tsx`）

- **`AutofixPrFleetBar`：** 挂载于 `AutofixPrWatchesDialog` 顶部，复用共享 `ui/button` 原语与 shadcn 语义 token：
  - 决策筛选药丸（`All open` / 全部开放、`Ready to Merge`、`Needs Human`、`Active`、`Unwatched`）与实时计数。
  - 实时并发队列指示器（`Running X/Y · Queued Z`，暂停时显示 `Paused` 徽章），仅在 `fleetApiAvailable` 为真时展示。
  - 移动端友好操控栏（渲染盒高度 ≥ 44px）：**Watch all open PRs (N)**（区分「全部已监视」与「暂无可启动的开放 PR」）、**Auto / Ask** 分段单选组与 **Audit on start** 开关（直启不可用时禁用并给出提示说明），以及 **Pause all / Resume all**（仅当机群读能力与变更能力均可用时展示）。任意在途动作都会同时禁用批量与暂停/恢复控件。
  - 常驻挂载 `role="status"` live region 供读屏播报，渲染内联可关闭回执条，展示批量完成结果、逐 PR 部分失败明细（PR 编号与错误原因）或旧版 Daemon 404 顺序降级说明。
- **`AutofixPrActionButton`：** 在 `ctx.fleet` 缺省时 100% 兼容既有行为；启用时优先走 `ctx.fleet.startWatchNonPreemptive`，独立展示单 PR 的 `Starting…` / `Queued` 状态（含批量已接纳目标），将失败启动结果就地展示为行内告警，并展示不依赖 hover 的 `Auto`、`Ready to Merge` 与 `Needs Human` 语义徽章。
- **`AutofixPrWatchesDialog`：** 聚合 Watch 行、非 `review` 角色的 PR 链接与会话目录缓存中的 Open PR（跳过 `source: 'review'` 绑定与已合并/关闭链接，以规范 PR 键去重；review 角色 PR 链接仍作为信息卡片展示，但绝不进入机群分类或 Watch all），送入 `classifyOpenPrFleet` 与 `AutofixPrFleetBar`，在每张 PR 卡片上显示语义徽章（含阻塞/失败徽章的 `reason` tooltip 与可访问名称），在 PR 处于机群 pending/admitted/queued 时同步禁用 watch 行与操作按钮的 Resume/Restart，决策筛选下保留终态 watch 管理卡片、分类就绪后隐藏其余未分类行，栏卸载时重置有效筛选，重启已结束 watch 时保留原配置，并将深链仅目录目标置顶到 watch 分组之前。
- **`App.tsx`：** 在 `AutofixPrContext.Provider` 处以 ≤ 25 行完成极薄接线。

### 5. 国际化（`watch-fleet-messages.ts` + `watch-fleet-messages.transcript-stub.ts`）

- 提供 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 全量 5 语种消息包（俄语/阿拉伯语采用 CLDR 复数规则，`zh-TW` 严禁含简体专属字形）。
- 完整接入 5 个目录入口及 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS`。
- 由 `watch-fleet-messages.test.ts` 实施 5 语种精确键对齐、stub 校验与非英语翻译门禁。

## 设计决策与权衡

- **以独立 `useAutofixPrFleet` hook 承接逻辑，而非扩写 `App.tsx`：** `App.tsx` 已超过 5,000 行 TS 文件体积棘轮红线（净增硬上限 +30 行）。将机群状态、轮询与批量调度抽离到 `components/autofixPr/`，既将 `App.tsx` 增量控制在 20 行以内，又使控制器可直接进行高覆盖度单测。
- **批量启动首条探测策略：** 避免对旧版 Daemon 并行打出几十条 404，同时在新版 Daemon 上实现高并发非抢占秒启。
- **`AutofixPrContextValue.fleet` 采用可选字段：** 保障既有仅构造最小上下文的测试零破坏，同时生产 `App.tsx` 在 `autofixPrEnabled` 为真时恒定注入真实控制器。

## 风险与缓解措施

- **过期的 `reviewDecision` 或 `checks` 误标 `Ready to Merge`：** 分类器强制要求全部正向条件同时成立（非 draft、已批准、checks 通过、`unresolvedReviewThreads === 0` 且未截断、`mergeable === 'mergeable'`、提供 `mergeStateStatus` 时须为 `clean`/`has_hooks`、无 `needsHuman`、非修复/排队中），缺失或未知字段永不判为 `ready_to_merge`。
- **旧版 Daemon 404 噪声：** `GET /autofix-pr/fleet` 首次 404/405/501 即关闭该连接的后续轮询，且 `DaemonAvailability` 忽略 404，不影响全局连接态。
- **移动端触摸目标退化：** `AutofixPrFleetBar` 所有交互控件通过 CSS 保证 `min-height: 44px`，并在 Playwright headless Chromium 桌面与手机视口下实测渲染盒高度 ≥ 44px。

## 验证计划与验收标准

1. **构建与静态门禁：** `npm run build`、`npm run typecheck`、受影响文件的 ESLint/Prettier 格式化以及 `scripts/ts-file-size-ratchet.mjs` 全部通过（`App.tsx` 净增 ≤ 25 行）。
2. **单元与组件测试（Node 22）：**
   - `watch-fleet-messages.test.ts`：5 语种键对齐、transcript stub 接线、`zh-TW` 字形门禁。
   - `watch-fleet-model.test.ts`：6 类决策分桶、大小写枚举兼容、优先级规则、批量目标筛选与 `localStorage` 偏好持久化。
   - `autofix-pr-start-client.test.ts` 与 `use-autofix-pr-fleet.test.tsx`：Slice 1 直启载荷、多 PR 独立并发 pending 非抢占、404 单条与批量顺序优雅降级、Slice 3 机群轮询/暂停/恢复与 404 静默隐藏。
   - `AutofixPrFleetBar.test.tsx`、`AutofixPrActionButton.test.tsx`、`AutofixPrWatchesDialog.test.tsx`、`AutofixPrWatchesDialog.fleet-review.test.tsx`：桌面与移动端控件、非英语（`zh-CN`）组件渲染、无障碍语义、评审回归覆盖（就绪门控、规范键去重、已合并链接排除、重启配置保留、深链筛选重置与置顶）与全套回归。
3. **真实浏览器验证（Playwright headless Chromium）：**
   - 挂载真实生产主题根属性 `data-web-shell-*`，在桌面（`1280×800`）与手机（`390×844`）视口下渲染真实组件。
   - 实测所有交互控件渲染盒高度 ≥ 44px。
   - 完整操作非抢占多 PR 直启、批量 **Watch all open PRs**、**Pause / Resume all**、`Ready to Merge` / `Needs Human` 快捷筛选与 404 优雅降级。
   - 拍摄真实 Before/After 桌面与手机对比截图并上传嵌入 PR 正文。
