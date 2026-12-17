# 绑定投递的活跃 watch 门

[English](2026-11-09-bound-delivery-active-watch-gate.md) | [简体中文](2026-11-09-bound-delivery-active-watch-gate.zh-CN.md)

状态：已实现（#16772；2026-11-09 提案）。下文按当时的设计描述。其中 PR 状态监视部分已被[由 daemon PR 刷新产生 PR 状态转换事件](2026-11-04-daemon-pr-state-transitions.zh-CN.md)取代，且该设计已落地：daemon 拥有状态检测与投递，其 drain 从不读取 `requireBoundWatch`，因此下文的门只过滤 channel 的评论投递。该评论投递部分仍然在用。

## 问题陈述

GitHub channel 开启 `deliverToBoundSessions` 后，每个绑定了某 PR 的 daemon
会话都会收到该 PR 的事件：通知评论、默认开启的评论监视（`prCommentWatch`，
同账号评论）、`prWatchEvents` 状态迁移，以及（配置了模板时的）role-aware
扇出。绑定由 backfill 自动铸造——任何跑过
`/review <n>` 或 `/verify-pr <n>` 的会话都会被绑上，而这两个一次性命令的会话
事后并不监视该 PR。它们持续收到自己从未要求的事件：验证会话跑完一轮后仍被
之后的每条评论和 CI 迁移唤醒；legacy 模式（未配 `boundSessionActions`）下
还会收到它不该执行的 fix 式指令。

操作者的意图：`/review` 或 `/verify-pr` 会话只有在对该 PR 持有**活跃 watch**
——它自己安装的 `/autofix-pr` watch 或 `/verify-pr <n> --watch` 常驻触发器——
时才接收绑定事件。没有 watch 的会话保持绑定（徽章与绑定关系仍在），但不再是
投递目标。

## 现状

- 绑定存于 `<chatsDir>/<sessionId>.pr.json` sidecar
  （`packages/core/src/services/session-pr-service.ts`）：条目携带
  `number`、`url`、`state?`、`role?`（`review` | `verify` | `fix`）、`source?`。
  没有 watch 标记。backfill
  （`packages/cli/src/serve/routes/session-pr-backfill.ts`）为 `/review` 铸造
  role `review`、为 `/verify-pr` 铸造 `verify`；metadata 路由显式设置的 role
  优先于 backfill。
- `GET /sessions/pr-bindings`
  （`packages/cli/src/serve/routes/session-pr-bindings.ts`）扫描每个
  trusted/primary workspace 的 sidecar，返回 `PrBindingSummary` 行；channel
  worker（`packages/cli/src/commands/channel/daemon-worker.ts` 的
  `listPrBindings`）校验后转发给适配器。
- 适配器（`packages/channels/github/src/GithubAdapter.ts`）以两种模式选目标：
  legacy 单赢家（路由 map `boundSessionByPr`，每 PR 取最近更新的跟随者）与
  role-aware 扇出（配置了 `boundSessionActions`；每个模板链匹配事件的 role
  组取一个赢家）。`resolveBoundTargets` 返回 `followed`，区分「无人绑定该 PR」
  （公共 absence 门）与「有跟随者但无 role 匹配」（私下 retire，
  `no_role_matched`）。
- 会话级 watch 以两种实体存在，目前都没有暴露给 channel：
  - `/autofix-pr` watch：制备 worktree 下的状态文件
    `.qwen/tmp/autofix-pr-<n>-state.json`，记录 owning `sessionId`、`host`、
    `owner/repo`、`prNumber`，以及 `ended` 终态标记；`stopped`（merged/closed）
    标记在独立的 gate cursor 文件里。daemon 已有纯文件列举
    `listAutofixPrWatches(cwd)` 把两者合成暴露
    （`packages/cli/src/serve/routes/autofix-pr-watches.ts`，基于
    `runStatus`）。
  - `/verify-pr <n> --watch`：绑定到会话的 durable 周期调度任务
    （`sessionMode: "current"`），其 gate 运行
    `scripts/verify-pr-watch-gate.mjs <n> --repo <owner>/<repo> --cli <qwen>`。
    gate 的 claim 文件不记录 session id，因此任务是唯一能归属到会话的实体。
    任务存于按项目隔离的 durable cron 文件，由 core 的
    `readCronTasks(projectRoot)` 读取。

## 目标

- 新增 opt-in channel 选项：role 为 `review`/`verify` 的绑定，仅当同一会话对
  同一 PR 持有活跃 watch 时才接收投递。
