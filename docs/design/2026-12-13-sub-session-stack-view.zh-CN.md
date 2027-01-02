# Web Shell 子会话堆叠视图

[English](2026-12-13-sub-session-stack-view.md) | [简体中文](2026-12-13-sub-session-stack-view.zh-CN.md)

状态：已在 `feat/sub-session-stack-view` 实现并本地验证。基线 `20ef5141a0`。

## 问题

父会话经常派生出多个子会话，它们的 PR 互相堆叠：PR #102 的目标分支是 PR #101
的头分支，PR #103 的目标分支是 PR #102 的头分支。Web Shell 侧栏把这些子会话渲染
成按活跃度排序的平级兄弟列表，读者无法看出谁是栈底、谁是下一个、当前会话在链上
的哪个位置。

worktree 隔离也有同样的缺口：某个子会话的 worktree 是从兄弟会话的分支切出来的，
它就依赖那个兄弟会话，而侧栏只显示分支名。

## 现状

- `packages/web-shell/client/components/sidebar/sessionTree.ts` 构建两级树
  （depth 0 父会话、depth 1 子会话），子行按页面自身的活跃度顺序排列。
- `DaemonSessionPrInfo`（`packages/sdk-typescript/src/daemon/session-pr-types.ts`）
  携带 `number`、`url`、`state`、`source`、`role`、`activity`、`issues`，
  不带任何分支名，客户端无法判断一个 PR 的目标分支。
- `GitHubPullRequest` 已带 `headRefName`；刷新用的 slim 字段集请求
  `number,url,headRefName,state`。会话 PR 链路上没有任何地方请求 `baseRefName`。
- `DaemonWorktreeInfo.baseBranch` 与 `DaemonBranchInfo.baseBranch` 已经下发到
  客户端，所以「从某分支切出」的关系今天就可推导。
- `ChatContextHeader` 渲染父会话面包屑，`SessionDetailsContent` 渲染父会话行与
  子会话数量，两者都不展示兄弟会话。

## 目标

1. 把已绑定 PR 的头分支与目标分支名下发到客户端，不新增网络调用，且不破坏本次
   改动之前写入的 sidecar。
2. 在客户端用 daemon 已下发的数据推导堆叠关系，并可选消费后续档位新增的显式
   依赖字段。
3. 以最小的信息密度代价展示关系：堆叠行上一个紧凑的栈序标记、顶栏一个标记、
   详情面展示完整链。

## 非目标

- 不新增调度器。执行先后仍由父会话、`wait_sub_sessions`、Workflow 与 Plan 承担。
- **本档**不给 `create_sub_session` 加 `dependsOn` 参数，不做 `baseRef` worktree
  切分，不改 `DaemonSessionSummary`；本档只防御性读取 `dependsOnSessionIds`。
  集成 PR 由 P1 档交付了这三项，因此该字段有真实生产者，不得当作推测性代码删除。
- 不做 stale/retarget 检测、不做上游同步卡片、不向子会话发 follow-up 同步指令。
  这些属于 P2 档。
- 不增加缩进层级。子行严格保持 depth 1。

## 改动方案

### Core：PR sidecar 上的分支 ref

`SessionPr` 新增两个可选字段 `headRefName` 与 `baseRefName`。
`isValidSessionPrRefName` 接受非空、长度不超过
`SESSION_PR_REF_NAME_MAX_LENGTH`（255）个 UTF-16 单元、且不含控制字符的字符串。
空串不是 ref：GitHub 对已删除分支会报空串，存下来会让所有这类 PR 互相匹配。

`parseSessionPrListOnRead` 按条目丢弃畸形 ref 并记入 `droppedSnapshots`，与它
对 `state`、`source`、`activity`、`issues` 的既有处理一致。一个坏 ref 绝不会
作废同文件里的其他绑定。

`toSessionPrInfo` 投影这两个字段，因此所有下发面（会话列表、ACP dispatch、
刷新路由、backfill）无需逐路由改动即可携带。

