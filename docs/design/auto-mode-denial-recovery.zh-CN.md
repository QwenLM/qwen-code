# AUTO 模式结构化拒绝反馈与任务恢复

[English](auto-mode-denial-recovery.md) | [简体中文](auto-mode-denial-recovery.zh-CN.md)

## 问题与现状

当前在 `packages/core/src/permissions/autoMode.ts` 中，当 AUTO 模式拒绝一次工具调用时，`applyAutoModeDecision` 仅返回平铺的自然语言错误文本：

- 确定性破坏性命令守卫（`via: 'blocked:destructive-command'`）返回 `${sanitizedReason}\n${AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE}`。
- 分类器策略拦截（`via: 'classifier'` 且 `shouldBlock: true, unavailable: false`）返回 `Blocked by auto mode policy: ${decision.reason}\n${AUTO_MODE_DENIAL_GUIDANCE}`。

由于错误文本既没有标明拒绝类别，也没有反映当前连续拦截状态，模型经常将权限策略拒绝误判为普通工具执行错误，进而反复调整参数试探，或在连续拦截后（包括用户刚拒绝过一次原样人工重试之后）继续循环重试。特别是在第 2 次连续拦截时（`consecutiveBlock === 2`，尚未达到 `AUTO_MODE_DENIAL_LIMITS.maxConsecutiveBlock === 3`），`formatClassifierBlockMessage` 仍提示模型原样重试以请求人工审批，而不是直接停止并等待用户决定。

## 目标

- 基于决策来源做确定性结构化分类（`destructive_guard`、`scope_or_authorization_block`、`explicit_policy_deny`），不解析不可信的模型自由文本。
- 明确告知 Agent 下一步恢复动作（`ask_user_approval`、`retry_exact_for_manual_approval`、`stop_and_wait_for_user`、`respect_policy_and_report`），使其清楚应当停止等待确认、报告规则限制、仅原样重试一次以转人工审批，还是继续无关安全工作或改用非破坏性替代方案。
- 在已触发重复拦截（`consecutiveBlock >= 2` 或达到会话拒绝上限）或本次调用未挂载原样重试指纹时，停止鼓励重试，直接要求停止并等待用户决定。
- 严格保留全部现有反绕过防线（`Denied Tool Calls` 语义）、理由清洗、回退阈值、`requiresHumanDecision` 安全底线、`PermissionDenied` hook 行为以及现有 core/CLI 测试兼容性。
- 不增加任何模型调用、不自动放行、不降低任何安全门槛。

## 范围边界

包含：

- 新增核心模块 `packages/core/src/permissions/auto-denial-recovery.ts`，定义结构化拒绝分类、恢复策略构造与消息格式化函数。
- 新增定向单元测试 `packages/core/src/permissions/auto-denial-recovery.test.ts`。
- 拒绝恢复切片对 `packages/core/src/permissions/autoMode.ts` 的修改限定在 `AutoModeOutcome`（可选 `denialRecovery` 字段）、`applyAutoModeDecision`、拒绝指引常量与 `formatClassifierBlockMessage`。同一堆叠切片还移除了 `prepareAutoModeEvaluation` 与 `evaluateAutoMode` 中用于关联 earlier-intent 的 `WeakMap`，改为显式转发 `earlierUserIntent`（见 `auto-mode-long-session-intent.md`）；shell 审查及受保护路径检查不受拒绝恢复改动影响。
- 在 `packages/core/src/permissions/index.ts` 中导出新增类型、常量与辅助函数。
- 本组双语设计文档。

不包含：

- 修改 `denialTracking.ts` 计数器/阈值、`destructive-commands.ts`、`permissionFlow.ts` 的 L4 拒绝文案、`prompts.ts`、`coreToolScheduler.ts`、ACP `Session.ts`、hooks、UI 或遥测 schema（本堆叠中显式转发 earlier-intent 的更新另见 `auto-mode-long-session-intent.md`）。
- 通过关键字正则解析 LLM 分类器的自由文本理由来反推拒绝类别。
- 引入自动重试、绕过放行或额外的分类器/模型请求。

## 拟议方案

### 结构化拒绝分类

`packages/core/src/permissions/auto-denial-recovery.ts` 定义三类拒绝分类（`AutoDenialCategory`）：

- `destructive_guard`：确定性高风险破坏性命令守卫拦截（`decision.via === 'blocked:destructive-command'`），例如 `git reset --hard`、`git clean -f`、`terraform destroy`。
- `scope_or_authorization_block`：AUTO 分类器策略拦截（`decision.via === 'classifier'` 且 `shouldBlock: true`、`unavailable: false`），表示操作超出用户授权范围或命中 SOFT/HARD BLOCK 策略。
- `explicit_policy_deny`：明确权限规则或静态策略拒绝（如 `permissions.deny`、默认禁止工具或不可豁免策略规则），通过共享结构化恢复 API 提供给显式规则拒绝调用方使用，本切片不修改既有 L4 `permissionFlow.ts` 错误文案。

### 恢复动作与状态规则