- 没有合格目标的事件私下退役——绝不回退公共 channel 路径（操作者决策，
  2026-11-09）。
- 不新增持久化状态：watch 信号在扫描时从 watch 流程本就写入的实体推导。

## 非目标 / 范围边界

- role `fix` 与无类型绑定不受影响。
- sidecar schema 不变；不新增 watch 开关 UI。
- PR 状态 watch 的轮询集合不变：不合格绑定仍被轮询（保留基线与终态观察），
  其事件在 drain 处经既有无候选路径退役。省掉它们的 `pulls.get` 是可能的
  后续优化，不属于本次改动。
- 评论监视（`prCommentWatch`，默认开启）经同一目标解析覆盖：其扇出消费
  `resolveBoundTargets`。所有绑定跟随者都被门排除的评论以
  `bound_watch_required` 日志行跳过，且第一次此类跳过把游标留住一个宽限
  周期（§5），让快照之后安装的 watch 仍能投递它；评论由所有跟随者自己发出
  的属纯作者排除跳过，保留 `comment_watch_no_target` 并立即推进游标。两者
  都私下退役，绝不公开回复。
- 检测是尽力而为且 fail-open（决策 D3）：它是噪音门，不是安全边界。

## 提议的改动

### 1. watch 检测（daemon，`packages/cli/src/serve`）

新 helper `routes/session-pr-watches.ts`（测试同目录）：

`collectActivePrWatches(workspaceCwd): Promise<Map<string, Set<string>>>` —
键为 `sessionId` → PR 键集合，取并集：

1. **autofix-pr watch** — `listAutofixPrWatches(workspaceCwd)`；保留 `session`
   非空、`stopped === null`、`ended === null` 的条目。覆盖 in-place watch 与
   任务活在 session-only 调度器里的 watch，并承认 takeover（状态文件的
   `sessionId` 是权威）。
2. **verify-pr watch** — `readCronTasks(workspaceCwd)`；保留
   `enabled !== false`、`recurring === true`、`sessionId` 非空、且 `gate`
   指名 `verify-pr-watch-gate.mjs` 的任务。gate 先按 shell 自身的语义分词
   （`shellWords`：单引号字面、双引号 POSIX 反斜杠转义、引号外的反斜杠转义
   与反斜杠换行续行——续行整体消除两个字符且**不启动新词**，续行的缩进
   不会 push 出空 argv 元素——以及词首 `#` 注释终止命令；词中 `#` 保持
   字面）。引号外的 glob/brace 字符（`*?[]{}`）与 `$`/反引号同属无法确定：
   shell 可能把它们展开成不同的 argv（如 `--repo acme/*`），因此 fail-open
   而非确认「无 watch」。空白切分会与真实 argv 不一致，例如
   `--state-root '/tmp/pr 16772' 42` 是一个参数后跟 PR 号，而非名为 16772
   的 PR。分词后镜像脚本自身的 `parseArgs`：`--repo`/`--cli`/`--state-root`
   消费后一个词，第一个非旗标位置参数是 PR 号（空串即 `Number('') === 0`，
   脚本会拒绝），带 `--check`/`--claim`/`--release` 的 gate 是一次性探针
   调用（安装/收尾），绝不是常驻 watch。脚本会拒绝的每种 argv 形状在这里
   同样是 `none`：未知旗标、第二个位置参数、取值旗标的值缺失/为空/形似
   旗标、相对的 `--state-root`，以及未带 `--release` 的 `--reset-cursor`。
   把这样的 gate 读成 watch，会给每次 tick 都以 2 退出的 gate 盖上
   `watching: true`，从而对一个永不触发的 watch 关掉绑定投递。依赖文件
   系统而非 argv 的拒绝（`--state-root` 不是该克隆的主 worktree）无法在
   此镜像，仍为 `watch`。脚本词必须是**被执行的命令**——
   命令词本身，或 `node` 解释器后紧跟的那个词，跳过前导环境变量赋值：
   形似脚本（`not-verify-pr-watch-gate.mjs`）或别的命令参数里的脚本名都
   不是探针。argv 从不执行探针、且没有任何词包含该名字时（纯注释 gate
   什么都不运行），答案是确认的 `none`——对这种可确定的情形让整个
   workspace fail-open 会静默关掉该克隆里所有会话的门。仅包含该名字
   的词（引号内的 `bash -c` 载荷）仍是 `unknown`：未建模的包装仍可能执行它。
   结果为三态：`watch`（repo + PR）、`none`（确认非常驻 watch——执行的不是
   该脚本、一次性调用、或脚本自身会拒绝的参数，这样的 gate 永不触发）、
   `unknown`（gate 指名该脚本但 argv 无法确定：未闭合引号、`$`/反引号展开、
   glob/brace 展开、shell 操作符、名字嵌在词内）。任一 `unknown` 任务使整个
   workspace 的答案为 `undefined`（fail-open）——无法确定的 gate 绝不能变成
   已知的「无 watch」，给可能正在被 watch 的 PR 盖上 `watching: false`。