`updateSessionPrStates` 的 map 接受这两个 ref，省略即「保留已存值」，并把
「只有 ref 变化」也计为一次重写。`upsertSessionPr` 在同一 PR 重新绑定时保留
已存 ref，避免 `/review` backfill 或 shell 重绑把拓扑擦掉、要等下一轮 sweep
才恢复。

### Core：从 gh 提取 ref

- `GH_PR_LIST_FIELDS` 与 `GH_PR_LIST_FIELDS_SLIM` 增加 `baseRefName`。slim 集
  正是工作区 sweep 已在跑的那次查询，因此不增加任何调用。
- `GitHubPullRequest.baseRefName` 为可选，仅在 gh 报出非空值时写入。
- `GH_PR_VIEW_FIELDS` 与 `PrViewFields` GraphQL fragment 增加 `headRefName` 与
  `baseRefName`；`GitHubPullRequestView` 以可选字段携带两者。这条覆盖列表窗口
  之外的 PR 与显式单 PR 刷新。

### Serve：让 ref 穿过 watch 快照

`PrWatchState` 与 `PrWatchObservation` 增加这两个 ref。store 校验器拒绝空值、
超长值与含控制字符的值；序列化器写入它们；`applyObservation` 在观测省略时保留
已存值，因此 slim 列表永远不会擦掉详情视图学到的 ref。

`watchProjectionForBinding` 在 state 与 activity 之外一并返回 ref。即使 PR 已
merged/closed 也投影 ref：已合并 PR 的目标分支仍然是其堆叠子会话当初的上游。

sweep 中列表是更新鲜的来源，携带 ref 时优先；只靠 closing-issues 解析出的
窗口外 PR 没有 ref，由 watch 快照补齐。`refreshSessionPr` 在显式刷新时持久化
投影里的 ref。

会话列表的 live 合并也必须携带它们。`mergeSummaryPrs` 把 sidecar 叠加到 live
绑定上，而 sweep 只写 sidecar —— 少了这一步，活跃会话永远不会下发 ref。该合并
现在与 `state`、`activity`、`issues` 一并携带两个 ref。由于 bridge 拥有的
`SessionPrInfo` 声明尚未命名它们，这里用本地 `SessionPrInfoWithRefs` 加宽，
而不是去改那个接口。

`session-pr-refresh.ts` 的所有导入保持 static，正如其顶部注释要求：该模块不得
把动态导入带进 serve pre-listen 闭包。

### SDK：wire 类型与守卫

`DaemonSessionPrInfo` 增加这两个可选字段。`isDaemonSessionPrInfo` 用同样的长度
与控制字符规则校验（`MAX_SESSION_PR_REF_NAME_LENGTH` = 255）。
`SessionMetadataInput.pr` 因此在结构上接受它们，但 `upsertSessionPr` 不接受
ref 参数，客户端无法写入 ref —— 它们与 `issues` 一样只由 daemon 派生。

### 客户端：纯推导

`packages/web-shell/client/components/sidebar/session-stack.ts` 导出
`deriveSessionStacks(sessions)` 与 `sortSessionStackSiblings(siblings, stacks)`。

三类证据产生边，按强度排序：

1. `pr-branch` —— 该会话最新一个带 base 的已绑定 PR，其目标分支等于另一会话
   某个 PR 的头分支，且**同仓库**（repo key 从 PR url 解析，host 转小写）。
2. `worktree-branch` —— `worktree.baseBranch` 或 `branch.baseBranch` 等于另一
   会话的 `worktree.branch` 或 `branch.name`，且**同工作区**。一个索引覆盖全部
   四种配对。
3. `explicit` —— `dependsOnSessionIds` 现已是 `DaemonSessionSummary` 上的
   带类型字段，但仍在运行时校验：仅当它是非空字符串数组、且指向页面上
   **同一工作区**内可见的会话时才接受。

