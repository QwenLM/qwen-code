# 将 `sequential: true` 钩子的串行范围限定到声明分组

[English](2026-12-18-scoped-sequential-hooks.md) | [简体中文](2026-12-18-scoped-sequential-hooks.zh-CN.md)

- **状态**：已在本地核心与 Hosted / Managed 运行时实现；已通过单元测试、类型检查与 lint 验证（2026-12-18）。
- **日期**：2026-12-18。
- **相关**：#21242（本设计）、#20843（模型首请求前的 Hosted Hook 延迟、异步准入等待与日志提交）、#20699（Hook 获取阶段的冗余 Worker `attest`）。

## 问题

在 Qwen Code 的钩子配置中，`sequential: true` 是声明在单个 `HookDefinition` 条目上的（`{ matcher?, sequential?: true, hooks: [...] }`）。但目前，本地规划与 Hosted / Managed 执行路径都会把同一事件匹配到的所有定义折叠成一个事件级布尔值：

- 本地规划器（`packages/core/src/hooks/hookPlanner.ts`）：`deduplicatedEntries.some((entry) => entry.sequential === true)`
- 本地事件处理器（`packages/core/src/hooks/hookEventHandler.ts`）：`(plan?.sequential ?? false) || sessionHooks.some((entry) => entry.sequential === true)`
- Hosted 会话（`packages/cli/src/serve/hosted-hook-session.ts`）：`sequential: hooks.some((hook) => hook.sequential)`

只要某个事件匹配到的**任意一个**钩子声明了 `sequential: true`，该事件上的**所有**钩子就会落入同一个串行循环依次执行。在 `PostToolUse` 等多扩展高频事件上，这会带来三个问题：

1. **跨扩展影响面过大**：单个扩展给某个 matcher 分组标记 `sequential: true`，会迫使同一事件上完全无关的其他扩展和 settings 钩子全部排队串行。
2. **无关的 `async: true` 钩子被迫排队**：注册在其他分组中的 `async: true` 钩子，必须等扁平列表里排在它前面的所有同步钩子执行完才能启动（或在 Hosted 模式下进入 Worker 准入流程）。
3. **Hosted / Managed 模式下延迟放大**：无关扩展的远程 Worker 往返被串行化后，会在多步工具调用循环中持续叠加网络、生命周期校验与持久化开销。

## 现状

### 本地路径（`packages/core/src/hooks/`）

- `HookRegistry`（`hookRegistry.ts`）把每个 `HookDefinition` 展平为单条 `HookRegistryEntry`，记录 `config`、`source`、`eventName`、`matcher`、`sequential`、`enabled`，但没有记录各条目源自哪一个 `HookDefinition`。`getHooksForEvent()` 会按来源优先级做稳定排序：`Project (1) → User (2) → System (3) → Extensions (4) → Session/default (999)`。
- `HookPlanner.createExecutionPlan()`（`hookPlanner.ts`）按 agent 作用域、信任状态和 matcher 过滤，并按 `getHookKey()` 去重，产出 `HookExecutionPlan { eventName, hookConfigs, hookSources, sequential }`。
- `HookEventHandler.executeHooks()`（`hookEventHandler.ts`）将注册表钩子与 `SessionHooksManager` 钩子合并（后者追加在注册表钩子之后），计算单一的事件级 `sequential` 布尔值；除非 `checkBeforeStart`（`hasIf && sequential && eventName === HookEventName.PreToolUse`）为真，否则提前求值 `PreToolUse` 的 `if` 条件；随后拆出 portable 钩子（`isPortableHook`），并把全部 native 钩子统一分发给单次 `executeHooksSequential` 或单次 `executeHooksParallel` 调用。
- `HookRunner.executeHooksSequential()`（`hookRunner.ts`）通过 `applyHookOutputToInput()`（`hook-sequential-input.ts`）将前一个钩子的输出链式改写为下一个钩子的输入：
  - `UserPromptSubmit` / `UserPromptExpansion`：将 `additionalContext` 追加到 `prompt`。
  - `PreToolUse`：通过 `updatedInput` 替换 `tool_input`（或合并旧版 `hookSpecificOutput.tool_input`）。
  - `PostToolUse`：通过 `updatedToolOutput` 替换 `tool_response.llmContent`。
- `HookAggregator.aggregateResults()`（`hookAggregator.ts`）严格按数组顺序做确定性折叠（例如 `updatedInput`、`updatedToolOutput`、`watchPaths` 采用后者覆盖前者；决策按 deny/block 优先级归并；`additionalContext` 按顺序拼接）。

### Hosted / Managed 路径（`packages/core/src/managed-runtime/`、`packages/cli/src/serve/`）

