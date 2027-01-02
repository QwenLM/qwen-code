# Hybrid Swarm Workflow Bridge (`packages/serve/src/swarm/` × `workflow-*`)

> Chinese version: [2026-12-31-hybrid-swarm-workflow-bridge.zh-CN.md](./2026-12-31-hybrid-swarm-workflow-bridge.zh-CN.md)

## 1. Background & Scope

Daemon-first Swarm orchestration (`packages/serve/src/swarm/`, landed in #22615) coordinates persistent peer sessions around a shared message board and plan. Persistent peers are well suited for exploratory, tightly coupled multi-file coding, but running enumerable N-item workloads (repo-wide file audits, batch test fixes, multi-artifact sweeps) through persistent peers inflates long-lived peer histories at `O(N * T^2)` token cost.

Meanwhile, `packages/core/src/agents/runtime/workflow-*` already ships Dynamic Workflows (`WorkflowOrchestrator`, `WorkflowSandbox`, `WorkflowBudgetImpl`, `WorkflowJournal`). This design covers **Wave 3 — PR 3a** of #23370: bridging the Swarm coordinator in `packages/serve` to Dynamic Workflows through a typed daemon-side adapter.

## 2. Architectural Constraints

1. **Zero changes to `packages/harness/`** — Harness internals and CLI benchmark baselines remain untouched.
2. **Zero Swarm state in `packages/core/src/agents/runtime/`** — Core workflow modules remain Swarm-agnostic; all Swarm manifest validation, budget ledger persistence, and cancellation wiring live in `packages/serve/src/swarm/swarm-workflow-bridge.ts` and `SwarmOrchestrator`.
3. **Coordinator-only exposure** — `swarm_workflow` is registered strictly on the Coordinator's first-party session-scoped MCP server (`SwarmMcpServer.listTools('coordinator')`). Workers do not see `swarm_workflow` and direct calls are rejected.
4. **Workspace isolation** — Default headless workflow execution loads workspace settings via `readSettingsSnapshot` inside `runWithWorkspaceRuntimeStorage` without mutating daemon `process.env`, and shuts down its temporary `Config` in `finally`.

## 3. Design

### 3.1 Coordinator MCP Tool (`swarm_workflow`)

`SwarmMcpServer` adds a sixth coordinator-only tool, `swarm_workflow`, accepting:

- `items`: non-empty enumerable manifest `Array<{ id: string; payload?: unknown }>` (1..1000 items, unique non-empty trimmed IDs, no control chars or prototype keys).
- `script`: JavaScript workflow script validated upfront by `workflowPreLaunchGate(script)` and executed inside `WorkflowOrchestrator` with `args = { swarmId, items, itemIds, extra? }`.
- `args` (optional): extra structured parameters exposed as `args.extra`.
- `max_tokens` (optional): per-run output token cap, further bounded by remaining Swarm team budget.
- `max_wall_clock_ms` (optional): bounded wall-clock timeout.
- `title` (optional): label recorded in the Swarm usage ledger.

### 3.2 Mandatory Two-Stage Input-ID Set-Equality Verification

Length checks alone allow an orchestration script to drop shard B while running shard A twice (or inventing shard Z) and still return `N` items. `swarm-workflow-bridge.ts` enforces set-equality via occurrence counts (`missingIds`, `duplicateIds`, `unexpectedIds`) at two mandatory boundaries:

1. **Pre-dispatch gate**: Every `agent(prompt, opts)` call inside the script must identify its target item via `opts.stepId` or `opts.label`. Before invoking the underlying subagent dispatch, the wrapper rejects missing, unknown, or already-dispatched IDs with a run-level `SwarmWorkflowVerificationError` (`__wfRunFailure: true`) so `parallel()` fails fast without burning LLM tokens on invalid shards. After the script finishes, `verifyInputIdSetEquality(expectedIds, dispatchedIds)` verifies no expected item was silently skipped (even if the script caught a dispatch error or fabricated results without dispatching).
2. **Post-collection gate**: Script results are parsed from `[{ id, result }]`, `{ results: ... }`, or an ID-keyed object, and checked with `verifyInputIdSetEquality(expectedIds, collectedIds)` before results are accepted. Any missing, duplicated, or unexpected ID fails deterministically.

### 3.3 Unified Team Budget & Lifecycle Accounting

- **Persistent ledger (`usage.json`)**: `SwarmStore` persists a `SwarmUsageLedger` (`budgetTokens`, `totalOutputTokens`, `workflowOutputTokens`, `memberOutputTokens`, `memberTokensByName`, `workflowRuns`, `updatedAt`) alongside `meta.json`, `roster.json`, `board.jsonl`, and `plan.json`. `SwarmLiveOrPersistedSnapshot` includes `usage` and incorporates `usage.updatedAt` in the ETag.
- **Activation budget**: `POST /session/:id/swarm/activate` accepts an optional `budgetTokens` (`null` or positive integer `<= HARD_MAX_TOKENS_CEILING`), returning `400 invalid_budget_tokens` on invalid input.
- **Unified accounting**: Persistent member output tokens are refreshed best-effort via `bridge.getSessionStatsStatus` on member turn completion and prior to workflow dispatch. Each workflow run creates a `WorkflowBudgetImpl` capped at `min(teamRemaining, maxTokens)` (or `resolveMaxTokensPerWorkflow()` when uncapped), streams live token deltas into the active Swarm's in-flight counter so concurrent runs respect the shared cap, persists its `WorkflowJournal` under `<swarmDir>/workflows/<runId>.jsonl`, and atomically commits its final spend and status (`completed`, `failed`, `cancelled`, `budget_exceeded`) into `usage.json` even when verification fails or the run is cancelled.
- **Cancellation propagation**: `ActiveSwarmSession` tracks active workflow `AbortController` handles in `workflowAborts`. Calling `stopSwarm()` immediately aborts every in-flight workflow run, propagating cancellation to running subagents and recording `cancelled` status with partial spend.

## 4. Acceptance Criteria

- A coordinator can dispatch an enumerable batch via `swarm_workflow` and receive verified per-item results ordered by the input manifest; workers are denied access.
- Dropping, duplicating, or fabricating an input ID during dispatch or result collection fails deterministically before results are accepted.
- Workflow token spend appears in Swarm team usage (`usage.json`, `SwarmSnapshotResponse`, and `swarm(action: "status")`), shares team budget caps with persistent peers, and terminates cleanly when `stopSwarm()` is invoked.

## 5. Follow-Up Work

- **PR 3b**: Warm context forking (`swarm(action: "add", fork)`), `fork_reset`, and gated coordinator KV-cache warming.
- **PR 3c**: Post-Swarm asynchronous Dream consolidation to Git team memory (`--ff-only` in an isolated worktree) and optional thin `packages/qwen` `AppPlugin`.