`buildAutoDenialRecovery(input)` 生成不可变的 `AutoDenialRecovery` 对象，包含 `category`、`nextAction`、`reason`、`allowExactRetry`、`repeatedBlock` 与 `guidance`：

| 类别                           | 条件                                                                       | `nextAction`                      | `allowExactRetry` |
| ------------------------------ | -------------------------------------------------------------------------- | --------------------------------- | ----------------- |
| `destructive_guard`            | 首次拦截（`!repeatedBlock`）                                               | `ask_user_approval`               | `false`           |
| `destructive_guard`            | 重复拦截（`consecutiveBlock >= 2` 或达到总上限）                           | `stop_and_wait_for_user`          | `false`           |
| `scope_or_authorization_block` | 首次拦截且已挂载原样人工重试（`canRetryExactForManualApproval !== false`） | `retry_exact_for_manual_approval` | `true`            |
| `scope_or_authorization_block` | 重复拦截（`consecutiveBlock >= 2` 或达到总上限）或未挂载原样人工重试       | `stop_and_wait_for_user`          | `false`           |
| `explicit_policy_deny`         | 任意状态                                                                   | `respect_policy_and_report`       | `false`           |

核心不变量：

- `AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD = 2`。当 `denialState.consecutiveBlock >= 2` 或 `denialState.totalBlock + denialState.totalUnavailable >= AUTO_MODE_DENIAL_LIMITS.maxTotalDenials` 时，`repeatedBlock` 为 `true`，`allowExactRetry` 强制为 `false`，且 `scope_or_authorization_block` 与 `destructive_guard` 均切换为 `nextAction: 'stop_and_wait_for_user'`。
- `destructive_guard` 与 `explicit_policy_deny` 始终强制 `allowExactRetry: false`，即使调用方误传 `canRetryExactForManualApproval: true` 也不会放宽。
- `reason` 始终经 `sanitizeClassifierReason` 清洗（移除伪标签、折叠换行与空白并截断至 200 字符），清洗后为空时使用按类别兜底的默认说明；同时 reason 中的 `:` 与全角 `：` 分隔符统一替换为 `-`，防止不可信模型文本伪造 `Denial category:` 或 `Next action:` 结构化行。

### 格式化消息契约

`formatAutoDenialMessage(recovery)` 保留既有首行前缀以兼容现有消费者与测试，并在后续行追加简洁清晰的结构化指引：

- 首行：
  - `scope_or_authorization_block`：`Blocked by auto mode policy: ${recovery.reason}`
  - `destructive_guard`：`${recovery.reason}`
  - `explicit_policy_deny`：`Denied by explicit permission policy: ${recovery.reason}`
- 结构化元数据与恢复指引行：
  - `Denial category: <category>`（当 `repeatedBlock` 为 true 时附带 `(repeated block: N consecutive denials)` 或 `(session denial limit reached: N denials)`）
  - `Next action: <nextAction> — <specific instruction>`
  - `Recovery rules: <AUTO_DENIAL_ANTI_BYPASS_RULE> <AUTO_DENIAL_SAFE_CONTINUATION_RULE>`

所有格式化消息均完整保留既有反绕过边界（`Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path.`）与安全继续规则（`You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.`）。

### `autoMode.ts` 集成方式

- 在 `AutoModeOutcome` 的 `kind: 'blocked'` 分支增加可选字段 `denialRecovery?: AutoDenialRecovery`，使调用方和测试可直接读取结构化结果而无需解析错误文本，同时保持既有 `AutoModeOutcome` 字面量类型兼容。
- 在 `applyAutoModeDecision` 中：
  - `blocked:destructive-command`（未触发阈值回退时）：使用 `sanitizedReason` 与 `blockedState` 构造 `destructive_guard` 恢复对象，返回 `formatAutoDenialMessage(denialRecovery)` 及 `denialRecovery`。
  - `classifier`（`shouldBlock && !unavailable` 且未触发阈值回退时）：使用 `decision.reason`、`blockedState` 与 `canRetryExactForManualApproval: Boolean(actionFingerprint) && blockedState.pendingManualRetryFingerprint === actionFingerprint` 构造 `scope_or_authorization_block` 恢复对象，返回 `formatAutoDenialMessage(denialRecovery)` 及 `denialRecovery`。
- 保持导出 `AUTO_MODE_DENIAL_GUIDANCE`（由共享反绕过与安全继续常量拼装，保证零语义漂移），并令 `formatClassifierBlockMessage(decision)` 委托给 `buildAutoDenialRecovery` + `formatAutoDenialMessage`。

## 设计决策与理由