- 扩展钩子（`managed-extension-manifests.ts`）与本地桥接的用户钩子（`managed-local-assets-discovery.ts`）将每个分组展平为 `ManagedHookDefinition`，仅保留 `sequential: boolean`，不包含分组标识。
- `ManagedHookRuntime`（`managed-hook-runtime.ts`）在 `parseManifest()` 中通过封闭键校验（`closed(hook, [...])`）校验清单，借助 `HookRegistry` 完成排序与去重，再通过 `hook-catalog` 返回 `ManagedHookDescriptor[]`。
- `HostedHookSession`（`hosted-hook-session.ts`）生成并持久化 `HookPlan` 持久资源（`managed-hook-plan`），结构为 `{ registrationId, input | inputRef, hooks, sequential, messagesRef?, refusedInputDigest?, toolInputOrder? }`。
  - 实时执行（`runPlanHooks`）在 `plan.sequential` 为真时走单个 `for` 循环（链式调用 `sequentialInput()`、检查 `exceedsHookInputBudget()` 与 `malformedShellInput()`，且一旦 `inputModified` 为真就为后续钩子发布新的 `inputRef`）；为假时走 `Promise.allSettled`。
  - 崩溃恢复重放（`settleSavedMarker`）重新读取持久化的 `HookPlan`，按相同的 `plan.sequential` 循环重放各子 `hook_execution` 记录（`ordinal = index + 1`），以复现完全一致的最终 `HookOutput`（含 `byteLimitOutput` 与 `shellRefusalOutput`）。
  - 日志提交（`commit()`）经由单个会话级 `this.writes` Promise 链串行落盘；每个钩子最多产生 3 次状态提交（`intent`、`dispatch_started`、`settled`）。
- Java 侧 `ManagedHookCatalogService.java` 只从已存储的 `managed-hook-catalog` JSON 中显式投影固定公开字段到 OpenAPI 的 `PublicHookCatalog` 响应，不会拒绝 `ManagedHookDescriptor` 上的额外字段。

### Harness 包（`packages/harness/core/src/hooks/`）

- `packages/harness/core/src/hooks/hookPlanner.ts` 在同步钩子上存在同样的事件级 `sequential = syncEntries.some(...)` 逻辑（它已经把 `asyncEntries` 拆到独立的后台路径）。按 `packages/harness/README.md`，`packages/harness` 正处于独立工程演进中。

### 文档与现有测试

- `docs/users/features/hooks.md` 一方面将 `sequential: true` 描述为单个钩子定义上的配置项（"Use `sequential: true` in hook definition to enforce order-dependent execution"），另一方面又写了"Within one event, sequential hooks from settings and extensions run in this order: Project, User, System, Extension."，文档本身对是否跨来源/跨扩展链式传递输入存在歧义。
- `packages/core/src/hooks/hookEventHandler.test.ts` 中存在一条 `PreToolUse` 的 `if` 测试（`matches sequential registry and session hooks against their updated input`），明确断言非串行的 session 钩子会看到串行注册表钩子产出的 `updatedInput`；`packages/core/src/hooks/skill-hook-once.test.ts`（`retries a once hook after reload when auto-muting skipped it`）也依赖用户钩子的 `sequential: true` 将独立的非串行 session `once` 钩子排在其后串行执行。

## 目标与范围

### 目标

- 将 `sequential: true` 的串行执行与输入链式传递严格限定在声明它的钩子分组（`HookDefinition`）内部。
- 同一事件上相互独立的分组（其他 `sequential: true` 分组、非串行钩子、以及无关的 `async: true` 钩子）并发执行。
- 无论各分组何时完成，`HookAggregator` 都严格保持文档规定的确定性聚合顺序（`Project → User → System → Extensions → Session`）。
- 保证既有持久化 Hosted `managed-hook-plan` 的崩溃恢复重放一致性，以及新旧 Worker 清单之间的滚动升级安全。

### 非目标 / 不在范围内

- **消除或合并 Hosted 日志提交（`this.writes`）**：`HostedHookSession.commit()` 仍按会话串行提交扩展记录；减少或批量提交日志属于独立的持久化优化，归属 #20843 一并跟进。
- **新增配置模式**（例如 `sequential: "group"` 与 `sequential: "event"`）：遵循最小化原则，不为了保留旧的全局串行扩散行为而引入新的配置维度。
- **改动 `/hooks` TUI 展示分组**（`packages/cli/src/ui/components/hooks/matcherGrouping.ts`）。
- **在公开 REST API 中暴露内部分组 ID**（OpenAPI `PublicHookCatalog` / `ManagedHookCatalogService.java`）。
- **改动 `registerSkillHooks.ts`** 以支持 skill frontmatter 的 `sequential`（当前 skill 注册尚未透传该字段）。
- **在首批 PR 中改动 `packages/harness`**（如有需要作为独立后续项跟进）。

## 语义契约与行为变更分析

> [!IMPORTANT]
> 将 `sequential: true` 限定到声明分组**并非**纯性能优化重构——它会改变跨分组输入传递的语义，必须由维护者确认，并在 `docs/users/features/hooks.md` 与变更日志（changelog）中明确说明。

### 新执行契约

1. **分组边界**：每个声明了 `sequential: true` 的 `HookDefinition` 对象构成一个独立的串行分组，包含其 `hooks` 数组中的钩子并保持声明顺序。不同的 `HookDefinition` 条目——即使位于同一个扩展或同一个 settings 文件、且 `matcher` 相同——也是彼此独立的分组。
2. **`sequential: true` 分组内部**：
   - 钩子严格按声明顺序依次串行执行。
   - 每个钩子接收同一分组内前面已成功钩子改写后的输入（本地经 `applyHookOutputToInput`，Hosted 经 `sequentialInput`）。
   - 在 `PreToolUse` 事件中，分组内第二个及之后的钩子若带有 `if` 条件，会在其即将启动前基于该分组当前已改写的输入求值。
   - 在 Hosted 模式下，组内输入大小预算检查（`exceedsHookInputBudget`）和非法 Shell 输入检查（`malformedShellInput`）仅中止当前分组后续未执行的钩子，且不消耗这些未执行钩子的 `onceKey`。
