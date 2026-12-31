# 会话 PR 刷新：从绑定推导仓库

[English](2026-12-02-session-pr-refresh-fallback-repo.md) | [简体中文](2026-12-02-session-pr-refresh-fallback-repo.zh-CN.md)

日期：2026-12-02
状态：已实现

## 问题

daemon 的 PR 状态 sweep（`packages/cli/src/serve/server/session-pr-refresh.ts`
的 `refreshWorkspaceSessionPrStates`）从 workspace 自己的检出解析要查询的仓
库：`fetchGitHubPullRequests` 与 `fetchGitHubPullRequestIssues` 都在
`findGitRoot(workspaceCwd)` 下跑 `gh`。

不是检出的 workspace——放计划与笔记而非源码的运维或文档目录——解析不到可用
的 GitHub remote。`gh` 回 `no git remotes found`，sweep 的结果是失败，于是一
条都不写。该 workspace 的每条绑定都永久停在绑定那一刻的状态：已合并的 PR 永远
渲染成 `open`。而且失败是静默的——没有日志、没有 wire 错误——badge 看上去只
是「旧了」，没有任何东西指出成因。

最近的祖先仓库会让这件事比「纯非 git 目录」更难发现：一个恰好是 git 仓库但没
有 remote 的 home 目录就能满足 `findGitRoot`，于是 sweep 先把 `gh` 拉起、然后
才失败，每 tick 每 workspace 一次。

## 现状

- sweep 每 `QWEN_SESSION_PR_REFRESH_MINUTES`（默认 5）跑一遍受信任 workspace，
  读每个会话的 PR sidecar，重写 `state` 与 closing issue 快照。
- 它的 GitHub 腿发一次 slim `gh pr list --state all --limit 500`
  （`number,url,headRefName,state`），外加一次别名的 `gh api graphql` 查
  closing issue，两者都指向 workspace 解析出的仓库。
- `updateSessionPrStates` 只把取到的 state 写给 canonical URL 匹配的绑定，
  `isForeign` 把别的仓库的绑定挡在 closing issue 查询之外。
- `fetchGitHubPullRequestFiles` 已经接受显式 `repo`
  （`[HOST/]OWNER/REPO`）以读另一仓库的绑定 PR，由一个 argv 形状闸把关。list
  与 issues 两个封装此前没有这个参数。
- PR watch（`pr-watch-deps.ts`）已经拒绝允许集之外的 URL 推导主机；PR resolve
  路由（`workspace-github-prs.ts`）则用 `github.com`、`GH_HOST`、gh 已配置主机
  与 workspace 自己的 remote 这四条来源给 URL 提供的主机把关。

## 目标

1. 解析不出仓库的 workspace 会刷新绑定，而不是冻结。
2. 该路径上被查询的仓库必须是 `gh` 可以正当服务的一个——绝不是存储文本随便命
   名的主机。
3. 健康的 workspace 不变：argv、调用次数、结果形状都一样。
4. 任何让 badge 变旧的失败，要么被上报一次，要么是下一 tick 会重试的瞬时失败。

## 非目标

- **能**解析出 GitHub 仓库的 workspace 里，属于别的仓库的绑定仍在范围外，沿用
  既有 `isForeign` 规则。触发条件是「解析不出 _GitHub_ 仓库」，所以一个只有
  GitLab／Gitea remote 的检出**会**走回退路径、**会**刷新它的绑定——那种情形在
  范围内，不被本条排除。
- fetch 联合类型不新增 result kind，因此任何路由的穷举 switch 都不动；Aone 路径
  不受影响。
- 有两处面确实变了，在此明说而不是声称不变：PR 文件路由（见下），以及 PR watch
  的 listing 喂入——推导出的 listing 会进入 `recordListedPrStates` 与
  `listedKeys`，而这类 workspace 此前两者都没有，于是那里被 listing 覆盖到的已
  关闭 PR 会像检出里一样离开 reopen 轮转。
- 带端口企业主机的 closing issue 快照（见下）。

## 设计

### 从绑定推导仓库 selector

`pullRequestRepoSelector(url)`（`session-pr-url.ts`）对 PR 形状的 URL 返回
`host/owner/repo`，并**保留**非默认端口。它刻意不是身份键：`pullRequestKey`
丢端口，因为仓库身份比较（`samePullRequest`、watch 文件键、sweep 的
`isForeign`）必须把 `host:8443/o/r` 与 `host/o/r` 当同一个仓库。selector 只用于
发起查询。`canonicalSessionPrUrl` **不在其列**：它保留 `URL.origin`（含端口），
并且是每次快照写入都要过的闸（见「约束」）。