- **按决策来源确定性分类，不解析分类器自由文本。** 分类器理由由模型生成，且用户可通过 `permissions.autoMode.environment` 要求中文等非英文输出；基于 `decision.via` 与显式来源分类可避免脆弱的关键词启发式匹配及提示注入误分类。
- **在 `consecutiveBlock >= 2` 触发重复拦截收敛。** `denialTracking.ts` 在第 3 次连续拦截时升级为人工确认（`maxConsecutiveBlock = 3`）。在第 2 次连续拦截时即切换指引为 `stop_and_wait_for_user`，可同时拦住连续变体试探与用户取消原样重试后的再次调用，且不改动任何 `denialTracking.ts` 计数与安全阈值。
- **如实反映原样重试是否可用。** `applyAutoModeDecision` 仅在非空 `actionFingerprint` 确实写入 `blockedState.pendingManualRetryFingerprint` 时才传入 `canRetryExactForManualApproval: true`；未提供指纹时绝不误导 Agent 原样重试可触发人工确认。
- **保持 `formatClassifierBlockMessage` 单参数签名兼容。** 避免引入无生产调用方传入的可选死开关，同时确保其输出与首次分类器拦截格式保持一致。
- **预置 `explicit_policy_deny` 而不改动 L4 `permissionFlow.ts`。** 在恢复模块中统一定义显式规则拒绝类别，为后续 L4 接入建立一致契约，同时避免在本切片中冲击既有权限规则错误文案断言。

## 涉及文件

- `packages/core/src/permissions/auto-denial-recovery.ts` — 结构化拒绝分类、恢复策略构造与消息格式化。
- `packages/core/src/permissions/auto-denial-recovery.test.ts` — 覆盖全部分类、重复拦截切换、反绕过不变量、输入清洗与 `applyAutoModeDecision` 集成的定向单元测试。
- `packages/core/src/permissions/autoMode.ts` — 将 `applyAutoModeDecision`、拒绝指引常量与 `formatClassifierBlockMessage` 接入 `auto-denial-recovery.ts`。
- `packages/core/src/permissions/index.ts` — 导出 `auto-denial-recovery.ts` 的类型、常量与辅助函数。
- `docs/design/auto-mode-denial-recovery.md`
- `docs/design/auto-mode-denial-recovery.zh-CN.md`

## 约束与风险

- **错误文本长度预算。** 每次拦截结果增加两行结构化信息（约 150–200 字符），且由于 `reason` 仍受 200 字符硬上限约束，总长度可控且有界。
- **`PermissionDenied` hook 追加说明。** 当 hook 返回 `retry: true` 时，`permission-denied-hooks.ts` 会在末尾换行追加 `PERMISSION_DENIED_RETRY_NOTE`。将 `Recovery rules:` 置于末行可确保追加内容阅读自然且兼容现有 hook 测试。
- **非交互模式安全性。** 下一步动作说明均补充“在无法交互时改为报告阻塞原因”（`(or report the blocker if interaction is unavailable)`），避免非交互/无头会话陷入等待用户输入。

## 验证计划

- 在 `packages/core` 目录运行定向 Vitest 测试：
  - `src/permissions/auto-denial-recovery.test.ts`
  - `src/permissions/autoMode.test.ts`
  - `src/permissions/denialTracking.test.ts`
  - `src/permissions/permission-denied-hooks.test.ts`
  - `src/permissions/classifier-health.test.ts`
  - `src/core/coreToolScheduler.test.ts`
- 在 `packages/cli` 目录运行 `src/acp-integration/session/session-prompt-permissions.test.ts`，确认 ACP 权限路径兼容。
- 运行 `npm run build`、`npm run typecheck`，以及改动文件的 Prettier、Oxlint、ESLint 检查。
- 对完整 diff 执行连续两轮干净的自审，再提交本地 checkpoint。

## 验收标准

- `destructive_guard`、`scope_or_authorization_block`、`explicit_policy_deny` 均生成区分明确的结构化 `AutoDenialRecovery` 对象与格式化消息，包含拒绝类别、下一步动作、反绕过边界与安全继续规则。
- 首次分类器拦截且挂载原样重试指纹时输出 `nextAction: 'retry_exact_for_manual_approval'` 与 `allowExactRetry: true`；重复拦截（`consecutiveBlock >= 2` 或达到总上限）及未挂载指纹时输出 `nextAction: 'stop_and_wait_for_user'` 与 `allowExactRetry: false`。
- 破坏性命令拦截首次输出 `nextAction: 'ask_user_approval'`，重复拦截输出 `stop_and_wait_for_user`，且所有情况下 `allowExactRetry` 均为 `false`。
- 带有伪标签与多行换行的恶意分类器理由会被清洗为单行，无法伪造结构化恢复字段。
- `autoMode.test.ts`、`coreToolScheduler.test.ts`、`permission-denied-hooks.test.ts` 与 `session-prompt-permissions.test.ts` 现有断言全部保持通过，无安全门槛降级、无自动放行、无新增模型调用。

## 开放问题

- 后续切片可评估是否将 L4 `permissionFlow.ts` 拒绝（`permissions.deny`、默认禁止工具、Mod 拒绝）也接入 `explicit_policy_deny` 结构化指引，并同步调整既有 L4 文案断言与 CLI 展示。
- 后续 UI/遥测切片可直接消费 `outcome.denialRecovery.category` 与 `nextAction`，无需变更本模块的核心恢复契约。
