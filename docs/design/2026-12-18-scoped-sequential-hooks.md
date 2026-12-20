# Scope `sequential: true` hooks to their declaring group

[English](2026-12-18-scoped-sequential-hooks.md) | [简体中文](2026-12-18-scoped-sequential-hooks.zh-CN.md)

- **Status**: Implemented for local core and Hosted / Managed runtime; validated with unit tests, typecheck, and lint (2026-12-18).
- **Date**: 2026-12-18.
- **Related**: #21242 (this design), #20843 (pre-model Hosted Hook latency, async admission wait, and journal commits), #20699 (redundant Worker `attest` during Hook acquisition).

## Problem

In Qwen Code hook configurations, `sequential: true` is declared on a single `HookDefinition` entry (`{ matcher?, sequential?: true, hooks: [...] }`). Today, however, both local hook planning and Hosted / Managed hook execution collapse all matching definitions for an event into a single event-wide boolean:

- Local planner (`packages/core/src/hooks/hookPlanner.ts`): `deduplicatedEntries.some((entry) => entry.sequential === true)`
- Local event handler (`packages/core/src/hooks/hookEventHandler.ts`): `(plan?.sequential ?? false) || sessionHooks.some((entry) => entry.sequential === true)`
- Hosted session (`packages/cli/src/serve/hosted-hook-session.ts`): `sequential: hooks.some((hook) => hook.sequential)`

Whenever **any** matching hook on an event sets `sequential: true`, **every** matching hook on that event runs serially in a single loop. On high-frequency multi-extension events such as `PostToolUse`:

1. **Cross-extension blast radius**: One extension marking a single matcher group `sequential: true` forces unrelated extensions and settings hooks on the same event to execute serially behind it.
2. **Unrelated `async: true` hooks queue behind sync hooks**: An `async: true` hook registered in another group cannot start (or be admitted by the Hosted Worker) until every earlier synchronous hook in the flattened event list finishes.
3. **Latency amplification in Hosted / Managed mode**: Serializing remote Worker round-trips across unrelated extensions compounds network, lifecycle, and persistence latency on every tool call in a multi-step tool loop.

## Current state

### Local path (`packages/core/src/hooks/`)

- `HookRegistry` (`hookRegistry.ts`) flattens each `HookDefinition` into per-hook `HookRegistryEntry` objects storing `config`, `source`, `eventName`, `matcher`, `sequential`, and `enabled`, without recording which `HookDefinition` produced each entry. `getHooksForEvent()` returns enabled entries stably sorted by source priority: `Project (1) → User (2) → System (3) → Extensions (4) → Session/default (999)`.
- `HookPlanner.createExecutionPlan()` (`hookPlanner.ts`) filters entries by agent scope, trust, matcher, and deduplicates by `getHookKey()`, producing `HookExecutionPlan { eventName, hookConfigs, hookSources, sequential }`.
- `HookEventHandler.executeHooks()` (`hookEventHandler.ts`) merges registry hooks with `SessionHooksManager` hooks (appended after registry hooks), computes a single event-wide `sequential` boolean, evaluates PreToolUse `if` conditions upfront unless `checkBeforeStart` (`hasIf && sequential && eventName === HookEventName.PreToolUse`) is true, splits out portable hooks (`isPortableHook`), and dispatches all native hooks through either a single `executeHooksSequential` call or a single `executeHooksParallel` call.
- `HookRunner.executeHooksSequential()` (`hookRunner.ts`) chains hook outputs into subsequent hooks' inputs via `applyHookOutputToInput()` (`hook-sequential-input.ts`):
  - `UserPromptSubmit` / `UserPromptExpansion`: appends `additionalContext` to `prompt`.
  - `PreToolUse`: replaces `tool_input` via `updatedInput` (or merges legacy `hookSpecificOutput.tool_input`).
  - `PostToolUse`: replaces `tool_response.llmContent` via `updatedToolOutput`.
- `HookAggregator.aggregateResults()` (`hookAggregator.ts`) folds `HookExecutionResult[]` deterministically in array order (e.g., last-wins for `updatedInput`, `updatedToolOutput`, `watchPaths`; deny/block precedence for decisions; concatenation for `additionalContext`).

### Hosted / Managed path (`packages/core/src/managed-runtime/`, `packages/cli/src/serve/`)