3. **跨分组与独立钩子**：
   - 每个 `sequential: true` 分组、每个 `sequential: false` / 未设置的钩子，以及每个无关的 `async: true` 钩子，均基于事件的原始输入并发启动。
   - 不再发生跨分组的输入链式传递。
4. **确定性聚合顺序**：
   - 每个钩子保持其在 `Project → User → System → Extensions → Session` 下的规范序号（各来源内部保持扩展顺序、定义顺序与钩子声明顺序）。
   - 所有并发单元结束后，先按规范序号重新拼装结果数组，再交给 `HookAggregator.aggregateResults()`。后者覆盖前者字段（`updatedInput`、`updatedToolOutput`、`watchPaths`）和决策优先级保持完全确定。

### 明确的行为变更

凡是此前隐式依赖"某个定义/扩展标记 `sequential: true` 后，把改写后的输入传给另一个定义/扩展或 session 钩子"的用法，都会发生行为变化：

- **`PreToolUse` 跨分组"改写 + 检查"**：若扩展 A（`sequential: true`）通过 `updatedInput` 改写 `tool_input`，而扩展 B（`sequential: false` 或另一个 `sequential: true` 分组）检查 `tool_input` 或配置了 `PreToolUse` 的 `if` 规则，改造后扩展 B 会与扩展 A 并发运行并看到原始 `tool_input`；实际执行工具时仍使用聚合后的 `updatedInput`（且替换后的输入仍会经过权限规则与审批提示校验）。
- **`PostToolUse` 跨分组"脱敏 + 审计日志"**：若扩展 A（`sequential: true`）通过 `updatedToolOutput` 对 `tool_response` 脱敏，而扩展 B 记录 `tool_response` 日志，改造后扩展 B 会收到未经脱敏的原始 `tool_response`。
- **`UserPromptSubmit` / `UserPromptExpansion` 跨分组上下文串联**：追加到 `prompt` 的 `additionalContext` 仅在同一 `sequential: true` 分组内向下传递；但 `HookAggregator` 仍会按规范顺序合并所有分组的 `additionalContext` 发送给模型。
- **Session 钩子与注册表钩子**：非串行的 session 钩子不再排在串行注册表钩子之后，也不再接收其 `updatedInput`（`hookEventHandler.test.ts` 中的 `matches sequential registry and session hooks against their updated input` 需要同步更新，分别验证组内传递与跨组隔离）。

如果作者确实需要钩子 B 消费钩子 A 改写后的输入，应将二者放在同一个 `sequential: true` 的 `HookDefinition.hooks` 数组中。

## 方案设计

### 执行模型

本地与 Hosted 两条路径共享同一套基于规范顺序列表 `items[0..N-1]` 的分组并发模型：

```mermaid
flowchart LR
  Input["事件原始输入 (规范序号 0..N-1)"]
  Input --> GA["串行分组 A (序号 0, 1)"]
  Input --> GB["串行分组 B (序号 3, 4)"]
  Input --> P["并行批次 (序号 2, 5，含无关 async 钩子)"]
  GA -->|"仅在 A 组内链式传递输入"| Merge["按规范序号 0..N-1 重组结果"]
  GB -->|"仅在 B 组内链式传递输入"| Merge
  P -->|"均使用原始输入"| Merge
  Merge --> Agg["HookAggregator.aggregateResults()"]
```

1. 为每个条目分配可选的 `groupKey: string | undefined`（仅属于 `sequential: true` 分组的条目为非 `undefined`）。
2. 在保留每个条目原始 `canonicalIndex` 的前提下进行划分：
   - `sequentialGroups`：以 `groupKey` 为键的有序 `Map<string, Item[]>`（插入顺序即各分组首次出现的规范顺序）。
   - `parallelItems`：所有 `groupKey === undefined` 的条目。
3. 并发启动所有串行分组与并行批次（本地用 `Promise.all`，Hosted 用 `Promise.allSettled` 以保持既有异常传播行为）。
4. 将每个完成的 `HookExecutionResult` 放回 `orderedSlots[canonicalIndex]`，按 `0..N-1` 压缩后再交给 `HookAggregator`。

---

### 阶段一：本地执行路径（`packages/core/src/hooks/`）

#### 1.1 `HookRegistry`（`hookRegistry.ts`）

- 在 `HookRegistryEntry` 上新增可选字段 `sequentialGroupId?: string`。
- 在 `HookRegistry` 上维护单调递增计数器 `private nextSequentialGroupId = 0`。
- 在 `processHookDefinition()` 中按定义计算一次分组 ID：
  ```ts
  const sequentialGroupId =
    definition.sequential === true
      ? `seq-${++this.nextSequentialGroupId}`
      : undefined;
  ```
  将该定义展开出的每条 `HookRegistryEntry` 都附上 `...(sequentialGroupId !== undefined ? { sequentialGroupId } : {})`。
