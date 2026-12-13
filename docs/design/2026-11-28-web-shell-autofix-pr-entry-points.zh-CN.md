# Web Shell `/autofix-pr` 入口透出方案

[English](2026-11-28-web-shell-autofix-pr-entry-points.md) | [简体中文](2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md)

**状态：** 已实现（第一批 + 第二批）

## 问题背景

Web Shell 已经具备 `/autofix-pr` 的监视状态展示能力（`GET /autofix-pr/watches`、`AutofixPrWatchesDialog` 以及 `ScheduledTasksDialog` 内的监视摘要卡片），也在多处界面展示了 PR 信息（`SessionDetailsTooltip`、`GitHubPrsDialog`）。但当前所有 PR 入口都是只读的：用户必须记住 `/autofix-pr` 斜杠命令，手动切回会话并输入 `/autofix-pr <PR>` 或 `/autofix-pr resume <n>`；即便在「PR 监视」页面的空态和无宿主卡片上，也只给出了命令提示而没有可直接点击的操作按钮。

## 目标

1. 让用户可以直接从 Web Shell 现有的 PR 界面一键启动、恢复或跳转到 `/autofix-pr` 监视，无需手动输入命令。
2. 所有 PR 界面共享实时监视状态：已被监视的 PR 直接显示当前阶段（`监视中`、`修复中`、`将重试` 或 `待决定 (N)`），避免重复启动。
3. 复用 `/autofix-pr` 既有的安全确认、工作区信任和会话绑定约束，不新增 daemon 后端接口。

## 非目标

- 对话顶栏独立的 PR 监视状态胶囊（可选后续优化；目前对话顶栏标题 hover 已通过 `SessionDetailsTooltip` 透出 PR 操作）。
- 新建空白会话页的失败 PR 动态推荐卡片。

## 方案设计

### 1. 共享监视索引与上下文（`AutofixPrContext`）

当 `autofix_pr_watches` 与工作区项目能力均可用（且非 managed 模式）时，`App.tsx` 统一轮询一次各可操作工作区的 `useAutofixPrWatches`，通过 `indexAutofixPrWatches` 按规范化 PR URL 键（`host/owner/repo#number`，忽略大小写）建立索引，并通过 `AutofixPrContext` 暴露：

- `canStartInWorkspace(workspaceCwd)`：校验工作区信任状态与 `lockedWorkspaceCwd` 范围。
- `isWatchStateReady(workspaceCwd)`：仅在监视状态无错误加载完成（且目标工作区列表已落盘）后，才对未监视 PR 露出「监视并修复」启动按钮。
- `getWatchListForWorkspace(workspaceCwd)`：返回严格限定在 `workspaceCwd` 所属工作区内的监视列表，供会话归属界面解析监视属主，避免依赖克隆当选顺序或跨工作区泄漏。
- `startInNewSession({ prompt, workspaceCwd, sessionTitle })`：在目标工作区创建独立会话，待空草稿状态提交渲染后自动提交 `/autofix-pr` 指令，按写入时的对象身份而非显示名字符串在超时、被取代、中止或卸载路径上清除 `pendingManualTitleRef`，主动取代/卸载使用 `AbortError`（UI 边界静默不弹报错），超时文案走本地化翻译。
- `startInSession({ prompt, sessionId, workspaceCwd })`：加载一个既有会话，并经共享的手动运行闩锁把 `/autofix-pr` 指令投递进去，使修复发生在该对话已经所在的检出里。只有「本次尝试被有意丢弃」——等待期间被更新的绑定运行取代——才带窄口径的丢弃标记并静默返回。其余一律上报，包括「已有运行正在投递」这条拒绝：它什么都没启动，不能看起来像成功。这些信号全都是 `AbortError`，而通用错误接收端会丢弃它们，因此需要上报的调用点改用能感知 abort 的接收端；丢弃标记刻意置于取消家族之外，使未被本改动触及的消费方仍会上报一次从未开始的运行。停止与重启调用方同理上报整个带标记家族。
- `openWatch(entry)`：在各可操作工作区的定时任务中定位该监视的宿主会话并直接跳转；若该监视由外部 CLI 终端持有，则回退打开「PR 监视」页面。