- Extension hooks (`managed-extension-manifests.ts`) and bridged user hooks (`managed-local-assets-discovery.ts`) flatten each hook group into `ManagedHookDefinition` entries with `sequential: boolean` and no group identifier.
- `ManagedHookRuntime` (`managed-hook-runtime.ts`) validates manifests with a closed-key schema check (`closed(hook, [...])` in `parseManifest()`), sorts and deduplicates entries via `HookRegistry`, and exposes `ManagedHookDescriptor[]` over `hook-catalog`.
- `HostedHookSession` (`hosted-hook-session.ts`) builds and persists a `HookPlan` durable resource (`managed-hook-plan`) containing `{ registrationId, input | inputRef, hooks, sequential, messagesRef?, refusedInputDigest?, toolInputOrder? }`.
  - Live execution (`runPlanHooks`) runs a single `for` loop when `plan.sequential` is true (chaining `sequentialInput()`, checking `exceedsHookInputBudget()` and `malformedShellInput()`, and publishing a new `inputRef` once `inputModified` becomes true) or `Promise.allSettled` when `plan.sequential` is false.
  - Crash-recovery replay (`settleSavedMarker`) re-reads the saved `HookPlan` and replays child `hook_execution` records (`ordinal = index + 1`) using the same `plan.sequential` loop to reproduce the exact final `HookOutput` (including `byteLimitOutput` and `shellRefusalOutput`).
  - Journal writes (`commit()`) serialize through a single per-session `this.writes` promise chain. Each hook commits up to three transitions (`intent`, `dispatch_started`, `settled`).
- Java `ManagedHookCatalogService.java` projects only fixed public fields from stored `managed-hook-catalog` JSON into the OpenAPI `PublicHookCatalog` response; extra fields on `ManagedHookDescriptor` are ignored.

### Harness package (`packages/harness/core/src/hooks/`)

- `packages/harness/core/src/hooks/hookPlanner.ts` has the same event-wide `sequential = syncEntries.some(...)` pattern on synchronous hooks (it already splits `asyncEntries` into a separate background path). Per `packages/harness/README.md`, `packages/harness` is under separate engineering work.

### Documentation and existing tests

- `docs/users/features/hooks.md` documents `sequential: true` on a hook definition ("Use `sequential: true` in hook definition to enforce order-dependent execution") while also stating "Within one event, sequential hooks from settings and extensions run in this order: Project, User, System, Extension." The wording is ambiguous about whether `sequential: true` chains across sources/extensions or only within its declaring group.
- `packages/core/src/hooks/hookEventHandler.test.ts` contains a PreToolUse `if` test (`matches sequential registry and session hooks against their updated input`) that explicitly asserts a non-sequential session hook sees `updatedInput` produced by a sequential registry hook, and `packages/core/src/hooks/skill-hook-once.test.ts` (`retries a once hook after reload when auto-muting skipped it`) relied on a `sequential: true` user hook serializing a separate non-sequential session `once` hook behind it.

## Goals and scope

### Goals

- Scope `sequential: true` execution and input chaining strictly to the declaring hook group (`HookDefinition`).
- Execute independent groups (other `sequential: true` groups, non-sequential hooks, and unrelated `async: true` hooks) concurrently on the same event.
- Preserve deterministic aggregation order (`Project → User → System → Extensions → Session`) in `HookAggregator` regardless of group completion order.
- Preserve deterministic crash-recovery replay and rolling-upgrade safety for persisted Hosted `managed-hook-plan` records and existing Worker manifests.

### Non-goals / out of scope

- **Eliminating or batching Hosted journal commits (`this.writes`)**: `HostedHookSession.commit()` still serializes extension-record writes per session; commit batching is a separate persistence concern tracked alongside #20843.
- **Adding a new configuration mode** (e.g., `sequential: "group"` vs `sequential: "event"`): avoid adding configuration knobs to keep legacy event-wide blast radius alive.
- **Modifying `/hooks` TUI display grouping** (`packages/cli/src/ui/components/hooks/matcherGrouping.ts`).
- **Exposing internal group IDs in the public REST API** (`PublicHookCatalog` in OpenAPI / `ManagedHookCatalogService.java`).
- **Changing `registerSkillHooks.ts`** to support `sequential` in skill frontmatter (skill registration currently does not forward `sequential`).
- **Modifying `packages/harness`** in the initial PRs (tracked as an optional follow-up if needed).

## Semantic contract and behavioral change

> [!IMPORTANT]
> Scoping `sequential: true` to its declaring group is **not** a pure refactor—it changes cross-group input-chaining semantics and must be approved by maintainers, documented in `docs/users/features/hooks.md`, and noted in the changelog.

### New execution contract

1. **Group boundary**: Every `HookDefinition` object with `sequential: true` defines one sequential group containing its declared `hooks` list in declaration order. Separate `HookDefinition` entries—even within the same extension or settings file and with the same `matcher`—are distinct groups.
2. **Within a `sequential: true` group**:
   - Hooks execute strictly one after another in declaration order.
   - Each hook receives the input modified by preceding successful hooks in the **same** group (`applyHookOutputToInput` locally; `sequentialInput` in Hosted mode).
   - On `PreToolUse`, `if` rules on hooks after the first hook in the group are evaluated just before each hook starts against that group's current chained input.
   - In Hosted mode, per-group input byte-limit checks (`exceedsHookInputBudget`) and malformed Shell input checks (`malformedShellInput`) stop the remaining hooks of that group without consuming their `onceKey`.
