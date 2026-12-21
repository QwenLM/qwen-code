# Web Shell PR 关注信号

**状态：** 已实现 —— 于 2026-12-03 随 #18887（`2e88527e66b`）合入
**日期：** 2026-12-01

**English version / 英文版本：** [2026-12-01-web-shell-pr-attention-signals.md](2026-12-01-web-shell-pr-attention-signals.md)

## 背景

Web Shell 会话列表目前展示绑定 PR 的编号和生命周期状态（`open`、`merged`、`closed`）。daemon 默认每五分钟刷新这些状态，但开发者仍须打开 GitHub 才能回答四个常见问题：PR 是否冲突、CI 是否失败、是否有人评论、远端 head 是否变化。

现有两条数据路径已经覆盖部分需求。会话 PR 刷新把绑定侧生命周期状态持久化并投影到会话列表；daemon PR watch 保存按 PR 的观察值（`headSha`、CI 聚合、可合并性、失败检查），再把变化转换为可选的提示词投递。watch 是变迁检测器而不是 UI 读模型：首次观察刻意静默，`pending`、`delivered`、`served` 描述提示词投递而非当前健康状态或用户已读状态。GitHub 评论监视是另一条独立路径，其游标同样表示投递而不是 Web Shell 确认。

## 目标

1. 在 Web Shell 会话列表的 GitHub PR Badge 上显示当前冲突和 CI 失败信号。
2. 相对每个会话的确认基线显示远端 head 与新评论信号，不把它们与 PR 绝对状态混淆。
3. 复用 daemon 现有的按 PR 观察、所有权、轮转、去重和失败隔离机制，不让浏览器或每个会话各自轮询 GitHub。
4. 通过既有会话列表缓存失效和 catalog revision 路径发布观察变化。
5. 保持旧 sidecar、旧 watch 文件、Aone 行为、评论投递行为以及默认无提示词订阅的行为。
6. 在触屏、键盘和窄视口下保持 Badge 可用，并提供新鲜度与失败检查详情。

## 非目标

- 不改 GitLab 或 Aone 观察。它们的现有会话 PR 刷新路径保持不变，在各自适配器设计之前不暴露关注快照。
- 不引入 webhook、实时送达保证，也不改变现有五分钟默认刷新间隔。
- 不提供精确未读评论数或跨设备已读同步。
- 不新增提示词动作模板、自动 PR 验证或自动冲突解决。
- 不在没有第二个 provider 消费者时提前搭建通用多 provider 抽象。
- 不把远端 head 信号当成本地 checkout 落后的证明；它表示尚未确认的远端变化，也可能来自用户自己的 push。

## 变更方案

### 1. 分离当前观察与变迁投递

只要会话 PR 刷新计时器运行且存在绑定 GitHub PR，就执行观察。现有 host 白名单、每 workspace view 上限、轮转窗口、跨 workspace 去重、截止时间和失败隔离保持不变。`QWEN_SESSION_PR_REFRESH_MINUTES=0` 仍同时关闭观察和生命周期刷新。

提示词投递继续由 `serve.sessionPrWatch.events` 或废弃的 channel 别名独立门控。无订阅事件时构建观察依赖不得启用 drain、投递旧 pending、唤醒会话或生成变迁。为避免共享同一 `HOME` 且主工作区不同的多个未配置 daemon 之间或与已配置订阅的 daemon 发生锁竞争，无订阅 daemon 将 UI 观察写入按主工作区 cwd 哈希隔离的目录（`serve/pr-watch-ui/<hash of primary cwd>`），且仅在覆盖完整时（工作区非空、无 draining/transitioning 条目、无 partial 绑定扫描）清理已解绑的过期 watch 文件；已配置订阅的 daemon 继续共享 `serve/pr-watch`。运行期在有订阅与无订阅之间切换目录时，daemon 立即释放旧目录中本进程已持有的 `owner.pid`，并按状态文件逐个抑制变迁检测，直到该文件自身完成切换后的首次刷新。抑制以文件为键而非以 tick 为键：每工作区 view 上限、共享的半周期截止时间与 view 失败都可能让部分文件在切换那一 tick 未被刷新，这些文件在后续 tick 仍保持静默，因此绝不重放空档期变化。两个生产者（view 扫描与 listing 写入）共享同一待刷新集合，集合绑定到目标 watch 目录并在目录不匹配时重算；完整 view 在持久化刷新后移除对应键，而 slim listing 写入仅在建立首个基线时才解除抑制。移除 view 选择和 listing 记录中原先的 `events.size === 0` 快捷跳过以支持观察；空事件集合仍传给变迁检测，因此不记录提示词事件。

