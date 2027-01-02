# 子会话 Stack 生命周期信号与人确认的级联同步

[English](2026-12-13-sub-session-stack-lifecycle.md) | [简体中文](2026-12-13-sub-session-stack-lifecycle.zh-CN.md)

状态：已在 Web Shell 客户端实现。仅本地验证，未开 PR。

## 问题

子会话可以各自拥有一个 worktree 和一个合并请求。这些交付单元构成 Stack：
PR B 的目标分支就是 PR A 的 head 分支。Web Shell 单独展示每个 PR，
不展示它们之间的关系。

有两类事件会静默破坏 Stack：

1. 上游 PR 合入。下游 PR 的目标分支不再承载这份工作。
2. 上游 PR 观测到的 head 与下游记录的创建基线不同；仅凭快照无法确定祖先关系。

这两类事件人都看不到。而不做检查就 rebase 的 Agent，还可能 force-push
覆盖掉评审中的工作。

## 现状

- worktree 隔离会在 `DaemonSessionSummary` 上记录 `worktree.branch`、
  `worktree.baseBranch` 与 `worktree.baseCommit`。
- PR 绑定会在 `DaemonSessionPrInfo` 上记录 `state` 与 `activity`。
- 侧栏会话树把子会话连回父会话，但不建模兄弟会话之间的 Stack 边。
- `POST /session/:id/sub-sessions` 把 prompt 投递给另一个会话。launcher
  拒绝会话给自己发消息（`packages/cli/src/serve/create-sub-session.ts`，
  "A session cannot send a message to itself."）。

## 目标

- 为下游会话推导确定性的生命周期状态。
- 只在证据支持时展示紧凑信号。
- 在人确认之后，向下游会话发送结构化同步 prompt。

## 非目标

- 不改后端、daemon 协议与 SDK。
- 不自动 rebase、push 或 retarget PR。
- 不做执行顺序调度器。这件事由父会话及其工具承担。

## 共享契约的消费方式

相邻的两个分档会往共享类型上加字段。本分档通过本地可选接口读取它们，
因此在那些分档落地之前、之中、之后都能编译并运行：

```ts
export interface StackPrInfo extends DaemonSessionPrInfo {
  headRefName?: string;
  baseRefName?: string;
}

export interface StackSession extends DaemonSessionSummary {
  dependsOnSessionIds?: readonly string[];
}
```

字段缺失只会去掉一档证据，绝不会产生告警。

## 上游解析

`resolveStackUpstream(sessions, target)` 只在同工作区会话中查找，并排除
target 自身。按顺序应用三档证据：

1. **PR ref。** target 的基线取自它**最新一个真正公布了 `baseRefName` 的交付
   绑定**（不论状态）——「优先取 open」可能命中一个更新的、根本没有基线的绑定。
   该基线与候选的**每个**交付绑定比对，而不只是候选「优先取 open」的那一个：
   若某会话在 target 所基于的分支上有一个已合入 PR，同时在另一分支上有更新的
   open PR，这条边仍归它所有，且生命周期按真正命名这条边的绑定来判定。
   两个 PR URL 必须解析到同一个仓库。仓库键取自 `/pull/<n>` URL 的
   `host/owner/repo`，HTTP 与 HTTPS 写法视为同一仓库，接受尾随的 `/files`、
   `/commits` 子路径并拒绝畸形后缀。两条选取规则共用同一仓库键与 URL 写法规则，
   因此同工作区的 PR 绑定解析一致。两个仓库里同名的分支绝不会跨仓匹配。
2. **Git 基线。** target 的 `worktree.baseBranch` 或 `branch.baseBranch`
   等于候选的 `worktree.branch` 或 `branch.name`。
3. **显式依赖。** `dependsOnSessionIds` 包含候选会话 id。去重并剔除自身后
   仅声明一个同工作区上游时，该上游的唯一交付绑定在排除 review/verify 且
   有效仓库与所有下游交付一致时提供阻塞。多上游或缺失兄弟不暴露 PR 或会话阻塞。
   纯依赖边绝不触发 stale、改目标或同步提示。终态 PR、旧状态与仓库规则见
   [Web Shell：单一会话依赖（A1）](web-shell-stack-a1.zh-CN.md)。

分支比较的两侧都会去掉开头的 `origin/`，因此从远端跟踪 ref 记录的基线与上游的
短头分支命名同一分支。只去掉该前缀：本地分支名正当地含有斜杠（`feat/lower`）。

同一档内的并列按最小会话 id 决出。结果不依赖目录列表的顺序。

`source === 'review'` 的绑定绝不定义边。那种绑定是会话评审过的 PR，
不是它自己的交付物。