`indexAutofixPrWatches` 对共享同一克隆 `root` 的多个关联 worktree 去重，将 PR 级终态（`merged` / `closed`）排在所有单克隆活动态之上（任一克隆观测到终态即归零活跃与 `needsHuman` 计数），并在仍活跃时跨独立克隆累计 `needsHumanCount` 与 `activeCloneCount`。`AutofixPrWatchesDialog` 与 `ScheduledTasksDialog` 处于 `AutofixPrContext` 内时均复用共享监视状态（消除重复 15 秒轮询），在独立渲染或单元测试场景下保留本地 `useAutofixPrWatches` 回退。

### 2. 状态感知 PR 行尾操作按钮（`AutofixPrActionButton`）

统一的轻量按钮组件按 PR 与监视状态渲染，同时支持跨会话 PR 列表与归属特定会话的详情界面（传入 `targetSession` 时委托给共享决策函数 `resolveSessionAutofixPrAction`）：

- `merged` / `closed` 状态的 PR（或实时监视已处于 `merged` / `closed` 终态的 PR）：不渲染按钮。
- 活跃监视中的 PR（`watching` / `fixing` / `abandonedFix`）：优先展示 `待决定 (N)`（存在 `entry.needsHumanCount > 0` 时），否则按阶段展示 `修复中`、`将重试` 或 `监视中`；点击直达宿主会话或「PR 监视」页（若不可用会话自己就是宿主则隐藏）。
- 空闲监视（`idle`）：展示 `恢复监视`；跨会话 PR 列表（`GitHubPrsDialog` / `GitDialog`）优先在监视自身克隆（`entry.workspaceCwd`）的新会话中运行 `/autofix-pr resume <n>`，而会话归属界面（`targetSession`）仅当该会话在其所属工作区准备了该监视时才在该会话内运行 `/autofix-pr resume <n>`。
- 未监视、`ended` 或 `unscheduled` 的开放 PR：展示 `监视并修复`；跨会话 PR 列表在目标工作区新会话中运行 `/autofix-pr <prUrl>`（重启已有 `inPlace: true` 监视时保留 `--in-place --watch`），而会话归属界面（`targetSession`）全新启动在该会话内运行 `/autofix-pr <prUrl> --in-place --watch`，重启本会话拥有的监视时沿用其记录模式与参数（未监视时受 `isWatchStateReady` 门控，非属主监视或不可用会话均隐藏）。

### 3. 接入界面

