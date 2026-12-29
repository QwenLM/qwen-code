# Event Inbox 自主等级优化器（#22553，切片 D）

[English](inbox-autonomy-optimizer.md) | [简体中文](inbox-autonomy-optimizer.zh-CN.md)

父级设计：[Event Inbox 自主事件编排（#22553）](inbox-autonomous-orchestration.zh-CN.md)

## 问题与当前状态

Event Inbox 已经记录决策、事件片段结果和用户反馈，而操作者策略仍然是自主边界、工作区、模型池、权限和预算的唯一授权来源。切片 D 需要一个确定、可回放的决策引擎，用来评估 routine 历史样本并给出保持、晋级或降级自主等级的建议，同时确保绝不扩大授权范围，也不把已派发当作已验证成功。

## 目标

- 在 `packages/serve/src/inbox/autonomy-optimizer.ts` 中实现纯函数、无 IO、无网络的自主等级优化器。
- 严格在有序等级 `observe` < `recommend` < `assisted` < `autonomous` 上评估与调整自主等级。
- 严格遵守 `hardCeiling` 与显式授权边界（工作区、模型池、权限与单次成本预算）。
- 晋级必须依赖当前有效的 `verified` 结果，拒绝将 `dispatched`、`unverified` 与 `stale` 样本计为成功。
- 样本不足、冲突或负向反馈、重试、近期退化时禁止晋级；出现失败、回滚、人工介入/接管或重复派发时立即降级或标记 `rollback`。
- 成本仅作为同质量候选的 tie-breaker，绝不以省钱牺牲质量。
- 输出确定、可回放的结果，包含可解释的 `reasonCodes`、`confidence`、`nextLevel`、`rollback`、`grantsAuthority: false` 以及规范化的 SHA-256 `fingerprint`。

## 范围边界

本切片范围：

- 在 `packages/serve/src/inbox/autonomy-optimizer.ts` 中新增纯函数 `optimizeInboxAutonomy`、`selectInboxAutonomyCandidate`、导出的 TypeScript 契约与 `DEFAULT_INBOX_AUTONOMY_THRESHOLDS`。
- 在 `packages/serve/src/inbox/autonomy-optimizer.test.ts`、`packages/serve/src/inbox/autonomy-optimizer.adversarial.test.ts` 与 `packages/serve/src/inbox/autonomy-optimizer.review.test.ts` 中新增并列单元测试与评审回归测试，共享夹具位于 `packages/serve/src/inbox/autonomy-optimizer.test-helper.ts`。
- 在 `docs/design/inbox-autonomy-optimizer.md` 与 `docs/design/inbox-autonomy-optimizer.zh-CN.md` 中新增双语设计文档。

明确不在本切片范围内：

- 修改现有设置 Schema、UI 组件、SDK 类型、`episode-store.ts`、Daemon HTTP 路由或执行器接线。
- 自动修改策略、自动应用晋级结果，或实时查询模型供应商价格与配额。

## 方案设计

### 自主等级与硬上限

`INBOX_AUTONOMY_LEVELS` 定义有序等级阶梯：

1. `observe`
2. `recommend`
3. `assisted`
4. `autonomous`

每条建议均固定返回 `grantsAuthority: false`，并保证 `nextLevel <= hardCeiling`：

- 每次评估最多晋级 1 个等级（`observe -> recommend -> assisted -> autonomous`），绝不超过 `hardCeiling`。
- 当 `currentLevel > hardCeiling` 时，优化器立即下调至 `hardCeiling`（`change: 'lower'`、`rollback: true`、主原因 `hard_ceiling`）；若同时命中回滚触发器，则从裁剪后的上限再降一级（最低到 `observe`）。
- 在 `selectInboxAutonomyCandidate` 中，每个候选的有效上限都会被裁剪为 `min(authority.hardCeiling, candidate.hardCeiling ?? authority.hardCeiling)`。超出 `authority.allowedWorkspaces`、`authority.allowedModelPoolIds`、`authority.allowedPermissions`、`authority.maxCostPerRun` 或 `routineId` 不匹配的候选按 fail-closed 拒绝并返回明确拒绝原因，绝不扩权或静默放行。

### 已验证结果与 unverified / stale / dispatch 区分

派发绝不等同于成功：

- `outcome: 'dispatched'` 计入 `dispatchOnlyCount`，即使携带 `verification: 'verified'` 也绝不计入 `verifiedSuccessCount`。
- `outcome: 'success'` 且 `verification: 'unverified'`（或运行时非法 `verification` 枚举值）计入 `unverifiedSuccessCount` 并阻止晋级（`unverified_success`）。
- 任何结果（含 `unknown`）的 `verification` 缺失或非法时都阻止晋级（`invalid_verification`）。回放时将这类记录与合法的 `unverified` 状态区分开。
- `verification: 'stale'`、在提供 `currentHead` 时缺少或不匹配 `verifiedHead`（无论 `verification` 取值如何），或显式传入空白 `verifiedHead` / `currentHead`，均计入 `staleVerificationCount` 并阻止晋级（`stale_verification`）。
- `outcome: 'unknown'` 是合法的中性结果：仅计入 `sampleCount` 与成功率分母（稀释已验证成功率），既不算已验证成功，也不算失败或派发。
- 空白 `sample.id` 缺乏可审计身份：不能计为已验证成功，不计入 `sampleCount` 与近期/早期比率分母，增加 `blankIdSampleCount`，并独立阻止晋级（`missing_sample_id`）；同时其失败、回滚、人工介入、重复派发、重试、冲突与过期信号仍然生效。
- 运行时非法 `outcome` 值（包括缺失 `outcome`）按 fail-closed 归为 `'failure'`，既不计为已验证成功也不绕过回滚。
- 未提供 `feedback` 时默认 `'unknown'`；一旦提供非法运行时 `feedback` 值则按 fail-closed 归为 `'conflict'` 并阻止晋级（`conflicting_feedback`）。
- 仅在省略 `rolledBack` 或严格等于 `false` 时视为未回滚；其他任何运行时值均按 fail-closed 视为已回滚。
- 仅当样本同时满足非空 `id`、`outcome === 'success'`、`verification === 'verified'`、验证非过期、未 `rolledBack`、`humanIntervention === 'none'`、`duplicateDispatches === 0` 且 `feedback` 非 `'disagree'` / `'conflict'` 时，才计为有效已验证成功。
- `duplicateDispatches` 与 `attempts` 出现非法运行时值（`NaN` 或 `+Infinity`）时按 fail-closed 处理，绝不静默归零为 `0` / `1`，且计数累加在 `Number.MAX_SAFE_INTEGER` 处饱和防溢出。

### 样本去重与冲突处理

样本按 trim 后的 `routineId` 匹配，且有限 `recordedAt` 需落在 `[sampleWindow.startAt, sampleWindow.endAt]` 内，再经归一化、确定性排序与规范载荷去重。routine 匹配但 `recordedAt` 非有限或非数值的样本会以锚定在 `sampleWindow.endAt` 的失败样本 fail-closed 处理，而非静默丢弃。

- 完全一致的重放重复行会折叠为一条样本，避免重复日志虚增 `sampleCount` 或 `verifiedSuccessCount`。
- 相同 `sample.id` 但任意字段不一致的矛盾记录（包括仅 `cost` 不同）会归为同一 ID 冲突组：仅计为 1 条独立样本、不能计入 `verifiedSuccessCount`、增加 `conflictCount`，并保留所有负向信号（`failure`、`rolledBack`、`humanIntervention`、`duplicateDispatches`、`attempts` 与该组最大 `cost`）。对于无冲突的唯一 ID 样本，成本本身绝不改变自主等级决策。

### 保守晋级与即时降级 / 回滚

默认阈值（`DEFAULT_INBOX_AUTONOMY_THRESHOLDS`）：

- `minSamples: 5`（有限正数向上取整为 `>= 1` 的整数；非正或非有限值回退默认值）
- `minVerifiedSuccesses: 4`（有限正数向上取整为 `>= 1` 的整数；非正或非有限值回退默认值）
- `minSuccessRate: 0.8`（保留精确 `(0, 1]` 数值；非正或非有限值回退默认值）
- `recentWindowMs: 7 * 24 * 60 * 60 * 1000`（规范化为 `>= 0`）
- `maxRecentNegativeSamples: 0`（规范化为 `>= 0` 的整数）

决策规则：

- **即时降级 / 回滚触发器**：窗口内任意样本出现 `outcome === 'failure'`（无论是否已验证，含运行时非法或缺失 `outcome` 被按 fail-closed 归为 `'failure'` 的样本）、`rolledBack` 为真（含任何非严格 `false` 的非法运行时值）、`humanIntervention === 'takeover' | 'correction'`（或非 `'none'` 的非法运行时值）或 `duplicateDispatches > 0` 时，立即从 `min(currentLevel, hardCeiling)` 下调一级并设置 `rollback: true`。即使 `currentLevel` 已处于最低的 `observe`，`nextLevel` 保持 `observe`（`change: 'hold'`），仍必须标记 `rollback: true`。
- **晋级阻断条件（维持裁剪后当前等级）**：命中任一条件即禁止晋级：
  - `sampleCount < minSamples` 或 `verifiedSuccessCount < minVerifiedSuccesses`（`insufficient_samples`）
  - 精确已验证成功率 `< minSuccessRate`（`low_success_rate`；成功率指标返回未舍入的精确比值，因此判定与展示值一致，而 `confidence` 仍保留 4 位小数）
  - `dispatchOnlyCount > 0`（`dispatch_not_verified`）、`staleVerificationCount > 0`（`stale_verification`）、`blankIdSampleCount > 0`（`missing_sample_id`）、`unverifiedSuccessCount > 0`（`unverified_success`）或验证状态缺失或非法（`invalid_verification`）
  - `conflictCount > 0`（`conflicting_feedback`，来自显式 `feedback: 'conflict'`、`agree` 与 `disagree` 并存，或同 `sample.id` 矛盾记录）或 `disagreementCount > 0`（`negative_feedback`）
  - `retryCount > 0`（`multiple_attempts`）
  - `hasRecentDegradation`（`recent_degradation`）：`recentNegativeCount > maxRecentNegativeSamples`，或早期存在已验证成功基线且近期按精确比值跌落（`recentSuccess / recentSamples < minSuccessRate` 且 `recentSuccess * earlierSamples < earlierSuccess * recentSamples`）。
- **置信度（`confidence`）**：`sampleCount === 0` 时为 `0`，否则为 `round(min(1, sampleCount / minSamples) * (verifiedSuccessCount / sampleCount))`，范围 `[0, 1]`。

### 质量优先候选选择与成本 Tie-Breaker

每个非空白 `sample.id` 按该组最大已知成本计入 `metrics.totalCost` 和 `metrics.averageCost`。没有这类成本时，总额为 `0`，均价为 `null`。对于无冲突样本，成本不影响 `nextLevel`、`change` 或 `rollback`。

在 `selectInboxAutonomyCandidate` 中，合规候选按严格字典序全序比较：

1. **质量严格优先（绝不被成本覆盖）**：
   - `rollback === false` 优于 `rollback === true`
   - 严重缺陷数更少（`failureCount + rollbackCount + humanInterventionCount + duplicateDispatchCount`）
   - 空白 ID 样本更少，其次是未命中 `invalid_verification`。缺失 ID 会使样本退出成功率分母，因此这两项先于近期证据和成功率比较。
   - 无 `recent_degradation` 且 `recentNegativeCount` 更低
   - 优先选择样本充足（未命中 `insufficient_samples`）且达标（未命中 `low_success_rate`）的候选，再比较原始成功率
   - 精确已验证成功率（`verifiedSuccessCount / sampleCount`，使用 `BigInt` 交叉相乘）更高
   - `conflictCount`、`disagreementCount`、未验证/过期/仅派发样本数与 `retryCount` 更少
   - 精确 `confidence` 更高且授权范围内的 `nextLevel` 更高
2. **仅作同质量成本 Tie-Breaker**：仅当候选在上述所有质量维度完全相等时才比较未舍入的精确 `effectiveCost`（样本上报成本时为各组最大观测成本的精确十进制均值，否则为精确 `estimatedCostPerRun`，更低者胜出），并通过十进制有理数算术比较以保留 6 位小数以下以及超越 double 精度的差异（`metrics.totalCost` 与 `metrics.averageCost` 仍为 6 位小数的展示指标）。未知成本（`null`）绝不伪装为 `0` 并排在已知有限成本之后。只要成本在同质量的第一、第二名之间做出裁决（包括已知成本胜过未知成本），就标记 `costTieBreakApplied: true` 与 `selectionReason: 'cost_tie_breaker'`。
3. **确定性兜底**：当第一、第二名在质量与精确成本上均打平（或双方均无已知成本）时，按 `candidateId` 码元顺序决定（`selectionReason: 'deterministic_tie_breaker'`）。

候选拒绝与去重采用和评估相同的归一化规则。去除 routine、候选、工作区、模型池 ID 和权限的首尾空白。工作区和模型池 ID 缺失与空白等价，权限缺失与空数组等价。`hardCeiling` 缺失时默认取授权上限。非对象候选逐个按 `invalid_candidate` 拒绝。非有限时间戳在去重前归一化。

### 确定性、可回放性与指纹

- 不调用 `Date.now()`、`Math.random()`、`process.env`、依赖 locale 的排序、文件系统或网络。未显式传入 `now` 时默认使用 `sampleWindow.endAt`。控制入参 `routineId` 经 trim 后作为规范化 `routineId` 持久化到输出与指纹中。
- 规范化 JSON 仅序列化白名单字段，按码元顺序排序对象键、将 `-0` 归一为 `0`、忽略 `undefined` 属性，并忽略未知字段及原型链污染字段（如 `JSON.parse` 产生的自有 `"__proto__"` 属性）。
- `fingerprint` 是对规范化入参、阈值、排序去重后的窗口样本（或候选评估结果与规范化授权边界）及输出结果计算的带版本号 SHA-256 十六进制摘要。输入乱序、窗口外样本、其他 routine 样本以及完全一致的重放重复行均不改变结果与 `fingerprint`。

## 约束、风险与限制

- **窗口重置由调用方负责**：只要 `sampleWindow` 内仍包含严重回滚触发样本，优化器就会持续返回 `rollback: true`，直到调用方将 `sampleWindow.startAt` 前移到已处理故障之后的新纪元。
- **单次成本预算**同时将 `estimatedCostPerRun` 和按非空白 ID 分组的已知成本精确十进制均值与 `authority.maxCostPerRun` 比较。0.1 和 0.2 的均值符合 0.15 的上限。空白 ID 的成本不能拉低均价或替代估价。若该条记录单独超限，则以 `budget_exceeded` 拒绝候选。其余情况下，显式预算下既无可归属成本又无估价的候选以 `cost_unknown` 拒绝。非法成本（`NaN`、`Infinity`、`< 0`）会使候选无效。
- **切片 D 不含线上接线**：与 `episode-store.ts` 读取、设置持久化、Daemon HTTP 路由及执行器门禁的集成留待后续切片。

## 验证计划

- 在 `packages/serve/src/inbox/autonomy-optimizer.test.ts`、`packages/serve/src/inbox/autonomy-optimizer.adversarial.test.ts` 与 `packages/serve/src/inbox/autonomy-optimizer.review.test.ts` 中通过单元测试覆盖全部 7 项硬性契约及对抗边界：等级阶梯、硬上限裁剪、授权边界拒绝、已验证与 dispatch/unverified/stale/head 不匹配/非法枚举及畸形运行时 outcome/feedback/rolledBack fail-closed 区分、空白 ID 排除与独立阻断、非有限时间戳 fail-closed 处理、保守晋级阻断、精确成功率/近期退化/预算及超越 double 精度的有理数成本 tie-break、即时降级与 `observe` 下限 `rollback` 标记、重放去重、仅成本不同的 ID 冲突及大分组折叠聚合、质量优先与同质量成本 tie-breaker 及顺序无关拒绝指纹、带空白 `routineId` 归一化、表示等价候选去重与非对象逐个拒绝、原型链污染与极值防护、无 `Date.now()` 的确定性，以及非法控制参数 fail-closed 校验。
- 执行 `@qwen-code/serve` 构建与类型检查，以及 Prettier、Oxlint、ESLint、测试文件体积检查与 `git diff --check`。

## 验收标准

1. `optimizeInboxAutonomy` 与 `selectInboxAutonomyCandidate` 均为纯函数，无 IO、无网络，且不修改现有 settings、UI、SDK 或 `episode-store.ts`。
2. `nextLevel` 永不超过 `hardCeiling`，`grantsAuthority` 恒为 `false`，越权的工作区、模型池、权限与预算均按 fail-closed 拒绝。
3. 仅派发、未验证成功和过期记录阻止晋级。提交头一致且状态为 `unverified` 的合法 `unknown` 记录可计入样本数。默认阈值下，四条已验证成功和一条这样的记录达到 4/5 的晋级要求。若验证状态缺失或非法，同一组样本必须阻止晋级。非法的 `outcome`、`feedback` 和 `rolledBack` 仍按保守规则处理。
4. 样本不足、冲突或负向反馈、重试、近期退化、空白 ID 和非法验证状态均阻止晋级。失败、回滚、人工介入或重复派发仍会触发回滚，包括已处于 `observe` 层或记录的 ID 为空白时。
5. 成本仅在同质量候选之间使用未舍入精确十进制比较作为 tie-breaker（含已知成本优于未知成本），绝不以低质量换低成本。
6. 重放乱序输入或重复行产生完全一致的输出与 `fingerprint`。
