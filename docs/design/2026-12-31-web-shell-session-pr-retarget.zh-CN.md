# Web Shell 会话 PR 弹窗堆叠 PR Retarget 支持设计

[English](2026-12-31-web-shell-session-pr-retarget.md) | [简体中文](2026-12-31-web-shell-session-pr-retarget.zh-CN.md)

状态：提案 / 实施中（2026-12-31）

## 问题陈述

Web Shell 现已具备堆叠 PR 依赖建模（A1–A7）、会话详情浮层中的 Stack 链展示、PR 详情控制台中的分层 Diff 对比，以及上游合并后挂载在上游会话顶栏的 `SessionStackSyncCard`。但在会话 PR 信息弹窗和写操作层面，仍存在三处明显断点：

1. **下游视角盲区：** `SessionStackSyncCard` 锚定在**上游**会话顶栏。当用户停留在**下游**会话，或在侧栏/总览点开下游 PR 信息弹窗（`SessionDetailsContent`）时，既看不到“上游 PR 已合入”或“当前 PR 仍指向非默认堆叠分支”，也无法就地发起同步或改基。
2. **合并防呆缺口：** `SessionPrActionControls` 与 `MergePrDialog` 未提示当前 PR 的 `baseRefName` 正指向同工作区另一个仍在 open 的上游 PR 分支（容易误把改动合进特性分支而非默认分支），也未提示上游已合入但尚未 retarget 的状态。
3. **缺少直接改 Base 的后端原语：** Core、Daemon 与 SDK 已支持 Merge、Auto-merge、Update branch、Dismiss review、Review、Labels、Close/Reopen/Draft，但唯独缺少修改 PR 目标分支（`PATCH /pulls/{number}`）的 API。当本地已经完成 rebase（或上游采用普通 merge commit，或建 PR 时选错了 base）时，用户被迫跳去 GitHub 网页，或唤醒一轮 Agent 对话只为执行 `gh pr edit --base`。

## 目标

- 在会话 PR 信息浮层（`SessionDetailsContent`）中展示已知堆叠上游关系（指向 open 上游 PR 分支或命中 `upstream-merged-retarget` 信号），同时确保普通 PR（包括默认分支并非常见主干名的仓库）**零额外视觉噪音**。
- 在 `MergePrDialog` 中增加堆叠防呆提示（指向 open 上游 PR 分支或已合并上游分支时给出清晰警示，并在合并上游 PR 后给出非阻塞的下游受影响 PR 轻量提醒，不做自动级联）。
- 提供统一的 `RetargetPrDialog`，显式区分两条执行路径：
  - **路径 A — 同步并改目标分支（交由当前会话执行，上游已合并时默认推荐）：** 向当前下游会话发送安全的结构化同步指令，由 Agent 检查工作区、`fetch`、`rebase --onto` 新基线、核验后再经人工确认推送与改基，避免 Squash/Rebase 合入带来的冲突炸弹。
  - **路径 B — 仅修改 GitHub PR 目标分支（直接调用 Daemon API）：** 经 `expectedBaseRefName` 乐观并发校验后执行 `PATCH repos/{owner}/{repo}/pulls/{number}`，完成后立即刷新绑定 PR 的 sidecar 与工作区缓存。
- 在 `SessionPrActionControls` 中按条件露出 `Retarget…`（仅堆叠或待改基 PR 出现），并在维护者 `PrDecisionConsole` / `PrPanelView` 中为 open/draft PR 提供常驻 `Change base…` 入口。

## 非目标

- 不在上游 PR 合并后自动级联 retarget、自动 rebase 或自动 force-push。所有提交历史改写与远端目标分支变更均保持显式且需人工确认。
- 不在紧凑的悬停 Popover 中内嵌复杂分支选择下拉框；全部选择与确认均在独立的 `RetargetPrDialog` 中完成。
- 不为 Managed 模式补齐本地 Daemon 的 GitHub 写操作对等（`session_pr_retarget` 与 `workspace_github_pr_retarget` 仅限本地 Daemon，在 `hostedHarness` 与 `executionSandbox` 下均不广播）。

## 架构方案

### 1. Core GitHub 原语（`packages/core/src/utils/github-pr-retarget.ts`）

