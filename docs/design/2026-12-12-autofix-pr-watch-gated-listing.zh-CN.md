# 仅在会话持有 watch 时向模型提供内置 `/autofix-pr` 技能

[English](2026-12-12-autofix-pr-watch-gated-listing.md) | [简体中文](2026-12-12-autofix-pr-watch-gated-listing.zh-CN.md)

状态：已实现。日期：2026-12-12。

## 问题

每个会话都会在启动的 `<available_skills>` 列表里广告内置 `autofix-pr` 技能，无论用户是否真的在 watch 某个 pull request。它渲染后的条目曾为 540 字符（437 字符的 `description` 加上 `<skill>` 包装）——按 `/context detail` 实测为 144 tokens。此后 names-only 启动档（#20187）落地，把该行削到只剩名字、11 tokens；本闸门则整条移除，该行归 0——它出现在每个会话每个请求的缓存前缀中。

`autofix_pr` **工具**已经是按需的：只有内置技能被激活时才注册，注册后仍保持 deferred。仍然无条件消耗上下文的是**技能列表条目**。

## 现状

- `SkillManager.isSkillActive()` 对任何没有 `paths:` frontmatter 字段的技能都返回 `true`，因此 `autofix-pr` 永远合格。
- `collectAvailableSkillEntries()` 通过 `skillModelInvocationBlock()` 过滤，后者会查询 `isSkillActive()`；启动前导与每轮增量都基于这些条目渲染。
- 现有两种机制可以隐藏技能，但都不适合本技能：
  - `disable-model-invocation: true` 会移除条目，`/autofix-pr` 斜杠命令仍可用，但模型再也无法调用该技能。定时 watch 轮次以 prompt `Run /autofix-pr tick <owner>/<repo>#<n> …` 投递，并作为纯文本到达模型：TUI（`use-llm-stream.ts`）、daemon/ACP 会话（`Session.ts` 的 `#executeCronPromptInner`）与 headless（`nonInteractiveCli.ts`）都直接投递 `job.prompt`，不展开斜杠命令，而 `cron_create` 要求 prompt 写成指令而非斜杠命令。因此把技能对模型隐藏会打断所有定时轮次，需要在每条投递路径新增 fire 时展开，并迁移已落盘任务的 prompt。
  - `paths:` 是硬门而非列表提示：未激活的条件技能会被 `SkillTool.validateToolParams()` 拒绝。`/autofix-pr` 不是由接触文件触发的，而重新水合的轮次在需要技能之前不会接触任何匹配文件。
- core 中无需任何文件系统扫描即可取得 watch 状态：`autofix-pr-grants.ts` 保存本会话自己的 `prepare` 所确认的 watch，`Config.getCronScheduler().list()` 暴露本会话的定时任务，包括重启后重新水合的 durable 任务。

## 目标

- 普通会话的 `<available_skills>` 不携带 `autofix-pr` 条目。
- 持有 watch 的会话继续提供该技能，使定时轮次、`/autofix-pr resume`、以及重新调用技能的后台修复后续步骤都照常工作。
- 在启用 cron 且未设置 shell 沙箱的会话中，`/autofix-pr` 始终可由用户调用——与下文风险与验收标准同一口径，因为其余情况下 `BundledSkillLoader` 根本不注册该命令。
- 不改动 cron 投递路径、已落盘任务的 prompt，以及 `autofix_pr` 工具自身的激活。

## 非目标

- 不新增 frontmatter 字段，也不引入通用的「deferred 技能」机制。
- 不改动 `BUNDLED_LISTING_BUDGET`：该棘轮衡量的是每个可被模型调用的内置技能的 frontmatter 潜在体积，而这一体积未变。
- 不改动 watch 的启动、调度或停止方式。

## 方案

通过从 `autofix-pr-grants.ts` 导出的共享判定 `isBundledAutofixPr(skill)`，在 `SkillManager.isSkillActive()` 中为内置技能加闸：

```ts
if (isBundledAutofixPr(skill)) {
  return this.hasAutofixPrWatch();
}
```