### 防环

`collectStackDownstream` 在侧栏为展示而断环之前，遍历锚点所在工作区内所有
PR、Git 和显式依赖边。所有可达的上游均从同步队列排除。即使多种证据混合
成环，结果也不受会话 ID 排序影响。

## 生命周期状态

`deriveStackLifecycle` 返回一个状态。下表顺序即优先级顺序。分支边两端
已经绑定但缺少状态的旧 PR 均按 `open` 处理。

| 状态                       | 证据                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `upstream-merged-retarget` | 上游 PR 为 `merged`，下游仍在途，且其 PR 仍以该上游分支为基线（或未公布基线）。                                                                                                                  |
| `upstream-updated-stale`   | 下游仍在途，上游 PR 为 `open`，上游 `activity.headSha` 与下游基线提交都是合法 id，且两者不相等。                                                                                                 |
| `upstream-blocked`         | 下游仍在途，且上游报告 `checks === 'failing'`、`reviewDecision === 'changes_requested'`、`mergeable === 'conflicting'`、`hasTurnError`、`isWaitingForPermission` 或 `isWaitingForUserQuestion`。 |
| `up-to-date`               | 上游 PR 为 `open`，两个 id 合法且相等，且没有阻塞项。                                                                                                                                            |
| `unknown`                  | 其余情况。                                                                                                                                                                                       |

三条规则保证信号诚实：

- **不伪造 stale。** id 缺失或格式非法一律得到 `unknown`。接受的 id 形态是
  7 到 64 位小写十六进制。一个 id 是另一个的前缀即视为同一提交，因为 Git
  接受缩写 id。
- **阻塞项始终可见。** `blockedReasons` 在任何状态下都会填充。PR 活动仅在
  绑定为 open 或缺少状态的旧绑定时贡献阻塞；已合入或已关闭的 PR 不会贡献旧的
  检查或评审阻塞。因此 stale 判定下面板仍会列出上游阻塞项。
- **每个可执行状态都要求下游在途。** 「在途」指下游有 `open` PR（或缺少状态
  的旧绑定），或没有 PR 但检出仍基于上游分支。在纯依赖边上，已声明的上游其
  唯一交付贡献阻塞时，即使下游没有 PR 或分支关系也可得到 `upstream-blocked`；
  该状态不提供同步操作。已合入或已关闭的下游已经结束，因此绝不会得到 stale
  警告或又一次同步邀约，只保留非动作态判定（`up-to-date` 或 `unknown`）。
  同理，下游 PR 一旦改以别的分支为基线，换基请求即视为已完成。

基线取下游的**创建**提交：先 `worktree.baseCommit`，再 `branch.baseCommit`，
最后是普通会话携带的顶层 `baseCommit`。按 SDK 契约，该顶层字段仅在会话存活时
有效（不跨 daemon 重启恢复），因此冷启动的普通会话行没有基线、在会话重新存活前
保持 `unknown`；将其持久化留作后续工作。顶层字段排在最后，永远不会覆盖元数据
值。只有工作树创建或 reset 会重写基线。确认后的同步会 rebase 检出，但不重写该
sidecar，因此 `upstream-updated-stale` 是相对创建基线的，可能在一次成功 rebase
之后仍然存在。发送即清除会在 agent 的 rebase 失败时
掩盖真正 stale 的基线，所以该信号保留到记录的基线前进为止。

## 同步 Prompt

`buildStackSyncFollowUpPrompt` 只为 `upstream-merged-retarget` 与
`upstream-updated-stale` 返回文本，其余状态返回 `undefined`。

Prompt 在所有界面语言下都是英文。命令、ref 与停止条件必须对每个操作者
读起来一致。它会写明上游会话、PR 编号、分支与提交 id，然后给出五个有序步骤：

1. 跑 `git status`。工作区脏就停下并汇报。
2. 跑 `git fetch origin`。stale 提示给出安全分支名时，使用
   `git fetch origin refs/heads/<branch>`，避免取到同名标签的提交。
   fetch 失败即停下并汇报。
3. 上游已合入时，rebase 到已合入的基线并 retarget PR；上游处于 stale 状态时，
   先确认不是浅克隆；prompt 给出分支时，核对 `FETCH_HEAD` 与观测到的上游提交
   解析为同一 commit id（失败或不一致即停止），再确认上游提交还不是 `HEAD`
   的祖先，只有退出码 1 才允许 rebase 到该已验证提交。
4. 对改动文件跑定向验证。
5. 汇报结果。未经人明确批准不得 force-push，不得跳过冲突检查；
   出现冲突就停下并列出冲突文件。