- `trimGitHubRef(raw)` / `isValidGitHubBaseBranchName(raw)`：统一校验完整 Git 分支名格式（长度 `1..255`，拒绝 ASCII 空格、`~ ^ : ? * [ \`、`..`、`@{`、以 `-`/`.`/`/` 开头、以 `.`/`/`/`.lock` 结尾、`//`、`@` 与 `HEAD`），并拒绝控制/格式字符（`Cc`、`Cf`）、孤立代理项（`Cs`）、行与段落分隔符及其他 `Default_Ignorable_Code_Point` 不可见字符（零宽填充符、韩文填充符等）。紧跟在 emoji 基字符、肤色修饰符或带 `U+20E3` 的 keycap 基字符之后的变体选择符（`U+FE0E`/`U+FE0F`）仍然有效。只允许裁剪首尾 ASCII 空格；首尾非 ASCII 空白与不安全字符在裁剪前拒绝，避免不同 ref 折叠为同一分支。普通中文分支名、emoji 分支和内部全角空格仍然有效。合并信息、决策与改基共用该校验器；合并信息与决策分别省略不安全的分支名，保留可安全展示的目标分支。实时基线或 PATCH 回执中的分支名无法安全表示时返回 `unprocessable`，不误报基线变更或虚构成功回执。
- `fetchGitHubPullRequestRetargetInfo(url, cwd, options)`：单次有界 GraphQL 查询，返回 `state`、`title`、`headRefName`、`baseRefName`、`defaultBranch`、最多 50 个仓库分支名（按字母序并将 `defaultBranch` 置顶）、`branchesTruncated`、`viewerLogin`、`viewerCanUpdate`。
- `retargetGitHubPullRequestBase(url, cwd, options)`：
  - 校验 URL、`cwd`、`baseBranch`、`expectedBaseRefName`，拒绝空操作（`baseBranch === expectedBaseRefName`）。
  - 因 GitHub REST `PATCH /pulls/{number}` 不支持原子 `expected_base` 字段，在发起 `PATCH` 前先做一次实时 GraphQL 预检（`state`、`headRefName`、`baseRefName`、`isCrossRepository`）：
    - 非 open PR 返回 `unprocessable`；
    - 实时 `baseRefName !== expectedBaseRefName` 返回 `base_mismatch`（映射为 HTTP `409` / `pr_base_mismatch`）；
    - 同仓 PR 且 `baseBranch === liveHeadRefName` 返回 `invalid_input`。
  - 通过 `execFile`（无 shell 拼接）执行 `gh api --method PATCH ... repos/{owner}/{repo}/pulls/{number} -f base=<baseBranch>`，返回确认后的 `previousBaseRefName` 与 `baseRefName`。

### 2. Daemon 能力位、路由与所有权归属

新增两个条件能力位（`since: 'v1'`），均受 `toggles.hostedHarness !== true` 门控、加入 `EXECUTION_SANDBOX_SUPPRESSED_FEATURES`，并在 `capability-parity.ts` 中标记为 `NO_MANAGED_EQUIVALENT`：

- **`session_pr_retarget`** — `selected-runtime`、受信任工作区、会话绑定 PR 作用域路由（`packages/serve/src/routes/session-pr-retarget-route.ts`）：
  - `GET /workspaces/:workspace/session/:id/prs/:number/retarget-info`
  - `POST /workspaces/:workspace/session/:id/prs/:number/retarget`
  - 强制受信任工作区校验、当前会话绑定的非终态 GitHub PR 解析、host 白名单、generation guard、abort scope，并在 `POST` 上执行 `deps.mutate({ strict: true })`。每次改基尝试（无论成功或失败）都会先清除所选工作区的相关 PR 缓存，即使 head SHA 不变。随后尝试刷新绑定 PR 的 sidecar，刷新成功时返回最新 `pr`。
- **`workspace_github_pr_retarget`** — `selected-runtime`、受信任工作区、工作区作用域 PR 路由（`packages/serve/src/routes/workspace-github-pr-retarget.ts`）：
  - `GET /workspaces/:workspace/github/prs/:number/retarget-info`
  - `POST /workspaces/:workspace/github/prs/:number/retarget`
  - 强制受信任工作区校验、`resolveWorkspacePullRequestUrl`、选择器 host 白名单、generation guard、abort scope，并在 `POST` 上执行 `deps.mutate({ strict: true })`。每次改基尝试都会触发 `onPrMutated`（失效 decision、列表、讨论及文件 Diff 缓存）。

### 3. Protocol 与 SDK（`packages/sdk-protocol`、`packages/sdk-typescript`）

- 导出 `SESSION_PR_RETARGET_CAPABILITY` 与 `WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY`。
- 在 `packages/sdk-protocol` 中新增运行期守卫 `isDaemonSessionPrRetargetInfo`。
- 在 `WorkspaceHandle` 暴露会话级方法（`getSessionPrRetargetInfo`、`retargetSessionPr`），并新增工作区级辅助方法（`getWorkspaceGitHubPrRetargetInfo`、`retargetWorkspaceGitHubPr`）。

### 4. Web Shell 界面与堆叠上下文

- **`session-pr-stack-context.ts`**：
  - 通过 `StackSyncFollowUpContext` 将 `App.tsx` 中的 `sendStackSyncFollowUp` 透传给深层会话 PR 浮层，避免逐层传参。
  - `deriveSessionPrStackRetargetContext(sessions, session, pr, trunkOptions?)` 复用 `session-stack-lifecycle.ts` 与 `session-stack.ts`，推导：`isStackedTarget`、`needsRetargetAfterUpstreamMerge`、`targetsOpenUpstreamPr`、`targetsNonDefaultBranch`、`upstreamSession`、`upstreamPr`、`recommendedBaseBranch`、`syncFollowUpPrompt` 与 `downstreamOpenPrs`；存在已知上游 PR 关系时判定为堆叠目标，已解析默认分支时目标为非默认分支的 PR 即使缺少本地上游会话也会得到通用非默认基线关系，不使用硬编码的默认分支名启发式。推导可接收解析后的仓库默认分支（字符串或选项对象）并视为主干；缺少默认分支数据时仅在共享主干保护下对 `feat/`、`fix/` 等常规特性分支做名称推断，避免把 `stable`、`production`、`release/1.0` 等自定义默认分支误判为堆叠层；按分支名兜底匹配同样遵守共享的主干排除、确定性 tie-break 与显式清除依赖标记（`dependsOnPrsUpdatedAt`）规则，普通 PR 与已显式清除的堆叠关系不会被重新复活为堆叠目标。
  - 会话浮层各 PR 行按目录、会话、当前展示的 PR 和默认分支解析状态缓存堆叠上下文。会话浮层仅当 Daemon 广播 `session_pr_retarget` 时才通过 retarget handlers 或工作区路由预取 `retarget-info`（只读与归档视图也会执行只读 GET），请求进行中或失败时隐藏堆叠提示；未广播 `session_pr_retarget` 的旧 Daemon 回退共享主干保护与常规特性分支名称推断，以保留降级会话同步路径并避免自定义默认分支误报。决策台与右侧面板优先使用 `decision.defaultBranch`，首次兜底请求 `retarget-info` 未完成时隐藏提示。若请求失败或未返回默认分支，则与旧 Daemon 一样保留已知 open 上游警示，不推断“上游已合入”，并在合并弹窗打开时补查一次。直接打开修改目标分支弹窗时，复用弹窗的实时请求，不再并发补查。两个入口都忽略前一个 PR 或已被取代的请求的迟到响应。补查成功后用实时结果替换兜底，优先选中恢复的推荐分支而非仓库默认分支。决策台与右侧面板的推导会记住最近观测到的工作区会话（有界 LRU 且忽略无 PR 会话，避免被空条目挤出），使已归档或被目录淘汰的上游会话仍能贡献 PR 边，不会静默丢失合并防呆提示。
  - `sendStackSyncFollowUp` 使用工作区与会话 ID 一起定位目标：当前会话走正常提示词提交流程，其他会话调用 `/send` 并显式传入目标工作区（包括跨工作区浮层操作），避免当前会话自发送被拒或跨工作区发错。程序化发送的同步指令不会进入用户的输入历史。同步保留编辑器草稿，只有 Daemon 接收指令或当前会话成功入队后才提示成功。拒绝、送达未知（已开始准入但结果丢失）与已接受是三种独立结果。仅派发前拒绝或明确拒绝时可重试。回执丢失、目标会话不匹配、下游无法确认派发结果的 `409` 均视为送达未知。总览保留该回执并提供显式「关闭」确认，确认后才允许再次发送；同步卡提示用户核对会话，并隐藏确认按钮，直到用户明确点击「关闭」并重新打开卡片。Esc 或点击外部不会清除警示。若结果在卡片关闭后才返回，下次打开时仍会显示警示。
  - 交互入口通过 `StackCatalogSessionsContext` 使用 `peekSessionCatalogWorkspaceSessions` 与 `subscribeCatalog` 被动读取已缓存的会话页，打开浮层不会新建查询 key 或触发额外会话列表请求，同时保持 `session-pr-stack-context.ts` 无任何 daemon 值导入，避免污染 managed-host 产物边界。
- **`SessionPrStackHint.tsx` 与 `SessionPrActionControls.tsx`**：
  - 存在已知上游 PR 关系时渲染紧凑的上游已合入 / 指向 open 上游提示；默认分支已解析但缺失本地上游会话时渲染通用非默认基线提示（目标分支为默认分支的普通 PR 仍返回 `null`）。
  - 仅当处于堆叠或待改基态（且具备 API 改基或会话同步任一能力）时露出 `Retarget…` 按钮。
  - `RetargetPrDialog` 打开期间通过 `data-web-shell-session-pr-action-open="true"` 保活悬停浮层。
- **`RetargetPrDialog.tsx`**：
  - 当具备当前会话同步能力时提供显式双路径切换：
    1. **同步并改目标分支（交由目标会话）**（`needsRetargetAfterUpstreamMerge` 时默认选中）：预览并向目标会话发送安全的 rebase + retarget 同步指令；即使面对未升级 `session_pr_retarget` 的旧版 Daemon 仍可正常降级工作。同步目标独立取自已知上游 PR 关系（不继承直连模式下拉框的预选值），分支列表截断时仍保留上游实际合入的分支；open-upstream PR 没有已合入目标分支时不展示同步指令并禁用发送；带 shell 元字符的 ref 不会写入指令（直接丢弃而非转义）；支持实时 `retarget-info` 时先等待实时检查完成再允许提交，终态 PR 禁止提交，实时 base 已不再指向上游分支时展示“无需同步”提示；送达未知时禁用重试直到重新打开弹窗。已经发出的直接改基请求可正常完成。
    2. **仅修改 GitHub PR 目标分支（直接 API）**：支持优先推荐分支选择、已拉取分支列表选择，以及在分支截断或需要其他远端分支时手动输入自定义分支名；显式提示不会 rebase 本地提交，携带 `expectedBaseRefName` 并在遇到 `409 pr_base_mismatch` 时提示重新加载最新状态。
  - 每次打开弹窗都会重新请求 `retarget-info`（因此浮层预取后再打开弹窗可能发出两次请求）；展示的目标分支与提交的 `expectedBaseRefName` 均取自该实时响应；open 响应缺少 `baseRefName` 时按加载失败处理。遇到 `409` 后直接与同步提交都会保持禁用直到重新加载；重新加载时保留用户已选分支，若候选列表已不含该分支则清空选择。
  - 两个同步指令构建器统一为安全顺序：检查 `git status` 并 fetch → 本地 rebase → 运行针对性检查（冲突或失败即停）→ 暂停等待用户明确确认 → 确认后才推送并修改指定 PR 的 base。弹窗底部按钮在移动端保持 44px 触控高度。
- **`MergePrDialog.tsx`**：
  - 当目标分支指向同工作区 open 上游 PR、已合入待 retarget 的上游分支，或默认分支已解析但缺少本地上游会话的非默认基线时展示堆叠防呆提示（已知具体上游 PR 时优先于通用非默认基线提示，可用时附带直达 `RetargetPrDialog` 的快捷入口）。
  - 合并完成后，若工作区目录中已知存在以该分支为 base 的开放下游 PR，在成功反馈区给出非阻塞的下游受影响 PR 轻量提示。
- **`PrDecisionConsole.tsx` 与 `PrPanelView.tsx`**：
  - 当 Daemon 广播 `workspace_github_pr_retarget`、PR 为 open/draft 且当前用户具备写权限时，提供 `Change base…` 按钮打开 `RetargetPrDialog`（直连 API 模式）；只读用户不显示该写操作入口。
  - 改基成功后自动刷新决策台与文件列表：详情页仅在会改变 diff 的 mutation（改基 / 更新分支）时废弃旧文件请求并重新拉取，同时所有 mutation 仍刷新父级 PR 列表；右侧面板对已加载（ready）与进行中（loading）的文件请求都重新拉取，避免改基前发起的旧响应覆盖新 base 的文件 Diff。
  - 两个入口还会从工作区会话目录推导同一份堆叠上下文并传给 `MergePrDialog`，确保 open-upstream / upstream-merged 合并防呆与直达 Retarget 快捷入口在会话浮层之外同样生效。

## 设计决策与约束

- **为何先做实时预检而非盲调 `PATCH`？** GitHub REST 更新 PR 接口不提供原子 `expected_base` 字段。在 `PATCH` 前实时校验 `baseRefName` 可防止陈旧快照静默覆盖 GitHub 自动删分支触发的自动 retarget 或他人并发修改。
- **为何在 `upstream-merged-retarget` 场景默认推荐会话同步路径？** 采用 Squash/Rebase 合入策略的仓库（包括 `QwenLM/qwen-code`）在合入后会改写提交 SHA；若不先 rebase 就直接改 GitHub base，会立刻造成冲突与重复 diff。
- **体积与文件行数治理约束：**
  - 全部新增文案集中在 `session-stack-lifecycle-messages.ts` 覆盖 6 种语言（`en`、`zh`、`zh-TW`、`ja`、`ru`、`ar`），该模块已在 `vite.lib.config.ts` 中配置 transcript stub，确保导出 HTML 渲染器 JS 体积增量为 `0 B`。
  - 新增逻辑落在兄弟模块（`github-pr-retarget.ts`、`session-pr-retarget-route.ts`、`workspace-github-pr-retarget.ts`、`session-pr-stack-context.ts`、`SessionPrStackHint.tsx`、`RetargetPrDialog.tsx`），将既有大文件的净增行数压至最低。

## 验证计划与验收标准

1. **Core 单元测试**（`github-pr-retarget.test.ts`）：分支名合法性校验、GraphQL `retarget-info` 解析与默认分支置顶、`base_mismatch` 检出、同仓 `head === base` 拦截、终态 PR 拦截及 `PATCH` 参数安全性。
2. **Serve 路由与契约测试**（`session-pr-retarget-route.test.ts`、`workspace-github-pr-retarget.test.ts`、`capabilities-docs-contract.test.ts`、`capability-parity.test.ts`、`server.capability-registry.test.ts`、`rest-integration-docs-contract.test.ts`、`execution-sandbox/guards.test.ts`）：受信任工作区隔离、strict mutation、host 白名单、`409 pr_base_mismatch`、sidecar 刷新与缓存失效、以及能力广播/排除不变量。
3. **SDK 与 Web Shell 测试**（`RetargetPrDialog.test.tsx`、`session-pr-stack-context.test.ts`、`SessionStackSyncCard.test.tsx`、`GitHubPrDetailViewContent.files-reload.test.tsx`、`PrPanelView.retarget.test.tsx`、`SessionPrActionControls` / `MergePrDialog` / `PrDecisionConsole` / `i18n.stack.test.ts`）：
   - 普通 PR（包括默认分支并非常见主干名的仓库，如 `stable`，以及同工作区存在 `main → main` 的已合入 fork PR）不出现多余堆叠提示或 `Retarget…` 按钮；已清除依赖声明不会再次被推断成堆叠；
   - 堆叠 / `upstream-merged-retarget` PR 显示基线提示与 `Retarget…`，上游已合入时默认选中安全同步路径，分支列表截断时仍保留实际合入分支，实时检查进行中或 PR 为终态时禁止提交，实时 base 已偏离上游分支时停止要求同步；直接改基支持 `expectedBaseRefName` 与 409 恢复；
   - 会话同步对当前会话走正常提示词提交流程，对其他工作区目标显式携带目标工作区。验证入队和延迟准备时保留草稿、拒绝提交时反馈失败、上游移出缓存页或显式清除依赖后禁用同步；
   - 两个同步指令均按「本地 rebase → 检查 → 明确确认 → 推送/改基」排序，弹窗底部按钮满足移动端触控高度；
   - `MergePrDialog` 对指向 open/merged 上游分支给出防呆警示，从会话弹窗、决策台或右侧面板合并成功后均列出开放的下游 PR，切换自动合并时不显示该提醒；
   - `PrDecisionConsole` 与 `PrPanelView` 仅在广播 `workspace_github_pr_retarget` 且用户可写时露出 `Change base…`，改基成功后都会重新拉取文件列表并丢弃改基前发起的在途旧响应。
4. **全仓构建、类型检查、Lint 与真实本地 Daemon 端到端验证**：启动真实 `qwen serve` 并配合 fake `gh` shim，验证真实 HTTP `GET /retarget-info`、`POST /retarget`、`409 pr_base_mismatch` 与能力位端到端链路。