三类全部收集，因此一个会话可以合法地依赖两个上游。同一对会话之间用最强的证据
标注边。主干（`main`、`master`）不构成堆叠：base 指向主干的 PR 被跳过，自身
分支就是主干的会话也绝不会被索引为上游。仓库里每个会话共享主干，匹配它会把
整个工作区串成一条假栈。自环边由拒绝环的同一条可达性检查拒绝。

只有不会成环的边才被接受：若上游已能到达下游，则拒绝新增
`downstream → upstream`。因此遍历必然终止，环形输入退化成一条链而不是挂死。

建立 owner 索引前，若同一工作区内的子孙会话也把同一个 PR 绑定为 delivery，
父会话对该 PR 的绑定视为已交接：父会话不再作为该 PR 的栈 owner（仅因交接而
产生的本地 head/base 分支也同样忽略），其他活跃 PR 保持不变。无关会话对同一
PR 的重复绑定收敛为唯一规范 owner（优先同工作区，其次最小 session id），与
生命周期解析保持一致；不同 PR 复用同名分支时仍保留为不同 owner，避免掩盖歧义。

被接受的边连通的会话构成一个分量。成员数 ≥ 2 的分量用 Kahn 算法按底 → 顶排序，
同优先级时按页面自身顺序打破平局。结果把 session id 映射到
`upstreamSessionIds`、`downstreamSessionIds`、`stackPosition`（1-based，距栈底的
拓扑层深；并行分支共享同一层）、`stackSize`（总层数）与 `stackChain`（先按层深、
再按页面顺序排列）。同一条链共享顺序一致的 `stackMembers` 列表，详情链接直接
使用推导栈时的会话行。不属于任何栈的会话不出现在 map 中。

`useSessionTree` 每个会话页面只推导一次，并把 map 传给每个分组区块，因此链不会
因为某个面只渲染子集而断裂。为此 `WorkspaceSection` 以 `stackPageSessions`
传入**渲染行集合的超集**，同时仍只渲染搜索命中的行：搜索过滤前的页面（仍排除
分区隐藏的会话）并上该分区渲染的内容搜索幽灵行。端点被过滤掉的边会被拒绝，
若按可见行推导，成员会被重新编号、链会被截断，而聊天顶栏读到的仍是完整页面；
只按页面推导又会漏掉与目录行交叉链上的幽灵行。主工作区的置顶行与主树共用同一份
栈信息，其中包括主工作区首页之外的置顶会话。

### 客户端：克制的展示

- **侧栏。** `buildSessionTree` 把每个父会话的堆叠子行按底 → 顶排序，其余子行
  钉在原始下标上。子行深度仍为 1，根行保持活跃度顺序。桌面端两层堆叠行都显示一个
  非交互标记（`1/3`、`2/3`），位于行操作覆盖的 meta slot 之外，因此既不会在
  hover 时消失，也不会撑宽侧栏或增加缩进。触屏下该标记落在次级 meta 行，并且**刻意不**
  计入 `hasMobileSecondaryMeta`：仅有一个栈标记绝不能把单行手机行变成两行。
  堆叠会话几乎都带 worktree 徽章，所以那一行本来就存在；没有次级行的触屏行不显示标记。
  主树使用仅含主工作区会话的 `primaryStackSessions` 计算位置。置顶区只有
  主工作区的置顶行显示徽标。其他工作区区块各自使用本工作区的会话树。
- **会话顶栏。** `SessionStackHeaderEntry` 在标题之后（有父面包屑时在其之后）
  渲染紧凑的 `2/3` 标记。它自己持有目录订阅，因此页面刷新只重渲染这个标记，
  而不是整个 app shell。没有上游（栈底）或工作区不受信任时标记只读；只有一个
  上游时直接打开；多个上游弹出选择菜单，折叠空白后同名的项附短 ID。完整链仍在
  详情中。
