# Managed Agent 扩展子代理 `maxTurns` 支持

[English](2026-12-06-managed-subagent-max-turns.md) | [简体中文](2026-12-06-managed-subagent-max-turns.zh-CN.md)

状态：已针对 Issue #19276 实现。

## 问题与基线行为

扩展包会在子代理 frontmatter（`agents/*.md`）中声明 `maxTurns`（例如 `maxTurns: 64` 或 `maxTurns: 2`）。本地 Qwen Code daemon 通过 `parseMaxTurns` 解析该字段（接受正整数和正整数字符串），并将其映射为子代理推理循环的 `runConfig.max_turns`。

在当前 Managed Agent 中：

1. `compileManagedExtensionPackage`（`packages/core/src/extension/managed-package.ts`）既不拒绝也不向 `ManagedPackageAgent` 投影 `maxTurns`，导致作者声明的上限被静默丢弃。
2. 为扩展子代理打开公共子会话时（`packages/cli/src/serve/hosted-harness-session/session-open.ts`），会从固定包版本的 `contributions.agents` 还原 `systemPrompt`、`toolNames` 和包 pin，但没有携带单子代理的轮数上限。
3. Hosted Harness 模型循环（`packages/cli/src/serve/hosted-harness-model.ts`）仅读取 `config.getMaxSessionTurns()`（在 Managed Agent 中默认为 `-1`，即不限制）。
4. 恢复与接管路径尚未在所有分支保留已消耗轮数或正确分类超限错误：
   - `takeover-routes.ts` 在通过 `resumeFromToolResults` 调用 `runHostedHarnessTextTurn` 时未传入 `initialRound`，导致轮数计数器归零；同时其异常捕获分支漏判了 `HostedModelRoundLimitError`，会回落为通用 `error` / `hosted_turn_failed`，而非 `model_round_limit` / `hosted_turn_limit_exceeded`。
   - `turn.ts` 仅在存在 `resumeApproval` 时传入 `initialRound`，对仅通过 `resumeFromToolResults` 恢复的路径（例如 Skill 或 Memory 停泊恢复）会将 `round` 重置为 `0`。

## 设计与范围边界

### 范围内

- **编译期投影与校验（`packages/core/src/extension/managed-package.ts`）**：
  - 在 `ManagedPackageAgent` 上新增可选字段 `maxTurns?: number`。
  - 复用 `packages/core/src/subagents/agent-frontmatter-schema.ts` 中的 `parseMaxTurns` 解析 `metadata['maxTurns']`，并将 `undefined`、`null` 与 `""` 视为省略（与 `approvalMode` 保持一致）。
  - 要求解析结果为正安全整数（`Number.isSafeInteger(parsed)` 且 `parsed > 0`）；非法值（`0`、负数、小数、非数字字符串、布尔值、对象或超出安全整数范围的值）以 `ManagedPackageCompatibilityError`（`<file>.maxTurns: invalid`）拒绝。
  - 未声明时不在 `ManagedPackageAgent` 上输出 `maxTurns`，保证现有未声明该字段的包输出完全不变。
- **从固定包版本绑定到子会话（`packages/cli/src/serve/hosted-harness-session/session-state.ts`、`session-open.ts`）**：
  - 在 `HostedSession` 上保存 `extensionAgentMaxTurns?: number`。
  - 在 `session-open.ts` 解析 `publicChildExtensionAgent` 时校验 `agent.maxTurns`（若存在则必须为正安全整数，否则抛出 `Child extension descriptor changed.`），并写入 `session.extensionAgentMaxTurns`。
  - 由于 `session-open.ts` 在创建、重载、被动恢复与接管时始终读取不可变的固定 `contributionsRef`，该上限天然绑定到同一包版本，无需修改 `PublicChildLaunchSnapshot`、`ManagedExtensionAgentLaunch` 或数据库表结构，同时父会话的轮数预算保持完全独立。
- **Hosted Harness 生效模型轮数上限（`packages/cli/src/serve/hosted-harness-model.ts`）**：
  - 在 `runHostedHarnessTextTurn` 入参新增可选 `maxRounds?: number`，并通过 `resolveHostedMaxRounds(config.getMaxSessionTurns(), input.maxRounds)` 计算生效上限：
    - 省略 `maxRounds` 时，完全沿用现有运行时 `config.getMaxSessionTurns()` 行为。
    - 声明了 `maxRounds` 且运行时 `config.getMaxSessionTurns() <= 0`（不限制）时，按 `maxRounds` 执行。
    - 两者均为正整数时，取 `Math.min(runtimeMaxRounds, maxRounds)`，确保更严格的运行时上限仍然生效。
  - 在现有模型轮数循环（`round >= maxRounds` 抛出 `HostedModelRoundLimitError`）及中途用户消息拉取保护（`round + 1 >= maxRounds`）中按单 Turn 维度执行，与 `model.maxSessionTurns` 及 daemon 侧单消息 `maxTurnsPerMessage` 语义一致。