### 2. 扩展按 PR 观察快照

现有 PR watch state 保留全部变迁字段，并增加可供 UI 使用的观察数据：

- `detailObservedAt`：最近一次成功的完整详情观察，区别于 slim 生命周期 listing 的 `observedAt`。
- `commentsObservedAt`：最近一次成功的完整评论与行内线程查询时间；评论读取失败或遇到缺少 `reviewThreads` 的部分/schema 漂移载荷时均不推进，从而明确区分「没有评论/线程」「从未读取」与「读取失败/不完整」。
- `isDraft`：GitHub 上报的草稿状态（转为 ready for review 后清除；生命周期 `state` 仍保持 `open`）。
- `mergeableObserved`：最新原始解释，包含 `unknown`。现有保留型 `mergeable` 仍是边沿检测基线；新 head 的 mergeability 还是 `UNKNOWN` 时，不把旧值展示成新值。
- `mergeStateStatus`：GitHub 服务端权威合并门禁状态（`behind`、`blocked`、`clean`、`dirty`、`draft`、`has_hooks`、`unknown`、`unstable`）；当视图未返回该字段时显式清除，确保旧的 `clean` 绝不跨提交滞留。
- `failingChecks`（最多 5 条经控制字符清洗的检查名）与 `failingChecksTotal`（超过上限时的去重总失败数）。
- `reviewDecision`：`approved`、`changes_requested` 或 `review_required`。
- `approvedBy`（最多 5 个经清洗的去重批准人登录名，按批准时间倒序）与 `approvedByTotal`（超过 5 人上限时的去重总批准人数），复用既有 GraphQL 评论查询中的 `latestOpinionatedReviews(last: 20)` 读取。评论查询失败或载荷省略 `latestOpinionatedReviews` 时保留旧值；成功读取且无有效 `APPROVED` 评审时清除，并以 `[]` 落盘，使投影能把它与「从未得知批准人」的快照区分开。
- `changesRequestedBy`（最多 5 个经清洗的去重 `CHANGES_REQUESTED` 评审人登录名，按提交时间倒序）与 `changesRequestedByTotal`（超过 5 人上限时的去重总人数），复用同一条 `latestOpinionatedReviews(last: 20)` 连接并沿用相同的保留/清除（`[]` 与缺失区分）语义。
- `latestComment`：最新可见评论摘要（`id`、`createdAt`、可选 `author`）。评论读取失败保留旧摘要与旧 `commentsObservedAt`；成功读取推进 `commentsObservedAt` 并在无可见评论时清空 `latestComment`。
- `unresolvedReviewThreads`、可选 `unresolvedReviewThreadsTruncated`、可选 `unresolvedReviewThreadAuthors`（最多 5 项 `{ author, count }`，按线程数降序、同数按登录名字典序）与可选 `unresolvedReviewThreadAuthorsTotal`（不同发起人超过 5 人时的总人数）：有界窗口（`reviewThreads(last: 100)` 配合 `comments(first: 1) { nodes { author { login } pullRequestReview { state } } }`）内未解决的已提交行内评审线程数及发起人分布（过滤 `PENDING` 草稿评审线程）；当计数大于 0 且存在更早分页（`pageInfo.hasPreviousPage`）时标记 `unresolvedReviewThreadsTruncated: true`。评论查询成功且全部已解决（0 条）时清除（无可识别发起人登录名时省略作者列表）；查询失败时与 `commentsObservedAt` 一并保留旧值。当 `hasPreviousPage === true` 且 `count === 0` 时刻意清零而不保留旧计数或永久阻断 `ready_to_merge`：GitHub 无法删除历史评审线程，若保留旧值或持续阻断，超过 100 条且已全部解决的长 PR 将永久挂警或永远无法显示可合并。在开启会话解决门禁的仓库中，若 100 条窗口之外仍有未解决线程，GitHub 自身的 `mergeStateStatus` 仍会保持 `blocked`；在**未开启该 ruleset** 的仓库中，早于最近 100 条的未解决线程属于有界窗口的已知提示级残余权衡，窗口读数会归零。