- **详情卡、桌面对话框与移动端抽屉。** `SessionDetailsContent` 渲染完整链
  （`#101 ← #102 (当前) ← #103`），对工作区门允许的每个成员提供可点击跳转，
  并标出当前会话。三个挂载点都传入链路。与父会话行一致，跳转会关闭详情卡。
  每个成员的可访问名说明它会打开一个堆叠会话，可见文本仍是短标签。

新增文案：`sidebar.sessionStackPosition`、`sidebar.sessionStackCurrent`、
`sidebar.sessionStackMember`、`chatHeader.openStackUpstream` 和
`chatHeader.chooseStackUpstream`，覆盖 EN、zh-CN、zh-TW、JA、RU、AR。

## 设计决策

- **ref 只由 daemon 派生，绝不由客户端绑定。** `upsertSessionPr` 没有 ref
  参数，metadata 路由无法写入拓扑。sweep 与 watch 快照是唯一写入方。
- **ref 以列表优先于 watch 快照。** 两者都是当前的 GitHub 事实，而列表是本 tick
  刚取的。把 fetched 条目放在展开的最后即可表达优先级，无需逐字段条件判断。
- **ref 的生命周期长于 open 状态。** activity 在终态视图时清空，ref 不清空，
  因为已合并 PR 的 base 仍是其子会话当初的上游。
- **收集全部证据，用最强者标注。** 只做兜底匹配会隐藏真实的第二上游。菱形依赖
  仍是一个分量、一条拓扑链。
- **按拓扑层编号，而非一维平铺序号。** 一维序号无法表达分叉分支，只能编造一条
  会随活跃度跳动的串行顺序。位置改为 DAG 层深，因此并行兄弟显示同一层，分母为
  总层数；线性链的编号保持不变。
- **父 → 子 PR 交接。** 协调者常先开 PR 再派发子会话长期维护，导致父子都绑定
  同一 PR。子孙会话认领该 PR 后覆盖父会话对它的栈所有权，但不影响父会话其他
  PR；无关会话对同一 PR 的重复绑定收敛到确定 owner。不同 PR 复用同一分支名时
  仍分别保留，让歧义继续暴露给 retarget 提示。
- **非栈子行钉在原下标。** 字典序最小的拓扑排序会移动无关行；钉住下标让证据
  未关联的一切保持侧栏原有活跃度顺序。
- **不新增缩进层级，不新增手机行。** 标记复用父 toggle 已占的高度，触屏下加入
  已存在的行。
- **顶栏入口自持订阅。** 在 `App.tsx` 里推导会让每次目录发布都重渲染整个 shell。

## 涉及文件

Core：`services/session-pr-service.ts`、`utils/github-prs.ts`。
Serve：`server/pr-watch-store.ts`、`server/pr-watch-observation.ts`、
`server/session-pr-refresh.ts`、`server/session-list.ts`。
SDK：`daemon/session-pr-types.ts`、`daemon/session-pr.ts`。
客户端：`components/sidebar/session-stack.ts`（新增）、`sessionTree.ts`、
`useSessionTree.ts`、`SessionTreeControls.tsx`、`SessionRowMeta.tsx`、
`WebShellSidebar.tsx`、`WebShellSidebar.module.css`、
`SessionDetailsTooltip.tsx`、`SessionActionSheet.tsx`、
`components/ChatContextHeader.tsx`、`ChatContextHeader.module.css`、
`components/SessionStackHeaderEntry.tsx`（新增）、
`session-catalog/session-catalog-store.ts`、`session-catalog/session-catalog-listing.ts`、`App.tsx`、六个 i18n 目录。
预算：`packages/web-templates/src/export-html/build.mjs` 重新标定实测的
document-runtime 体积。

## 约束与风险

- **导出渲染器预算。** 侧栏与顶栏组件不在 document 入口的可达图里，但目录文案
  与目录缓存的工作区页面 peek 在。合入最新 main 后本地实测文档渲染器 JS 为
  **2,179,323 字节**（Node 24.18.1），低于 main 的 `MEASURED_DOCUMENT_RUNTIME_BYTES`
  **2,180,518**、告警线 **2,181,231** 和上限 **2,182,231**，因此构建零告警，
  保持 main 的 pin 不变。