键推导：两个来源都用 `prWatchKey(url, number)` = `repoKeyFromWebUrl(url)#number`
给 watch 建键——与绑定路由对绑定 URL 用的是同一个函数，因此 host 拼写
（非默认端口、前导 `www`、大小写）在两侧归一一致。autofix 来源用 watch 自身
的 `url`。gate 脚本不接受 `--host`（其 probe 从 `GH_HOST`、该 PR 已记录的
gate cursor、否则 github.com 解析 host），因此 verify-pr 来源用**工作区
remote 的 host** 建键：`fetchRemoteWebUrl(workspaceCwd)`（与绑定同一套 URL
机制），仅在确有 verify-pr watch 需要建键时惰性解析一次。硬编码 github.com
的键永远匹配不上 GitHub Enterprise 绑定，会给活跃 watch 盖上
`watching: false`——那是投递禁令，与 fail-open 正好相反。remote 无法解析时
整个 workspace fail-open（`undefined`）。

失败语义：任一来源抛错时 helper 返回 `undefined`（检测不可用）；列举的
非抛错失败形态同样返回 `undefined`：`available: false`（clone 的 worktree
无法枚举——git 失败或非仓库）与 `unreadable` 非空（个别 state 文件读取失败）。
部分列举绝不能给活跃 watch 盖上 `watching: false`。路由按每次 workspace
扫描写一行日志——与既有绑定扫描诊断同形。

### 2. 绑定路由（`session-pr-bindings.ts`）

一个 workspace 的行构建完成后（sidecar 行与 live 合并行同样处理），对该
workspace 调用一次 helper。对每个 PR 条目，用
`prWatchKey(entry.url, entry.number)` 在该会话的 watch 集合里查表并置
`watching: true/false`（URL 不可解析则留缺省）。helper 返回 `undefined` 时，
该 workspace 的条目不带 `watching`（未知）。`watching` 对每个条目都计算，
不只 review/verify——策略归适配器所有。

路由的 `partial` 语义不变：watch 检测失败不使快照 partial（只降级新字段，
fail-open）。

### 3. 传输类型与 worker 校验

- `packages/channels/base/src/types.ts`：`PrBindingEntry.watching?: boolean`，
  附文档注释（缺省 = 未知；适配器必须把未知视为合格）。
- `daemon-worker.ts` 的 `listPrBindings`：仅当严格 boolean 时接受 `watching`；
  其他值丢弃该字段（不丢条目）——未知值即「未知」，丢条目会伪造缺席。核心
  字段既有的 drop+partial 规则不变。

### 4. channel 选项（`packages/channels/github`）

`requireBoundWatch?: boolean`，默认 `false`，由 `validateBoundSessionConfig`
校验：必须 boolean；要求 `deliverToBoundSessions: true`（与 `prWatchEvents`
同模式）。`src/index.ts` 描述符条目（boolean，默认 `'false'`）、Web Shell
i18n 文案（en + zh）与编辑器字段顺序。适配器在 `deliverToBoundSessions` 旁
把它解析进 `requireBoundWatch` 字段（standalone 模式随 `deliverToBoundSessions`
一并置 false）；合格性谓词 `watchGateExcludes` 读取该字段，因此门仅在两者皆真
时生效，既有部署不受影响。

### 5. 适配器过滤（`GithubAdapter.ts`）

合格性谓词（门开启时）：条目不合格当且仅当其 role 为 `review` 或 `verify`
且 `entry.watching === false`。`watching` 缺省（未知）与其他 role 均合格。

过滤放在目标解析层，绝不放在快照层——原始绑定列表必须继续列出不合格跟随者，
以保持 `followed`/absence 语义正确（决策 D4）：

- **路由 map 构建**（`refreshBoundSessions`，新扫描与 partial 保留两个循环）：
  选每 PR 赢家时跳过不合格条目。map 从此持有最近的合格赢家；
  `resolveBoundDelivery`（watch 冻结、legacy drain、恢复重解析、legacy 复核）
  无需再改即继承过滤。