现有完整详情 view 零额外配额地提供 head SHA、草稿状态、CI 状态、失败检查名/总数、评审结论、mergeability 与 `mergeStateStatus`。同一条有界 GitHub GraphQL 评论查询（`comments(last: 1)`、`reviews(last: 20)`、嵌套 `comments(last: 10)`，以及 `reviewThreads(last: 100)` 配合每条线程的 `comments(first: 1)` 评审状态探测，最多约 421 节点）在单次请求中同时覆盖 conversation 评论、已提交 review 正文、属于已提交 review 的行内评论，以及未解决已提交行内评审线程计数。review 的 `body` 仅在内存中用于忽略空正文 approval，从不返回或持久化。pending review、空 approval、编辑和删除评论造成的时间变化不产生新评论活动或未解决线程数。在可见条目中按 `(createdAt, nodeId)` 确定性地选出最新项。

评论查询失败不丢弃本次成功的 CI/冲突/评审/head 观察；保留之前的评论摘要与 `commentsObservedAt` 并记录日志，前端据此展示评论滞后/不可用提示，而不把缺失数据当成零活动。

### 3. 向每个绑定投影只读活动快照

非法恢复或 rehydrate 的会话 PR sidecar 仍原样接受旧条目；有效条目可新增可选 `activity`：

- `observedAt`
- 可选 `commentsObservedAt`
- 可选 `headSha`
- 可选 `isDraft`
- 可选 `mergeable`（`mergeable`、`conflicting` 或 `unknown`）
- 可选 `mergeStateStatus`（`behind`、`blocked`、`clean`、`dirty`、`draft`、`has_hooks`、`unknown` 或 `unstable`）
- 可选 `checks`（`none`、`passing`、`failing` 或 `pending`）
- 可选有界 `failingChecks`（最多 5 条经清洗检查名）
- 可选 `failingChecksTotal`（超过 5 条上限时的去重总失败数）
- 可选 `reviewDecision`（`approved`、`changes_requested` 或 `review_required`）
- 可选有界 `approvedBy`（最多 5 个经清洗的去重批准人登录名，按批准时间倒序）与可选 `approvedByTotal`（超过 5 人上限时的去重总批准人数）
- 可选有界 `changesRequestedBy`（最多 5 个经清洗的去重 `CHANGES_REQUESTED` 评审人登录名，按提交时间倒序）与可选 `changesRequestedByTotal`（超过 5 人上限时的去重总人数）
- 可选 `latestComment { id, createdAt, author? }`
- 可选 `unresolvedReviewThreads`（正整数 `1..10_000`）、可选 `unresolvedReviewThreadsTruncated`（仅在同时存在 `unresolvedReviewThreads` 时可为 `true`）、可选有界 `unresolvedReviewThreadAuthors`（1..5 项 `{ author, count }`，仅在同时存在 `unresolvedReviewThreads` 时出现）与可选 `unresolvedReviewThreadAuthorsTotal`（不同发起人超过 5 人时的总人数，仅在同时存在 `unresolvedReviewThreads` 时出现）