每个插值 token 都过同一个清洗器：把 C0/C1 控制字符与反引号替换为空格、
折叠空白、trim。会话标题随后在 80 字符处截断。

ref 多一条规则。Git 允许 ref 名里出现 `$`、`;`、`(` 等字符，而 prompt 把 ref
放在命令位置。凡超出 `[A-Za-z0-9._/+-]` 的 ref 一律丢弃而非转义，指令退回到
「读上游 PR #N 的目标分支」。超长 ref 同样丢弃：截断它会指向另一个错误的 ref。

head ref 被丢弃时只去掉分支从句，绝不改用上游**当前**的检出——它可能已经离开
这条边所依赖的分支。此时该 stale 步骤会先检查浅克隆、核对具名 fetch 分支 tip
与观测 head 一致，并实时检查祖先关系，再决定是否 rebase 到已验证的
upstream commit `<sha>`；sha 仍来自命名该边的绑定。已合入绑定的 `baseRefName`
不可用时同样丢弃基线从句，退回「读上游 PR #N 的目标分支」，绝不借用上游记录的
`baseBranch`。记录的基线或检出可能带
远端前缀，因此 prompt 先剥掉前导 `origin/` 再补自己的，绝不会写成
`origin/origin/main`。该剥离只认 `origin/`：更早写入的 sidecar 若记录了其他
远端前缀则原样保留，prompt 会读作 `origin/<remote>/<branch>`。堆叠基线解析器
现在会为任意远端跟踪 ref 只记录分支尾，因此这种前缀来自该改动之前写入的元数据
或其他创建路径。

## 界面

### 锚点语义

卡片锚定在**上游**会话上，目标是**下游**会话。launcher 拒绝自发消息，
所以指向自身会话的卡片永远投递不出去。锚点就是其头部渲染该卡片的会话。
确认面板会预览接收 prompt 的下游会话。

### 信息密度

没有可行动的下游时，`SessionStackSyncCard` 什么都不渲染。它只为优先级最高的
下游渲染一个 chip，还有待处理项时带 `+N` 后缀。队列在每次同步后前进，`+N`
只计待处理成员。已发送项按会话、判定与上游 head 组成的决策 key 记录；全部发送
完毕后卡片停在**最后发送**的那一项，结果因此保留、确认按钮不再出现，而之后的
上游 head 前进会让同一成员重新可行动。回落到第一项会把同一段指令再投递一次。
`unknown` 与 `up-to-date` 的子会话不占任何空间。

chip 使用 `GitCompareArrowsIcon`，这个图标已在 bundle 中。严重度由图标与边框
承载，不落在标签文字上：11px 的琥珀或红色文字压在同色底纹上，浅色主题读不清。

目标行夹到两行。收到同步 prompt 的会话可能把这段 prompt 当作自动标题，
不夹紧就会把面板撑成一段话。完整名字仍保留在 `title` 属性里。

### 两步触发

chip 通过共享 `Popover` 原语打开 Radix 弹层，portal 进
`useWebShellPortalRoot()`。面板展示目标会话、上游变更摘要与阻塞项列表。
打开面板不发送任何东西。只有确认按钮会调用
`onSendSyncFollowUp(targetSessionId, prompt)`。

上游阻塞时没有确认按钮。面板只作信息展示，关闭按钮文案为「关闭」。

### 发送状态

ref 守卫加禁用按钮阻止发送过程中的重入。成功展示「同步请求已发送」并移除
确认按钮。失败展示错误详情并保留确认按钮以便重试。

面板以目标 id、判定与上游 head 作为 key。目标、判定或 head 变化即重挂载，
从而丢弃上一次确认与结果：上游第二次前进不会让卡片卡在「已发送」，
在途发送也不会把结果记到另一个会话上。

### 触控与 RTL

样式表只用逻辑属性。在 `(pointer: coarse)` 下，chip 增到 32px，
紧凑触发器增到 36px，面板按钮增到 36px。

## 接线

- `SessionPrHeaderStatus` 接受可选的 `onSendSyncFollowUp`。只有宿主提供该
  回调时才渲染卡片。
- `App.tsx` 通过既有的 `/send` 路径 `runSendCommand` 提供该回调。
  `runSendCommand` 现在返回布尔值：被拒绝时返回 `false`，回调随即抛错，
  卡片因此不会声称「已发送」。既有调用方忽略返回值。
- 卡片通过 `useSessionCatalogQuery` 读取工作区会话目录，
  `archiveState: 'active'`，30 秒轮询。共享的 per-client store 也会在目录
  失效时刷新该条目。
- 卡片从自己的模块导出，后续分档可以一行接进 `SessionDetailsContent`。

## 本地化

