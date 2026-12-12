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

在 `SkillManager.isSkillActive()` 中为内置技能加闸：

```ts
if (skill.level === 'bundled' && skill.name === 'autofix-pr') {
  return this.hasAutofixPrWatch();
}
```

`hasAutofixPrWatch()` 在任一信号成立时为真：

1. `hasConfirmedWatch(config.getSessionId())` —— 本会话通过自己的 `prepare` 确认过 watch，无论该 watch 根植于哪个目录。
2. `config.isCronEnabled()` 且存在 `gate` 含 `autofix-pr snapshot` 的定时任务 —— 与技能自身对 `cron_list` 使用的判据相同。durable 任务在重启后存续，因此即使没有内存中的 watch，重新水合的轮次仍能找到技能。

`SkillTool.validateToolParams()` 在既有的 disabled 与 `paths:` 分支之后，为该技能增加一个分支。它通过 `skillModelInvocationBlock(..., liveOnly = true)` **实时**读取闸门，技能可用时返回 `null`；否则返回一条点名 `/autofix-pr <pr>` 与 `/autofix-pr resume <pr>` 的提示。同一方法顶部的 pinned-turn 快照路径也返回这条提示，而不是 `paths:` 的措辞——后者对按 watch 加闸的技能是错的。两条路径共用一个常量。

## 设计决策与理由

- **用 watch 状态，而不是新的 frontmatter 标志。** 该条件是会话的属性，而非技能文件的属性，且 core 已持有两个信号。新增标志只会为单一消费者增加接口面。
- **仅限 bundled 层级。** 名为 `autofix-pr` 的项目级或个人级技能会遮蔽内置技能，必须保持其自身行为；闸门检查 `skill.level === 'bundled'`。
- **用内存信号，而不是扫描 `.qwen/tmp`。** 在 daemon 之外 watch 根植于克隆的主工作树，在 daemon 之内根植于会话自身的 toplevel，因此以 `getProjectRoot()` 为键的扫描会漏掉「在链接工作树中运行的终端会话所拥有的 watch」。confirmed-watch 映射以会话为键，与根目录无关。
- **校验时实时读取。** `availableSkills` 只在 SkillManager 事件时刷新，而确认 watch 与重新水合 durable 任务都不会触发该事件。实时读取闸门可避免过期快照拒绝合法轮次。这与同一方法中既有的「实时查询可被模型调用的命令提供者」做法一致。
- **两条校验路径给出相同答复。** 一轮可能运行在 pinned 技能快照下，也可能针对实时列表；提示为共享常量，因此模型无论走哪条路径都被告知同样的内容。
- **仅在 cron 启用时调用 `getCronScheduler()`**，因此列表判定绝不会为关闭 cron 的会话构造调度器。其构造函数无副作用，`list()` 是纯读取。

## 约束

- 闸门不得让持有 watch 的会话无法触达技能，包括 daemon 重启后以及 `/clear` 或 `/resume` 之后。
- 斜杠命令路径不受影响：`disableModelInvocation` 保持未设置，因此 `/autofix-pr` 照常加载技能并应用其 `allowedTools` 与 hooks。
- 判定是同步且廉价的：一次映射查找，至多一次内存列表扫描。它在每次列表收集时运行一次，而列表收集按 manager 记忆化两秒。

## 风险

- **可发现性。** 在没有 watch 的会话中，用自然语言要求模型去 watch 某个 PR 不再能触达技能；拒绝消息会点名斜杠命令。这是为节省上下文而有意接受的取舍，已记录在 `docs/users/features/autofix-pr.md`。
- **任务已过期但状态文件仍在的 watch** 在 resume 时不被提供，因此恢复的转录不会重新武装该技能的副作用。该状态下没有存活的 watch 需要服务；`/autofix-pr resume <n>` 会启动一个并重新应用它们。
- 拒绝 resume 重新武装时的调试原因，对本技能仍写作 "its `paths:` activation has not fired"。这是一条本地调试日志，且既有措辞被一条针对 `paths:` 技能的测试断言；保持不变。

## 验证计划

- `packages/core/src/skills/autofix-pr-listing.test.ts`（新增，8 条用例），在临时目录中针对真实 `Config`：
  - 无 watch → 不在列表中且 `isSkillActive()` 为 false；
  - 已确认的 watch → 在列表中；
  - 本会话从未确认的定时 watch → 在列表中；
  - 无关的定时任务 → 不在列表中；
  - 同名的项目级技能 → 不加闸且在列表中；
  - 无 watch 时的校验 → 在实时路径与 pinned-turn 路径上都给出该提示；
  - 缓存列表早于 watch 时的校验 → 被接受。
- 变异见证，每条都已运行并恢复：
  - 去掉 `isSkillActive()` 中的闸门，8 条中有 4 条转红；
  - 去掉 `validateToolParams()` 中的实时读取，恰好「过期快照」那条转红；
  - 在 pinned-turn 路径上恢复 `paths:` 措辞，恰好 pinned-turn 那条转红。
- 既有套件重跑全绿：`skill-manager`、`skill`、`skill-utils`、`bundled-skills.integration`、`bundled/autofix-pr/SKILL`、`config/autofix-pr-tool-activation`、`turn-skill-snapshot`、`core/environmentContext` —— 共 495 条，加上新文件为 503 条。
- `npm run typecheck --workspace=@qwen-code/qwen-code-core` 通过。
- TUI 证据：两臂取自同一个临时项目、同一 110 列终端与同一主题，经 `integration-tests/terminal-capture` 驱动。`/context detail` 在基线树上报告 `Skills` 为 2.0k tokens、`autofix-pr` 行为 144 tokens；在本分支上为 1.9k tokens、该行 0。基线臂的做法是把三个被改的源文件从 `origin/main` 检出、跑同一场景、再还原；事后已核验工作树干净。
- 完整 `npm run build` 在 `packages/web-templates` 的文档导出渲染器体积闸上失败（2198319 字节，上限 2197802）。在同一 head 上做本地 A/B —— 暂存改动、重建 core、重建 web-templates —— 复现出完全相同的字节数与失败，因此该红灯继承自基点，并非本次改动造成。取 TUI 证据需要该包的 `dist`，故在本地为一次构建临时抬高其构建期上限并立即还原该文件；抬高的上限与任何生成产物都不属于本次改动。

## 验收标准

- 普通会话的 `<available_skills>` 不携带 `autofix-pr` 条目。
- 持有 watch 的会话列表携带它，且重启后定时轮次仍能调用该技能。
- `/autofix-pr` 在每个会话中可用。
- 无 watch 时的模型调用被拒绝，且两条校验路径都给出点名斜杠命令的消息。
- 上述套件与 core 类型检查通过；web-templates 体积红灯经 A/B 归因于基点。

## 待决问题

- 其他少用的内置技能是否应获得同样处理，以及那是否值得一个通用机制而非按技能的条件。不在本次范围内。