`hasAutofixPrWatch()` 在任一信号成立时为真：

1. `hasConfirmedWatch(sessionId, config.getTargetDir())` —— 本会话通过自己的 `prepare`、**在它当前所处的目录下**确认过 watch，无论该 watch 的工作树根植于哪个目录。过期条目不仅在 `cleanup` / `prepare` 时清理，在 `status` 或 helper 拒绝（`not_prepared`、`watch_stopped`、`watched_elsewhere`）证明本会话不再拥有该 watch 时也会立即清除；已 `ended` 的 watch 即便仍列为本会话的也会被丢弃。把该信号限定到 `targetDir`，意味着 `/cd` 到另一个克隆后不再在那里提供该技能，而该 watch 自己的定时轮次仍可通过信号 2 触达。
2. `config.isCronEnabled()` 且存在探测命令点名本会话、**并且能对上 helper 写入记录**的定时任务：`autofixPrWatchGate(job.gate)` 解析出 `{pr, session, task?}`，要求 `session === sessionId`，且 `hasRecordedWatchTask(...)`（本会话 `schedule` 的记录）或 `watchStateConfirmsTask(...)`（`prepare`/`schedule` 写入的状态文件）成立。匹配器整行锚定到 `packages/cli/src/commands/autofix-pr/schedule.ts` 打印的精确探测命令，并通过 CLI 契约测试把生产端与匹配端钉在一起（含带端口主机与无 `--task` 的历史形态）。**形状本身不是授权**：`cron_create` 的 gate 由模型提供，无 watch 的会话本可手写一条点名自己的探测命令来换取技能及其 `allowedTools`；任务 id 必须来自 helper 的记录，或 `prepare`/`schedule` 留下的状态文件——后者是跨重启存续的那一份。两条臂里状态文件更弱：它位于模型可写的工作区内，会话自己就能写，因此它只决定「是否提供该技能」，无人值守修复的边界仍只取自内存记录。归属取自 gate 而非 `job.boundSessionId`：终端 watch 是 session-only、根本没有绑定。绑定到本会话的 durable 任务在重启后存续，因此重新水合的轮次仍能找到技能。

在 `SkillTool.validateToolParams()` 中：

- 在实时路径上，内置 `autofix-pr` 的检查位于缓存的 `availableSkills` 与 `commandExists` 短路**之前**（仅在未被用户配置禁用时执行）。这里实时调用 `skillModelInvocationBlock(..., liveOnly = true)`，无需依赖 `SkillManager` 事件即可同时处理正向与反向切换（接受新确认的 watch、拒绝刚停止的 watch），并防止 `BundledSkillLoader` 注册的 `/autofix-pr` 内置斜杠命令绕过闸门。
- `getModelInvocableCommands()` 的实时路径也把已启用的可模型调用 `knownSkills` 加入 shadow 集合，与 pinned-turn 快照路径及 `skill-utils.ts` 保持一致，避免被加闸的内置斜杠命令泄漏到报错提示列表里。
- 在 pinned-turn 快照路径与实时路径上，被拒绝的调用共用同一辅助函数返回消息，优先级如下：开启了 `tools.executionSandbox` 的会话被告知沙箱是阻塞因素（沙箱同样会关闭 cron，且两者都无法在会话内解除，此时点名 cron 会让模型去改一个它改不了的设置）；其次是 cron 被禁用的会话被告知 cron 是阻塞因素（因为 `BundledSkillLoader` 在 cron 关闭时不会注册 `/autofix-pr`）；其余情况点名 `/autofix-pr <pr>` 与 `/autofix-pr resume <pr>`。

## 设计决策与理由