- 保持 `getHookStateKey()` 和 `isDuplicate()` 不变，确保 `reload()` 跨重载保留内存禁用状态且同来源去重行为不变。由于 `getHooksForEvent()` 按 `getSourcePriority()` 做稳定排序，同一 `HookDefinition` 内的钩子会保持声明顺序。

#### 1.2 `HookExecutionPlan`（`types.ts`）与 `HookPlanner`（`hookPlanner.ts`）

- 沿用 `HookExecutionPlan` 已有的 `hookSources?` 平行数组风格，新增可选字段：
  ```ts
  export interface HookExecutionPlan {
    eventName: HookEventName;
    hookConfigs: HookConfig[];
    hookSources?: HooksConfigSource[];
    sequential: boolean;
    sequentialGroupIds?: ReadonlyArray<string | undefined>;
  }
  ```
- 在 `HookPlanner.createExecutionPlan()` 中：
  - 保留 `sequential = deduplicatedEntries.some((entry) => entry.sequential === true)`，兼容既有调用方与测试。
  - 填充 `sequentialGroupIds: deduplicatedEntries.map((entry) => entry.sequentialGroupId ?? (entry.sequential === true ? '__legacy__' : undefined))`，确保单测直接构造了 `sequential: true` 但未填 `sequentialGroupId` 的 `HookRegistryEntry` 时仍能安全兜底。

#### 1.3 `HookEventHandler`（`hookEventHandler.ts`）

- **候选钩子分组映射**：构建与 `candidates = [...registryHookConfigs, ...sessionHookConfigs]` 一一对应的 `candidateGroupIds: Array<string | undefined>`：
  - 注册表索引 `i < registryHookConfigs.length`：
    - 若 `plan?.sequentialGroupIds !== undefined`：取 `plan.sequentialGroupIds[i]`。
    - 否则若 `plan?.sequential === true`：取 `'__plan__'`（兼容仅设置 `sequential: true`、未提供 `sequentialGroupIds` 的测试或旧调用方）。
    - 否则：取 `undefined`。
  - Session 钩子索引 `j`（`candidateIndex = registryHookConfigs.length + j`）：
    - 若 `sessionHookEntries[j].sequential === true`：取 `'__session__'`（使串行 session 钩子彼此串行，但与注册表分组及非串行 session 钩子彻底隔离，同时避免在 `addSessionHook` 上新增无真实生产调用方的 `sequentialGroupId` 死开关）。
    - 否则：取 `undefined`。
- **按钩子粒度的 `PreToolUse` `if` 延迟求值**：
  - 将原本事件级的 `checkBeforeStart` 布尔值替换为按候选条目判定的 `deferredIf[index]`，当且仅当同时满足以下条件时为 `true`：
    1. `eventName === HookEventName.PreToolUse`；
    2. `'if' in config && Boolean(config.if)`；
    3. `candidateGroupIds[index] !== undefined`；
    4. 同一个 `candidateGroupIds[index]` 中存在更早的、未被跳过且非 portable 的前置钩子。
  - 非延迟条目（全部并行钩子、全部非 `PreToolUse` 钩子，以及每个串行分组的首个钩子）直接基于原始 `input` 提前求值 `runsForIf(config, input)`，不匹配时直接移出 `selected`。
  - 对于带延迟求值的阻塞型钩子，在 `timeoutTracking && blocksOnFailure(config, eventName)` 时仍提前计算 `initialMatches[index]`，保证外部超时兜底行为与现状一致。
  - 仅对包含至少一个 `deferredIf` 钩子的串行分组向 `executeHooksSequential` 传入由 `Set<HookConfig>` 支撑的 `shouldRun` 包装函数（`deferredConfigs.has(config) ? runsForIf(config, currentInput) : true`），在不改动 `HookRunner.executeHooksSequential` 签名的前提下避免对已提前匹配的首个钩子重复求值。
- **并发调度与序号重映射**：
  - 将 `selected.slice(0, nativeCount)` 划分为 `sequentialGroups`（`Map<string, NativeItem[]>`）和 `parallelItems`（`NativeItem[]`），每个条目携带 `{ config, nativeIndex, deferredIf }`。
  - 分配结果槽位 `orderedSlots: HookExecutionResult[][] = Array.from({ length: nativeCount }, () => [])`。
  - 通过一次 `Promise.all(...)` 并发启动所有执行单元：
    - 若 `parallelItems` 非空：调用 `this.hookRunner.executeHooksParallel(...)`，回调序号重映射为 `parallelItems[localIndex].nativeIndex`，返回结果放回对应 `orderedSlots`（同时兼容单测 mock 返回长度与输入不等的情形）。
    - 对每个串行分组 `groupItems`：在包装后的 `onHookEnd` 中以 `groupItems[localIndex].nativeIndex` 为键记录 `recorded = new Map<number, HookExecutionResult>()`，再调用 `this.hookRunner.executeHooksSequential(...)`：
      - 若 `recorded.size > 0`（真实 `HookRunner`），将每条 `(nativeIndex, result)` 写入 `orderedSlots[nativeIndex]`，这样即使 `shouldRun` 跳过某条钩子或信号中止，结果槽位也绝不错位；
      - 否则若 `groupResults.length > 0`（单测中直接 mock 返回值且不触发 `onHookEnd`），按序写入该分组的 `orderedSlots`。
  - 通过 `orderedSlots.flat()` 还原出严格按 `0..nativeCount-1` 排列的 `results`。
  - Portable 钩子（`selected.slice(nativeCount)`）保持原逻辑不变：仍在所有 native 钩子完成后并发运行，读取聚合后的 native `updatedInput`。