- **`resolveBoundTargets`**：legacy 分支——map 无赢家时，门开启下 `followed`
  改取 `boundFollowersOf(...).length > 0`（原始存在性），使仅有不合格绑定的
  PR 读作「有跟随者、无目标」而非「未绑定」。role-aware 分支——按 role 分组
  前丢弃不合格跟随者；`followed` 保持原始计数。
- **`resolveBoundDeliveryExcluding`**（Gone 回退迭代器）：跳过不合格跟随者。
- **`revalidateBoundTarget`** role-aware 分支：在任务 role 组内选赢家前丢弃
  不合格跟随者。

「有跟随者、零合格目标」在完整新鲜快照下的私下退役出口：

- `dispatchEnvelope`：既有 `no_role_matched` retire 分支扩展到 legacy 门模式。
  日志 reason 在两种模式下都点名**真实的过滤器**：原始跟随者全部被门排除时
  reason 为 `bound_watch_required`（配门的 stderr 文案）；`no_role_matched`
  保留其本义——role-aware 模板链确实什么都没匹配。partial/失败扫描下该分支
  不触发（未扫到的跟随者可能合格）——无目标 claim 照旧经 absence 门推迟。
- `deliverToBoundSession` 投递时复核：legacy 评论今天复核无候选时保留冻结
  目标；门开启下 `!current` 仅在门控排除了**冻结目标本身**时才私下退役
  （`bound_no_candidate`）——它自己的绑定是 `watching: false` 的 review/verify
  行（claim 与投递之间停掉了 watch）。判断针对目标而非跟随者集合：豁免的
  fix/无类型目标即使还有别的不合格 review/verify 跟随者列出该 PR 也保留
  legacy 契约；仅因作者排除而无候选（重试时最新跟随者正是评论作者）、或绑定
  被移除（目标不再跟随）同样保留。门绝不改变其豁免的 fix/无类型会话的
  行为；该回退由下方 Gone 路径负责。
- Gone 回退耗尽：`siblings_still_follow` retire 分支扩展到门模式——原始列表
  仍有跟随者（那些不合格的）即私下退役，而非公共回退——但仅限**完整**快照：
  驱逐后刷新为 partial/失败时，未扫描的 workspace 可能还有合格跟随者，事件
  交给既有推迟块，而不是在证据不完整时退役。
- 恢复的 legacy 背压重解析：门开启下过滤后的 map 无 delivery、但完整快照上
  原始跟随者存在时，退役（`retireBoundTask`）而不是把任务留给公共 absence
  门——与既有 role-aware「no role matched」退役对齐。
- 冷启动判定读**原始**绑定存在性，而非过滤后的 map：评论车道冷空推迟、其
  连击计数、刷新 catch 里的 `noAuthoritativeMap`，都只在没有任何原始行命名
  PR 时才把「map 为空」当作「没有绑定」。门开启时全不合格快照的 map 为空但
  sidecar 明明可读；车道不得停摆（最长 30 轮）或写下虚假的
  `bindings_cold_empty` 降级。

`processCommentLane` 的 mention 豁免探针消费
`resolveBoundTargets(...).targets`：仅有不合格绑定的 PR 失去豁免，其普通评论
被 lane 丢弃而非先认领再退役——可观察结果相同（不投递、不公开回复）。当豁免
本会放行该评论（allowlist 列名的发送者、路由准入）但门排除了所有跟随者时，
跳过行记 `bound_watch_required`，而非未绑定 PR 闲聊产生的 `mention_required`。

watch 事件：检测冻结 `resolveBoundDelivery`（已过滤），两种 drain 无候选即
退役（`watch_no_target` / `watch_no_candidate`，role-aware drain 退役）——
但纯门排除先获得**一个宽限周期**：转换留在 pending（legacy drain，含 partial
扫描下冻结的缺失目标）或不认领（role-aware drain），下一轮对新快照重解析。
快照抓取之后才安装的 watch 因此能投递它要抓的事件；第二次纯门排除照旧退役。
宽限是内存里「键 → 延迟时的快照代际」的映射，投递或最终退役时清除；只有
更新的代际仍判定该事件被门排除时才消耗它，因此同一轮里对同一 PR 的第二次
drain 不会消耗宽限。