- **用 watch 状态，而不是新的 frontmatter 标志。** 该条件是会话的属性，而非技能文件的属性，且 core 已持有两个信号。新增标志只会为单一消费者增加接口面。
- **仅限 bundled 层级。** 名为 `autofix-pr` 的项目级或个人级技能会遮蔽内置技能，必须保持其自身行为；`isBundledAutofixPr()` 检查 `skill.level === 'bundled'`。
- **用内存信号，而不是扫描 `.qwen/tmp`。** 在 daemon 之外 watch 根植于克隆的主工作树，在 daemon 之内根植于会话自身的 toplevel，因此以 `getProjectRoot()` 为键的扫描会漏掉「在链接工作树中运行的终端会话所拥有的 watch」。confirmed-watch 映射记录的是「从哪个目录确认的」，列表判定正是拿它与本会话当前的 `targetDir` 比较。
- **授权取自 helper 写入的记录，形状只作筛选。** `cron_create` 的 gate 由模型提供，因此「长得像探测命令」绝不能等于授权：任务 id 必须对上 `schedule` 的记录，或 `prepare`/`schedule` 留下的状态文件（后者让 watch 跨重启存续，但它位于模型可写的工作区，因此只决定「是否提供」，不授予别的权限）。归属再取自 gate 而非 `boundSessionId`，两条前提缺一不可：`CronScheduler.list()` 会把共享项目文件里的 durable 任务暴露给所有会话，而 `/clear` 保留 Config 及其调度任务——因此按绑定判定会把离开会话的任务交给后继会话；终端 watch 更是 session-only、完全没有绑定。把匹配器锚定到 `schedule.ts` 的精确格式，可防止任意提到 `autofix-pr snapshot` 的调度命令解锁技能。
- **`/clear` 显式删除离开会话的 session-only watch 任务，轮换本身不删。** 后继会话被拒绝加载技能，「删除不属于本会话的任务」那一轮永远跑不到；任务若留着，探测命令会一直触发到过期。但删除**不能**放进 `startNewSession()`——它分不清前向切换与回滚。`/resume` 与 `/branch` 也会调用它，但只在**越过各自的提交点**（UI re-key）之后：切换失败会在此之前回滚到持有该 watch 的会话，其任务因此留存；而切换一旦提交，就是永久离开该对话，其探测命令不能再把轮次投递进一个本闸门拒绝的会话——在那里「删除该任务」的轮次已经跑不起来。改成按每次轮换清扫，则会把失败切换回到的那个会话的 watch 悄悄停掉。durable 任务在任何情况下都不删：`cancelSessionCron` 本身就拒绝 durable 任务，而它们是项目级的，别的会话或重启后仍可能持有，daemon 的 watch 由 `/autofix-pr stop` 结束。
- **按 `targetDir` 限定确认项，而不是加目录迁移钩子。** 所有失效路径读的都是当前克隆，因此会话级的确认项在 `/cd` 之后永远无法被清除。在列表判定里比较记录的目录即可闭合该问题，无需改动 `Config.relocateWorkingDirectory`，且该 watch 的定时轮次仍由 gate 信号服务。
- **在缓存短路前实时读取校验。** `availableSkills` 只在 `SkillManager` 事件时刷新，确认和忘掉 watch 都不会触发事件。把实时闸门放在 `skillExists` 和 `commandExists` 之前，确保开启与关闭两个方向都立即生效，且内置斜杠命令不会绕过闸门。
- **两条校验路径给出相同答复，并按沙箱 / cron 拆分提示。** 一轮可能运行在 pinned 技能快照下，也可能针对实时列表；两条路径共用同一辅助函数，沙箱开启时点名沙箱、cron 关闭时点名 cron，其余情况指向 `/autofix-pr`。
- **在 `status` 与失去所有权的拒绝码时清理过期 confirmed watch。** 如果另一个会话停止或接管了 watch，`status` 或 helper 拒绝（`not_prepared`、`watch_stopped`、`watched_elsewhere`）会清理内存条目，防止列表在本会话余下生命周期里一直锁在打开状态。`pr_closed` 刻意保留条目以便本轮的 `cleanup` 仍可免确认运行；`status` 在 `unreadable` 非空时跳过缺失 PR 清理，避免瞬时 I/O 故障导致误删。
- **仅在 cron 启用时调用 `getCronScheduler()`**，因此列表判定绝不会为关闭 cron 的会话构造调度器。其构造函数无副作用，`list()` 是纯读取。