现有会话刷新把成功落盘的完整 watch 快照复制到匹配的开放会话绑定，并对外部仓库、超列表窗口或仅含 issues 的 PR 双向传播 watch 观测到的生命周期状态（reopen 后恢复 `open` 并附带 `activity`，`merged`/`closed` 不附带 `activity`）。绑定 URL 校验仍是必要条件；watch 条目不得改变绑定 URL 或写入另一个仓库，外部仓库 PR 也不得继承同编号本仓 PR 的生命周期状态（同编号跨仓绑定分别独立提交）。从未得知批准人或修改请求人的 watch 快照（刚切换的新 watch 目录、此后评论读取一直失败，或字段出现之前写下的文件）保留 sidecar 的 `approvedBy`/`approvedByTotal` 与 `changesRequestedBy`/`changesRequestedByTotal`；携带 `[]` 的快照则清除它们。同样，更旧或未观测评论的刷新会原子保留 sidecar 的整组评论派生切片（`commentsObservedAt`、`approvedBy`/`approvedByTotal`、`changesRequestedBy`/`changesRequestedByTotal`、`latestComment`、`verification`、`unresolvedReviewThreads`/`unresolvedReviewThreadsTruncated` 与 `unresolvedReviewThreadAuthors`/`unresolvedReviewThreadAuthorsTotal`），ACP bridge 与 Web Shell 头栏同步合并也会在 `commentsObservedAt` 推进时完整搬运该切片。只有 slim 的刷新保留旧 activity，且绝不推进 `activity.observedAt`。merged/closed 徽章不显示历史 activity 的关注信号。

`updateSessionPrStates` 在未提供新快照时保留 activity，仅在同一个规范化 PR 上更新。Provider 读取失败因此保留最后已知观察和原时间戳，而不是变绿。现有缓存失效与 `markSessionCatalogChanged()` 同时覆盖 activity 变化。

SDK、ACP bridge、host、会话列表合并及运行时校验同步镜像可选字段。bridge 判断 PR 元数据是否变化时比较 activity 内容，否则生命周期状态相同的 live 更新会被静默丢弃。

### 4. 确认基线保存在客户端本地

Web Shell 按 `sessionId` 与规范化绑定 URL（自动剥离 `/files`、`.diff`、`.patch` 等子路径）在 local storage 保存确认基线，并在模块级按 ack 版本缓存解析结果以避免每次渲染重复解析。值只含最近确认的 head SHA、最新评论身份/时间以及评论基线建立标记，不含 CI 或 mergeability 事实。

首次看到 activity 快照时，以当前 head 和最新评论静默建立基线；历史 head 和评论积压不产生提醒。若首次观察时评论查询失败（`commentsObservedAt` 缺失），后续恢复后会对创建时间不晚于首次基线的历史评论静默回填基线，对真正晚于首次基线的新评论正常告警。后续不同 head 产生「远端更新」；更新的 `(createdAt, id)` 评论产生「新评论」；删除更新的评论不会使基线倒退。打开 PR 即确认当前展示的 head 和最新评论。新的 push 不隐式表示 head 已同步：Badge 含义是「尚未确认的远端变化」，不是「必须 pull」。

存储读写失败（含 `getItem` 仍返回 `null` 而 `setItem` 抛出 `QuotaExceededError` 的场景）会将当前标签页切换到内存后备存储，使确认继续可用且不阻塞渲染。由于初始基线在会话/PR 首次看到 `activity` 快照后的 post-paint effect 中写入，如果会话首屏渲染时尚无 `activity`、随后在页面打开期间 daemon 完成了首次完整观察，该首次快照中已存在的评论会被刻意吸收进初始基线，而不触发首次加载积压提醒。确认刻意限定在当前 Web Shell 浏览器 profile，不跨设备同步。不新增元数据写 API，因此客户端不能伪造 daemon 派生观察。

### 5. 渲染紧凑关注信号