`bindingRepoWindow` 收集需要刷新的绑定（待刷新 state，以及没有 issue 快照的已
合并绑定）的不同 selector，排序，只保留主机通过信任闸的那些。

### 主机信任闸

`isAllowedPrSelectorHost(host, cwd, env, options?)`（`pr-watch-gh-hosts.ts`）
允许 `github.com`、`GH_HOST` 覆盖、gh 自己配置里列出的主机
（`readGhConfiguredHosts(..., { keepPort: true })`），以及——除非传
`allowWorkspaceRemote: false`——workspace 自己的 remote 主机；其余一律拒绝，
fail-closed。该闸由 resolve 路由、PR 文件路由与刷新 sweep 共享，确保三者不会
漂移。

信任闸与每个 `gh` selector 构造器都按**端点**主机拼写比较
（`canonicalGhRepoHost`）：转小写、省略默认 `:443`、保留非默认端口，且**只**
对 `www.github.com` 折叠 `www.`。在企业主机上保持 `www.` 与 apex 区分，避免
一条 apex 信任项（`GH_HOST`、`hosts.yml` 或 workspace remote 里的
`ghe.corp.example`）放行 `www.ghe.corp.example` 的绑定或 slug——对称地，配置
`www.` 也不放行 apex。因为 `gh api --hostname` 不折叠 `www.`，若用 apex 放行
`www.` 主机，就会把 `GH_ENTERPRISE_TOKEN` 递给没有任何信任源命名的端点。身份
比较（`pullRequestKey` / `selectorRepoKey`）仍折叠 `www.` 并丢弃端口。

sweep 传 `allowWorkspaceRemote: false`。路由服务的是在飞请求，保留 remote 作
为信任来源；sweep 从存储文本出发、没有在飞请求，而一个 remote 命名非 GitHub
主机的检出，否则会让 `gh` 每 tick 把企业凭据递给那个主机。这样的 workspace 本
就解析不出 GitHub 仓库，它的 remote 给不了 sweep 任何可用的东西。

这道闸是必需的，不是优化：`gh` 会把持有的凭据发给 selector 命名的任何主机，
而环境提供的 `GH_ENTERPRISE_TOKEN` 会发给**任意**主机。绑定 URL 是存储文本
——一次错误或恶意的绑定就足够——所以没有这道闸，每轮 sweep 都会从存储状态出
发、在没有在飞请求的情况下，把该凭据递给 URL 命名的主机。这道闸不依赖可选的
`prWatch` seam：无论有没有订阅 watch 事件都生效。

### 结构性失败与瞬时失败

只有结构性的仓库解析失败才触发回退：`not_a_repo`、`repo_unresolved`，或
`failed` 消息命中既有 `GH_REPO_UNRESOLVED_PATTERN`（导出为
`isGhRepoUnresolvedMessage`，使 list 与 issues 两腿分类一致）。超时、HTTP
5xx、`GH_HOST` 不匹配都保留上一份快照，下一 tick 仍查 workspace 自己的仓库
——瞬时失败绝不能改变查询目标。

### 每轮一个仓库，轮转窗口

sweep 每轮只查一个 selector，由 `repoSweepStart % window.length` 选出。它上报
`fallbackRepoConsumed: 1`，timer 推进该 workspace 自己的偏移，与 Aone view 窗
口完全一致；workspace 离开注册表时偏移被清理。固定前缀会饿死除第一个以外的所
有仓库。

### 两条腿

- **listing**：结构性失败时带 `gh pr list --repo <selector>` 重试一次（透传
  sweep 的 `AbortSignal`，并在记录结果前检查是否已中止）。带显式仓库时封装即使
  没有 git root 也在 `cwd` 下执行，因此完全不在任何仓库里的 workspace 也能被
  服务。
- **closing issues**：`gh api` 不认 `--repo`，而它的 `{owner}`/`{repo}` 占位符
  只能从检出的 remote 解析，所以显式仓库以字面 `-f owner=… -f name=…` 变量传
  入，企业主机再加 `--hostname`。用 `-f` 而非 `-F`：纯数字仓库名必须保持
  GraphQL `String!`。当 listing 腿已经命名了仓库时，该 selector 被传进
  **第一次** issues 调用，于是解析不出仓库的 workspace 不必每 tick 多付一次注
  定失败的占位符 spawn。

`gh api --hostname` 拒绝端口。因此带端口的 selector 只服务 listing 腿。在
closing issue 腿上，这样的槽位会被**跳过**并计入已消耗，于是轮转继续前进而不是
每轮都挑中它；并且因为没有任何 issue 查询指向过那个仓库，它的已合并绑定**不会**
被收敛——空快照是终局的，只能写给「本轮真的查过 issue」的仓库。这样的窗口不会
被上报为「无法解析」，因为 listing 仍能服务它。