1. **`SessionDetailsTooltip`**（一次覆盖侧边栏会话 hover、触屏 Action Sheet 内嵌详情、对话顶栏标题 hover 与会话总览详情）：在每条开放 PR 行尾展示带 `targetSession` 的紧凑型 `AutofixPrActionButton`，与会话 `...` 更多菜单共享同一套本会话就地派发、属主判定、归档/已移除 worktree 隐藏与重启沿用模式规则；点击后关闭浮层且不抢回焦点，点击固定模式仍将初始焦点落在「复制会话 ID」按钮上，并对 `readOnly`（未信任工作区或独立无工作区）行隐藏操作按钮。
2. **`GitHubPrsDialog`**（`GitDialog` 的 PR 列表页签）：将每行拆分为左侧原有 GitHub 链接（`<a>`）和右侧 `AutofixPrActionButton`，对 `checks === 'failing'` 或 `reviewDecision === 'changes_requested'` 的 PR 高亮展示，点击后关闭 `GitDialog`。
3. **`GitDialog` 创建 PR 后的即时接力**：PR 创建成功提示条右侧直接露出高亮的 `AutofixPrActionButton`，方便提交完 PR 后顺手一键开启 `/autofix-pr` 监视并关闭 `GitDialog`。
4. **`AutofixPrWatchesDialog` + `StartAutofixPrDialog`**：只要存在至少一个受信任可操作工作区，即在「PR 监视」页呈现唯一的 **添加 PR 监视** 按钮（空态放空态区、非空放页头），弹出提交期间锁定关闭（`dismissible={!submitting}`）的配置弹窗，支持消歧后的同名工作区选择（切换工作区时清空 PR 输入）、带 `aria-labelledby` 无障碍名称的开放 PR 点选与模式单选组、PR 链接或 `#编号` 输入（兼容 `/files`、`/checks` 等 PR 子页面链接并规范化）、已活跃监视 PR 检测（按钮切为 **查看监视** 直达而不发起会被拒绝的重复启动）、模式切换（`持续监视` / `--once`）、与 CLI 一致的检查间隔校验（`--every` 限定为 `1, 2, 5, 10, 15, 30, 60` 分钟）、是否回复评论（`--no-reply`）与附加指令；有主与无主卡片统一走阶段动作矩阵（**恢复监视**、保留 `--in-place --watch` 与已记录 `--every`/`--no-reply`/instructions 的 **重新开始**、以及 `merged`/`closed`/`ended`/`unscheduled` 行的 **清理监视**），单飞执行期间跨卡片禁用操作按钮，区分宿主会话与新会话 tooltip 文案，且外部会话提示仅保留给仍在运行的外部监视（排除已合入/关闭行）。
5. **侧边栏导航角标、`SessionPrBadge` 状态指示与会话 `...` 菜单**：
   - 左侧「PR 监视」导航项在存在未结束监视的 `needsHuman` 待决定项时显示警告角标计数（折叠态与 rail 布局下在图标右上角显示提醒点），否则在存在活跃监视时显示活跃数量角标/圆点。
   - `SessionPrBadge` 仅在当前展示的 `latest` PR 为开放状态时显示紧凑状态圆点（绿色监视中、蓝色 `--status-running-fg` 脉冲修复中、琥珀色重试/待决定）并同步补充 `aria-label` / `title` 无障碍文案，避免把已合入/已关闭的最新 PR 播报为监视中。
   - 会话 `...` 更多菜单为每条开放 PR 提供状态感知菜单项（`在本会话中监视并修复 PR #<n>`、`恢复监视 PR #<n>` 或 `查看 PR #<n> 监视（<状态>）`），兼顾移动端、触屏与键盘可达性。与 `SessionDetailsTooltip` 一致，该菜单经 `startInSession` 投递进目标对话，绝不新建专属会话：全新启动发送 `/autofix-pr <prUrl> --in-place --watch`；重启 `ended` / `unscheduled` 监视则沿用该监视记录的模式及其 `--every` / `--no-reply` / `--no-resolve` / 附加指令（`watch` 被 `cleanup` 清除后回退读取保留的 `lastWatch`），因为 in-place 的 `prepare` 拒绝转换 worktree 监视。触屏 Action Sheet 由同一份菜单构造并内嵌 `SessionDetailsContent`，两处行为完全一致。
   - 会话归属入口**仅在准备该监视的会话上**提供启动与恢复项。这正是 CLI 检查的身份：in-place 的 prepare 拒绝任何其他检出，而 worktree 的 prepare 会把 worktree 建在该会话自己的目录下。启动/恢复派发的属主身份严格从本会话所属工作区自己的监视列表里解析，而不是从索引当选的那一个监视里读取，也不跨工作区扫描；这样既不随克隆当选顺序而变，也不会在会话被移出监视所在克隆后仍放行（注：若会话在**同一克隆**的两个 linked worktree 之间迁移，客户端无从分辨，因为 daemon 按克隆扫描且刻意剥离了 `worktreePath`）。会话已归档（所有活动路由加载都返回 `409 session_archived`）、其 worktree 已被移除、所在工作区无法承载该动作、或全新就地启动的目标目录不是 Git 仓库（`available: false`）时，同样不提供。只读的状态项使用跨克隆汇总的 `watchIndex` 且不受上述限制：它打开的是**宿主**会话，因此在非 Git 目录或不可用行上依然可用——除非该不可用行自己就是宿主（按 `sessionId` 与克隆根/工作区路径复合身份判定，使另一克隆中的同 ID 归档会话仍可跳转至活跃宿主），那样加载会失败。被拒的恢复使用恢复专用文案，而非启动文案。

## 关键设计决策与权衡