新文案放在 `session-stack-lifecycle-messages.ts`，覆盖 en、ja、zh-CN、zh-TW、
ru、ar。导出渲染器构建用 transcript stub 替换该模块。阻塞项标签复用既有 key。

stub 把全部新文案挡在文档 bundle 之外：`dist/transcript.js` 里没有任何语言的
新标识符或新字符串。但在 transcript 下未被 stub 的目录（en、zh-CN、ar）仍各带
一个空对象 spread，这就是全部实测代价——是结构，不是文案。

在本 PR 实际交付的集成树上实测：文档渲染器 JS 为 **2,197,862 字节**，记录的
`MEASURED_DOCUMENT_RUNTIME_BYTES` 为 **2,197,696**，告警阈值 **2,198,409**、
上限 **2,199,409**。构建通过，距告警线还有 547 字节。移入
`export-transcript-document.css` 的组件 CSS 实测 1,953,623 字节。

## 约束

- `App.tsx` 必须低于 31354 行的棘轮上限，实测 **31351** 行，余量 3 行。
- 导出渲染器必须低于字节上限。实测代价是目录结构，不是文案。
- 本档这一档自身不改 `packages/core`、`packages/cli`、`packages/acp-bridge`、
  `packages/sdk-typescript` 中的文件。集成 PR 确实改了这些包——那是 P0 与 P1
  两档，各自的设计文档里有说明。

- **提示词与它面向的下游一致。** 没有 PR 的下游也能经 Git 基线进入
  `upstream-merged-retarget`，因此只有下游确实持有 PR 时才输出换基那一句。
- **隐藏 PR 触发器会关闭其浮层。** 侧栏展开时触发器卸载；若不复位打开状态，
  下次折叠会让详情浮层自行重新打开。焦点交还给仍连接的顶栏控件。
- **`+N` 计数在窄顶栏下仍存在。** 它位于省略号标签之外、绝不收缩，并进入无障碍
  名与 tooltip——这也是 `compact` 模式下它唯一能出现的位置。计数按页统计：
  daemon 会夹住 `pageSize`，与会话列表本身的边界一致。

## 风险

- **多一个目录条目。** 只要打开了带 PR 的聊天头部，卡片就会多订阅一个列表
  查询。30 秒节奏与共享 store 限定了成本。
- **队列不透明。** `+N` 后缀只报告待处理下游数量，不列出名字。当前项同步后
  下一个才出现。
- **主绑定的选择。** 有多个绑定的会话先用最新的 open 非 review 绑定，
  再用最新的终态绑定。一个更新的 open 绑定挡在已合入的旧绑定前面时，
  不会给出 retarget 信号。

## 验证计划

- 纯逻辑单测：解析档位、跨仓隔离、环依赖、每个状态、证据下限、prompt 内容
  与清洗。
- 组件单测：可见性、确认门、重入、失败与重试、取消、紧凑模式、阻塞面板。
- `SessionPrHeaderStatus` 回调门的接线测试。
- 六个已发布 locale 的目录对齐，且 transcript stub 为空。
- 构建、类型检查、lint、格式与 TS 文件体积棘轮。
- 真实 `qwen serve` 加两个 worktree 会话，用浏览器驱动，覆盖上游合入与
  head 前进两种场景。

### 实测结果

浏览器跑道使用真实 `packages/cli/dist/index.js serve`、隔离 HOME、真实持久化
PR sidecar 与 Playwright WebKit。Git 边是真实的：daemon 报告
`worktree.baseBranch = 'feat/up'` 对上 `branch.name = 'feat/up'`。11 条场景断言
全部通过，包括打开与取消时零发送、确认与双击各只发一次、下游模型请求携带结构化
prompt、缺 head sha 时无信号、上游阻塞时无确认按钮，以及 390px 下 36x36 的
粗指针触发器、`dir="rtl"` 且无横向溢出。目标行实测 36px 对 90px 内容，夹紧成立。
本机未安装 Chromium，该臂未覆盖。详见
`.qwen/e2e-tests/2026-12-13-sub-session-stack-lifecycle.md`。

## 验收标准

- 没有确定性证据就不渲染信号。
- 环依赖不产生下游边。
- 两个仓库里的同名分支不产生边。
- 只有点击确认后才发送，且每次确认只发一次。
- 发送失败展示错误并允许重试。
- 下游会话真实收到结构化 prompt。
- 导出渲染器低于字节上限，且不携带任何新文案。

## 待决问题

- 面板是否应列出每个待处理下游会话，而不是 `+N` 后缀？等队列行为的反馈。
- 上游阻塞是否应压过 stale 判定，而不是排在其后？当前顺序沿用状态枚举顺序。