3. **Across groups and standalone hooks**:
   - Every `sequential: true` group, every `sequential: false`/omitted hook, and every unrelated `async: true` hook start concurrently against the event's original input.
   - Cross-group input chaining no longer occurs.
4. **Canonical aggregation order**:
   - Every hook retains its canonical index in `Project → User → System → Extensions → Session` order (preserving extension order, definition order, and hook order within each source).
   - Results are reassembled into canonical index order before calling `HookAggregator.aggregateResults()`. Last-wins fields (`updatedInput`, `updatedToolOutput`, `watchPaths`) and decision precedence remain completely deterministic.

### Intentional behavioral changes

Any existing setup that relied on `sequential: true` in one definition/extension to mutate input observed by hooks in a _different_ definition/extension or session hook will see changed behavior:

- **`PreToolUse` rewrite + guard across groups**: If Extension A (`sequential: true`) rewrites `tool_input` via `updatedInput` and Extension B (`sequential: false` or another `sequential: true` group) inspects `tool_input` or uses a PreToolUse `if` condition, Extension B now runs concurrently against the original `tool_input`, while the tool still executes with the aggregated `updatedInput` (and still passes normal permission checks and approval prompts on the replacement).
- **`PostToolUse` redact + audit across groups**: If Extension A (`sequential: true`) redacts `tool_response` via `updatedToolOutput` and Extension B logs `tool_response`, Extension B now receives the original unredacted `tool_response`.
- **`UserPromptSubmit` / `UserPromptExpansion` context chaining across groups**: `additionalContext` appended to `prompt` only flows within the same `sequential: true` group; `HookAggregator` still merges all groups' `additionalContext` in canonical order for the model.
- **Session hooks + registry hooks**: A non-sequential session hook no longer runs after or receives `updatedInput` from a sequential registry hook (`hookEventHandler.test.ts`'s `matches sequential registry and session hooks against their updated input` test must be updated to verify within-group chaining and cross-group isolation).

Authors who genuinely need hook B to see hook A's mutated input must place them in the same `sequential: true` `HookDefinition.hooks` array.

## Proposed design

### Execution model

Both local and Hosted paths share the same partitioning model over a canonically ordered hook list `items[0..N-1]`:

```mermaid
flowchart LR
  Input["Event Input (canonical items 0..N-1)"]
  Input --> GA["Sequential Group A (indices 0, 1)"]
  Input --> GB["Sequential Group B (indices 3, 4)"]
  Input --> P["Parallel Batch (indices 2, 5, including unrelated async hooks)"]
  GA -->|"chain input inside A"| Merge["Reassemble by canonical index 0..N-1"]
  GB -->|"chain input inside B"| Merge
  P -->|"original input"| Merge
  Merge --> Agg["HookAggregator.aggregateResults()"]
```

1. Assign each item an optional `groupKey: string | undefined` (non-undefined iff the item belongs to a `sequential: true` group).
2. Partition items while retaining each item's `canonicalIndex`:
   - `sequentialGroups`: an ordered `Map<string, Item[]>` keyed by `groupKey` (insertion order = canonical first-appearance order).
   - `parallelItems`: all items with `groupKey === undefined`.
3. Launch all sequential groups and the parallel batch concurrently (`Promise.all` locally; `Promise.allSettled` in Hosted mode to match existing error propagation).
4. Place each completed `HookExecutionResult` at `orderedSlots[canonicalIndex]`, then compact in index order `0..N-1` before passing to `HookAggregator`.

---

### Phase 1: Local execution path (`packages/core/src/hooks/`)

#### 1.1 `HookRegistry` (`hookRegistry.ts`)

- Add an optional `sequentialGroupId?: string` field to `HookRegistryEntry`.
- Maintain a monotonic counter `private nextSequentialGroupId = 0` on `HookRegistry`.
- In `processHookDefinition()`, compute once per definition:
  ```ts
  const sequentialGroupId =
    definition.sequential === true
      ? `seq-${++this.nextSequentialGroupId}`
      : undefined;
  ```
  Attach `...(sequentialGroupId !== undefined ? { sequentialGroupId } : {})` to every `HookRegistryEntry` pushed for that definition.
- Leave `getHookStateKey()` and `isDuplicate()` untouched so in-memory enable/disable persistence across `reload()` and same-source deduplication are unaffected. Because `getHooksForEvent()` sorts stably by `getSourcePriority()`, all hooks from one `HookDefinition` remain ordered as declared.

#### 1.2 `HookExecutionPlan` (`types.ts`) and `HookPlanner` (`hookPlanner.ts`)

- Extend `HookExecutionPlan` with an optional parallel array matching existing `hookSources?`:
  ```ts
  export interface HookExecutionPlan {
    eventName: HookEventName;
    hookConfigs: HookConfig[];
    hookSources?: HooksConfigSource[];
    sequential: boolean;
    sequentialGroupIds?: ReadonlyArray<string | undefined>;
  }
  ```
- In `HookPlanner.createExecutionPlan()`:
  - Keep `sequential = deduplicatedEntries.some((entry) => entry.sequential === true)` for compatibility with existing callers/tests.
  - Populate `sequentialGroupIds: deduplicatedEntries.map((entry) => entry.sequentialGroupId ?? (entry.sequential === true ? '__legacy__' : undefined))` so unit tests that construct a `sequential: true` `HookRegistryEntry` directly without `sequentialGroupId` still fall back safely.

#### 1.3 `HookEventHandler` (`hookEventHandler.ts`)

- **Candidate group assignment**: Build a `candidateGroupIds: Array<string | undefined>` aligned with `candidates = [...registryHookConfigs, ...sessionHookConfigs]`:
  - For registry index `i < registryHookConfigs.length`:
    - If `plan?.sequentialGroupIds !== undefined`: `plan.sequentialGroupIds[i]`.
    - Else if `plan?.sequential === true`: `'__plan__'` (legacy compatibility for callers/tests constructing `HookExecutionPlan` with `sequential: true` and no `sequentialGroupIds`).
    - Else: `undefined`.
  - For session index `j` (`candidateIndex = registryHookConfigs.length + j`):
    - If `sessionHookEntries[j].sequential === true`: `'__session__'` (isolates sequential session hooks from registry groups and from non-sequential session hooks without adding a dead `sequentialGroupId` option to `addSessionHook`).
    - Else: `undefined`.
- **Per-hook PreToolUse `if` deferral**:
  - Replace the event-wide `checkBeforeStart` boolean with per-candidate deferral: a candidate at `index` defers its `if` evaluation (`deferredIf[index] = true`) iff:
    1. `eventName === HookEventName.PreToolUse`,
    2. `'if' in config && Boolean(config.if)`,
    3. `candidateGroupIds[index] !== undefined`, and
    4. There is at least one earlier non-skipped, non-portable candidate sharing `candidateGroupIds[index]`.
  - Non-deferred candidates (all parallel hooks, all non-PreToolUse hooks, and the first hook of any sequential group) evaluate `runsForIf(config, input)` upfront and are excluded from `selected` when `false`.
  - Deferred blocking hooks still populate `initialMatches[index]` when `timeoutTracking && blocksOnFailure(config, eventName)` so external timeout fallback behaves identically to today.
  - Inside `executeHooksSequential`, pass a `shouldRun` wrapper backed by a `Set<HookConfig>` of that group's deferred-`if` configs only when the group contains at least one deferred-`if` hook (`deferredConfigs.has(config) ? runsForIf(config, currentInput) : true`). This avoids redundant re-evaluation of already-matched index 0 without changing `HookRunner.executeHooksSequential`'s signature.
- **Concurrent dispatch and index remapping**:
  - Partition `selected.slice(0, nativeCount)` into `sequentialGroups` (`Map<string, NativeItem[]>`) and `parallelItems` (`NativeItem[]`), each item carrying `{ config, nativeIndex, deferredIf }`.
  - Allocate `orderedSlots: HookExecutionResult[][] = Array.from({ length: nativeCount }, () => [])`.
  - Launch all units together in `Promise.all(...)`:
    - For `parallelItems` (when non-empty): call `this.hookRunner.executeHooksParallel(...)` with remapped callbacks `(config, localIndex) => onHookStart(config, parallelItems[localIndex].nativeIndex)` and `(config, result, localIndex) => onHookEnd(config, result, parallelItems[localIndex].nativeIndex)`. Place returned results into `orderedSlots` (preserving mock compatibility when `results.length !== parallelItems.length`).
    - For each sequential group `groupItems`: track `recorded = new Map<number, HookExecutionResult>()` inside the wrapped `onHookEnd` callback (keyed by `groupItems[localIndex].nativeIndex`), and call `this.hookRunner.executeHooksSequential(...)`.
      - If `recorded.size > 0` (real `HookRunner`), copy each `(nativeIndex, result)` into `orderedSlots[nativeIndex]` so hooks skipped by `shouldRun` or abort never misalign indices.
      - Else if `groupResults.length > 0` (unit-test mock that resolves directly without calling `onHookEnd`), assign `groupResults` into `groupItems`'s slots in order.
  - Reassemble `results = orderedSlots.flat()` in exact canonical order `0..nativeCount-1`.
  - Portable hooks (`selected.slice(nativeCount)`) remain unchanged: they run in parallel after all native hooks complete, seeing the aggregated native `updatedInput`.
- **Progress, lifecycle, `once`, and timeout tracking**:
  - Because `onHookStart` and `onHookEnd` receive `nativeIndex`, `invocationIds[nativeIndex]`, `lifecycles`, `timeoutTracking.started/completed`, `sessionEntry.once` removal, and `HOOK_PROGRESS` payloads remain exact. Within each sequential group, `start`/`end` events stay strictly ordered; across concurrent groups they interleave naturally and pair via `invocationId`.

---

### Phase 2: Hosted / Managed runtime path (`packages/core/src/managed-runtime/`, `packages/cli/src/serve/`)

#### 2.1 Group identity in manifest and catalog protocol

- **`ManagedHookDescriptor`** (`packages/core/src/managed-runtime/managed-hook-protocol.ts`):
  Add optional `readonly sequentialGroup?: string;`.
- **Extension manifests** (`packages/cli/src/serve/managed-extension-manifests.ts`):
  When `group['sequential'] === true`, emit:
  ```ts
  sequentialGroup: `${pkg.pin.extensionId}:${event}:${groupIndex}`,
  ```
  This is a strict prefix of `hookId` (`${pkg.pin.extensionId}:${event}:${groupIndex}:${index}`), so it is guaranteed to satisfy `ManagedHookRuntime`'s `identifier` regex (`/^[a-zA-Z0-9:_.-]{1,512}$/u`).
- **Bridged local user hooks** (`packages/cli/src/serve/managed-local-assets-discovery.ts`):
  When `sequential === true`, emit:
  ```ts
  sequentialGroup: `${eventName}:${groupIndex}`,
  ```
  Also a strict prefix of `hookId` (`${eventName}:${groupIndex}:${hookIndex}`), guaranteed to satisfy `identifier`. Existing bridged `sequential: true` hooks will detect a digest change and re-sync; `sequential: false` hooks are unaffected.
- **Manifest validation and catalog emission** (`packages/cli/src/serve/managed-hook-runtime.ts`):
  - Add `'sequentialGroup'` to the `closed(hook, [...])` allowlist in `parseManifest()`.
  - Validate that if `hook['sequentialGroup'] !== undefined`, `text(hook['sequentialGroup'])` is true and `hook['sequential'] === true` (otherwise throw `managed_hook_manifest_invalid`).
  - `descriptors()` already spreads `...descriptor` from `ManagedHookDefinition`, so `sequentialGroup` propagates automatically onto `ManagedHookDescriptor`.
- **Java server / OpenAPI** (`ManagedHookCatalogService.java`):
  No changes required; the service reads known fields explicitly and never rejects unknown fields on stored `managed-hook-catalog` resources.

#### 2.2 `HookPlan` versioning and group partitioning (`packages/cli/src/serve/hosted-hook-session.ts`)

- Extend `HookPlan`:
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
- Keep `sequential: hooks.some((hook) => hook.sequential)` for backwards compatibility with any reader checking the required boolean, and set `sequentialScope: 'group'` on all newly created plans.
- Define a shared helper `partitionHostedPlanHooks(hooks)` used by both `runPlanHooks` and `settleSavedMarker`:
  - Partition key for a hook:
    - If `!hook.sequential`: `undefined` (parallel).
    - Else if `hook.sequentialGroup !== undefined`: `group:${hook.source ?? ''}\0${hook.sequentialGroup}` (scoping by `source` guarantees user-bridged hooks and extension hooks can never collide).
    - Else (older Worker or test catalog omitting `sequentialGroup`): `'legacy'` (conservative fallback: serializes unlabeled `sequential: true` hooks with each other, while still letting all `sequential: false` and `async: true` hooks run concurrently).
  - Every item retains its original 0-based `index` in `plan.hooks` so its 1-based `ordinal = index + 1` and record ID `hook-${digest([occurrenceId, index + 1])}` never change.

#### 2.3 Live execution (`runPlanHooks`) and recovery replay (`settleSavedMarker`)

- **Legacy plans (`plan.sequentialScope !== 'group'`)**:
  Both `fireOccurrence` (resuming an existing marker) and `settleSavedMarker` execute the exact existing event-wide `plan.sequential` loop, guaranteeing 100% deterministic replay of pre-upgrade persisted plans.
- **Group-scoped plans (`plan.sequentialScope === 'group'`)**:
  - Compute `reservedBytes = groups.size > 0 ? await this.messagesByteLength(plan.messagesRef) : 0`.
  - Allocate `orderedResults: Array<HookExecutionResult | undefined> = new Array(plan.hooks.length)`.
  - Run all parallel hooks and all sequential groups concurrently via `Promise.allSettled`:
    - **Parallel hook `(index, hook)`**: executes with `planInput` and reuses `marker.inputRef` (no redundant input publish); stores result at `orderedResults[index]`.
    - **Sequential group `items`**: maintains group-local `effectiveInput = structuredClone(planInput)` and `inputModified = false`. Iterates `items` in declaration order:
      1. If `signal.aborted || this.cancelRequested(marker.hookExecutionId)`: break (later hooks in the group are not dispatched and do not consume `onceKey`).
      2. If `exceedsHookInputBudget(effectiveInput, reservedBytes)`: mark `groupInputLimitExceeded = true` and break.
      3. Execute hook with `effectiveInput` and `reusedInputRef = !inputModified ? marker.inputRef : undefined`; store result at `orderedResults[index]`.
      4. Compute `nextInput = sequentialInput(effectiveInput, result, event)`; update `inputModified` and `effectiveInput`.
      5. If `malformedShellInput(effectiveInput, event)`: record `groupMalformedInput = effectiveInput` and break.
  - After all concurrent units settle (rethrowing the first rejected promise, matching today):
    - `results = orderedResults.filter((r): r is HookExecutionResult => r !== undefined)` (exact canonical `plan.hooks` order).
    - `inputLimitExceeded = plan.refusedInputDigest !== undefined || groupOutcomes.some((o) => o.inputLimitExceeded)`.
    - For Shell validation, set `refusalInput` to the first malformed input in canonical group order so a concurrent repair cannot mask it. Otherwise use the first sequential group’s final input to preserve repairs, falling back to `planInput` when there are no sequential groups.
    - Return `cancelled ? cancelledResult().output : inputLimitExceeded ? byteLimitOutput(event) : shellRefusalOutput(this.aggregateOutput(results, event), refusalInput, event)`.
  - **`settleSavedMarker` for `plan.sequentialScope === 'group'`**:
    - Uses the exact same `partitionHostedPlanHooks(plan.hooks)` partition.
    - Scans all parallel hooks (returning `record` early if any child record is missing or unsettled).
    - Scans each sequential group in canonical order, replaying `exceedsHookInputBudget` and `malformedShellInput` identically so any hook skipped by a group's budget or malformed-Shell break does not block settlement. If any required child record in a group is missing or unsettled, returns `record` early.
    - Computes `results`, `inputLimitExceeded`, `refusalInput`, and final `output` using the exact same helper as `runPlanHooks`.

### Realistic performance impact analysis

It is important to state expected gains accurately, especially for Hosted / Managed mode:

- **What overlaps after this change**:
  - **Remote Worker executions (`broker.hookControl`)** across unrelated groups run concurrently instead of serially.
  - **Broker lifecycle checks (`authorizeLifecycle`)** and **durable result publishes (`publish('managed-hook-result')`)** overlap with other hooks' Worker execution.
  - **Unrelated `async: true` hooks** begin admission immediately in the first wave rather than waiting for earlier synchronous hooks to complete.
  - **Input resource reuse**: Unrelated parallel hooks reuse `marker.inputRef` instead of publishing fresh input blobs after a sequential group mutates input.
  - **Local CLI**: Independent shell/HTTP/prompt hooks run concurrently via `Promise.all`.
- **What remains serialized in Hosted mode**:
  - `HostedHookSession.commit()` serializes all `hook_execution` journal commits through a single per-session `this.writes` chain (up to 3 commits per hook: `intent`, `dispatch_started`, `settled`).
  - Therefore, when 4 hooks run concurrently, their Worker execution times overlap, but the ~12 journal commits still execute sequentially on `this.writes` (overlapping with remote execution where possible, rather than adding on top of every remote wait). This design will substantially reduce wall-clock latency when remote hook execution dominates, but will **not** eliminate per-hook journal commit overhead; commit reduction/batching belongs to #20843.

## Design decisions and alternatives

| Decision                  | Chosen option                                                                  | Alternative(s) considered                                             | Rationale                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Group granularity         | Declaring `HookDefinition` entry                                               | Extension / source granularity                                        | Matches `settingsSchema.ts` where `sequential` is a `HookDefinition` property; avoids serializing unrelated matcher entries inside one extension or inside `.qwen/settings.json`.                                                                                                               |
| Configuration surface     | Change `sequential: true` semantics directly                                   | Add `sequential: "group" \| "event"`                                  | Simplicity First; avoids preserving an accidental event-wide blast radius as a permanent config matrix.                                                                                                                                                                                         |
| Hosted group wire field   | Optional `sequentialGroup?: string` + conservative `'legacy'` fallback         | Parse group prefix from `hookId`; or treat missing field as singleton | `hookId` is an opaque identifier and parsing it is brittle. Singleton fallback would silently break old Workers' multi-hook sequential groups during rolling upgrades, whereas `'legacy'` keeps them serial while still immediately unblocking all `sequential: false` and `async: true` hooks. |
| Hosted plan replay safety | Add `sequentialScope?: 'group'` tag on `HookPlan` (keep `sequential: boolean`) | Infer mode from descriptors in `plan.hooks`                           | An old persisted plan with mixed `sequential: true` and `sequential: false` hooks actually ran serially; explicit plan tagging guarantees `settleSavedMarker` replays pre-upgrade plans under their exact original semantics.                                                                   |
| Session hooks grouping    | Implicit `'__session__'` group for `entry.sequential === true`                 | Add `sequentialGroupId?: string` option to `addSessionHook`           | No production caller currently sets `sequentialGroupId` on `addSessionHook`; adding an unread/unset option violates the dead-switch rule.                                                                                                                                                       |

## Compatibility, rollout, and risks

### Version-skew matrix (Hosted / Managed)

| Producer / Storage                                                                                                                     | Consumer                                                           | Behavior                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Old persisted `managed-hook-plan` (no `sequentialScope`)                                                                               | New Harness (`fireOccurrence` resume / `settleSavedMarker`)        | Safe: runs legacy event-wide sequential replay loop.                                                                                                                                                                                                                        |
| Old Worker catalog (no `sequentialGroup`)                                                                                              | New Harness                                                        | Safe: `sequential: false` and `async: true` hooks run in parallel; `sequential: true` hooks group into `'legacy'`.                                                                                                                                                          |
| New `managed-extension-manifests.ts` (emits `sequentialGroup`)                                                                         | Same Worker binary (`ManagedHookRuntime`)                          | Safe: compiled and deployed in the same `managed-context-worker` process.                                                                                                                                                                                                   |
| New `managed-local-assets-discovery.ts` / `managed-local-assets-bridge.ts` writing `managed-hook-manifest.json` with `sequentialGroup` | **Older** Worker running `parseManifest()` (`closed(hook, [...])`) | **Incompatible**: older Worker rejects unknown key `'sequentialGroup'` with `managed_hook_manifest_invalid`. Mitigation: ship Worker `parseManifest()` acceptance before (or in the same release with Worker upgraded before) local-assets-bridge writes `sequentialGroup`. |
| New persisted `managed-hook-plan` (`sequentialScope: 'group'`)                                                                         | **Older** Harness rollback mid-occurrence                          | Rollback caveat (same as `toolInputOrder: 'pre-permission/2'`): an older Harness ignores `sequentialScope` and replays under legacy semantics if failover occurs mid-occurrence.                                                                                            |

### Other risks

- **Worker concurrency quota**: Running multiple groups concurrently raises peak in-flight hook operations per Worker, bounded by `MANAGED_HOOK_MAX_RUNNING = 16` (`managed-hook-protocol.ts`). This matches the existing upper bound when all hooks on an event are parallel (`sequential: false`).
- **Cross-group dependency regressions**: Users or extensions implicitly relying on cross-extension input chaining (PreToolUse rewrite + guard, PostToolUse redact + log) will observe changed behavior. Mitigated by maintainer sign-off, explicit documentation updates in `docs/users/features/hooks.md`, and a changelog callout.

## Validation plan

### Delivery scope

Both Phase 1 (local core + `docs/users/features/hooks.md`) and Phase 2 (Hosted / Managed runtime: `managed-hook-protocol.ts`, `managed-hook-runtime.ts`, `managed-extension-manifests.ts`, `managed-local-assets-discovery.ts`, `hosted-hook-session.ts`) are delivered together in one PR. If Worker and `managed-local-assets-bridge` deploy independently, ensure Worker `parseManifest()` acceptance is rolled out before a newer local-assets bridge writes `sequentialGroup` to disk.

### Automated tests

1. **Local unit tests (`packages/core/src/hooks/`)**:
   - `hookRegistry.test.ts`: hooks in the same `sequential: true` `HookDefinition` share a `sequentialGroupId`; hooks in separate `HookDefinition`s (same extension, different extensions, different sources) get distinct IDs; `sequential: false`/omitted get `undefined`; `reload()` preserves disable toggles.
   - `hookPlanner.test.ts`: `createExecutionPlan()` populates `sequentialGroupIds` aligned 1:1 with `hookConfigs`, preserving deduplication semantics across sources.
   - `hookEventHandler.test.ts`:
     - Concurrency verification (barrier / deferred promises): two `sequential: true` groups and a parallel hook execute concurrently, while hooks within each `sequential: true` group run strictly in order.
     - Input isolation: `applyHookOutputToInput` chains within a group (`PreToolUse` `updatedInput`, `PostToolUse` `updatedToolOutput`, `UserPromptSubmit` `additionalContext`) and does **not** leak into concurrent groups or parallel hooks.
     - Unrelated `async: true` hook starts immediately without waiting for a slow `sequential: true` group.
     - Deterministic aggregation order: even when a later-priority group finishes before an earlier-priority group, `HookAggregator` receives results in canonical `Project → User → System → Extensions → Session` order (last-wins replacement follows configuration order, not completion order).
     - PreToolUse `if` conditions: deferred only for later hooks inside a `sequential: true` group; parallel hooks filter upfront; skipped hooks inside a sequential group do not misalign result slots or `HOOK_PROGRESS` indices.
     - Session hooks: `sequential: true` session hooks serialize with each other without serializing registry hooks; non-sequential session hooks run concurrently with sequential registry hooks (updating the existing `matches sequential registry and session hooks against their updated input` test).
     - Legacy fallback: a mock `HookExecutionPlan` with `sequential: true` and no `sequentialGroupIds` still executes its registry hooks sequentially.
2. **Hosted / Managed unit and recovery tests (`packages/cli/src/serve/`)**:
   - `managed-hook-runtime.test.ts`: `parseManifest()` accepts valid `sequentialGroup` when `sequential: true`, rejects `sequentialGroup` when `sequential: false`, rejects invalid identifier characters; `descriptors()` preserves `sequentialGroup`.
   - `managed-extension-manifests.test.ts` & `managed-local-assets-discovery.test.ts`: emit expected `sequentialGroup` only when `sequential === true`.
   - `hosted-hook-session.test.ts`:
     - Two `sequential: true` groups with distinct `sequentialGroup` values and a parallel/async hook dispatch concurrently (barrier test), while hooks inside each group chain `sequentialInput` serially.
     - Parallel hooks reuse `marker.inputRef` even after a concurrent sequential group mutates its input.
     - Aggregation order follows canonical `plan.hooks` order regardless of completion order.
     - Per-group `exceedsHookInputBudget` and `malformedShellInput` stop only the offending group (without consuming its remaining `onceKey`), still settle deterministically in both live execution and `settleSavedMarker` crash recovery (`loseMarker: true`), and never allow a concurrent group to mask a malformed Shell input.
     - Old Worker fallback (`sequential: true` without `sequentialGroup`) keeps unlabeled sequential hooks chained while running `sequential: false` and `async: true` hooks concurrently.
     - Legacy saved `HookPlan` replay (without `sequentialScope`) settles identically to pre-change behavior via `settleSavedMarker`.
     - Cancellation stops remaining hooks across all active sequential groups without dispatching them.
3. **E2E verification**:
   - Multi-extension `PostToolUse` configuration with one slow `sequential: true` group (2 hooks), one independent sync hook, and one `async: true` hook: verify wall-clock time reflects concurrency (max of group durations rather than sum) and output aggregation preserves source priority order.

## Acceptance criteria

- [x] A `sequential: true` `HookDefinition` serializes only hooks declared in its own `hooks` array; independent groups, extensions, and `async: true` hooks execute concurrently on both local and Hosted paths.
- [x] Input chaining (`applyHookOutputToInput` / `sequentialInput`) and PreToolUse deferred `if` evaluation stay strictly inside each `sequential: true` group.
- [x] `HookAggregator.aggregateResults()` always receives results in canonical `Project → User → System → Extensions → Session` order, independent of completion timing.
- [x] Persisted pre-change Hosted `managed-hook-plan` records replay identically via `settleSavedMarker`, and catalogs from older Workers without `sequentialGroup` continue to execute safely.
- [x] `docs/users/features/hooks.md` clearly documents group-scoped `sequential: true` semantics, cross-group isolation, and canonical aggregation order.
- [x] `npm run build && npm run typecheck`, `npm run lint`, and all targeted unit tests pass.

## Follow-up work

1. **Cross-group input-chaining release note**: Call out the cross-group / cross-extension input-chaining change in release notes so users migrating hooks that depend on another hook's `updatedInput` / `updatedToolOutput` / `additionalContext` know to place them in the same `sequential: true` `HookDefinition`.
2. **Hosted journal commit batching**: Reducing serialized per-hook journal commits in `HostedHookSession.commit()` (`this.writes`) remains tracked separately under #20843.
3. **`packages/harness` alignment**: Follow up on `packages/harness/core/src/hooks/hookPlanner.ts` separately if harness hook planning should adopt the same group-scoped semantics.