`SessionPrBadge` 接收 session ID，在现有 PR 编号和生命周期图标旁通过共享的 `<PrAttentionSignals>` 只显示需要处理或进行中的信号：

- 草稿态：当 `isDraft` 为真或 `mergeStateStatus` 为 `draft` 时，在 `SessionPrStateIcon` 中以低饱和灰色 `GitPullRequestDraft` 图标替换开放 PR 图标（不增加横向宽度）并附加「草稿」状态标签；
- 冲突：可见的危险警示三角图标（`TriangleAlert`）与无障碍标签；
- CI 失败：可见危险叉号图标（`CircleX`）、准确失败总数（超过 5 项使用 `failingChecksTotal`），并在图例详情中列出前 5 项失败检查及省略条数；
- 检查待完成：当 `checks` 为 `pending`（涵盖运行中、排队、等待及尚未上报的预期检查）且无失败检查时，显示静态低饱和的虚线圆点图标（`CircleDotDashed`，不使用旋转动画，以如实反映 5 分钟快照时效并避免与会话或 autofix 运行指示冲突），并在图例详情中配对展示「检查待完成」；
- 未解决行内评论：可见琥珀色消息警示图标（`MessageSquareWarning`）加精确未解决数（超 100 条窗口时显示 `N+`）；区别于客户端本地未读的新评论蓝点，该指标反映客观 PR 状态，点开 PR 后不会消失，直到行内线程被 resolve。当后续评论查询失败时，保守保留上次已知计数并伴随评论滞后提示，不静默归零；
- 可合并：当非草稿、`mergeStateStatus` 为 `clean` 或 `has_hooks`、具备新鲜的评论/线程观测（存在 `commentsObservedAt` 且 `>= observedAt`），且不存在冲突、CI 失败/运行中、`changes_requested`、`review_required` 或未解决行内评论时，显示绿色圆圈勾选图标（`CircleCheck`）。要求新鲜评论观测可确保从未读过评论或评论读取失败（在未启用会话解决门禁的仓库中可能漏掉新开行内讨论）时绝不误亮绿色可合并标。在紧凑徽章上，`ready_to_merge` 会收敛替代独立的 `approved` 图标以避免两个绿标拥挤侧栏，而图例详情中仍同时保留「可合并」与「已批准」；
- 评审结论：`approved` 显示绿色审阅人勾选图标（`UserCheck`，当 PR 尚未满足 `ready_to_merge` 时显示在徽章上，例如还差更多审批、必需检查或新鲜评论观测）、`changes_requested` 显示琥珀色文档 diff 图标（`FileDiff`）（`review_required`、`behind` 以及无其他明确阻断原因时的 `blocked` 合并规则——同样要求新鲜评论观测，避免把未读到的未解决线程误归因——仅出现在图例详情中，避免徽章过载）。`@login` 批准人名单只在 `reviewDecision` 为 `approved`，或为 `review_required`（部分批准，此时仅出现在图例详情、不进入无障碍标签）时渲染；`changes_requested` 或结论缺失时隐藏，因为该名单只会被之后的评论读取替换，否则可能比它所描述的批准活得更久；
- 新评论：可见带未读点的消息气泡图标（`MessageSquareDot`），详情中给出最近作者与本地化相对评论时间；
- 远端更新：可见提交图标（`GitCommitHorizontal`），详情中给出短 head SHA。