- **TS 文件体积棘轮。** 被钉住的文件净增行保持为 0 或最小。顶栏逻辑放在
  `SessionStackHeaderEntry.tsx`，不落在 `App.tsx` 里。
- **升级后的首轮 sweep。** 每个已绑定 PR 都会在首轮 sweep 获得 ref，因此
  `updated` 会多计一次重写（每绑定一次）。断言精确计数的既有用例改为预先写入
  列表会报的 ref，以继续度量它们自己的那次变化。
- **主干排除是启发式。** 默认分支既不是 `main` 也不是 `master` 的仓库，若有
  会话 PR 的头分支正好叫那个名字，仍可能串链。另一种做法是向 daemon 索取默认
  分支，那是新字段与新调用，不在本档范围。该判定按短名进行，因此远端限定的
  主干拼写（`origin/main`、`origin/HEAD`）也一并排除。
- **单页一致缓存快照。** 读取方只读一个已缓存的活动列表页，绝不把多页拼成任何
  单页都不存在的拓扑。候选页排除归档、游标、父会话、来源 ID、仅在线分片以及
  未知的新选项。显式 `default` 列表优先，其次未限定来源（`sourceType` 未设）的
  列表，再次更完整的页与无加载错误的页，同分按稳定的查询键决胜，刷新不会切换选页。
  特定来源（`channel`/`side_task`）或特定分组（`pinned`）页处于最低层，仅当更高层
  不含该会话时才兜底。只有
  `'default'` 页把行过滤到默认来源；`sourceType` 未设的页保留所有来源，使非默认
  来源会话锚点不丢失。更完整的默认列表遇到 503 时仍保留最近一次成功的结果。
  自 `invalidateWorkspace` 后未重取的页以及实时合并失败的页永不
  提供；后台轮询保留最近落地的行。不额外发请求。
  仅在比较路径时做归一化。返回的会话行沿用查询的原始 cwd，让收件箱去重、
  跳转和删除标记使用同一个工作区键。
- **跳转失败会报错。** 标记用与父级面包屑相同的方式包装加载器，因此加载被拒时
  会给出错误提示，而不是毫无可见反应；若失败为 `session_not_found` 的 404，还会
  在会话目录里把该上游标记为已删除，不再提供这条死链。
- **栈标记预留 hover 操作区宽度。** 它紧邻 meta 槽，因此没有 PR 徽章的纯栈行也
  必须预留，否则 hover 会把标记与标题向左推移。
- **工作区身份。** 顶栏和树形徽标只使用本工作区的会话。侧栏详情仍可通过
  PR 分支关联同一仓库的不同 checkout。此回退逻辑排除属于多个工作区的会话 ID，
  并按工作区和 ID 建立索引。本地栈在自己的工作区内解析成员。
- **ACP 重绑仍会丢掉这两个 ref（后续工作，不在本档范围）。**
  `packages/acp-bridge/src/bridgeTypes.ts` 的 `SessionPrInfo` 现在已命名这两个
  ref，但 `session-control-plane.ts` 的重新绑定按显式字段重建已绑定 PR，只从
  已知条目保留 `activity` 与 `issues`。用户可见的功能不受影响：会话列表经
  `mergeSummaryPrs` 读 sidecar，每次响应都会把 ref 补回来。后续工作是在 ACP
  重绑时保留它们，与 core 里 `upsertSessionPr` 已有的做法对齐。
- **手机顶栏用会话标题换取可交互标记。** 在 `<=640px` 下，标记与返回父会话图标
  挤不出可读标题的空间，因此 `.titleLine` 在持有**真正显示**的标记时隐藏
  `.titleText`。只读标记（`1/N`，或上游工作区未受信）在该宽度下本就隐藏，不能
  连带隐藏标题：规则排除 `.stackEntryReadOnly`，否则栈底会话会同时失去标记与
  标题，只剩一行空白。