### 收敛锚定在本轮查过的仓库上

空 issue 快照会让一条已合并绑定永久离开 sweep 与窗口。因此在轮转下，它只写给
**closing issue 腿**本轮实际指向的那个仓库——绝不写给轮转尚未轮到的另一个仓
库，也绝不写给「listing 服务过但 issue 查询根本够不到」的带端口仓库。那些绑定
保持 `issues` 未定义，后续 sweep 仍能触达。比较用的是**保留端口**的 selector，
不是丢端口的身份键：`host/o/r` 与 `host:8443/o/r` 在身份上是一个仓库、在查询上
是两个端点，发给 issue 腿的 number 也按同样方式收窄。「窗口被咨询过但没有任何可
指向的条目」也一样——主机全被拒、或条目全带端口：没有任何查询为任何仓库作答，因此
什么都不收敛。具名查询本身失败的已合并绑定也保持 pending（要求
`lookupAnswered`）。在回退路径上，带 `issuesDropped` 标记的已合并绑定按
`selectorRepoKey(issuesSelector)` 与该次查询实际发出的 scoped number 做归属
认证，而不是调 `fetchAttributionRepoKeys(workspaceCwd)`（无检出时返回 `{}`，
会永久否决退休）。能解析出自己 GitHub 仓库的 workspace 根本不咨询窗口，沿用
既有收敛与 workspace-remote 认证规则，不变。

### PR 文件路由

`fetchGitHubPullRequestFiles` 与两个兄弟一样，接受显式仓库且无需检出。这就去掉
了非检出 workspace 原先「任何 spawn 之前先硬拒 `not_a_repo`」的保证，所以路由
现在自己上主机信任闸：带主机的 `repo` query slug 先过
`isAllowedPrSelectorHost`（这里允许 workspace 的 remote——这是在飞请求），再调
用封装；拒绝时给与 resolve 路由相同的 `invalid_pr_reference` 400。不带主机的
`owner/repo` 不需要闸，因为 gh 会按 github.com 或 `GH_HOST` 解析；畸形 slug 交
给 argv 闸，保留它自己的 `invalid_repo` 答复。

主机按端点拼写比较（`ghRepoArgHost` → `canonicalGhRepoHost`），因此显式默认
端口与裸主机命名同一个端点、不会被拒，而企业主机的 `www.` 前缀与 apex 保持区
分。argv 闸接受但 `new URL` 拒绝的 slug（非法 punycode 标签、端口大于 65535）
仍然命名了一个主机：helper 返回原始小写 token，让闸门比较并拒绝。在那里答
`undefined` 会被读成「不带主机」而跳过闸门，把原始主机递给 gh。交给封装的
slug 也用完全相同的端点拼写规范化（`canonicalGhRepoArg`），使闸门与 spawn 不
可能分叉：gh 会用 selector 里的主机原样拼 API base，`host:443` 会打到
`https://host:443/api/graphql` 而 GitHub 回 422。非默认端口与企业主机的
`www.` 前缀在两步中都保留，因为它们各自命名不同的端点。

### 诊断

三个条件各自上报，各有自己的 latch：

- `repoUnresolved`——workspace 解析不出仓库，且没有绑定 URL 命名一个 gh 可服务
  的仓库。按 workspace 一次，由解析成功的那轮 sweep 重新武装：
  `[serve] PR state refresh: <cwd> resolves no GitHub repository and no bound PR URL names one gh may serve; bound PR states stay at their last snapshot.`
- `fallbackRepoFailed`——回退查询没有成功的那个 **selector 与腿**（改名、删
  除、不可达、权限被撤）。按 selector-and-leg 一次，且只有同一个
  selector-and-leg 自己成功才重新武装：轮转在另一个仓库上成功说明不了这个仓库的
  任何事；同一仓库的另一条腿也是独立事实——issue 腿成功既不能让失败的 listing
  变得可再记，也不得在 listing 刚刷新过 state 时声称 state 陈旧。
  listing 腿：`[serve] PR state refresh: <selector>, derived from <cwd>'s bindings, could not be queried; its bound PR states stay at their last snapshot.`
  issue 腿：`[serve] PR state refresh: the closing-issue snapshot for <selector>, derived from <cwd>'s bindings, could not be refreshed; its bound PRs keep their last issue snapshot.`
- `ignoredHosts`——推导窗口时被信任闸拒绝的主机。即使另一个绑定产出了 selector
  也要上报，否则那些绑定会在无查询、无日志的情况下冻结。按主机集合一次，集合变
  化时重新武装：
  `[serve] PR state refresh: <cwd> binds PRs on <hosts>, which gh is not configured to serve; those bindings get no query and stay at their last snapshot.`