评论监视（`watchPrComments`）经同一个已门控的 `resolveBoundTargets` 解析
目标，对原始跟随者集合（而非仅目标）查询已发评论归属（保证 Gone 回退的排除
集完整）。全不合格的跟随者集合以 `bound_watch_required` 日志行跳过评论
（纯作者排除的跳过保留 `comment_watch_no_target`）——但第一次纯门跳过把
游标**留在该评论之前**一个宽限周期，而不是推进过去：快照抓取之后才安装的
watch 能在下一轮投递该评论；第二轮跳过并推进。两种情形都无公开回复。

## 关键设计决策

- **D1 — 按 role 门控，按 (会话, PR) 判定。** 用户把门限定在 `/review` 与
  `/verify-pr` 会话；role 是绑定对该来源的记录。对 PR A 的 watch 绝不让同一
  会话对 PR B 的绑定合格。
- **D2 — 推导，不持久化。** 不加 sidecar 字段、不加新写路径、没有要保持正确
  的同步：扫描读取 watch 流程本就维护的实体。装/停 watch，下一个完整快照即
  反映。
- **D3 — fail-open。** 未知 `watching`（检测失败、旧 daemon、畸形值）即合格。
  门用于降噪；降级回今天的投递比饿死一个正在 watch 的会话更安全。
- **D4 — 过滤目标，不过滤绑定。** 把不合格绑定从快照中删掉会污染
  `followed`/absence，为确实有绑定的 PR 打开不可逆的公共路径。原始列表保留
  它们；只有目标选择做过滤。
- **D5 — opt-in。** `requireBoundWatch` 默认关闭；既有部署行为字节级不变。
  要求 `deliverToBoundSessions`。
- **D6 — 轮询集合不变。** 不合格绑定保留 watch 基线与终态观察；事件在 drain
  退役。成本受该 pass 的内建预算约束——`prWatchLimit` 已弃用且被忽略；
  优化轮询集合是后续工作。
- **D7 — 退役要呈现，且点名门。** 每条新退役路径都写既有的 stderr 行 +
  channel-event 日志行（带 reason 的 skip/retire），被门控掉的事件绝不静默。
  凡排除来自 `watchGateExcludes`——两种模式的 dispatch 退役、评论监视跳过、
  mention 车道跳过——reason 一律 `bound_watch_required`；沿用的 reason
  （`no_role_matched`、`comment_watch_no_target`、`mention_required`）保留
  本义，绝不把运维引向什么都没过滤的子系统。

## 受影响文件

| 文件                                                                              | 改动                         |
| --------------------------------------------------------------------------------- | ---------------------------- |
| `packages/cli/src/serve/routes/session-pr-watches.ts`（+ 测试）                   | 新增：watch 检测             |
| `packages/cli/src/serve/routes/session-pr-bindings.ts`（+ 测试）                  | 把 `watching` 接进条目       |
| `packages/cli/src/commands/channel/daemon-worker.ts`（+ 测试）                    | 校验/透传 `watching`         |
| `packages/channels/base/src/types.ts`                                             | `PrBindingEntry.watching?`   |
| `packages/channels/github/src/GithubAdapter.ts`（+ 测试）                         | 选项、过滤、退役路径         |
| `packages/channels/github/src/index.ts`（+ 测试）                                 | 描述符 + 校验                |
| `packages/web-shell/client/i18n.tsx`                                              | en + zh 文案                 |
| `packages/web-shell/client/components/channels/ChannelEditorDialog.tsx`           | 字段顺序 + 前置条件门        |
| `packages/web-shell/client/components/channels/channel-editor-state.ts`（+ 测试） | `requiresBoundDelivery` 镜像 |
| `docs/users/features/channels/github.md`                                          | 选项行 + 投递章节            |
| `docs/developers/qwen-serve-protocol.md`                                          | `bound_watch_required` 原因  |
| `docs/design/…`（本双语文档）                                                     | 设计                         |

## 风险

- **gate 解析脆弱性。** verify-pr 的 gate 字符串由模型按 skill 契约撰写；
  解析器无法确定的拼法一律 fail-open（会话继续接收事件），绝不落成确认的
  「无 watch」。token 解析接受旗标顺序变化、脚本路径带引号、续行与尾注释。