- **进度事件、生命周期、`once` 清理与超时跟踪**：
  - 由于 `onHookStart` 和 `onHookEnd` 始终收到原始 `nativeIndex`，`invocationIds[nativeIndex]`、`lifecycles`、`timeoutTracking.started/completed`、`sessionEntry.once` 移除以及 `HOOK_PROGRESS` 事件内容均保持精确。单个串行分组内的 `start`/`end` 仍严格有序；不同并发分组之间自然交错，并通过 `invocationId` 准确配对。

---

### 阶段二：Hosted / Managed 运行时路径（`packages/core/src/managed-runtime/`、`packages/cli/src/serve/`）

#### 2.1 清单与目录协议中的分组标识

- **`ManagedHookDescriptor`**（`packages/core/src/managed-runtime/managed-hook-protocol.ts`）：
  新增可选字段 `readonly sequentialGroup?: string;`。
- **扩展清单生成**（`packages/cli/src/serve/managed-extension-manifests.ts`）：
  当 `group['sequential'] === true` 时输出：
  ```ts
  sequentialGroup: `${pkg.pin.extensionId}:${event}:${groupIndex}`,
  ```
  该值是 `hookId`（`${pkg.pin.extensionId}:${event}:${groupIndex}:${index}`）的严格前缀，天然满足 `ManagedHookRuntime` 的 `identifier` 正则（`/^[a-zA-Z0-9:_.-]{1,512}$/u`）与 512 字符长度上限。
- **本地用户钩子桥接**（`packages/cli/src/serve/managed-local-assets-discovery.ts`）：
  当 `sequential === true` 时输出：
  ```ts
  sequentialGroup: `${eventName}:${groupIndex}`,
  ```
  同样是 `hookId`（`${eventName}:${groupIndex}:${hookIndex}`）的严格前缀，保证通过 `identifier` 校验。已有桥接的 `sequential: true` 钩子会因摘要变更自动触发同步更新，`sequential: false` 钩子不受影响。
- **清单校验与目录输出**（`packages/cli/src/serve/managed-hook-runtime.ts`）：
  - 在 `parseManifest()` 的 `closed(hook, [...])` 白名单中加入 `'sequentialGroup'`。
  - 校验当 `hook['sequentialGroup'] !== undefined` 时，必须满足 `text(hook['sequentialGroup'])` 且 `hook['sequential'] === true`（否则抛出 `managed_hook_manifest_invalid`）。
  - `descriptors()` 已通过对象展开复制 `ManagedHookDefinition` 的基础字段，`sequentialGroup` 会自动透传到 `ManagedHookDescriptor`。
- **Java 服务端 / OpenAPI**（`ManagedHookCatalogService.java`）：
  无需改动；服务端按白名单显式读取已知字段，不会因 `managed-hook-catalog` JSON 新增可选字段而报错。

#### 2.2 `HookPlan` 版本标记与分组划分（`packages/cli/src/serve/hosted-hook-session.ts`）

- 扩展 `HookPlan`：
  ```ts
  interface HookPlan {
    readonly registrationId: string;
    readonly input?: HookInput;
    readonly inputRef?: ManagedSessionDurableRef;
    readonly hooks: readonly ManagedHookDescriptor[];
    readonly sequential: boolean;
    readonly sequentialScope?: 'group';
    readonly messagesRef?: ManagedSessionDurableRef;
    readonly refusedInputDigest?: string;
    readonly toolInputOrder?: HostedToolInputOrder;
  }
  ```
- 继续保留必填布尔字段 `sequential: hooks.some((hook) => hook.sequential)` 以兼容既有读取方，同时对所有新建计划写入 `sequentialScope: 'group'`。
- 抽出共享辅助函数 `partitionHostedPlanHooks(hooks)` 供 `runPlanHooks` 与 `settleSavedMarker` 共用：
  - 每个钩子的分组键规则：
    - 若 `!hook.sequential`：`undefined`（并行）。
    - 否则若 `hook.sequentialGroup !== undefined`：`group:${hook.source ?? ''}\0${hook.sequentialGroup}`（带 `source` 隔离，确保用户桥接钩子与扩展钩子永不冲突）。
    - 否则（旧版 Worker 或未填 `sequentialGroup` 的测试目录）：`'legacy'`（保守兜底：未标注分组的 `sequential: true` 钩子彼此串行，但所有 `sequential: false` 与 `async: true` 钩子仍可立刻并发）。
  - 每个条目严格保留其在 `plan.hooks` 中的原始 0-based `index`，从而确保 1-based `ordinal = index + 1` 以及记录 ID `hook-${digest([occurrenceId, index + 1])}` 完全不变。

#### 2.3 实时执行（`runPlanHooks`）与崩溃恢复重放（`settleSavedMarker`）