## 约束

- 闸门不得让持有 watch 的会话无法触达技能，包括 daemon 重启后以及 `/clear` 或 `/resume` 之后。
- 斜杠命令路径不受影响：`disableModelInvocation` 保持未设置，因此在启用 cron 的会话中，`/autofix-pr` 照常加载技能并应用其 `allowedTools` 与 hooks。
- 判定是同步且廉价的：一次映射查找、至多一次内存列表扫描，外加——仅当某条 gate 点名本会话且没有内存记录时——对该 PR 状态文件的一次有界读取。该读取走 `openSyncNoFollow` 并带 `O_NONBLOCK`，要求是普通文件且不超过 `WATCH_STATE_MAX_BYTES`，按量得的长度定长读取而非读到 EOF（并发追加因此越不过上限），任何失败都 fail-closed，因此修复 agent 在同一个 `.qwen/tmp` 里放的 FIFO 或软链既不能阻塞会话线程，也不能造成无界读取。它在每次列表收集时运行一次，而列表收集按 manager 记忆化两秒。

## 风险

- **状态文件那条臂读的是 `targetDir`，不是 watch 根目录。** 生产端把该文件根植于克隆的主工作树，因此在子目录或链接工作树中启动的会话里两者不同，轮换抹掉内存记录后这条臂无法重新提供技能。fail-closed：用户用 `/autofix-pr resume <pr>` 重新武装。`isSkillActive` 是同步的，而 core 没有同步获取主工作树的接口，因此闭合它属设计变更，登记在 #20339，而不是在此换个路径。

- **可发现性。** 在没有 watch 的会话中，用自然语言要求模型去 watch 某个 PR 不再能触达技能；拒绝消息会点名斜杠命令（或沙箱、或 cron）。这是为节省上下文而有意接受的取舍，已记录在 `docs/users/features/autofix-pr.md`。
- **技能根本无法运行的会话。** `BundledSkillLoader` 在 cron 禁用时本就隐藏依赖 cron 的内置斜杠命令，并在 `tools.executionSandbox` 下拒绝技能命令，因此这些会话里的模型调用会收到点名真实阻塞因素的拒绝消息，而不是无条件广告该技能、或指向一个会话内改不了的设置。
- **`/cd` 到另一个克隆之后**，本会话在原目录**确认**的 watch 不再提供该技能（切回原目录后恢复）；已经排过任务的 watch 仍保持可达——gate 信号有意不按目录隔离，否则 `/cd` 之后该 watch 自己的定时轮次会被拒绝加载它需要的技能。
- **任务已过期但状态文件仍在的 watch** 在 resume 时不被提供，因此恢复的转录不会重新武装该技能的副作用。该状态下没有存活的 watch 需要服务；`/autofix-pr resume <n>` 会启动一个并重新应用它们。
- 拒绝 resume 重新武装时的调试原因，对本技能仍写作 "its `paths:` activation has not fired"。这是一条本地调试日志，且既有措辞被一条针对 `paths:` 技能的测试断言；保持不变。

## 验证计划

