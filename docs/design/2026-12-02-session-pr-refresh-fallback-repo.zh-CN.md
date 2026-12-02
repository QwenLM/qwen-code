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

- **能**解析出仓库的 workspace 里，属于别的仓库的绑定仍在范围外，沿用既有
  `isForeign` 规则。本设计修的是「什么都解析不出」的 workspace，不是「检出绑
  了别处」。
- Aone 路径、PR watch 的观测与投递、所有 HTTP 路由都保持行为。fetch 联合类型
  不新增 result kind，因此任何路由的穷举 switch 都不动。
- 带端口企业主机的 closing issue 快照（见下）。

## 设计

### 从绑定推导仓库 selector

`pullRequestRepoSelector(url)`（`session-pr-url.ts`）对 PR 形状的 URL 返回
`host/owner/repo`，并**保留**非默认端口。它刻意不是身份键：`pullRequestKey`
丢端口，因为身份比较（`canonicalSessionPrUrl`、`samePullRequest`、watch 文件
键）必须把 `host:8443/o/r` 与 `host/o/r` 当同一个仓库。selector 只用于发起查
询；所有比较仍用 `pullRequestKey`。

`bindingRepoWindow` 收集需要刷新的绑定（待刷新 state，以及没有 issue 快照的已
合并绑定）的不同 selector，排序，只保留主机通过信任闸的那些。

### 主机信任闸

`isAllowedPrSelectorHost(host, cwd, env, options?)`（`pr-watch-gh-hosts.ts`）
允许 `github.com`、`GH_HOST` 覆盖、gh 自己配置里列出的主机
（`readGhConfiguredHosts(..., { keepPort: true })`），以及——除非传
`allowWorkspaceRemote: false`——workspace 自己的 remote 主机；其余一律拒绝，
fail-closed。它就是 resolve 路由的那道闸，被移到共享的 server 侧模块，使路由
与 sweep 不会漂移。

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

- **listing**：结构性失败时带 `gh pr list --repo <selector>` 重试一次。带显式
  仓库时封装即使没有 git root 也在 `cwd` 下执行，因此完全不在任何仓库里的
  workspace 也能被服务。
- **closing issues**：`gh api` 不认 `--repo`，而它的 `{owner}`/`{repo}` 占位符
  只能从检出的 remote 解析，所以显式仓库以字面 `-f owner=… -f name=…` 变量传
  入，企业主机再加 `--hostname`。用 `-f` 而非 `-F`：纯数字仓库名必须保持
  GraphQL `String!`。当 listing 腿已经命名了仓库时，该 selector 被传进
  **第一次** issues 调用，于是解析不出仓库的 workspace 不必每 tick 多付一次注
  定失败的占位符 spawn。

`gh api --hostname` 拒绝端口。因此带端口的 selector 只服务 listing 腿；issues
腿保持不指向它，而不是收敛成一个假的空快照。这样的窗口不会被上报为「无法解
析」，因为 listing 仍能服务它。

### 诊断

两个条件按 workspace 各上报一次，并由解决了该条件的那轮 sweep 重新武装：

- `repoUnresolved`——workspace 解析不出仓库，且没有绑定 URL 命名一个 gh 可服务
  的仓库：
  `[serve] PR state refresh: <cwd> resolves no GitHub repository and no bound PR URL names one gh may serve; bound PR states stay at their last snapshot.`
- `fallbackRepoFailed`——指向推导仓库的查询没有成功（改名、删除、不可达、权限
  被撤）：
  `[serve] PR state refresh: the repository derived from <cwd>'s bindings could not be queried; bound PR states stay at their last snapshot.`

没有第二条，一个注定失败的 selector 与限流无法区分：不写、不记日志、轮转槽位
照样花掉。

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
  不许空白、主机前缀必须带点或带端口），不是信任闸。两道闸都生效。
- 回退不得改变健康 workspace 的调用形状：没有命名仓库时 issues 封装以三个参数
  被调用。
- `updateSessionPrStates` 的 canonical URL 守卫不动，因此另一仓库的同号 PR 永
  远供不上 state。

## 风险与已声明的边界

- 绑定跨多个仓库的 workspace 每 tick 刷新一个，因此某条绑定可能要等 ⌈n⌉ 个
  tick 才轮到它的仓库。窗口有序，且偏移只在真的跑了回退时推进，所以没有仓库会
  饿死。
- 带端口的企业主机刷新 `state`，但不刷新 closing issue 快照。那里的已合并绑定
  经由既有的结构性路径收敛成空快照，与本改动之前一致。
- 主机闸从 workspace 的生效环境读 gh 配置。`hosts.yml` 不可读或不存在时得到的
  是空的「已配置主机集」，绝不是空的「允许集」：`github.com` 与 `GH_HOST` 仍然
  生效。

## 验证

- `packages/cli`：`session-pr-refresh`、`pr-watch-gh-hosts`、`session-pr-url`、
  `workspace-github-prs` 套件。用例钉住：各结构性失败类的回退；瞬时失败负向
  臂；跨两个仓库的轮转及其在 workspace 移除时的清理；只有 issues 的回退；
  listing 已命名仓库时 issues 只调一次；不被允许的主机不贡献 selector；带端口
  selector 只服务 listing；两条诊断与 warn-once 的重新武装。
- `packages/core`：`github-prs`、`github-pr-issues`、`session-pr-service` 套
  件。用例钉住显式仓库的 argv、无检出路径、argv 形状闸，以及共享的结构性分类。
- 两个包的 `tsc --noEmit`，以及每个改动文件的 eslint 与 prettier。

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