- **旧版持久化计划（`plan.sequentialScope !== 'group'`）**：
  `fireOccurrence`（恢复已有 marker）与 `settleSavedMarker` 均沿用原有的事件级 `plan.sequential` 循环，保证升级前持久化的计划 100% 确定性重放。
- **分组作用域计划（`plan.sequentialScope === 'group'`）**：
  - 计算 `reservedBytes = groups.size > 0 ? await this.messagesByteLength(plan.messagesRef) : 0`。
  - 分配 `orderedResults: Array<HookExecutionResult | undefined> = new Array(plan.hooks.length)`。
  - 通过 `Promise.allSettled` 并发运行全部并行钩子与全部串行分组：
    - **并行钩子 `(index, hook)`**：直接使用 `planInput` 并复用 `marker.inputRef`（无额外输入发布开销），将结果写入 `orderedResults[index]`。
    - **串行分组 `items`**：维护组内局部状态 `effectiveInput = structuredClone(planInput)` 与 `inputModified = false`，按声明顺序遍历 `items`：
      1. 若 `signal.aborted || this.cancelRequested(marker.hookExecutionId)`：中止当前分组循环（后续钩子不派发、不消耗 `onceKey`）。
      2. 若 `exceedsHookInputBudget(effectiveInput, reservedBytes)`：标记 `groupInputLimitExceeded = true` 并中止当前分组循环。
      3. 以 `effectiveInput` 及 `reusedInputRef = !inputModified ? marker.inputRef : undefined` 执行钩子，将结果写入 `orderedResults[index]`。
      4. 计算 `nextInput = sequentialInput(effectiveInput, result, event)`，更新 `inputModified` 与 `effectiveInput`。
      5. 若 `malformedShellInput(effectiveInput, event)`：记录 `groupMalformedInput = effectiveInput` 并中止当前分组循环。
  - 所有并发单元结束后（若有 rejected 仍按现状重抛第一个错误）：
    - `results = orderedResults.filter((r): r is HookExecutionResult => r !== undefined)`（严格按 `plan.hooks` 规范顺序）。
    - `inputLimitExceeded = plan.refusedInputDigest !== undefined || groupOutcomes.some((o) => o.inputLimitExceeded)`。
    - `refusalInput = groupOutcomes.find((o) => o.malformedInput !== undefined)?.malformedInput ?? planInput`（按各分组首次出现的规范顺序检查，确保某一分组产生的非法 Shell 输入绝不会被另一并发分组的合法替换掩盖）。
    - 返回 `cancelled ? cancelledResult().output : inputLimitExceeded ? byteLimitOutput(event) : shellRefusalOutput(this.aggregateOutput(results, event), refusalInput, event)`。
  - **`settleSavedMarker` 对应 `plan.sequentialScope === 'group'` 分支**：
    - 调用同一个 `partitionHostedPlanHooks(plan.hooks)` 进行划分。
    - 校验所有并行钩子的子记录均已落盘并终态（缺失或未终态则提前返回 `record`）。
    - 按规范顺序重放每个串行分组，以完全一致的逻辑计算 `exceedsHookInputBudget` 与 `malformedShellInput`，使得因超限或非法 Shell 输入而未派发的后续钩子不会阻塞恢复结算；若某组内应执行的子记录缺失或未终态，则提前返回 `record`。
    - 复用与 `runPlanHooks` 完全相同的汇总逻辑计算 `results`、`inputLimitExceeded`、`refusalInput` 与最终 `output`。

### 实际性能收益评估

有必要对收益边界（尤其是 Hosted / Managed 模式）给出客观评估：

- **改动后能够真正重叠的耗时**：
  - 不同分组之间的**远程 Worker 执行往返（`broker.hookControl`）**由串行变为并发。
  - **Broker 生命周期校验（`authorizeLifecycle`）**和**结果持久资源发布（`publish('managed-hook-result')`）**可与其他钩子的 Worker 执行重叠。
  - **无关的 `async: true` 钩子**在第一波即进入准入流程，无需等待前面同步钩子跑完。
  - **输入资源复用**：无关并行钩子始终复用 `marker.inputRef`，不再因某个串行分组改写输入而被迫重复上传输入资源。
  - **本地 CLI**：独立的 shell / HTTP / prompt 钩子通过 `Promise.all` 并发执行。
- **Hosted 模式下仍保持串行的部分**：
  - `HostedHookSession.commit()` 通过会话级单一的 `this.writes` 链串行执行所有 `hook_execution` 日志提交（每个钩子最多 3 次：`intent`、`dispatch_started`、`settled`）。
  - 因此，4 个钩子并发时，远程执行时间会显著重叠，但约 12 次日志提交仍在 `this.writes` 上顺次执行（可与远程执行并行掩盖，但不会消失）。本方案能在远程执行占主导时大幅降低墙钟延迟，但**不会**消除单钩子日志提交开销；提交合并/减量需在 #20843 中解决。

## 设计决策与备选方案