- `packages/core/src/skills/autofix-pr-listing.test.ts`（新增，23 条用例），在临时目录中针对真实 `Config` 实例：
  - 无 watch → 不在列表中且 `isSkillActive()` 为 false；
  - 确认后在列表且允许调用，随后不发 `SkillManager` 事件直接 `forgetConfirmedWatch` → 不在列表且被拒绝（覆盖 release 侧缓存穿透）；
  - 双会话隔离 → 内存 confirmed watch 仅对确认会话生效；
  - 经 `addCronTask` + `enableDurable` 的真实持久化水合 → 仅对绑定会话提供，同项目共享任务文件的兄弟会话不可见；
  - 会话内定时 watch → 在列表中，探测命令不带任务 id 时同样在列表中；
  - 重启后状态文件与探测命令都不带任务 id → 在列表中；之后 `schedule` 往该文件写入任务 id，也不使更早的探测命令失效；
  - 无关或伪造的 gate（`echo autofix-pr snapshot …`、`; echo pwn`）→ 拒绝；
  - 同名项目级技能 → 不加闸且在列表中；
  - 注册了内置 `autofix-pr` 斜杠命令 provider 时的实时校验 → 无 watch 时返回提示且不泄漏进错误列表，确认后放行；
  - 禁用 cron（`QWEN_CODE_DISABLE_CRON=1`）→ 不在列表中，且实时路径与 pinned-turn 路径均返回 cron 禁用提示；
  - pinned-turn 快照 → 无 watch 时拒绝、有 watch 时放行；
  - 缓存列表早于 watch → 被接受；
  - `/clear` → `dropSessionWatchTasks` 加轮换之后，离开会话的 session-only watch 任务从 `list()` 消失，无关任务、该会话的 durable watch、以及点名另一个会话的 session-only 探测都保留，后继会话的列表与校验都拒绝它；
  - 核心轮换及其回滚 → watch 任务两段都保持武装，回到的会话通过其状态文件重新拿到技能；
  - 状态路径不是普通文件（仅 POSIX）→ FIFO、指向别处文件的软链、以及被填充到超过读取上限的普通文件，各自在不阻塞的前提下被拒绝；去掉守卫时 FIFO 那一臂是超时而非断言失败；
  - 用户禁用了该技能 → 实时路径给出「已禁用」消息，有无 confirmed watch 都一样，绝不给 watch 提示；
  - `relocateWorkingDirectory()` 迁到另一个克隆 → 已确认的 watch 不再在那里提供该技能，而定时 watch 仍通过其记录的任务触达（链接工作树的情形）；
  - 真实 Config 上的 `restoreLoadedSkillsFromHistory()` → 有重水合的已绑定 durable watch 时重装 `autofix_pr`，没有时不重装；
  - 沙箱开启且 cron 关闭 → 两条校验路径都返回沙箱消息，而非 cron 消息。