为让每个图标无需猜测即可读懂，`SessionPrBadge` 使用共享的 Radix `Tooltip` 原语包裹链接（200ms 延迟、允许指针移入图例滚动、响应 `SidebarHoverSuppressionContext`、不再重复挂原生 `title`），弹出结构化的 `<PrAttentionDetailList>` 图文对照清单：每行以与徽章完全相同的图标和颜色配对本地化含义、失败检查列表、评论作者与相对时间、短 head SHA、本地化相对完整观察时间，以及评论暂不可用或滞后提示。徽章图例与 `SessionDetailsTooltip` 均将内层滚动容器高度约束在 Radix 计算的可用视口高度内，确保超长失败检查名不会将后续信号和同步时间挤出屏幕，且支持滚轮滚动查看全部条目。徽章图例与 `SessionDetailsTooltip` 在指针悬停与键盘聚焦之间双向互斥，任意时刻仅保留一个浮层（包括经 Tab 聚焦徽章后再悬停同行或其他会话标题的场景）。mergeability 为 `unknown`、CI passing/none、缺少 activity 或 PR merged/closed 时不显示信号。触屏布局继续展示 PR 编号和生命周期图标；紧凑模式仅缩小 `.attentionItem svg`，保持生命周期图标为 12px。

组件测试覆盖旧 Badge、每种信号、徽章与图例图标一致性、双浮层避让、首次基线、确认、后续活动、评论删除顺序、`merged`/`closed` 抑制和恶意 URL。`SessionDetailsTooltip`（含移动端 Sheet）在每条绑定 PR 行下方直接展开共享的 `<PrAttentionDetailList>`，桌面悬停与触屏详情无需二次悬停即可读懂全部信号，并在打开时同步确认。

## 实施顺序

1. Core activity 类型/解析及 GitHub 最新评论查询。
2. Observation/store/refresh 修改与会话 sidecar 投影，补齐 catalog diff/merge 接线。
3. SDK 与 UI 字段传播。
4. Badge 确认与渲染，再接 mock-daemon E2E 与截图。

每一步都保持现有 Aone、GitLab 行为不变，并在进入下一步前跑完聚焦测试。

## 测试与验证

### 单元测试

- Core sidecar 校验、往返、保留、同 URL 更新和 catalog 投影。
- GitHub GraphQL 的 conversation、review 正文、行内、空、pending review、非法节点和删除顺序场景；显式 host 转发与 CLI 错误映射。
- Watch schema 向后兼容、详情时间、`UNKNOWN` mergeability、评论读取失败保留、成功空结果清空，以及无事件观察但不 drain。
- 会话刷新投影与无变化时的 catalog 行为。
- SDK/ACP/live-list 运行时解析和 activity 变化识别。
- Badge 渲染、本地确认、键盘/触屏无障碍和无 activity 场景。

### E2E 测试

mock daemon 提供绑定 GitHub PR 的会话和可变 activity。桌面场景验证首次静默基线、更新后的冲突/CI/评论/head 信号、详情、确认及再次变化。触屏场景验证窄视口下 PR 编号、生命周期和关注图标仍可见可操作。daemon 侧测试使用真实 sidecar 文件与注入的 GitHub CLI 夹具，不依赖真实 GitHub 流量。

### 构建与静态门禁

运行聚焦 package 测试、Web Shell Playwright 场景、`npm run build && npm run typecheck`、格式检查、改动文件 lint 和 diff-format 检查。实现演进时检查两份设计文档结构同步。

## 约束

- 浏览器不接触 GitHub 凭据，也不直接调用 GitHub。
- serve pre-listen 快路径不静态导入新的 provider 代码。
- 评论查询保持有界，并留在现有按 PR 轮转/去重预算内；测试显式记录新增请求，确保成本可见。
- 不把 pending/delivered/served 变迁字段复用为 UI 已读标记。
- 未知、不可用和不支持的观察不能展示成健康状态。
- 最后已知快照保留原观察时间；后续读取失败不得制造新鲜度假象。
- 不回退或格式化本功能文件之外的用户现有改动。

## 演进记录