| 决策点              | 选定方案                                                                          | 备选方案                                                   | 理由                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 分组粒度            | 声明该标志的 `HookDefinition` 条目                                                | 按扩展 / 来源分组                                          | 与 `settingsSchema.ts` 一致（`sequential` 是 `HookDefinition` 属性）；避免同一扩展或 `.qwen/settings.json` 中互不相关的 matcher 条目被迫串行。                                             |
| 配置形态            | 直接收窄 `sequential: true` 的语义                                                | 新增 `sequential: "group" \| "event"`                      | 遵循最小化原则，不把原本过度扩散的事件级串行固化为长期维护的配置矩阵。                                                                                                                     |
| Hosted 分组线格式   | 可选 `sequentialGroup?: string` + 保守 `'legacy'` 兜底                            | 解析 `hookId` 前缀；或缺失时拆成单元素组                   | `hookId` 是不透明标识，解析字符串很脆弱；拆成单元素组会在滚动升级面对旧 Worker 时静默破坏多钩子串行链；`'legacy'` 兜底既保安全又能立刻放行所有 `sequential: false` 与 `async: true` 钩子。 |
| Hosted 计划重放兼容 | 在 `HookPlan` 上加 `sequentialScope?: 'group'` 标记（保留 `sequential: boolean`） | 仅靠检查 `plan.hooks` 里的描述符推断模式                   | 旧版持久化计划中混合的 `sequential: true` 与 `sequential: false` 钩子实际是串行跑过的；显式版本标记能保证 `settleSavedMarker` 对升级前计划按原语义 100% 确定性重放。                       |
| Session 钩子分组    | 对 `entry.sequential === true` 使用隐式 `'__session__'` 分组                      | 在 `addSessionHook` 新增 `sequentialGroupId?: string` 选项 | 当前没有任何生产调用方传递 `sequentialGroupId`，新增无人设置的可选参数属于死开关。                                                                                                         |

## 兼容性、发布顺序与风险

### 版本兼容矩阵（Hosted / Managed）

| 生产方 / 持久化数据                                                                                                                  | 消费方                                                          | 表现                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 旧版持久化 `managed-hook-plan`（无 `sequentialScope`）                                                                               | 新版 Harness（`fireOccurrence` 恢复 / `settleSavedMarker`）     | 安全：走原有事件级串行重放循环。                                                                                                                                                                                                                |
| 旧版 Worker 目录（无 `sequentialGroup`）                                                                                             | 新版 Harness                                                    | 安全：`sequential: false` 与 `async: true` 钩子并发执行；`sequential: true` 钩子落入 `'legacy'` 组串行。                                                                                                                                        |
| 新版 `managed-extension-manifests.ts`（输出 `sequentialGroup`）                                                                      | 同二进制 Worker（`ManagedHookRuntime`）                         | 安全：二者同在 `managed-context-worker` 进程中发布。                                                                                                                                                                                            |
| 新版 `managed-local-assets-discovery.ts` / `managed-local-assets-bridge.ts` 写入含 `sequentialGroup` 的 `managed-hook-manifest.json` | **旧版** Worker 运行 `parseManifest()`（`closed(hook, [...])`） | **不兼容**：旧版 Worker 会因未知字段 `'sequentialGroup'` 抛出 `managed_hook_manifest_invalid`。缓解方式：先让 Worker 的 `parseManifest()` 接受可选 `sequentialGroup`（或确保 Worker 与 bridge 同步升级），再由 local-assets-bridge 写出该字段。 |
| 新版持久化 `managed-hook-plan`（`sequentialScope: 'group'`）                                                                         | **旧版** Harness 在事件中途回滚接管                             | 回滚限制（与 `toolInputOrder: 'pre-permission/2'` 相同）：若在单次事件执行中途回滚到旧版 Harness，旧版会忽略 `sequentialScope` 并按旧语义重放。                                                                                                 |

### 其他风险

- **Worker 并发配额**：多分组并发会提高单个 Worker 的峰值并行钩子数，受 `MANAGED_HOOK_MAX_RUNNING = 16`（`managed-hook-protocol.ts`）约束，与当前事件上所有钩子均为 `sequential: false` 时的并发上限一致。
- **跨分组隐式依赖回归**：隐式依赖跨扩展输入串联（如 `PreToolUse` 改写+检查、`PostToolUse` 脱敏+日志）的配置会发生变化。需通过维护者确认、`docs/users/features/hooks.md` 明确文档化与 changelog 提示来降低风险。

## 验证计划

### 交付范围

阶段一（本地核心 + `docs/users/features/hooks.md`）与阶段二（Hosted / Managed 运行时：`managed-hook-protocol.ts`、`managed-hook-runtime.ts`、`managed-extension-manifests.ts`、`managed-local-assets-discovery.ts`、`hosted-hook-session.ts`）合并在同一个 PR 中交付。若 Worker 与 `managed-local-assets-bridge` 独立部署，请确保先发布接受 `sequentialGroup` 的 Worker `parseManifest()`，再启用新版 local-assets bridge 将该字段写入磁盘。

### 自动化测试矩阵