- **扫描成本。** 每次绑定轮询（默认 60s）每 workspace 一次 `git worktree list`
  （10s 超时）+ cron 文件读取，verify-pr watch 需要建键时再加一次
  `git remote get-url origin`。与 Web Shell watches 页面按需使用的机制相同。
  绑定扫描还有第二个消费者 `runPrWatchObservationTick`，每 5 分钟 tick 付出
  同样的每 workspace 成本却不读 `watching`；它已不再惰性。该常量在 #17214 中
  移除、启用即 deps 存在性，因此只要生效的订阅带有事件，该 tick 就会跑：订阅取
  `serve.sessionPrWatch`、其环境变量覆盖，两者都未配置时取弃用的 per-host
  channel 别名。这里要求的守卫改由实测回答——[配置与渠道迁移](2026-11-14-daemon-pr-watch-config-migration.zh-CN.md)
  §9 实测整次扫描后定案保留三次扫描。
- **partial 快照下 `watching` 陈旧。** 保留行上次盖上的 `watching` 是陈旧
  证据——能刷新它的那次扫描读不到该会话的 sidecar——因此保留时**剥掉**该
  标志（行仍命名其 PR、仍按新旧竞争）。门随后对保留行 fail-open：永久
  partial 期间安装的 watch 不会被读成确认的 `false` 从而在该 partial 持续
  期间禁投该会话。行保留其 PR 与新旧顺序，只有 watch 标志变为未知，直到该
  会话再次被列出。**完整**快照上，一个宽限周期（见 §5）覆盖安装窗口：第一次
  纯门排除留住事件，让更新的快照能投递它。宽限按快照代际计（同一轮里对同一
  PR 的第二次 drain 不会消耗它），且只有一个周期，不是保证——更晚安装的
  watch 仍会错过该事件，这与任何快照派生信号的窗口相同。
- **`available: false` 混淆两种状态。** worktree 列举把「git 失败」（瞬时）
  与「不是仓库」（永久）都吞成 `available: false`，检测对两者都 fail-open。
  非仓库 workspace 里不可能有 `/autofix-pr` watch，但 `/verify-pr --watch`
  的 cron 任务活在 checkout 之外、仍然可读——检测放弃了一个本可读到的信号，
  门在那里永久空转。fail-open 意味着什么都不坏，stderr 行点名 workspace；
  区分两种状态是后续工作。
- **Visuals。** 新编辑器字段可能移动 channel-editor 截图；diff 属实则更新
  visuals 基线。

## 验证计划

- 单元：检测（两个来源、终态标记、禁用任务、畸形 gate、纯注释与形似脚本
  gate、工作区 remote host 建键、失败 → undefined）；路由接线（已知/未知、
  live 合并行、不可解析 URL）；worker 校验（非 boolean 只丢字段）；适配器——
  legacy 赢家跳过、review 角色跳过、role-aware 组跳过（先过滤再选赢家）、
  按 PR 作用域、Gone 回退跳过与 partial 推迟、复核退役 vs 作者排除/移除的
  冻结目标、dispatch 退役（两种模式、门 reason）、恢复退役、刷新失败推迟、
  冷启动原始存在性、一个宽限周期（评论 + watch drain）、关门字节兼容、
  未知 `watching` 合格；编辑器——前置条件镜像、禁用开关、存储值内联错误。
- E2E（测试计划在 `.qwen/e2e-tests/`）：daemon + github channel 对测试仓库；
  一次性 verify 会话 vs `--watch` 会话；评论与 `ci_failure`/`head_change`
  事件；断言投递/退役日志行，且无公开回复。

## 验收标准

1. 门关闭（默认）：所有既有测试原样通过；投递行为字节级一致。
2. 门开启：`watching === false` 的 role `review`/`verify` 绑定在两种模式、
   任何路径（新派发、Gone 回退、恢复、watch drain、评论监视、复核）下都不是
   投递目标。
3. 门开启：同一会话对该 PR 有活跃 watch（`watching === true`）时照旧接收。
4. 门开启：PR 有跟随者但无合格目标的事件私下退役并留日志行；绝不为它产生
   公开回复。
5. `fix`/无类型绑定与未知 `watching` 不受影响。
6. 检测失败降级回今天的行为（fail-open）并写诊断行；不使快照 partial。
7. 门导致的退役/跳过在每条车道（dispatch、评论监视、mention 车道）都记
   `bound_watch_required`；沿用的 reason 保留本义。
8. 第一次纯门排除留住事件一个周期；新快照显示 watch 即投递，第二次排除
   才消费。
9. 全不合格快照不停摆冷启动车道；GitHub Enterprise host 上的 verify-pr
   watch 用工作区自己的 host 建键。

## 开放问题

无阻塞项。后续（非本次改动）：在活跃轮询集合中跳过不合格绑定，省掉它们的
`pulls.get` 预算。