- `packages/core/src/tools/autofix-pr.test.ts`：验证 `status`（`thisSession: false`、已 `ended` 的 watch、不带 `pr` 的裸 `status` 空列表、`unreadable` 非空时保留、带 `pr` 的空列表不清除同根下另一个 PR 的确认项）与全部失去所有权的拒绝码（`not_prepared`、`watch_stopped`、`watched_elsewhere` 清除；`pr_closed`、`task_replaced` 保留）。
- `packages/cli/src/commands/autofix-pr/schedule.test.ts`：契约测试，把真实 `runSchedule` 的输出喂给 core 的 `autofixPrWatchGate(...)`。
- `packages/cli/src/ui/commands/clearCommand.test.ts`：`/clear` 以离开会话的 id 调用 `dropSessionWatchTasks`，恰好一次，且早于 `startNewSession`——这条接线把删除动作挡在轮换路径之外。
- `packages/cli/src/ui/opentui/session-switch.test.ts`，五条腿：提交成功的 resume 与 branch 各自删除离开会话的 watch 任务；客户端初始化失败而回滚的 resume 与 branch 一个都不删；以及 resume 到当前已在的会话时保留它自己的任务——那不是轮换。
- `packages/cli/src/commands/autofix-pr/schedule.test.ts` 另以真实 `scheduledTask` 输出建表，覆盖生产端会打印的各形态（默认、带端口主机、无任务 id 的 watch），逐一喂给 core 匹配器；每种形态还写出生产端留下的状态文件并喂给 `watchStateConfirmsTask`：会话与任务 id 都对上才确认，换任务 id 或换会话都不确认。
- 变异见证，每臂都对着它要保护的那条用例运行并还原：去掉 gate-session 归属、去掉 helper provenance 校验、去掉 `/clear` 任务清扫、去掉 `targetDir` 限定、去掉沙箱分支、去掉裸 `status` 清扫分支、去掉 `ended` 子句、缩小失去所有权拒绝码集合、把 `task_replaced` 加进该集合、收紧锚定正则的主机段或任务段、把实时闸门改为按层级而非按名字解析、删除 `hasAutofixPrWatch()` 的 cron 分支、去掉状态文件那条臂的会话相等判断、去掉任一条臂的任务 id 相等判断、去掉任一条臂的「无任务 id」放宽、去掉 `status` 清扫的 `pr` 过滤、把 `targetDir` 限定照搬到记录任务那条臂上、删除 `knownSkills` 遮蔽展开、把状态文件读取换成普通阻塞 `openSync`、改为非阻塞但不带 `O_NOFOLLOW`、去掉普通文件与体积守卫、把清扫放回每次轮换、去掉 `/clear` 的调用、把它的过滤从「点名的会话」放宽为「任意 watch 探测」、去掉 resume 提交点上的删除、让实时闸门接管已禁用技能——每一臂都让各自点名的用例转红。让轮换连 durable watch 任务一起删除，会让 `/clear` 用例转红；只删掉循环里的 `durable` 跳过则不会，因为 `cancelSessionCron` 本身就拒绝 durable 任务，故该跳过不再作为独立守卫保留。同理，实时闸门里单独查 `skills.disabled` 的那一行与 `isSkillEnabled` 重复（后者按两种拼写读取），故只保留后者。
- 相关套件全绿：13 个 core 测试文件（651 条）与 3 个 CLI 测试文件（63 条）；core 与 CLI 全量 `typecheck` 通过。
- TUI 证据：两臂取自同一个 head、同一个临时项目、同一 110 列终端与同一主题，经 `integration-tests/terminal-capture` 驱动。把 `isSkillActive` 里的闸门摘掉时，`/context detail` 报告 `Skills` 为 797 tokens、`autofix-pr` 行为 11 tokens；闸门在位时为 786 tokens、该行 0。两臂都跑在已带 names-only 档（#20187）的基点上，因此该行是 11 而不是它落地前实测的 144。
- 零 mock 的真实环境验证：真实 `Config`、真实 `cron_create` 工具、真实 `runSchedule` 生产端写出它自己的状态文件，以及临时 git 仓库中的真实持久化水合，覆盖「模型手写的探测命令装上了任务但仍被拒绝」「`/clear` 删掉 session-only watch 任务而 durable 任务保留」「生产端写出的文件只让其归属会话拿到技能」「`/cd` 后定时 watch 仍触达而已确认的 watch 停止提供」「会话切换及其回滚保住 watch 任务」，以及在状态路径上放真实 `mkfifo`／软链／超限文件时约 1 毫秒内被拒绝而不是阻塞。

## 验收标准

- 普通会话的 `<available_skills>` 不携带 `autofix-pr` 条目，即使同项目另一会话持有 durable watch 也不泄漏。
- 持有 watch 的会话列表携带它，且重启后定时轮次仍能调用该技能。
- 在启用 cron 的会话中，`/autofix-pr` 在每个会话中可用。
- 无 watch 时的模型调用在两条校验路径上均被拒绝——即使 `BundledSkillLoader` 已注册 `/autofix-pr` 命令、即使之前的 watch 刚刚停止、即使模型手写了一条形状正确的探测命令、以及即使 `/cd` 到了另一个克隆（就该会话在原目录确认的 watch 而言）——给出斜杠命令提示，或在沙箱 / cron 才是阻塞因素时给出点名它们的消息。
- `/clear` 之后，离开会话的 session-only watch 任务不再出现在 `getCronScheduler().list()` 中，无关任务与 durable 任务保持不变。提交成功的 `/resume` 与 `/branch` 同样删除它；失败并回滚的切换则保留，回到一个会话即恢复它的 watch。
- 上述全部 core/CLI 单测、变异见证、类型检查、lint 与本地真实环境检查均通过。

## 待决问题

- 其他少用的内置技能是否应获得同样处理，以及那是否值得一个通用机制而非按技能的条件。不在本次范围内。