- **显式依赖按工作区限定。** 声明在另一个工作区的依赖不构成栈边，与生命周期
  解析器一致，因此标记不会显示同步卡片无法处理的栈。
- **同强度边按会话 id 决胜。** 边的取舍不再依赖目录列表位置，因此相互矛盾的
  证据（两个会话互相声明）在任何分页顺序下都解析为同一方向，且一个会话的多个
  上游顺序稳定。链自身的排序仍如上所述使用页面顺序。
- **远端限定的基线命名同一分支。** 从 `origin/feat/x` 记录的基线能匹配工作在
  `feat/x` 的上游。只去掉 `origin/` 前缀：本地分支名正当地含有斜杠。
- **远端前缀归一是启发式。** 不向 daemon 索取远端列表，就无法区分「真的叫
  `origin/feat/x` 的本地分支」与「`feat/x` 的远端跟踪 ref」，两者会归并到同一
  个键。代价是栈标签归属错误，而不是跳错会话或发错消息：导航仍打开真实会话，
  每次同步仍需人确认。

## 验证计划

- 单测：`session-stack.test.ts`（仓库作用域、主干排除、自环、空 ref、
  最新 PR 选取、四种分支配对、显式依赖、畸形依赖、两会话与三会话环、菱形、
  兄弟排序与数组同一性）、
  `session-stack.layers-and-handoff.test.ts`（扇出/扇入/菱形/非对称分叉的层深
  编号、父→子 PR 交接、重复 owner 去重、工作区隔离与 retarget 上下文归属）、
  `sessionTree.test.ts` 栈排序、
  `session-pr-service.test.ts` 分支 ref（投影、往返、按条目丢弃、拒绝写入、
  省略保留、retarget、跨仓库、重绑）、
  `github-prs.test.ts` / `github-prs.batch.test.ts` 字段集与解析、
  `session-pr-refresh.test.ts` sweep 持久化、`sessionPr.test.ts` 守卫、
  `SessionRowMeta.test.tsx` 位置与手机行密度、
  `ChatContextHeader.test.tsx` 插槽顺序、
  `SessionDetailsTooltip.lineage.test.tsx` 链与跳转、
  `SessionStackHeaderEntry.test.tsx` 导航门与目录刷新、
  `i18n.stack.test.ts` 目录 parity。
- 静态：`npm run build`、`npm run typecheck`、
  `node scripts/ts-file-size-ratchet.mjs`，以及对每个改动文件跑 prettier 与
  eslint。
- 真实环境：真实 `qwen serve` 加一个父会话与多个堆叠子会话，用真实浏览器在
  桌面与手机宽度下驱动。

## 验收标准

1. sweep 之后，已绑定 PR 的 `headRefName` 与 `baseRefName` 到达客户端；本次改动
   之前写入的 sidecar 仍能读取。
2. 堆叠行显示 `position/size`，其中 position 为 1-based 拓扑层深、size 为总
   层数（树内根行与子行，以及置顶区里的主工作区行）。并行分支共享同一层；
   根行保持活跃度顺序，堆叠子行在深度 1 按底 → 顶排列，无关子行保持原下标。
   父会话已交接给子孙会话的 PR 不再重复计数，下游解析指向子会话 owner。
   其他工作区的同 ID 置顶行不能改变会话的栈位置或详情跳转目标。
3. 没有其他次级 meta 的手机行保持单行。
4. 顶栏直接打开单个上游，多个上游提供选择菜单，没有上游或工作区不受信任时只读。
5. 详情卡、桌面对话框与移动端抽屉展示完整链，并可跳转到任何被允许的成员。
6. 环形依赖输入既不挂死也不丢行。
7. build、typecheck、棘轮、lint 与聚焦套件全部通过。

## 待决问题

- 主干排除是否应改为向 daemon 索取仓库默认分支，而不是写死 `main` 与 `master`？
  暂缓：需要新增一个下发字段。