没有这些，一个注定失败的 selector 与限流无法区分：不写、不记日志、轮转槽位照样
花掉。

## 设计决策与理由

- **从绑定推导，而不是新增设置。** 绑定本来就命名了仓库，而需要这条路径的
  workspace 没有检出可问。让运维再配一项，等于给一个「本就不是检出」的目录再
  加一件要配置的事。
- **复用 resolve 路由的主机闸。** 两个消费 URL 推导主机的地方各有一套信任规则，
  正是其中一个漏凭据的成因。没有复用 watch 的 `allowedHosts`，因为它是只在订阅
  了 watch 事件时才存在的可选 seam。
- **端口不进身份键。** 改 `pullRequestKey` 会在重绑、sidecar 写入闸与 watch 文
  件键上把一个仓库拆成两个。独立的 selector 拼写把端口限制在查询里。
- **每轮一个仓库。** 多仓库扇出会在 sweep 以 number 为键的 fetch map 上冲突，
  并成倍放大平台成本；轮转以每 tick 一次额外调用覆盖到每个仓库。

## 约束

- `isSafeGhRepoArg` 保持与主机无关：它是 argv 形状闸（不许前导 `-`、不许 URL、
  不许空白、主机前缀必须带点或带端口），不是信任闸。凡是 selector 能命名主机的
  地方两道闸都生效：sweep（丢弃 remote）、resolve 路由与 PR 文件路由（允许
  remote）。
- 回退不得改变健康 workspace 的调用形状：没有命名仓库时 issues 封装以三个参数
  被调用。
- `updateSessionPrStates` 的 canonical URL 守卫不动，因此另一仓库的同号 PR 永
  远供不上 state。注意 `canonicalSessionPrUrl` 保留 `URL.origin`，**含非默认端
  口**；丢端口的是 `pullRequestKey`、`samePullRequest` 与 watch 文件键。因此带
  端口的绑定只接受同样带端口拼写的答复。

## 风险与已声明的边界

- 绑定跨多个仓库的 workspace 每 tick 刷新一个，因此某条绑定可能要等 ⌈n⌉ 个
  tick 才轮到它的仓库。窗口有序，且偏移只在真的跑了回退时推进，所以没有仓库会
  饿死。
- 带端口的企业主机刷新 `state`，但不刷新 closing issue 快照。那里的已合并绑定
  **不会**被收敛：issue 腿拒绝该槽位，`issues` 保持未定义，这些绑定继续留在轮转
  里（见「收敛」）。「窗口没有任何可指向条目」时同理。
- 主机闸从 workspace 的生效环境读 gh 配置。`hosts.yml` 不可读或不存在时得到的
  是空的「已配置主机集」，绝不是空的「允许集」：`github.com` 与 `GH_HOST` 仍然
  生效。

## 验证

- `packages/cli`：`session-pr-refresh`、`pr-watch-gh-hosts`、`session-pr-url`、
  `workspace-github-prs` 套件，以及相邻的 `pr-watch-observation`、
  `session-pr-backfill`、`aone-mrs`、`pr-watch-deps`、`process-env-guard` 与
  `run-qwen-serve` 套件。用例钉住：各结构性失败类的回退；瞬时失败负向臂；跨两
  个仓库的轮转、推进及其在 workspace 移除时的清理；只有 issues 的回退；
  listing 已命名仓库时 issues 只调一次；不被允许的主机不贡献 selector（单独存
  在与与允许主机并存两种）；带端口 selector 只服务 listing、其槽位在 issue 腿
  被跳过并计数、其已合并绑定永不被收敛；收敛锚定在 issue 腿指向的仓库上；文件
  路由拒绝未配置的带主机 slug 而仍服务 github.com 的；三条诊断及其 warn-once
  与重新武装。
- `packages/core`：`github-prs`、`github-pr-issues`、`session-pr-service` 套
  件。用例钉住显式仓库的 argv、无检出路径、argv 形状闸、`ghRepoArgHost`，以及
  共享的结构性分类。
- 两个包的 `tsc --build`（CI 实际执行的命令，含测试），以及每个改动文件的
  eslint 与 prettier。

## 验收标准

1. 非检出 workspace 的已合并绑定在下一轮 sweep 变成 `merged`，第二轮不写任何
   东西。
2. 绑定在 gh 不服务的主机上时，不产生 `--repo` 调用，并上报 `repoUnresolved`。
3. 健康 workspace 的调用与改动前逐字节一致。
4. 每条诊断按 workspace 只出现一次，并在解决了该条件的那轮 sweep 之后重新武
   装。

## 未决问题

- closing issue 腿是否应通过 `--hostname` 之外的机制服务带端口的企业主机，属
  后续范围；今天它拒绝，边界已在上文声明。