1. **本地单元测试（`packages/core/src/hooks/`）**：
   - `hookRegistry.test.ts`：同一 `sequential: true` `HookDefinition` 内的钩子共享 `sequentialGroupId`；不同 `HookDefinition`（同扩展、跨扩展、跨来源）获得不同 ID；`sequential: false`/未设置时为 `undefined`；`reload()` 保留禁用状态。
   - `hookPlanner.test.ts`：`createExecutionPlan()` 输出与 `hookConfigs` 1:1 对齐的 `sequentialGroupIds`，跨来源去重语义保持一致。
   - `hookEventHandler.test.ts`：
     - 并发实证（使用屏障 / deferred Promise）：两个 `sequential: true` 分组与并行钩子同时在飞，而每个 `sequential: true` 分组内部严格串行。
     - 输入隔离：`applyHookOutputToInput` 在组内传递（`PreToolUse` `updatedInput`、`PostToolUse` `updatedToolOutput`、`UserPromptSubmit` `additionalContext`），绝不泄漏到其他分组或并行钩子。
     - 无关 `async: true` 钩子立即启动，不被慢速 `sequential: true` 分组阻塞。
     - 确定性聚合顺序：即使低优先级分组先于高优先级分组完成，`HookAggregator` 仍按 `Project → User → System → Extensions → Session` 顺序收到结果（后覆盖前按配置顺序而非完成顺序）。
     - `PreToolUse` 的 `if` 条件：仅对 `sequential: true` 分组内非首个钩子延迟求值；并行钩子提前过滤；组内被 `if` 跳过的钩子不导致结果槽位或 `HOOK_PROGRESS` 序号错位。
     - Session 钩子：`sequential: true` session 钩子彼此串行但不串行注册表钩子；非串行 session 钩子与串行注册表钩子并发（更新既有 `matches sequential registry and session hooks against their updated input` 用例）。
     - 旧计划兜底：仅带 `sequential: true`、不带 `sequentialGroupIds` 的 mock `HookExecutionPlan` 仍按单组串行执行。
2. **Hosted / Managed 单测与恢复测试（`packages/cli/src/serve/`）**：
   - `managed-hook-runtime.test.ts`：`parseManifest()` 接受 `sequential: true` 搭配合法 `sequentialGroup`，拒绝 `sequential: false` 携带 `sequentialGroup`，拒绝非法字符；`descriptors()` 保留 `sequentialGroup`。
   - `managed-extension-manifests.test.ts` 与 `managed-local-assets-discovery.test.ts`：仅在 `sequential === true` 时输出预期 `sequentialGroup`。
   - `hosted-hook-session.test.ts`：
     - 两个不同 `sequentialGroup` 的 `sequential: true` 分组与并行/异步钩子并发派发（屏障测试），组内严格按序链式传递 `sequentialInput`。
     - 并发串行分组改写输入后，并行钩子依然复用 `marker.inputRef`。
     - 聚合顺序严格遵循 `plan.hooks` 规范顺序，与完成先后无关。
     - 组内 `exceedsHookInputBudget` 与 `malformedShellInput` 仅中止该分组（不消耗该组剩余钩子的 `onceKey`），在实时执行与 `settleSavedMarker` 崩溃恢复（`loseMarker: true`）下产生完全一致的终态输出，且并发分组无法掩盖非法 Shell 输入。
     - 旧 Worker 兜底（`sequential: true` 无 `sequentialGroup`）：未标注分组的串行钩子保持串行，同时 `sequential: false` 与 `async: true` 钩子并发执行。
     - 旧版持久化 `HookPlan`（无 `sequentialScope`）经 `settleSavedMarker` 重放与改动前结果一致。
     - 取消信号能中止所有活跃串行分组的后续派发。
3. **E2E 验证**：
   - 配置多扩展 `PostToolUse`（1 个含 2 条慢钩子的 `sequential: true` 分组 + 1 条独立同步钩子 + 1 条 `async: true` 钩子）：验证墙钟耗时接近各组最大值而非总和，且聚合输出遵循来源优先级顺序。

## 验收标准

- [x] `sequential: true` 的 `HookDefinition` 仅串行化自身 `hooks` 数组内的钩子；独立分组、其他扩展及 `async: true` 钩子在本地与 Hosted 路径均并发执行。
- [x] 输入链式传递（`applyHookOutputToInput` / `sequentialInput`）与 `PreToolUse` 延迟 `if` 求值严格限定在各 `sequential: true` 分组内部。
- [x] `HookAggregator.aggregateResults()` 始终按 `Project → User → System → Extensions → Session` 规范顺序接收结果，与完成时间无关。
- [x] 升级前持久化的 Hosted `managed-hook-plan` 经 `settleSavedMarker` 重放行为完全不变；来自旧版 Worker（无 `sequentialGroup`）的目录仍可安全运行。
- [x] `docs/users/features/hooks.md` 明确说明分组作用域的 `sequential: true` 语义、跨组隔离与规范聚合顺序。
- [x] `npm run build && npm run typecheck`、`npm run lint` 及相关单元测试全部通过。

## 后续工作

1. **跨分组输入传递发布说明**：在发布说明（changelog）中注明取消跨分组/跨扩展输入链式传递的语义变更，提醒存在 `updatedInput` / `updatedToolOutput` / `additionalContext` 依赖的钩子迁移到同一个 `sequential: true` `HookDefinition` 内。
2. **Hosted 日志提交批量化**：减少 `HostedHookSession.commit()`（`this.writes`）的单钩子串行提交开销仍在 #20843 中独立跟进。
3. **`packages/harness` 对齐**：如 harness 钩子规划需要采用同样的分组作用域语义，另建后续任务跟进 `packages/harness/core/src/hooks/hookPlanner.ts`。