- **2026-12-01：** 初版设计；用户决定将 GitLab/Aone 适配后置，本轮仅限 GitHub。
- **2026-12-01：** 复用既有 `gh pr view` 请求零额外配额地补充 `reviewDecision`（`approved`、`changes_requested`、`review_required`），并加入 `localStorage` 受限时的内存确认后备。
- **2026-12-02：** 新增 `failingChecksTotal` 在保留悬停前 5 项上限的同时展示精确总失败数（并标注省略项数）；将侧栏关注信号文案隔离进 transcript-stub 避免增加 HTML 导出体积；补齐 live bridge 同 PR 重绑保留 `activity`、修复 `QuotaExceededError` 内存后备读路径，并将 GraphQL `owner`/`repo` CLI 参数从类型推断 `-F` 改为原始字符串 `-f`。
- **2026-12-03：** 随 #18887（`2e88527e66b`）合入 `main`。为 watch 到 sidecar 的投影与前端远端 head 比较补充观测顺序守卫（采用 `>=` 以确保等时间戳的 head 变更仍能提醒，而严格更旧的投影保持静默），将切换抑制集合绑定到目标 watch 目录，桌面端左键确认改为经外部链接 opener 完成回调（`onOpened`）门控，并在 512 UTF-16 码元上限内按完整码点边界截断清洗后的检查名。非阻塞评审建议、延后硬化项以及 GitLab / Aone Code 适配器由 #19065 跟踪。
- **2026-12-04：** 针对合入后反馈优化图示可读性：替换易歧义图标（冲突改用 `TriangleAlert`、需要修改改用 `FileDiff`、已批准改用 `UserCheck` 以区别于 CI 通过、新评论改用 `MessageSquareDot`），将 `SessionPrBadge` 上延迟慢的原生 `title` 替换为共享低延迟 Radix `Tooltip` 图文对照清单（`<PrAttentionDetailList>`）并与 `SessionDetailsTooltip` 联动避让，同时在 `SessionDetailsTooltip`（桌面浮卡与移动端 Sheet）的每条 PR 行下方直接展开同一份图文详情清单。
- **2026-12-08：** 随 #19503（`098781c3f3e`）合入 `main`。零额外 GitHub API 配额地补齐待完成检查状态（`activity.checks === 'pending'`）：在侧栏徽章上以静态低饱和 `CircleDotDashed` 图标呈现，并在徽章图例与 `SessionDetailsTooltip` 中同步展示对应条目，使开发者无需点开 GitHub 即可区分待完成检查与已落定/已批准可合的 PR，同时避免在 5 分钟快照上使用旋转动画造成误导。
- **2026-12-08（跟进）：** 将五种语言的待完成检查文案统一对齐为 `Checks pending` / 「检查待完成」（准确涵盖排队、等待、预期上报与运行中检查，并将 `GitHubPrsDialog` 的简/繁体文案同步对齐），并将 Playwright 无动画守卫扩展为覆盖叶子 `<svg>`、`[data-pr-signal="ci_pending"]` 容器、`[data-web-shell-pr-attention]` 信号组与徽章链接四层全链路的 `animationName === 'none'` 校验。
- **2026-12-09（跟进）：** 将三份形状已分叉的静态图标探测拷贝收敛为一个共享 helper：从图标起逐级向上遍历到各渲染点自己的边界选择器，使三处渲染点共用同一条规则，而不再各自维护层级清单。徽章遍历到徽章链接，tooltip 图例遍历到 tooltip body，会话详情列表遍历到明细列表根；遍历止于 Radix tooltip content 节点之下，因为该节点带有有意的 enter/exit 动画。helper 同时在未触达边界时失败，避免容器改名后覆盖面被静默缩小。
- **2026-12-08：** 零额外 GitHub API 请求地补齐未解决行内评审线程计数（在现有 GraphQL 评论查询内并入 `reviewThreads(last: 100)`，跳过 `PENDING` 草稿评审线程并支持 `N+` 截断提示）以及结构化可合并/草稿状态（在现有 `gh pr view` 中并入 `mergeStateStatus` 与 `isDraft`）。刻意不通过扫描评论正文关键词（如 "Merge Ready"）驱动状态灯，以避免过期评论造成虚假绿灯及单仓规则耦合；改由 GitHub 权威 `clean`/`has_hooks` 门禁状态叠加本地阻断项守卫派生 `ready_to_merge`，紧凑徽章上自动收敛替代 `approved`、详情清单保留完整信息，无其他明确阻断原因的 `blocked` 与 `behind` 仅展示于详情清单，草稿 PR 复原为灰色 `GitPullRequestDraft` 状态图标。
- **2026-12-09：** 随 #19564（`b35b1253282`）合入 `main`。跟进 #19564 评审与验证发现：为 `isMergeReady` 与无其他明确阻断原因的 `isMergeBlocked` 补齐新鲜评论/线程观测门控（存在 `commentsObservedAt` 且 `>= observedAt`），使从未观测或评论滞后的快照保持保守而不当作 0 条未解决线程；从派生状态 `PrAttentionState` 移除无人读取的 `mergeStateStatus`；将持久化与协议层的 `unresolvedReviewThreadsTruncated` 类型声明收窄为字面量 `true` 以与全部运行时校验保持一致；并在单测中固定未截断正整数计数形态（不带截断标记的未解决线程数）、`isDraft` bridge 往返与截断标记清除。
- **2026-12-09（合入后跟进）：** 闭合 #19564 遗留的非阻塞 P3 评审注记：`detectPrTransitions` 现要求具备有限的 `unresolvedReviewThreads` 观测后才推进 `commentsObservedAt`，使携带 `latestComment` 却省略 `reviewThreads` 的部分或 schema 漂移载荷保留既有新鲜度时间戳与未解决线程数，避免在未读到线程数据时对 `CLEAN` PR 误亮「可合并」。
- **2026-12-11：** 零额外 GitHub API 请求地在既有 GraphQL 评论查询中并入 `latestOpinionatedReviews(last: 20)`，采集当前有效批准人登录名（`approvedBy`，最多 5 个按批准时间倒序的去重登录名，超过上限时附带 `approvedByTotal`）。刻意不靠脆弱的跨仓启发式规则猜测机器人与真人（例如 `qwen-code-review-bot` 这类 machine user 的 GraphQL `__typename` 仍是 `"User"`），而是保持紧凑徽章图标不变，在共享详情清单（徽章 Tooltip、桌面详情浮卡、移动端底部抽屉及无障碍标签）中直接列出 `@login` 批准人名单，让开发者一眼看清是谁批准了 PR。名单只在 GitHub 自身结论仍计入批准时渲染（`approved`，或部分批准时的 `review_required`）；观测到零批准的读取以 `[]` 落盘，使投影不会把它与从未得知批准人的快照混淆；解析器与 watch 通过同一个共享清洗器清理登录名。
- **2026-12-21：** 将同样的零额外请求审阅人归属扩展到 `changes_requested` 与 `unresolved_threads`。复用既有 `latestOpinionatedReviews(last: 20)` 连接采集有界 `changesRequestedBy` / `changesRequestedByTotal`，并在既有 `reviewThreads(last: 100) { nodes { comments(first: 1) } }` 探测内仅追加标量 `author { login }` 采集有界 `unresolvedReviewThreadAuthors` / `unresolvedReviewThreadAuthorsTotal`（零额外 GraphQL 连接与 API 调用）。`derivePrAttention` 将 `changesRequestedBy` 门控在 `reviewDecision === 'changes_requested'`、将 `unresolvedReviewThreadAuthors` 门控在 `unresolvedReviewThreadsCount > 0`。共享详情清单（`PrAttentionDetailList`、`SessionDetailsTooltip`、`SessionPrBadge` Tooltip、移动端 `SessionActionSheet` 与无障碍标签）在两项信号下直接渲染 `@login` 副行：单发起人完整覆盖未截断线程时省略冗余计数，多人、存在匿名/已删账号或分页截断时保留按人计数与省略人数，老快照零占位。同时补齐 `acp-bridge` 与 Web Shell `mergePrActivity` 在 `commentsObservedAt` 推进时原子搬运整组评论派生归属切片。