- **恢复与接管时的已消耗轮数保留（`packages/cli/src/serve/hosted-turn-history.ts`、`turn.ts`、`takeover-routes.ts`）**：
  - 以 Stop 钩子续跑结束的模型轮不提交任何记录，因此仅统计已提交的 assistant 记录会少算 Turn 实际消耗的轮数。为此，Hosted 工具轮在提交每个模型发起的工具调用批次时，会把循环的实时轮次写入该记录（`ChatRecord.hostedModelRound`）。
  - 新增 `consumedHostedModelRounds(records, promptId)`，返回当前 Turn 恢复时应从哪一轮继续：取最后一条模型发起的 assistant 记录（`entry.daemonPromptId === promptId && entry.type === 'assistant' && !entry.clientInitiatedSkills`）上记录的轮次再加一，并排除在第 `0` 轮之前执行的客户端发起 Skill 调用。引入该字段之前提交的记录不带轮次，此时回退为统计这些记录的条数。
  - 在 `turn.ts` 中：
    - 当 `session.extensionAgentMaxTurns` 存在时传入 `maxRounds`。
    - 保留 `resumeModel.round`（已准备模型请求恢复）与 `resumeApproval.plan.round + 1`（审批停泊恢复），并对仅走 `resumeFromToolResults` 的恢复路径传入 `initialRound: consumedHostedModelRounds(projected, promptId)`。
  - 在 `takeover-routes.ts` 中：
    - 传入 `maxRounds: session.extensionAgentMaxTurns`（存在时）以及 `initialRound: consumedHostedModelRounds(projected, promptId)`。
    - 将 `HostedModelRoundLimitError` 分类为 `failureReason = 'model_round_limit'`，使接管路径的结算结果与正常 Turn 一致（`turn_error` 错误码 `hosted_turn_limit_exceeded` / 对外 `turn.failed` 错误码 `hosted_turn_limit_exceeded`）。

### 范围外

- 旧版嵌套 `runConfig.max_turns` 与 `runConfig.max_time_minutes` frontmatter 字段。
- 扩展已锁定的 `managed-child_run` v1 父侧中继枚举（`CHILD_AGENT_STOP_REASONS`）以新增 `child_failed` 之外的状态；子 Turn 自身会以 `stopReason = 'model_round_limit'` 结算并投射为 `hosted_turn_limit_exceeded`，与 `model.maxSessionTurns` 及 `deadline_exceeded` 的现有约定一致。
- 新增独立的 `HarnessFeature` 能力门禁（与 `approvalMode`、`allowedTools` 等涉及权限放宽的特性不同，`maxTurns` 仅收敛执行轮数且不引入新的协议/策略面）。

## 验证与验收标准

1. 声明合法 `maxTurns`（正整数或数字字符串，如 `maxTurns: 2`、`maxTurns: 64`）的扩展包能够正常编译和准备，并将 `maxTurns` 投影到 `ManagedPackageAgent`；省略或空字符串时字段保持未设置；非法值（`0`、负数、小数、非数字、超出安全整数范围）在编译期被拒绝。
2. 启动声明 `maxTurns: 2` 的 Managed Agent 扩展子代理并配合会持续发起工具调用的确定性模型，验证最多执行 2 轮模型调用即停止，子 Turn 以 `stopReason: 'model_round_limit'` 结算且输出 `turn_error` 错误码 `hosted_turn_limit_exceeded`。
3. 恢复（`resumeApproval`、`resumeModel`、`resumeFromToolResults`）与 Runtime 接管（`/continue`）继续使用同一固定包版本的 `maxTurns` 与已消耗轮数（包括以 Stop 钩子续跑结束的轮次），不会重置轮数计数，并在总轮数耗尽时以 `model_round_limit` / `hosted_turn_limit_exceeded` 结算。
4. 省略 `maxTurns` 的子代理沿用现有默认值，更严格的运行时 `maxSessionTurns` 依然生效（`min(runtimeMaxRounds, maxTurns)`），且父会话的轮数预算保持独立。
