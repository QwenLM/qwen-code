# 仅在会话持有 watch 时向模型提供内置 `/autofix-pr` 技能

[English](2026-12-12-autofix-pr-watch-gated-listing.md) | [简体中文](2026-12-12-autofix-pr-watch-gated-listing.zh-CN.md)

状态：已实现。日期：2026-12-12。

## 问题

每个会话都会在启动的 `<available_skills>` 列表里广告内置 `autofix-pr` 技能，无论用户是否真的在 watch 某个 pull request。它渲染后的条目为 540 字符（437 字符的 `description` 加上 `<skill>` 包装）——按 `/context detail` 的实测为 144 tokens——出现在每个会话每个请求的缓存前缀中。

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
- `/autofix-pr` 在每个会话中都可由用户调用。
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

1. `hasConfirmedWatch(sessionId)` —— 本会话通过自己的 `prepare` 确认过 watch，无论该 watch 根植于哪个目录。过期条目不仅在 `cleanup` / `prepare` 时清理，在 `status` 或 helper 拒绝（`not_prepared`、`watch_stopped`、`watched_elsewhere`）证明本会话不再拥有该 watch 时也会立即清除。
2. `config.isCronEnabled()` 且存在归属本会话的定时任务（`job.boundSessionId === undefined || job.boundSessionId === sessionId`），并且其 `gate` 匹配 `isAutofixPrWatchGate(job.gate)` —— 整行锚定到 `packages/cli/src/commands/autofix-pr/schedule.ts` 打印的精确探测命令，并通过 CLI 契约测试把生产端与匹配端钉在一起。过滤 `boundSessionId` 可防止共享项目任务文件中其他会话的 durable 任务在无关会话里解锁该技能；绑定到本会话的 durable 任务在重启后存续，因此即使没有内存中的 watch，重新水合的轮次仍能找到技能。

在 `SkillTool.validateToolParams()` 中：

- 在实时路径上，内置 `autofix-pr` 的检查位于缓存的 `availableSkills` 与 `commandExists` 短路**之前**（仅在未被用户配置禁用时执行）。这里实时调用 `skillModelInvocationBlock(..., liveOnly = true)`，无需依赖 `SkillManager` 事件即可同时处理正向与反向切换（接受新确认的 watch、拒绝刚停止的 watch），并防止 `BundledSkillLoader` 注册的 `/autofix-pr` 内置斜杠命令绕过闸门。
- `getModelInvocableCommands()` 的实时路径也把已启用的可模型调用 `knownSkills` 加入 shadow 集合，与 pinned-turn 快照路径及 `skill-utils.ts` 保持一致，避免被加闸的内置斜杠命令泄漏到报错提示列表里。
- 在 pinned-turn 快照路径与实时路径上，被拒绝的调用共用同一辅助函数返回消息：启用 cron 时点名 `/autofix-pr <pr>` 与 `/autofix-pr resume <pr>`；当 `!config.isCronEnabled()` 时明确指出 cron 已禁用（因为 `BundledSkillLoader` 在 cron 关闭时不会注册 `/autofix-pr`）。

## 设计决策与理由

- **用 watch 状态，而不是新的 frontmatter 标志。** 该条件是会话的属性，而非技能文件的属性，且 core 已持有两个信号。新增标志只会为单一消费者增加接口面。
- **仅限 bundled 层级。** 名为 `autofix-pr` 的项目级或个人级技能会遮蔽内置技能，必须保持其自身行为；`isBundledAutofixPr()` 检查 `skill.level === 'bundled'`。
- **用内存信号，而不是扫描 `.qwen/tmp`。** 在 daemon 之外 watch 根植于克隆的主工作树，在 daemon 之内根植于会话自身的 toplevel，因此以 `getProjectRoot()` 为键的扫描会漏掉「在链接工作树中运行的终端会话所拥有的 watch」。confirmed-watch 映射以会话为键，与根目录无关。
- **按会话过滤 durable 任务并锚定 gate 语法。** `CronScheduler.list()` 会把共享项目文件里所有会话的 durable 任务暴露出来，因此必须校验 `boundSessionId` 才能保证同项目其他会话干净。把 `isAutofixPrWatchGate()` 锚定到 `schedule.ts` 的精确格式，可防止任意提到 `autofix-pr snapshot` 的调度命令解锁技能。
- **在缓存短路前实时读取校验。** `availableSkills` 只在 `SkillManager` 事件时刷新，确认和忘掉 watch 都不会触发事件。把实时闸门放在 `skillExists` 和 `commandExists` 之前，确保开启与关闭两个方向都立即生效，且内置斜杠命令不会绕过闸门。
- **两条校验路径给出相同答复，并拆分 cron 关闭提示。** 一轮可能运行在 pinned 技能快照下，也可能针对实时列表；两条路径共用同一辅助函数，在 cron 开启时指向 `/autofix-pr`，在 cron 关闭时说明 cron 是阻塞因素。
- **在 `status` 与失去所有权的拒绝码时清理过期 confirmed watch。** 如果另一个会话停止或接管了 watch，`status` 或 helper 拒绝（`not_prepared`、`watch_stopped`、`watched_elsewhere`）会清理内存条目，防止列表在本会话余下生命周期里一直锁在打开状态。`pr_closed` 刻意保留条目以便本轮的 `cleanup` 仍可免确认运行；`status` 在 `unreadable` 非空时跳过缺失 PR 清理，避免瞬时 I/O 故障导致误删。
- **仅在 cron 启用时调用 `getCronScheduler()`**，因此列表判定绝不会为关闭 cron 的会话构造调度器。其构造函数无副作用，`list()` 是纯读取。