1. **默认新建专属会话启动**：每个 daemon 会话最多只能绑定 1 个持久定时任务（`session_already_bound`），且开发会话可能正忙或绑定了多个 PR。新建标题为 `自动修复 PR #<n>` 的专属会话可避免冲突、隔离监视上下文，并完整保留 skill 自身的 `ask_user_question` 安全确认流程。**该决策对会话归属入口（`SessionDetailsTooltip` 与会话更多菜单）已被下方决策 4 取代**；跨会话 PR 列表（`GitHubPrsDialog`、`GitDialog`）与「PR 监视」页仍沿用本决策。
2. **轻入口一键直发、管理页提供配置弹窗**：悬浮浮层（`SessionDetailsTooltip`）内嵌套带 Portal 的下拉菜单容易触发 hover 失焦关闭竞态，PR 列表也更适合一步直达；需要 `--once`、自定义 `--every`、`--no-reply` 或附加指令的用户可在「PR 监视」页的 `StartAutofixPrDialog` 中配置。
3. **新会话派发的渲染提交闩锁**：`clearSession()` 对 React 状态的清理是异步提交的；`pendingNewSessionRunRef` 会等待 `connection.sessionId === undefined && !sessionWriteBlocked`，并校验调用序号与目标工作区，确保快速清空不会把 `/autofix-pr` 误发进旧会话。
4. **会话归属入口统一改为「本会话、就地」派发**（对 `SessionDetailsTooltip` 与会话更多菜单取代决策 1）：这两处入口都直接归属于用户正在其中工作的具体对话，修复就该落在他眼前的检出里，而不是另开一个带独立 worktree 的对话，且悬停会话行/对话顶栏时的按钮应与行尾 `...` 菜单保持一致。因此全新启动向目标会话发送 `--in-place --watch`。有三项后果是刻意接受的：**(a)** 决策 1 的「每会话最多一个持久任务」约束依然成立——若该对话已绑定持久任务，daemon 会拒绝绑定并由 skill 报告，而不是由 UI 静默另开会话。**(b)** in-place 的 `prepare` 要求会话检出就在该 PR 的 head 分支且干净，因此坐在默认分支上的对话会拿到一条说明「先做什么」的拒绝。**(c)** 重启既有监视沿用其记录模式，因为 `prepare --in-place` 拒绝转换 worktree 监视；强行加旗标会死在「先运行 `cleanup`」上，并丢弃这次重启本应保留的状态。跨会话 PR 列表（`GitHubPrsDialog`、`GitDialog`）与「PR 监视」页保持新建专属会话的行为，因此一旦存在监视，所有入口都会沿用其记录模式；在尚无任何监视时，跨会话 PR 列表与会话入口的默认模式不同，监视列表轮询窗口内（PR 监视页与定时任务页为 15 秒，其余对话视图为 60 秒）后点的那个仍可能被 `prepare` 拒绝。

## 约束与风险

- 仅在 daemon 声明 `autofix_pr_watches` 且目标工作区受信任、处于 `lockedWorkspaceCwd` 范围内时启用；未信任或越界工作区在渲染期与派发期双层拒绝。
- 由外部 CLI 会话正在运行的活跃监视（无 Web Shell 定时任务但近期有检查或正在后台修复）不会在 UI 中被误抢占，仍显示外部会话提示，点击状态标签时打开「PR 监视」页面而非报错。

## 验证计划与验收标准

- 单元测试覆盖命令拼装、PR URL 规范化、监视索引与汇总（`autofixPrWatches.test.ts`）、按钮状态切换（`AutofixPrActionButton.test.tsx`）、添加监视弹窗校验与提交（`StartAutofixPrDialog.test.tsx`）、浮层集成（`SessionDetailsTooltip.test.tsx`）、GitHub PR 列表与创建后接力（`GitHubPrsDialog.test.tsx`、`GitDialog.test.tsx`）、PR 徽章监视指示（`SessionPrBadge.test.tsx`）、侧边栏导航角标与会话 `...` 菜单（`WebShellSidebar.bind-pr.test.tsx`）、PR 监视页操作（`AutofixPrWatchesDialog.test.tsx`），以及 `App` 层新会话派发与信任边界（`App.test.tsx`）。
- `packages/web-shell` 通过 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build` 以及受影响单元测试。