## 约束

- 闸门不得让持有 watch 的会话无法触达技能，包括 daemon 重启后以及 `/clear` 或 `/resume` 之后。
- 斜杠命令路径不受影响：`disableModelInvocation` 保持未设置，因此在启用 cron 的会话中，`/autofix-pr` 照常加载技能并应用其 `allowedTools` 与 hooks。
- 判定是同步且廉价的：一次映射查找，至多一次内存列表扫描。它在每次列表收集时运行一次，而列表收集按 manager 记忆化两秒。

## 风险

- **可发现性。** 在没有 watch 的会话中，用自然语言要求模型去 watch 某个 PR 不再能触达技能；拒绝消息会点名斜杠命令（cron 关闭时点名 cron）。这是为节省上下文而有意接受的取舍，已记录在 `docs/users/features/autofix-pr.md`。
- **禁用 cron 的会话。** 由于 `BundledSkillLoader` 在 cron 禁用时本就隐藏依赖 cron 的内置斜杠命令，禁用 cron 会话里的自然语言模型调用会收到提示 cron 被禁用的拒绝消息，而不再无条件广告该技能。
- **任务已过期但状态文件仍在的 watch** 在 resume 时不被提供，因此恢复的转录不会重新武装该技能的副作用。该状态下没有存活的 watch 需要服务；`/autofix-pr resume <n>` 会启动一个并重新应用它们。
- 拒绝 resume 重新武装时的调试原因，对本技能仍写作 "its `paths:` activation has not fired"。这是一条本地调试日志，且既有措辞被一条针对 `paths:` 技能的测试断言；保持不变。

## 验证计划

- `packages/core/src/skills/autofix-pr-listing.test.ts`（新增，12 条用例），在临时目录中针对真实 `Config` 实例：
  - 无 watch → 不在列表中且 `isSkillActive()` 为 false；
  - 确认后在列表且允许调用，随后不发 `SkillManager` 事件直接 `forgetConfirmedWatch` → 不在列表且被拒绝（覆盖 release 侧缓存穿透）；
  - 双会话隔离 → 内存 confirmed watch 仅对确认会话生效；
  - 经 `addCronTask` + `enableDurable` 的真实持久化水合 → 仅对绑定会话提供，同项目共享任务文件的兄弟会话不可见；
  - 会话内定时 watch → 在列表中；
  - 无关或伪造的 gate（`echo autofix-pr snapshot …`、`; echo pwn`）→ 拒绝；
  - 同名项目级技能 → 不加闸且在列表中；
  - 注册了内置 `autofix-pr` 斜杠命令 provider 时的实时校验 → 无 watch 时返回提示且不泄漏进错误列表，确认后放行；
  - 禁用 cron（`QWEN_CODE_DISABLE_CRON=1`）→ 不在列表中，且实时路径与 pinned-turn 路径均返回 cron 禁用提示；
  - pinned-turn 快照 → 无 watch 时拒绝、有 watch 时放行；
  - 缓存列表早于 watch → 被接受。
- `packages/core/src/tools/autofix-pr.test.ts`：验证 `status`（`thisSession: false`、无 `unreadable` 的空列表、`unreadable` 非空时保留）与 helper 拒绝（`watched_elsewhere` 清除、`pr_closed` 保留）。
- `packages/cli/src/commands/autofix-pr/schedule.test.ts`：契约测试，把真实 `runSchedule` 的输出喂给 core 的 `isAutofixPrWatchGate()`。
- 相关套件全绿：10 个 core 测试文件（656 条）与 2 个 CLI 测试文件（49 条）；`npm run typecheck --workspace=@qwen-code/qwen-code-core` 通过。
- TUI 证据：两臂取自同一个临时项目、同一 110 列终端与同一主题，经 `integration-tests/terminal-capture` 驱动。`/context detail` 在基线树上报告 `Skills` 为 2.0k tokens、`autofix-pr` 行为 144 tokens；在本分支上为 1.9k tokens、该行 0。
- 本地真实环境验证：在隔离 `HOME` 与临时 git 仓库中针对本地 CLI/daemon 进程验证无 watch 列表、真实 `commandExists` 拒绝、watch 启动确认、跨会话持久化水合与停止释放。

## 验收标准

- 普通会话的 `<available_skills>` 不携带 `autofix-pr` 条目，即使同项目另一会话持有 durable watch 也不泄漏。
- 持有 watch 的会话列表携带它，且重启后定时轮次仍能调用该技能。
- 在启用 cron 的会话中，`/autofix-pr` 在每个会话中可用。
- 无 watch 时的模型调用在两条校验路径上均被拒绝——即使 `BundledSkillLoader` 已注册 `/autofix-pr` 命令且即使之前的 watch 刚刚停止——给出斜杠命令提示（cron 关闭时给出 cron 禁用消息）。
- 上述全部 core/CLI 单测、变异见证、类型检查、lint 与本地真实环境检查均通过。

## 待决问题

- 其他少用的内置技能是否应获得同样处理，以及那是否值得一个通用机制而非按技能的条件。不在本次范围内。
