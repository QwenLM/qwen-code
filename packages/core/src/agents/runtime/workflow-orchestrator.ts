/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_WORKFLOW_CALL_TRACES,
  readWorkflowStepId,
  type WorkflowCallTrace,
} from '../workflow-correlation.js';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'node:os';
import {
  createAgentRulesGetter,
  deriveConfig,
  deriveWorktreeConfig,
  installSessionWorkflowRevisionWriteThrough,
} from '../../config/config-derive.js';
import { deriveApprovalModeConfig } from '../../config/config-approval-mode.js';
import type { Config } from '../../config/config.js';
import {
  createWorkflowSandbox,
  debugLogger,
  describeOversizedBatch,
  WORKFLOW_BATCH_LIMIT,
  type WorkflowSandbox,
} from './workflow-sandbox.js';
import type {
  WorkflowAgentOpts,
  WorkflowAgentResult,
  WorkflowBudget,
  WorkflowMeta,
  WorkflowOrchestratorEmitter,
} from './workflow-sandbox.js';
import { WorkflowBudgetExceededError } from './workflow-budget.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '../../utils/worktree-root.js';
import {
  isWorkflowAgentFailedError,
  isWorkflowRunLevelError,
  WorkflowAgentCapExceededError,
  WorkflowAgentFailedError,
} from './workflow-agent-failure.js';
import { resolveStallMs, runStallResilient } from './workflow-stall.js';
import {
  prepareWorkflowSchema,
  validateStructuredResult,
  type WorkflowSchemaValidate,
} from './workflow-schema.js';
import {
  DISPATCH_AFFECTING_AGENT_OPTS,
  deriveAgentKey,
  deriveArgsSeed,
} from './workflow-journal.js';
import type { WorkflowJournal, JournalReplay } from './workflow-journal.js';
import {
  WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
  WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA,
} from './workflow-prompts.js';
import { AgentTerminateMode, type ToolConfig } from './agent-types.js';
import type { ContextState } from './agent-headless.js';
import type { SubagentExecutor } from './subagent-executor.js';
import {
  attachJsonlTranscriptWriter,
  buildAgentTranscriptAttach,
  getAgentMetaPath,
  readAgentMeta,
  writeAgentMeta,
  type AgentMeta,
} from '../agent-transcript.js';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import type {
  AgentToolCallEvent,
  AgentToolOutputUpdateEvent,
  AgentToolResultEvent,
} from './agent-events.js';
import { resolveBuiltinToolName, ToolNames } from '../../tools/tool-names.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../../core/reasoning-effort.js';
import { parsePositiveIntegerEnv } from '../../utils/env.js';
import {
  boundModelErrorText,
  collapseModelErrorText,
  stripAnsiAndControl,
} from '../../utils/textUtils.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { resolveAgentExecutionBackend } from '../../subagents/execution-backend.js';
import {
  GitWorktreeService,
  generateAgentWorktreeSlug,
  writeWorktreeSessionMarker,
} from '../../services/gitWorktreeService.js';
import { SyntheticOutputTool } from '../../tools/syntheticOutput.js';
import { rebuildToolRegistryOnOverride } from '../../tools/agent/agent.js';
import { resolveExternalWorktreeDir } from '../worktree-pin.js';
import { toModelVisibleSubagentResult } from '../subagent-result.js';
import { SUBAGENT_PLAN_LIFECYCLE_TOOLS } from './subagent-plan-tool-policy.js';
import {
  backgroundFixAt,
  backgroundFixHolding,
  settleBackgroundFix,
} from '../../tools/autofix-pr-grants.js';
import {
  getAgentLaunchPromptId,
  getCurrentAgentId,
  runWithAgentContext,
  runWithAgentLaunchPromptId,
} from './agent-context.js';
import { getToolApiOwnerPromptId } from '../../telemetry/tool-duration.js';
import { WorkflowDispatchScheduler } from './workflow-dispatch-scheduler.js';
import {
  canonicalAgentToolName,
  describeAgentToolAllowEntryProblem,
  listAgentToolNames,
  narrowAgentTools,
} from './workflow-agent-tools.js';

/**
 * Default ceiling on total `agent()` calls per workflow run (matches upstream
 * `hOK = 1000`). Counts EVERY dispatch — sequential, `parallel()`, and
 * `pipeline()` all funnel through the one wrapped dispatch — so a fan-out
 * cannot bypass it. The 1001st call throws. Override via env (see below).
 */
export const DEFAULT_MAX_AGENTS_PER_RUN = 1000;
export const MAX_WORKFLOW_AGENTS_ENV = 'QWEN_CODE_MAX_WORKFLOW_AGENTS';
/**
 * Absolute upper bound on the env-override agent cap. Even an operator who
 * sets `QWEN_CODE_MAX_WORKFLOW_AGENTS=999999999` cannot exceed this — the
 * intent is to catch fat-finger / misconfig that would silently uncap a
 * runaway workflow (1000-agent default × per-agent token cost). 10000 is
 * 10× the default, generous for legitimate large fan-outs.
 */
export const HARD_MAX_AGENTS_PER_RUN_CEILING = 10_000;

/**
 * Resolve the per-run agent cap, honoring `QWEN_CODE_MAX_WORKFLOW_AGENTS`.
 * Mirrors `resolveMaxConcurrentBackgroundAgents` (background-tasks.ts): a
 * non-integer / <1 override is rejected with a debug warning and the default
 * is used. An override above `HARD_MAX_AGENTS_PER_RUN_CEILING` is clamped
 * (with a debug warning) — the env knob is operator-facing, not security-
 * critical, but a misconfigured ceiling shouldn't silently uncap the run.
 */
export function resolveMaxAgentsPerRun(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[MAX_WORKFLOW_AGENTS_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_AGENTS_PER_RUN;
  }
  // Parse through the shared helper so only plain decimal integers are
  // accepted; Number() alone would let "0x10"/"1e3"/"1.0" slip through.
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${MAX_WORKFLOW_AGENTS_ENV}=${JSON.stringify(raw)}, ` +
        `using default (${DEFAULT_MAX_AGENTS_PER_RUN})`,
    );
    return DEFAULT_MAX_AGENTS_PER_RUN;
  }
  if (parsed > HARD_MAX_AGENTS_PER_RUN_CEILING) {
    debugLogger.warn(
      `${MAX_WORKFLOW_AGENTS_ENV}=${parsed} exceeds hard ceiling ` +
        `(${HARD_MAX_AGENTS_PER_RUN_CEILING}); clamping.`,
    );
    return HARD_MAX_AGENTS_PER_RUN_CEILING;
  }
  return parsed;
}

export const MAX_WORKFLOW_CONCURRENCY_ENV =
  'QWEN_CODE_MAX_WORKFLOW_CONCURRENCY';
/**
 * Absolute upper bound on the env-override concurrency window. Above this,
 * a single Node process running N concurrent LLM calls is past the point a
 * distributed worker is the better tool. 64 ≈ 4× the 16-default ceiling.
 */
export const HARD_MAX_CONCURRENCY_CEILING = 64;

/**
 * Maximum agents in flight at once within a single run, shared across all
 * `parallel()` / `pipeline()` calls. `min(16, availableParallelism()-2)`
 * mirrors upstream; `max(2, …)` floors small machines at 2 — a window of 1
 * would serialize every `parallel()` and silently defeat the point of a
 * fan-out. `QWEN_CODE_MAX_WORKFLOW_CONCURRENCY` overrides the computed value
 * with an explicit integer in `[1, HARD_MAX_CONCURRENCY_CEILING]`; an invalid
 * override falls back to the cpu-derived default with a debug warning, and an
 * over-ceiling override is clamped.
 */
export function resolveConcurrencyLimit(
  env: Record<string, string | undefined> = process.env,
  availableParallelism: () => number = os.availableParallelism,
): number {
  const raw = env[MAX_WORKFLOW_CONCURRENCY_ENV];
  if (raw !== undefined && raw.trim() !== '') {
    // Parse through the shared helper so only plain decimal integers are
    // accepted; Number() alone would let "0x10"/"1e2"/"1.0" slip through.
    const parsed = parsePositiveIntegerEnv(raw, 0);
    if (parsed >= 1) {
      if (parsed > HARD_MAX_CONCURRENCY_CEILING) {
        debugLogger.warn(
          `${MAX_WORKFLOW_CONCURRENCY_ENV}=${parsed} exceeds hard ceiling ` +
            `(${HARD_MAX_CONCURRENCY_CEILING}); clamping.`,
        );
        return HARD_MAX_CONCURRENCY_CEILING;
      }
      return parsed;
    }
    debugLogger.warn(
      `Invalid ${MAX_WORKFLOW_CONCURRENCY_ENV}=${JSON.stringify(raw)}, ` +
        `using cpu-derived default`,
    );
  }
  // `availableParallelism()` honours the process's CPU affinity mask and
  // container CPU limits; `os.cpus()` reports the host and can return an
  // empty array in some sandboxes, which used to make every run serial.
  // Floor of 2: a window of 1 turns `parallel()` into a sequence and
  // silently defeats the point of a fan-out on a small machine.
  return Math.max(2, Math.min(16, availableParallelism() - 2));
}

/**
 * Bound the resource ceiling for workflow subagents so a single `agent()`
 * call cannot loop the model indefinitely. Values mirror conservative
 * upstream defaults; P5 will refine via `budget` once it exists.
 *
 * These are floors on *safety*, not statements about how long real work
 * takes. A long-running agent — a build-and-test step, an analysis of a
 * 2 000-line file, anything that pages through large reads — exceeds 50
 * turns or 10 minutes routinely, and under the GOAL-terminal contract
 * hitting either shows up as a `null` element in `parallel()`: an agent that
 * silently went missing rather than one that visibly failed. So both are
 * operator-tunable via env, on the same env-override pattern as the other
 * workflow bounds; like `QWEN_CODE_MAX_WORKFLOW_AGENTS` (and unlike
 * `QWEN_CODE_WORKFLOW_STALL_SECONDS` / `QWEN_CODE_MAX_WORKFLOW_SECONDS`,
 * which apply valid overrides verbatim), clamped to a hard ceiling.
 *
 * Three time bounds act on a dispatch and they are NOT redundant:
 *  - `stallMs` (3 min default) — no *progress* for this long ⇒ abort + retry.
 *    Held while a tool is in flight, so a slow tool is not a stall.
 *  - `max_time_minutes` (this) — total wall time for ONE attempt, stalled or
 *    not. Bounds the case the watchdog cannot see (a model that keeps
 *    emitting progress forever).
 *  - `QWEN_CODE_MAX_WORKFLOW_SECONDS` (30min default) — the whole run,
 *    every dispatch together. Raising the per-agent bound without raising
 *    this one just moves which limit kills the run.
 */
export const DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS = 50;
export const DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES = 10;
export const WORKFLOW_SUBAGENT_MAX_TURNS_ENV =
  'QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS';
export const WORKFLOW_SUBAGENT_MAX_MINUTES_ENV =
  'QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES';
/** 10× the defaults — generous for a legitimate long agent, still bounded. */
export const HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING = 500;
export const HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING = 100;

/**
 * Resolve one env-tunable per-subagent bound. Same contract as
 * {@link resolveMaxAgentsPerRun}: a non-integer / <1 override is rejected
 * with a debug warning and the default is used; an override above the hard
 * ceiling is clamped.
 */
function resolveSubagentBound(
  envName: string,
  defaultValue: number,
  ceiling: number,
  env: Record<string, string | undefined>,
): number {
  const raw = env[envName];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${envName}=${JSON.stringify(raw)}, using default (${defaultValue})`,
    );
    return defaultValue;
  }
  if (parsed > ceiling) {
    debugLogger.warn(
      `${envName}=${parsed} exceeds hard ceiling (${ceiling}); clamping.`,
    );
    return ceiling;
  }
  return parsed;
}

/** Per-attempt turn ceiling for a workflow subagent. */
export function resolveSubagentMaxTurns(
  env: Record<string, string | undefined> = process.env,
  defaultValue = DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS,
): number {
  return resolveSubagentBound(
    WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
    defaultValue,
    HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING,
    env,
  );
}

/** Per-attempt wall-clock ceiling, in minutes, for a workflow subagent. */
export function resolveSubagentMaxTimeMinutes(
  env: Record<string, string | undefined> = process.env,
  defaultValue = DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES,
): number {
  return resolveSubagentBound(
    WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
    defaultValue,
    HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING,
    env,
  );
}

/**
 * disallowedTools mirror the upstream `Tg8` workflow-subagent config. These
 * tools would let a subagent break the "final text IS the return value"
 * contract: AskUserQuestion and SendMessage would interact outside the calling
 * script, plan lifecycle tools would interrupt the workflow's plan-mode intent,
 * and MonitorTool depends on AgentTool-owned notification callbacks that
 * workflow subagents do not register. Defense-in-depth alongside the workflow
 * system prompt's return-value contract.
 *
 * A per-call `agent({ disallowedTools })` is unioned on top of this floor and
 * can only narrow the set further; nothing a script passes removes an entry.
 */
export const WORKFLOW_SUBAGENT_DISALLOWED_TOOLS: string[] = [
  ToolNames.ASK_USER_QUESTION,
  ToolNames.SEND_MESSAGE,
  ToolNames.MONITOR,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // AgentTool: workflow subagents must not spawn sub-agents even where
  // maxSubagentDepth would permit nesting — a leaf-spawned agent would run
  // outside the orchestrator's concurrency cap, agent counter, and token
  // budget, and its result would bypass the script's return-value contract.
  // The WorkflowTool itself is already excluded from every subagent; this
  // closes the same loop for plain `agent` calls (review #6189).
  ToolNames.AGENT,
];

/**
 * `WorkflowExecutionError` preserves the phases and logs the script
 * accumulated before failing — without it, all diagnostic context is lost
 * when the orchestrator's catch block surfaces only `err.message`.
 *
 * `cause` carries the underlying error message but no host-realm Error
 * object: we only ever store strings to avoid re-introducing the T1
 * thrown-Error realm-escape vector.
 */
export class WorkflowExecutionError extends Error {
  override readonly name = 'WorkflowExecutionError';
  constructor(
    message: string,
    readonly phases: string[],
    readonly logs: string[],
    /**
     * The extracted meta if it was parsed before the script body threw —
     * null otherwise (no declaration in the source, or malformed meta
     * which itself was the failure). Surfaced so the tool's failure
     * display can still show the workflow's name / description / phases.
     */
    readonly meta: WorkflowMeta | null = null,
  ) {
    super(message);
  }
}

// FIX-E (Round 4 ARCH-I1): single source of truth for the dispatch return
// type is `workflow-sandbox.ts`. Re-exported here so external consumers
// (WorkflowTool) can import the alias from the orchestrator module.
export type { WorkflowAgentResult, WorkflowMeta, WorkflowOrchestratorEmitter };

export interface WorkflowRunRequest {
  maxAgents?: number;
  defaultModel?: string;
  script: string;
  args: unknown;
  maxWallClockMs?: number;
  // FIX-D (Round 3 ARCH-I1): `signal` was previously declared here but never
  // read by `run()` — cancellation flows through `createProductionDispatch`'s
  // closure-captured signal, not via per-run state. Removed to prevent
  // P2 authors from extending the wrong field.
  /**
   * T40 (PR #4732 R4): caller-owned AbortController linked to the wall-clock
   * timeout. When the sandbox times out, this controller is aborted BEFORE
   * the rejection propagates — letting in-flight subagent dispatches see
   * the cancellation and stop burning tokens. The caller (`WorkflowTool`)
   * also threads this same controller's signal into `createProductionDispatch`
   * and aborts it in its own `finally` block to clean up on normal completion.
   * If omitted, the wall-clock still rejects but in-flight subagents continue
   * until their internal `max_time_minutes` limit.
   */
  abortOnTimeout?: AbortController;
  /**
   * P4b: optional host-side event channel. When provided, the orchestrator
   * fires `agentDispatched` / `agentCompleted` inside `countedDispatch`
   * and the sandbox fires `phaseStarted` / `logAppended` from `safePhase`
   * / `safeLog`. Wired into `SandboxOptions.emitter` and used by
   * `WorkflowTool` to keep the `WorkflowRunRegistry` record in sync
   * with the run state for the pill + dialog + detail body.
   */
  emitter?: WorkflowOrchestratorEmitter;
  /**
   * P4b: pre-generated run identifier. Callers that need the id at
   * register-time (e.g. `WorkflowTool` registering the run with
   * `WorkflowRunRegistry` before `run()` resolves) must pre-generate
   * one and pass it here. The orchestrator does NOT validate the
   * shape — it trusts the caller (the production caller uses
   * `wf_<8hex>` to match `generateRunId()`). Omitted by tests and by
   * the historical contract; orchestrator falls back to its own
   * generator so existing call sites work unchanged.
   */
  runId?: string;
  /**
   * P5: optional token budget — the turn's `+500k` target or an operator's
   * per-run cap (see `workflow-budget.ts`). When provided, `countedDispatch`
   * checks `budget.remaining() > 0` BEFORE each `agent()` dispatch and
   * throws `WorkflowBudgetExceededError` if the cap is hit. Also
   * surfaced via `SandboxOptions.budget` so the script-side `budget`
   * global reads the live state (`budget.spent()` / `budget.remaining()`
   * for dynamic-loop patterns).
   *
   * Token recording happens inside the production dispatch
   * (`createProductionDispatch` reads `subagent.core.stats.getSummary
   * (...).outputTokens` after each successful execute and reports back
   * via the `onTokens` callback the WorkflowTool wires through). Test
   * dispatches that want to assert budget gating should call
   * `budget.recordSpent(N)` directly.
   */
  budget?: WorkflowBudget;
  /**
   * P-nested: resolver for the `workflow(nameOrRef, args)` global. When
   * provided, the top-level sandbox exposes `workflow`, which resolves a
   * saved workflow (by name from `.qwen/workflows/<name>.js`, or by
   * `{scriptPath}`) and runs it as a nested orchestration that shares THIS
   * run's agent-count cap, concurrency window, token budget, and emitter
   * (so nested phases/logs and token spend roll into the same registry
   * entry). Nesting is limited to a single level: the nested sandbox is
   * created without a `workflow` impl, so a second-level `workflow()` call
   * throws. When omitted, `workflow()` throws "unavailable". The production
   * caller (`WorkflowTool`) wires `resolveSavedWorkflowScript(ref, config)`;
   * tests inject a mock resolver.
   */
  resolveSavedWorkflow?: (
    nameOrRef: string | { scriptPath: string },
  ) => Promise<{ script: string; scriptPath?: string; name?: string }>;
  /**
   * P6: append-only resume journal for THIS run. When provided, every live
   * `agent()` dispatch appends a `started` then a `result` line keyed by the
   * rolling prefix-hash. Always set by the production caller (`WorkflowTool`)
   * so any run is resumable; omitted by tests that don't exercise resume.
   */
  journal?: WorkflowJournal;
  /**
   * P6: replay maps loaded from a prior run's journal. Present only when
   * resuming (`Workflow({resumeFromRunId})`). Cached results are served for
   * the longest unchanged prefix; the first cache miss flips the run to
   * live for the remainder ("first miss invalidates the suffix").
   */
  resumeReplay?: JournalReplay;
  /** Per-run scheduler shared with the registry-owned run handle. */
  scheduler?: WorkflowDispatchScheduler;
}

export interface WorkflowRunOutcome {
  runId: string;
  result: unknown;
  phases: string[];
  logs: string[];
  /**
   * The script's `export const meta = {...}` declaration (P4). `null` when
   * the script omits the declaration. Surfaced verbatim from the sandbox's
   * `getMeta()` so callers (`/workflows` listing, phase-tree UI) can read
   * the workflow's name / description / phases / whenToUse without
   * re-parsing the script source.
   */
  meta: WorkflowMeta | null;
}

export type WorkflowAgentDispatch = (
  prompt: string,
  opts: WorkflowAgentOpts,
  dispatchId?: string,
  reportPendingToolTimeout?: (line: string) => void,
) => Promise<WorkflowAgentResult>;

/**
 * The script-facing `agent()` — `countedDispatch`, the wrapper the sandbox
 * actually calls. Wider than the dispatch it wraps by exactly one value:
 * `null`, for an agent that failed on its own terms. The wrapped dispatch
 * only ever resolves with a result or throws; deciding that a given throw is
 * the agent's failure rather than the run's belongs to the wrapper.
 */
export type WorkflowCountedDispatch = (
  prompt: string,
  opts: WorkflowAgentOpts,
  workflowCallId?: string,
) => Promise<WorkflowAgentResult | null>;

/**
 * The per-run figures the registry mirrors: this run's own spend and the cap
 * on this run alone, which differ from `spent()` / `total` when the budget is
 * the whole turn's.
 */
function runBudgetFigures(
  budget: WorkflowBudget,
): [spent: number, total: number | null] {
  return [
    budget.runSpent ? budget.runSpent() : budget.spent(),
    budget.runCap ? budget.runCap() : budget.total,
  ];
}

function generateRunId(): string {
  return `wf_${randomBytes(8).toString('hex')}`;
}

/**
 * Sanitize a user-controlled string for safe interpolation into an error
 * message. Control characters (CR / LF / NUL / etc.) are replaced with a
 * single space so a model-authored agentType cannot fragment a single-line
 * error across log records / OTLP fields / display payloads. P3 R2
 * self-review surfaced this; the corresponding throw site is in
 * `runOverridePath` for `opts.agentType`.
 */
function sanitizeForErrorMessage(value: string): string {
  // Shared with the extension converters via stripAnsiAndControl: strips ANSI/VT
  // escape sequences and removes C0/C1 control chars (incl. the C1 range the old
  // local regex missed). Removing rather than spacing still keeps the error
  // single-line, which is the original intent here.
  return stripAnsiAndControl(value);
}

export interface WorkflowSubagentBounds {
  max_turns: number;
  max_time_minutes: number;
}

/**
 * Build the production agent-dispatch function.
 *
 * Wraps AgentHeadless.create + execute + getFinalText into the
 * `(prompt, opts) => Promise<string>` shape required by the sandbox.
 *
 * Dynamic import lets test mocks swap agent-headless without static-import
 * hoisting interference.
 *
 * FIX-6 (ARCH-C1): accepts an optional AbortSignal and threads it into
 * subagent.execute() so cancellation from the caller propagates correctly.
 * When signal is undefined, subagent.execute() runs without external abort.
 *
 * P3 dispatch routing — two paths:
 *
 *  - **Fast path** (no `agentType` and no `model`): direct
 *    `AgentHeadless.create` with the default workflow subagent prompt and
 *    the hardcoded resource bounds + disallowed-tool floor. P1/P2 behaviour
 *    unchanged — zero added overhead, no SubagentManager touch.
 *
 *  - **Override path** (`agentType` and/or `model` set): route through
 *    `SubagentManager.createAgentHeadless` so per-call model overrides go
 *    through `buildRuntimeContentGeneratorView` (provider routing) and
 *    per-agent MCP servers / hooks get their own ToolRegistry + lifecycle.
 *    `dispose()` runs in a `finally` block so the rebuilt registry never
 *    leaks past a dispatch — even on a thrown subagent.execute().
 */
export function createProductionDispatch(
  config: Config,
  signal?: AbortSignal,
  /**
   * P5: callback fired after each successful subagent.execute with the
   * agent's output token count (read from `core.stats.getSummary`).
   * `WorkflowTool` wires this to `budget.recordSpent` so the per-run
   * budget tracks every dispatch's cost. Optional — when omitted
   * (tests, legacy callers), the dispatch behaves exactly as before,
   * just without budget recording.
   */
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  bridgeApprovalEvents?: (
    emitter: AgentEventEmitter,
    dispatchId?: string,
  ) => () => void,
  subagentBounds?: WorkflowSubagentBounds,
  /**
   * When true, the run's `agent()` subagents carry no tools at all
   * (hosted harness's managed workflow child): a text-only `agent()` runs
   * against an empty declaration list, while a tool-bearing `agent()` is
   * refused by narrowing — never letting a tool dispatch reach the wrong
   * tree or host.
   */
  refuseSubagentTools?: boolean,
  /**
   * The Workflow tool call that started this run. Suffixed onto each
   * subagent id the way the Agent tool suffixes its own call id, so readers
   * that resolve a subagent's spawning call from its id (the trajectory)
   * can nest workflow agents under this call.
   */
  parentToolCallId?: string,
): WorkflowAgentDispatch {
  const launchSessionId = config.getSessionId?.();
  const rootPromptId = launchSessionId
    ? (getAgentLaunchPromptId(launchSessionId) ??
      (parentToolCallId ? getToolApiOwnerPromptId(launchSessionId) : undefined))
    : undefined;
  return async (prompt, opts, dispatchId, reportPendingToolTimeout) => {
    // An empty or non-string prompt seeds no `user` record, so the
    // transcript would carry no evidence of what the agent was asked —
    // and a stall retry on top would open the file with an orphaned
    // `agent_retry` marker. Reject at the boundary instead.
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw new Error('agent() requires a non-empty string prompt.');
    }
    // A host refusing this run's tools (the managed workflow child) also
    // refuses every option that reaches its own filesystem or processes:
    // an agentType resolves (and may start the MCP servers of) a definition
    // on this host, and isolation / workingDir provision or bind a worktree
    // here. They are refused before any of that resolves.
    if (refuseSubagentTools === true) {
      const hostBound = HOST_BOUND_AGENT_OPTS.filter(
        (key) => opts[key] !== undefined,
      );
      if (hostBound.length > 0) {
        throw new Error(
          `agent({${hostBound.join(', ')}}): unavailable in this workflow — its agents carry no tools and use nothing on this host, so only text-only agent() calls (optionally with model, effort or schema) can run.`,
        );
      }
    }
    // P-stall: wrap the single-attempt dispatch in the stall watchdog +
    // retry loop. The wrapper owns the per-attempt AbortController +
    // AgentEventEmitter; it chains the caller's `signal` into the
    // per-attempt controller and hands both into `runSingleDispatch`. A
    // stall fires `controller.abort('stalled')`, the attempt returns
    // CANCELLED, runSingleDispatch throws its "did not complete" terminal,
    // and the wrapper retries (up to 3) when `watchdog.stalled()` is set
    // and the parent signal is NOT aborted.
    const stallMs = resolveStallMs(
      typeof opts.stallMs === 'number' ? opts.stallMs : undefined,
    );
    // Minted per `agent()` call rather than per attempt, so a stall-retried
    // dispatch appends to ONE transcript instead of presenting as two agents
    // to every reader of the subagent transcript dir.
    const workflowAgentId =
      `workflow-agent-${randomBytes(8).toString('hex')}` +
      (parentToolCallId ? `-${parentToolCallId}` : '');
    // Resolved once and handed to both the runtime and the transcript so
    // the on-disk records name the same agent that ran. The resolved
    // agentType definition rides along so the override path reuses it
    // instead of re-scanning subagent files per attempt.
    const agentIdentity = await resolveWorkflowAgentIdentity(config, opts);
    if (
      resolveAgentExecutionBackend(config, agentIdentity.resolvedAgentType) ===
      'container'
    ) {
      throw Object.assign(
        new Error(
          'Container execution is required; workflow agents are unsupported. Start a regular subagent instead.',
        ),
        { __wfRunFailure: true },
      );
    }
    if (agentIdentity.resolvedAgentType?.executor !== undefined) {
      throw new Error(
        'Workflow agent() does not support external-executor agents: ' +
          'token budgets, schema output, and workflow tool restrictions ' +
          'cannot be enforced. Use an in-process agent definition instead.',
      );
    }
    let attempt = 0;
    let finishTranscript: (status: AgentMeta['status']) => void = () => {};
    let status: AgentMeta['status'] = 'failed';
    try {
      const result = await runStallResilient(
        async (attemptSignal, emitter) => {
          attempt += 1;
          const cleanupApprovalBridge = bridgeApprovalEvents?.(
            emitter,
            dispatchId,
          );
          const cleanupTranscript = attachDispatchTranscript(
            config,
            workflowAgentId,
            prompt,
            agentIdentity.name,
            emitter,
            attempt,
            parentToolCallId,
            rootPromptId,
          );
          finishTranscript = cleanupTranscript;
          const onToolOutput = (event: AgentToolOutputUpdateEvent) => {
            if (!event.pendingTimeout || attemptSignal.aborted) return;
            const label = sanitizeForErrorMessage(agentIdentity.name);
            reportPendingToolTimeout?.(
              `[${label}] ${event.pendingTimeout.message}`,
            );
          };
          try {
            if (reportPendingToolTimeout) {
              emitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutput);
            }
            const run = () =>
              runSingleDispatch(
                config,
                prompt,
                opts,
                attemptSignal,
                emitter,
                workflowAgentId,
                agentIdentity,
                onTokens,
                subagentBounds,
                refuseSubagentTools,
              );
            return await (launchSessionId && rootPromptId
              ? runWithAgentLaunchPromptId(launchSessionId, rootPromptId, run)
              : run());
          } finally {
            emitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutput);
            cleanupTranscript('running');
            cleanupApprovalBridge?.();
          }
        },
        {
          stallMs,
          signal,
          // The name can carry a model-authored agentType spelling — keep
          // the stall log / abandoned error single-line the same way the
          // "not found" throw site sanitizes it.
          label: sanitizeForErrorMessage(agentIdentity.name),
        },
      );
      status = 'completed';
      return result;
    } finally {
      finishTranscript(
        status === 'failed' && signal?.aborted ? 'cancelled' : status,
      );
    }
  };
}

/**
 * agent() options that reach the dispatching host's own filesystem or
 * processes; a host refusing its subagents' tools refuses these too.
 */
const HOST_BOUND_AGENT_OPTS = ['agentType', 'isolation', 'workingDir'] as const;

/** Identity resolved once per dispatch — see resolveWorkflowAgentIdentity. */
interface WorkflowAgentIdentity {
  /** The name the runtime agent runs under and the transcript records. */
  name: string;
  /** The resolved agentType definition, when `opts.agentType` matched one. */
  resolvedAgentType?: SubagentConfig;
}

/**
 * Single derivation of a dispatch's identity: the fast path and the
 * ephemeral override default run the runtime agent under it, and the
 * transcript records it, so the on-disk identity always matches the agent
 * that ran. A resolvable agentType wins — the override path runs the agent
 * under the resolved definition's canonical name (the SubagentManager
 * lookup is case-insensitive, so the spelling the script passed may differ
 * from the agent that actually runs), and a label cannot rename a resolved
 * agentType; the label only names dispatches that run without one.
 * Otherwise the shared default. The truthy checks keep `label: ''` and
 * `agentType: ''` from naming the agent ''.
 *
 * Also hands back the resolved definition so `runOverridePath` reuses it
 * instead of calling `findSubagentByName` a second time — that lookup is
 * uncached disk I/O at every non-session level.
 */
async function resolveWorkflowAgentIdentity(
  config: Config,
  opts: WorkflowAgentOpts,
): Promise<WorkflowAgentIdentity> {
  if (opts.agentType) {
    const resolved = await config
      .getSubagentManager()
      .findSubagentByName(opts.agentType);
    if (resolved) {
      return { name: resolved.name, resolvedAgentType: resolved };
    }
  }
  if (typeof opts.label === 'string' && opts.label) {
    return { name: opts.label };
  }
  return { name: opts.agentType || 'workflow-agent' };
}

/**
 * Attach the harness's per-agent JSONL transcript writer to one dispatch
 * attempt, so a workflow subagent leaves the same on-disk record as one
 * launched through `AgentTool`.
 *
 * Workflow dispatch used to leave none. `AgentTool` attaches this writer on
 * both its foreground and background paths, but a workflow `agent()` call
 * goes straight to `AgentHeadless` — so a finished run left only the journal,
 * which stores a hash of the prompt and the returned value and nothing about
 * what any agent actually did (and no `result` line at all for a dispatch
 * that threw). Attaching here, in the stall wrapper's attempt closure rather
 * than inside either dispatch path, covers the fast path and the override
 * path alike: both already receive this same per-attempt emitter.
 *
 * Best-effort by construction. The writer swallows its own IO errors, and a
 * throw from the attach itself must not take down a dispatch that would
 * otherwise succeed — an unobservable agent is strictly better than a failed
 * one.
 */
function attachDispatchTranscript(
  config: Config,
  agentId: string,
  prompt: string,
  /** The name the runtime agent runs under — see resolveWorkflowAgentIdentity. */
  agentName: string,
  emitter: AgentEventEmitter,
  /** 1-based attempt; retries append to the transcript attempt 1 opened. */
  attempt: number,
  toolUseId: string | undefined,
  rootPromptId: string | undefined,
): (status: AgentMeta['status']) => void {
  const append = attempt > 1;
  try {
    const { jsonlPath, options } = buildAgentTranscriptAttach(config, agentId, {
      agentName,
      // The prompt the SCRIPT dispatched, seeded as the transcript's first
      // user record — the same shape AgentTool writes, so a reader that
      // recovers a launch prompt from a transcript needs no workflow-
      // specific branch. A retry re-uses the first attempt's record rather
      // than seeding a second one.
      initialUserPrompt: append ? undefined : prompt,
      appendToExisting: append,
      retryAttempt: append ? attempt : undefined,
    });
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    const metaPath = getAgentMetaPath(
      config.storage.getProjectDir(),
      options.sessionId,
      agentId,
    );
    const now = new Date().toISOString();
    const meta: AgentMeta = {
      agentId,
      agentType:
        stripAnsiAndControl(agentName).slice(0, 200) || 'workflow-agent',
      description: stripAnsiAndControl(prompt).slice(0, 4_096),
      parentSessionId: options.sessionId,
      parentAgentId: getCurrentAgentId() ?? null,
      toolUseId,
      rootPromptId,
      createdAt:
        (append ? readAgentMeta(metaPath)?.createdAt : undefined) ?? now,
      lastUpdatedAt: now,
      status: 'running',
      isBackgrounded: false,
      workflowOwner: { pid: process.pid, hostname: os.hostname() },
    };
    writeAgentMeta(metaPath, meta);
    return (status) => {
      writer.cleanup();
      writeAgentMeta(metaPath, {
        ...meta,
        status,
        lastUpdatedAt: new Date().toISOString(),
      });
    };
  } catch (error) {
    debugLogger.warn(
      `[Workflow] failed to attach transcript for ${agentId}: ${error}`,
    );
    return () => {};
  }
}

/**
 * The error for a subagent that ended on anything but GOAL.
 *
 * The message is what the operator reads and what the failures list shows.
 * MAX_TURNS, TIMEOUT and ERROR are the agent's own failure, so they carry
 * `WorkflowAgentFailedError` and the dispatch layer settles the call to
 * `null`. CANCELLED stays a plain `Error`, because at this depth it is
 * ambiguous whether the stall watchdog or the run-wide signal aborted the
 * attempt; the stall wrapper owns the information needed to tell them apart.
 */
function terminalDispatchError(
  workflowAgentId: string,
  mode: AgentTerminateMode,
  subagent: SubagentExecutor,
): Error {
  const message = `Workflow subagent ${workflowAgentId} did not complete (terminate mode: ${mode}).`;
  switch (mode) {
    case AgentTerminateMode.MAX_TURNS:
      return new WorkflowAgentFailedError(message, 'max_turns', mode);
    case AgentTerminateMode.TIMEOUT: {
      // The run keeps the answer of a round that landed past the limit, and
      // the message reports it beside the mode, as it reports a hook's stop
      // reason; the script still gets null. The answer gets the cleaning a
      // model error gets — line breaks collapsed before the strip, format
      // characters dropped — and is bounded to the room the run registry
      // leaves a dispatch error once the message and the joining space are
      // in it, so its ellipsis survives the registry's own cut.
      const answerRoom = 4_096 - message.length - 2;
      const answer = boundModelErrorText(
        collapseModelErrorText(subagent.getFinalText()),
        answerRoom,
      );
      return new WorkflowAgentFailedError(
        answer ? `${message} ${answer}` : message,
        'timeout',
        mode,
      );
    }
    case AgentTerminateMode.ERROR:
      return new WorkflowAgentFailedError(message, 'error', mode);
    case AgentTerminateMode.HOOK_STOPPED:
      return new Error(
        `${message} ${sanitizeForErrorMessage(subagent.getFinalText())}`,
      );
    default:
      return new Error(message);
  }
}

/**
 * One single-attempt production dispatch. Receives the per-attempt abort
 * signal (the stall wrapper chains the parent signal into it + the watchdog
 * aborts it on stall) and the per-attempt event emitter (the stall watchdog
 * and the transcript writer are already attached; the override/schema path
 * additionally attaches its `structured_output` capture listeners to the same
 * emitter). Returns the agent result on success; throws on any non-success
 * terminal.
 */
async function runSingleDispatch(
  config: Config,
  prompt: string,
  opts: WorkflowAgentOpts,
  attemptSignal: AbortSignal,
  emitter: AgentEventEmitter,
  /**
   * Owned by the caller so every attempt of one `agent()` call shares an
   * identity — it keys the transcript file and the ALS agent-context frame.
   */
  workflowAgentId: string,
  /** The identity the runtime agent runs under — see resolveWorkflowAgentIdentity. */
  agentIdentity: WorkflowAgentIdentity,
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  subagentBounds?: WorkflowSubagentBounds,
  refuseSubagentTools?: boolean,
): Promise<WorkflowAgentResult> {
  const { AgentHeadless, ContextState } = await import('./agent-headless.js');
  const ctx = new ContextState();
  ctx.set('task_prompt', prompt);
  debugLogger.debug(`[workflow] Dispatch ${workflowAgentId}`);

  // In the session's own directory, after a `/cd` into the worktree of a
  // background fix of /autofix-pr: beside it, on either path below.
  const ownDir = config.getTargetDir?.();
  if (opts.workingDir === undefined && ownDir) {
    await settleBackgroundFix({ within: ownDir });
  }
  if (
    opts.workingDir === undefined &&
    ownDir &&
    backgroundFixHolding(ownDir, getCurrentAgentId())
  ) {
    throw new Error(
      `agent(): a background fix agent of /autofix-pr is working in ${ownDir}; its round goes on when it ends.`,
    );
  }

  // The fast path hands `config` to AgentHeadless untouched, so it has no
  // way to honour a directory rebind — `workingDir` MUST route through the
  // override path or it would be silently dropped and the agent would run in
  // the parent working tree. The same holds for every option that changes
  // what a dispatch does (`effort` needs the agent's own content-generator
  // config, `disallowedTools` the override path's deny union), so the guard is
  // driven by the one list the resume key also projects: an option added there
  // cannot silently take this path.
  if (DISPATCH_AFFECTING_AGENT_OPTS.every((key) => opts[key] === undefined)) {
    const subagent = await AgentHeadless.create(
      agentIdentity.name,
      config,
      {
        systemPrompt: WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
      },
      {},
      // T11 (PR #4732 R1): bound resource ceiling so a single agent() call
      // cannot loop the model indefinitely. Without this, runConfig was {}
      // and the loop guards never tripped — combined with the cancellation
      // bug below, workflows were effectively unkillable.
      subagentBounds ?? {
        max_turns: resolveSubagentMaxTurns(),
        max_time_minutes: resolveSubagentMaxTimeMinutes(),
      },
      // T11 (PR #4732 R1): disallow SendMessage / ExitPlanMode to align with
      // upstream Tg8 — closes the back-channel that would let a subagent
      // deliver its answer via user message instead of the script's read.
      refuseSubagentTools === true
        ? { tools: [], disallowedTools: [] }
        : {
            tools: ['*'],
            disallowedTools: WORKFLOW_SUBAGENT_DISALLOWED_TOOLS,
            getConditionalRulesRegistry: createAgentRulesGetter(config),
          },
      // P-stall: the stall-watchdog emitter observes reasoning-loop events
      // (round/tool/usage) to detect a hang and abort `attemptSignal`.
      emitter,
      undefined,
      undefined,
      prompt,
      workflowAgentId,
    );
    // P5 R3 (wenshao #6): wrap `execute()` in try/finally so tokens
    // are reported even when `subagent.execute()` THROWS. R1 #3 moved
    // `reportTokens` before the terminate-mode check but kept it on
    // the line AFTER `await subagent.execute(...)` — so the production
    // ERROR path (AgentHeadless's catch arm re-throws after setting
    // terminateMode=ERROR, see agent-headless.ts:287-294) skipped
    // recording, leaking the dispatch's tokens. `getExecutionSummary()`
    // is valid inside the throw path because AgentHeadless's own
    // outer `finally` finalizes stats before propagating the error.
    try {
      // runWithAgentContext is load-bearing for workflow subagents: it
      // establishes the ALS frame that isSubagentLikeExecutionContext() reads,
      // so plan lifecycle tools remain blocked if tool filtering changes.
      await runWithAgentContext(workflowAgentId, () =>
        subagent.execute(ctx, attemptSignal, {
          enforceTimeLimitDuringRetryWait: true,
        }),
      );
    } finally {
      reportTokens(subagent, opts, onTokens);
    }
    // T10 (PR #4732 R1): runReasoningLoop does NOT throw on abort / turn /
    // time limit — it returns with terminateMode = CANCELLED|MAX_TURNS|
    // TIMEOUT|ERROR and getFinalText() = '' or partial. Without this check,
    // `await agent(...)` would resolve to '' on user cancel and the script
    // would happily loop on empty results.
    const mode = subagent.getTerminateMode();
    if (mode !== AgentTerminateMode.GOAL) {
      throw terminalDispatchError(workflowAgentId, mode, subagent);
    }
    return toModelVisibleSubagentResult(subagent.getFinalText(), mode);
  }

  return runOverridePath(
    config,
    ctx,
    opts,
    attemptSignal,
    workflowAgentId,
    agentIdentity,
    onTokens,
    emitter,
    subagentBounds,
    refuseSubagentTools,
  );
}

/**
 * P5 R1 (Critical #1 + #3): single token-reporting site used by both the
 * fast-path and override-path dispatch branches. Reads
 * `subagent.getExecutionSummary().outputTokens` and forwards to the
 * caller-supplied `onTokens` callback (no-op when `onTokens` is undefined).
 * Defensive try/catch — a stats-read failure must NOT poison the dispatch
 * result, only skip the budget update.
 *
 * Idempotency: callers must invoke this exactly once per `subagent.execute`
 * call regardless of terminate mode. The same stats are valid for GOAL /
 * CANCELLED / TIMEOUT / MAX_TURNS / ERROR — the field reflects whatever
 * tokens the model actually emitted before the loop terminated.
 */
function reportTokens(
  subagent: { getExecutionSummary(): { outputTokens: number } },
  opts: WorkflowAgentOpts,
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
): void {
  if (!onTokens) return;
  try {
    const summary = subagent.getExecutionSummary();
    onTokens(summary.outputTokens, opts);
  } catch (e) {
    debugLogger.warn('onTokens callback threw:', e);
  }
}

/**
 * `opts.effort` as its canonical tier, or `undefined` when omitted. The sandbox
 * already normalizes it; this re-check covers a host caller that dispatches
 * without going through the sandbox.
 */
function resolveDispatchEffort(raw: unknown): ReasoningEffort | undefined {
  if (raw === undefined) return undefined;
  const tier =
    typeof raw === 'string' ? normalizeReasoningEffort(raw) : undefined;
  if (tier === undefined) {
    throw new Error(
      `agent({effort}): unknown effort tier ${sanitizeForErrorMessage(
        JSON.stringify(raw) ?? String(raw),
      )}. Known tiers are: ${REASONING_EFFORT_TIERS.join(', ')}.`,
    );
  }
  return tier;
}

/**
 * `opts.disallowedTools` as a list (`[]` when omitted), with built-in display
 * names mapped to tool names as the sandbox maps them. Same host-side re-check
 * as {@link resolveDispatchEffort}.
 */
function resolveDispatchDenies(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (
    !Array.isArray(raw) ||
    raw.some(
      (name) =>
        typeof name !== 'string' || name.length === 0 || name !== name.trim(),
    )
  ) {
    throw new Error(
      "agent({disallowedTools}): must be an array of non-empty tool-name strings without surrounding whitespace, e.g. ['run_shell_command', 'write_file'].",
    );
  }
  return (raw as string[]).map((name) => resolveBuiltinToolName(name) ?? name);
}

/**
 * `opts.tools` as a de-duplicated list of names, or `undefined` when omitted,
 * with built-in display names mapped to tool names as the sandbox maps them.
 * Same host-side re-check as {@link resolveDispatchDenies}, for a caller that
 * reaches the dispatch without the sandbox.
 */
function resolveDispatchAllows(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some(
      (name) =>
        typeof name !== 'string' || name.length === 0 || name !== name.trim(),
    )
  ) {
    throw new Error(
      "agent({tools}): must be a non-empty array of tool-name strings without surrounding whitespace, e.g. ['run_shell_command', 'read_file']. Omit tools to keep every tool.",
    );
  }
  for (const name of raw as string[]) {
    const problem = describeAgentToolAllowEntryProblem(name);
    if (problem !== null) {
      throw new Error(`agent({tools}): ${sanitizeForErrorMessage(problem)}`);
    }
  }
  return [...new Set((raw as string[]).map(canonicalAgentToolName))];
}

/**
 * Override path for `agent({ agentType, model, effort, isolation,
 * disallowedTools })`. Resolves the
 * requested agentType against `SubagentManager`, applies the workflow
 * disallowed-tool floor, threads `opts.model` into `SubagentConfig.model`
 * so provider routing in `buildRuntimeContentGeneratorView` sees the
 * override, optionally provisions a fresh git worktree for
 * `isolation: 'worktree'` (refused for `'remote'` to match upstream's
 * "not available in this build" signal), and always disposes the
 * per-agent registry/hooks in `finally`.
 *
 * Why opts.model goes into `SubagentConfig.model` (not
 * `modelConfigOverrides`): `SubagentManager.buildRuntimeContentGeneratorView`
 * (subagent-manager.ts:945) consults `SubagentConfig.model` to decide
 * whether to build a dedicated ContentGenerator for a different provider
 * — `modelConfigOverrides` would only swap the model name within the
 * existing provider's runtime view.
 *
 * Why disallowed-floor is augmented on `SubagentConfig.disallowedTools`
 * (not via `toolConfigOverride`): augmenting before `convertToRuntimeConfig`
 * lets the manager's `resolveToolNames` normalize all entries together
 * (display name → tool name + MCP pattern preservation). A toolConfigOverride
 * would bypass that normalization and require us to duplicate it here. A
 * per-call `disallowedTools` joins the same union for the same reason.
 *
 * Why `effort` goes into `modelConfigOverrides.reasoningEffort`: the manager
 * builds this agent its own content generator from a copy of the session
 * config and writes the tier onto that copy, limited to the tiers `/effort`
 * offers for the agent's model, so the session's own tier is never touched.
 *
 * Why the worktree-rebound Config is passed as `runtimeContext` (not
 * `toolConfigOverride`): `SubagentManager` derives its subagent context from
 * this worktree profile.
 * The worktree profile's own getter and field rebinds propagate through that
 * derivation, so workspace-bound call sites keep the selected path.
 * `rebuildToolRegistryOnOverride` re-resolves `this.config` through the
 * chain and anchors EditTool / WriteFileTool / ReadFileTool to the
 * worktree's FileReadCache, so the subagent cannot leak writes back into
 * the parent project tree.
 */
async function runOverridePath(
  config: Config,
  ctx: ContextState,
  opts: WorkflowAgentOpts,
  signal: AbortSignal | undefined,
  workflowAgentId: string,
  /** The identity the runtime agent runs under — see resolveWorkflowAgentIdentity. */
  agentIdentity: WorkflowAgentIdentity,
  /**
   * P5: forwarded from createProductionDispatch. The override path
   * builds its own AgentHeadless and runs subagent.execute(); the
   * stats are on the same `core.stats` accessor as the fast path,
   * so the token report site is identical.
   */
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  /**
   * P-stall: the per-attempt event emitter with the stall watchdog already
   * attached. The schema path additionally attaches its `structured_output`
   * capture listeners to this SAME emitter (rather than creating its own),
   * so the watchdog and schema capture observe the one subagent's events.
   */
  emitter?: AgentEventEmitter,
  subagentBounds?: WorkflowSubagentBounds,
  refuseSubagentTools?: boolean,
): Promise<WorkflowAgentResult> {
  if (opts.isolation === 'remote') {
    // Error message verbatim from upstream Claude Code 2.1.168 strings.
    // Match for parity so scripts written against either runtime see the
    // same text and can branch on it.
    throw new Error(
      "agent({isolation:'remote'}) is not available in this build.",
    );
  }

  // The dispatch layer already refused a schema that cannot be prepared, but
  // this path is also reached directly. Prepare it again before anything is
  // provisioned, and keep the validator: the structured_output tool below
  // must use it rather than the shared validator, which skips schemas it
  // cannot compile.
  let schemaValidate: WorkflowSchemaValidate | undefined;
  if (opts.schema !== undefined) {
    const prepared = prepareWorkflowSchema(opts.schema);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    schemaValidate = prepared.validate;
  }

  const effort = resolveDispatchEffort(opts.effort);
  const requestedDenies = resolveDispatchDenies(opts.disallowedTools);
  const requestedAllows = resolveDispatchAllows(opts.tools);

  const subagentMgr = config.getSubagentManager();
  let baseConfig: SubagentConfig;

  if (opts.agentType !== undefined) {
    // Resolved once per dispatch by resolveWorkflowAgentIdentity — the
    // transcript identity and the runtime config must derive from the same
    // definition, and re-scanning here would be a second uncached disk read.
    const resolved = agentIdentity.resolvedAgentType;
    if (!resolved) {
      // Error message verbatim from upstream Claude Code 2.1.168 strings:
      // "agent({agentType}): agent type '{name}' not found". Match for
      // user-visible parity so scripts authored against either runtime see
      // the same error text.
      //
      // SECURITY (P3 R2 self-review): sanitize opts.agentType before
      // interpolation. The string is model-authored; an attacker model
      // could embed CRLF / control characters that fragment the error
      // message in logs / display / OTLP traces. Replace control chars
      // with a single space so the error stays single-line.
      const safeAgentType = sanitizeForErrorMessage(opts.agentType);
      throw new Error(
        `agent({agentType}): agent type '${safeAgentType}' not found.`,
      );
    }
    baseConfig = resolved;
  } else {
    // Model-only / isolation-only path: build an ephemeral session-level
    // default that uses the workflow subagent prompt. Going through
    // createAgentHeadless gives us provider routing via
    // buildRuntimeContentGeneratorView and per-agent ToolRegistry cleanup.
    baseConfig = {
      name: agentIdentity.name,
      description: 'Default workflow subagent (per-call overrides).',
      systemPrompt: WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
      level: 'session',
      isBuiltin: false,
    };
  }

  // R3 review (wenshao T1 [Critical] + H1): schema mode used to (a)
  // inherit the resolved agentType's `tools` allowlist verbatim — so
  // `structured_output` was present in the per-call ToolRegistry but
  // filtered OUT by prepareTools when the agentType allowlist didn't
  // include it, producing a silent structured-output dead-end with no
  // hint that the tool was invisible; and (b) replace the resolved
  // agentType's systemPrompt outright with WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA,
  // silently dropping the agentType's persona (e.g. Explore's
  // read-only / be-fast instructions). Upstream's contract is to APPEND
  // the StructuredOutput instruction block to the resolved persona, so
  // `agent('review X', {agentType:'code-reviewer', schema:S})` keeps the
  // code-reviewer persona AND knows to call structured_output. Replace
  // only on the ephemeral-default no-agentType path, where the persona
  // IS WORKFLOW_SUBAGENT_SYSTEM_PROMPT and the schema variant is its
  // strict superset (avoids two near-identical prompt blocks).
  let schemaSystemPrompt: string | undefined;
  if (opts.schema !== undefined) {
    schemaSystemPrompt =
      opts.agentType !== undefined && baseConfig.systemPrompt
        ? `${baseConfig.systemPrompt}\n\n${WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA}`
        : WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA;
  }
  // Tools allowlist: when schema mode runs over an agentType with a
  // restricted allowlist (no '*'), ensure structured_output is part of
  // the allowed set so prepareTools doesn't filter it out. The case
  // where baseConfig.tools is undefined / empty is already covered by
  // convertToRuntimeConfig defaulting to ['*'], which lets every
  // registered tool through (including the per-call structured_output).
  let schemaTools: string[] | undefined;
  if (
    opts.schema !== undefined &&
    baseConfig.tools &&
    baseConfig.tools.length > 0 &&
    !baseConfig.tools.includes('*') &&
    !baseConfig.tools.includes(ToolNames.STRUCTURED_OUTPUT)
  ) {
    schemaTools = [...baseConfig.tools, ToolNames.STRUCTURED_OUTPUT];
  }

  const augmented: SubagentConfig = {
    ...baseConfig,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(schemaSystemPrompt !== undefined
      ? { systemPrompt: schemaSystemPrompt }
      : {}),
    ...(schemaTools !== undefined ? { tools: schemaTools } : {}),
    disallowedTools: Array.from(
      new Set([
        ...(baseConfig.disallowedTools ?? []),
        ...WORKFLOW_SUBAGENT_DISALLOWED_TOOLS,
        ...requestedDenies,
        // A host refusing this run's tools (the managed workflow child)
        // has every tool-bearing opts refuse at narrow time, by each
        // one's own name — never by a lucky miss in the registry.
        ...(refuseSubagentTools === true ? (requestedAllows ?? []) : []),
      ]),
    ),
  };

  // A deny that matches no tool denies nothing: the agent would keep the tool
  // the script meant to take away while the script believes it narrowed it.
  // Refuse such entries before anything is provisioned. MCP patterns, built-in
  // tools not registered in this session and registered tools all pass.
  if (requestedDenies.length > 0) {
    const unmatched = await subagentMgr.findUnmatchedToolNames(requestedDenies);
    if (unmatched.length > 0) {
      throw new Error(
        `agent({disallowedTools}): ${sanitizeForErrorMessage(
          unmatched.map((name) => JSON.stringify(name)).join(', '),
        )} ${unmatched.length === 1 ? 'matches' : 'match'} no tool. Use a tool name (run_shell_command, write_file, edit), a display name (Shell, WriteFile, Edit), or an MCP pattern (mcp__<server>, mcp__<server>__*, mcp__<server>__<tool>).`,
      );
    }
  }

  // A schema agent answers only through structured_output. Denying that tool,
  // from this call or from the agent type's own definition, leaves it no way
  // to deliver the one result the script accepts, and the run would spend the
  // dispatch before failing as if the agent had ignored the contract. Refuse
  // before anything is provisioned. Built-in names resolve statically, so the
  // display name is caught whether or not the tool is registered here.
  if (
    opts.schema !== undefined &&
    [...(baseConfig.disallowedTools ?? []), ...requestedDenies].some(
      (name) =>
        (resolveBuiltinToolName(name) ?? name) === ToolNames.STRUCTURED_OUTPUT,
    )
  ) {
    throw new Error(
      'agent({schema, disallowedTools}): schema mode needs the structured_output tool, but disallowedTools deny it (from this call or from the agent type).',
    );
  }

  // agent({tools}) narrows the agent to exact names. Every refusal below is
  // about names alone and comes before anything is provisioned; whether a
  // named tool is available to the agent is left to its declaration filter,
  // as it is for an agent type's own allowlist.
  if (requestedAllows !== undefined) {
    // An agent type with its own MCP servers gets their tools only in the
    // registry built for the agent, so an mcp__ name cannot be judged against
    // this session's registry; the declaration filter decides it.
    const agentHasOwnMcpServers =
      baseConfig.mcpServers !== undefined &&
      Object.keys(baseConfig.mcpServers).length > 0;
    const checkMcpNames = !agentHasOwnMcpServers;
    // MCP servers are discovered in the background, and their tools are not
    // in the registry until discovery settles. A name that only the registry
    // can vouch for is judged after that, so a dispatch issued right after the
    // session starts is not refused for a tool about to appear. The wait is
    // bounded by discovery's own timeout; a list of built-in names never waits.
    if (
      requestedAllows.some(
        (name) =>
          resolveBuiltinToolName(name) === undefined &&
          (checkMcpNames || !name.startsWith('mcp__')),
      )
    ) {
      await config.waitForMcpReady();
    }
    const unmatchedAllows = await subagentMgr.findUnmatchedToolNames(
      requestedAllows,
      { checkMcpNames },
    );
    if (unmatchedAllows.length > 0) {
      throw new Error(
        `agent({tools}): ${sanitizeForErrorMessage(
          listAgentToolNames(unmatchedAllows),
        )} ${unmatchedAllows.length === 1 ? 'names' : 'name'} no tool. Use a tool name (run_shell_command, read_file), a display name (Shell, ReadFile), or an MCP tool's exact name as the model sees it (mcp__<server>__<tool>).`,
      );
    }
    const agentTypeTools =
      baseConfig.tools !== undefined &&
      baseConfig.tools.length > 0 &&
      !baseConfig.tools.includes('*')
        ? baseConfig.tools
        : undefined;
    try {
      augmented.tools = narrowAgentTools({
        requested: requestedAllows,
        requestedNames: await subagentMgr.resolveToolNames(requestedAllows),
        ...(agentTypeTools !== undefined
          ? {
              agentTypeTools,
              agentTypeToolNames:
                await subagentMgr.resolveToolNames(agentTypeTools),
            }
          : {}),
        denies: await subagentMgr.resolveToolNames(
          augmented.disallowedTools ?? [],
        ),
        getMcpIdentity: (name) =>
          config.getToolRegistry().getMcpToolIdentity?.(name),
        schema: opts.schema !== undefined,
      });
    } catch (error) {
      throw new Error(
        sanitizeForErrorMessage(
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  // A host refusing this run's tools hands the manager the runtime tool list
  // itself. The definition-level allowlist cannot carry it: an empty one is
  // the manager's "inherit everything" marker, which convertToRuntimeConfig
  // turns into '*', so a dispatch that names no tools would get this host's
  // whole registry. Only a schema dispatch keeps structured_output, its one
  // way to answer.
  const refusedToolConfig: ToolConfig | undefined =
    refuseSubagentTools === true
      ? {
          tools: opts.schema !== undefined ? [ToolNames.STRUCTURED_OUTPUT] : [],
          disallowedTools: [],
        }
      : undefined;

  // Provision worktree BEFORE createAgentHeadless so the derived Config
  // is in place when convertToRuntimeConfig and buildSubagentContextOverride
  // resolve workspace-bound state through the prototype chain.
  let worktreeIsolation: WorkflowWorktreeIsolation | null = null;
  let effectiveContext: Config = config;
  // Approval-profile cleanup for the derived dispatch contexts below; a
  // no-op unless the dispatch transitions its child-local mode into AUTO.
  let approvalCleanup: (() => void) | undefined;
  // Same contradiction the sandbox gate names, re-checked here: the sandbox
  // gate reads the raw opts BEFORE the JSON revival, so an enumerable getter
  // can withhold `isolation` during validation and surface it at stringify
  // time. The host sees the revived plain object, so this check is the one
  // that cannot be evaded.
  if (opts.isolation !== undefined && opts.workingDir !== undefined) {
    throw new Error(
      'agent({workingDir, isolation}): incompatible options. workingDir ' +
        'pins the agent to a worktree you already own; isolation creates ' +
        'a fresh one and removes it afterwards. Pass one.',
    );
  }
  if (opts.isolation === 'worktree') {
    worktreeIsolation = await provisionWorkflowWorktree(config);
    effectiveContext = deriveWorktreeConfig(config, worktreeIsolation.path, {
      customIgnoreFiles: config.getFileFilteringOptions().customIgnoreFiles,
    });
    // Session-global Session Workflow revision state must not shadow on
    // the dir-scoped wrapper (see
    // installSessionWorkflowRevisionWriteThrough).
    installSessionWorkflowRevisionWriteThrough(effectiveContext, config);
  } else if (opts.workingDir !== undefined) {
    if (
      typeof opts.workingDir !== 'string' ||
      opts.workingDir.trim().length === 0
    ) {
      throw new Error(
        'agent({workingDir}): must be a non-empty string naming an existing git worktree of this repository.',
      );
    }
    // Caller-owned worktree: same rebind, no provisioning and no cleanup.
    // Validated by AgentTool's own `working_dir` resolver so a script-supplied
    // path cannot move the subagent's workspace boundary somewhere the
    // equivalent `agent` tool call would have refused — the directory must be
    // a registered linked worktree of this repository.
    const resolved = await resolveExternalWorktreeDir(
      config,
      opts.workingDir,
      'workingDir',
    );
    if ('error' in resolved) {
      // JSON.stringify escapes only C0 — sanitize the echo too so DEL / C1
      // (incl. NEL) in the model-authored path cannot fragment the message,
      // the same threat the agentType SECURITY note above names.
      throw new Error(
        `agent({workingDir: ${sanitizeForErrorMessage(JSON.stringify(opts.workingDir))}}): ${sanitizeForErrorMessage(resolved.error)}`,
      );
    }
    // Not beside a background fix agent of /autofix-pr, as the agent tool
    // refuses too. (Only the top-level session dispatches: no subagent runs
    // a workflow.)
    await settleBackgroundFix({ worktree: resolved.path });
    if (backgroundFixAt(resolved.path)) {
      throw new Error(
        `agent({workingDir}): a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
      );
    }
    effectiveContext = deriveWorktreeConfig(config, resolved.path, {
      customIgnoreFiles: config.getFileFilteringOptions().customIgnoreFiles,
    });
    installSessionWorkflowRevisionWriteThrough(effectiveContext, config);
  }

  if (effectiveContext !== config) {
    // Layer an approval profile over the derived dispatch context (as
    // agent.ts does) so approval-mode transitions on it stay child-local
    // instead of hitting the bare-derived-Config guard. Initial mode equals
    // the base mode, so no AUTO strip is acquired and cleanup stays a
    // no-op unless the dispatch itself transitions into AUTO.
    const approvalHandle = deriveApprovalModeConfig(
      effectiveContext,
      config.getApprovalMode(),
    );
    approvalCleanup = approvalHandle.cleanup;
    effectiveContext = approvalHandle.config;
  }

  // R3 review (wenshao T2/T5 [M1]): named parent-abort listener so the
  // outer finally can remove it. Declared outside the try so it survives
  // into the cleanup block. The previous `{ once: true }` registration
  // only auto-removed when the parent actually aborted; the happy-path
  // schema dispatch — success capture / 3-failure abort fires the CHILD
  // controller, not the parent — left the listener attached. With N
  // schema-mode calls in one workflow the registration accumulated on the
  // per-run signal.
  let onParentAbort: (() => void) | undefined;

  // R3 review (wenshao T0 [Critical]): the outer try MUST start
  // immediately after worktree provision. The earlier layout opened it
  // only after createSchemaConfigOverride / createSchemaModeState /
  // addEventListener — so any throw in those three (e.g. a broken MCP
  // server during the schema override's tool-registry rebuild) orphaned
  // the just-provisioned worktree on disk under .qwen/worktrees/. Move
  // schema setup + signal chaining + emitter creation inside.
  try {
    // Schema mode: build a per-call Config override with a fresh ToolRegistry
    // containing a fresh SyntheticOutputTool whose params schema IS the
    // user-supplied schema. Each agent({schema}) call gets its own override
    // and its own registry, so concurrent calls under parallel()/pipeline()
    // do not share state.
    let schemaState: SchemaModeState | null = null;
    if (schemaValidate !== undefined) {
      effectiveContext = await createSchemaConfigOverride(
        effectiveContext,
        opts.schema as Record<string, unknown>,
        schemaValidate,
      );
      schemaState = createSchemaModeState(schemaValidate);
    }

    // Schema mode chains a child AbortController so the dispatch can stop
    // the subagent after the 3rd failed submission (or as soon as a valid
    // `structured_output` call is captured). Outside the schema path, the
    // caller's signal is passed through unchanged.
    let dispatchSignal: AbortSignal | undefined = signal;
    if (schemaState) {
      const child = new AbortController();
      if (signal) {
        if (signal.aborted) {
          child.abort(signal.reason);
        } else {
          onParentAbort = () => child.abort(signal.reason);
          signal.addEventListener('abort', onParentAbort);
        }
      }
      schemaState.abortController = child;
      dispatchSignal = child.signal;
    }

    // P-stall: use the stall-watchdog emitter the wrapper handed us. The
    // schema path attaches its `structured_output` capture listeners to the
    // SAME emitter so both concerns observe the one subagent's events. When
    // no emitter was passed (legacy / direct callers), fall back to a fresh
    // emitter only in schema mode (the watchdog is then absent, matching the
    // pre-P-stall behaviour for direct override-path callers).
    const eventEmitter =
      emitter ?? (schemaState ? new AgentEventEmitter() : undefined);
    if (schemaState && eventEmitter) {
      attachSchemaListeners(eventEmitter, schemaState);
    }

    const { subagent, dispose } = await subagentMgr.createAgentHeadless(
      augmented,
      effectiveContext,
      {
        // Workflow always bounds resource ceiling regardless of agentType's
        // own runConfig / maxTurns — these are workflow-level safety bounds,
        // not subagent-level preferences. P5 will refine via budget.
        runConfigOverrides: subagentBounds ?? {
          max_turns: resolveSubagentMaxTurns(),
          max_time_minutes: resolveSubagentMaxTimeMinutes(),
        },
        ...(effort !== undefined
          ? { modelConfigOverrides: { reasoningEffort: effort } }
          : {}),
        ...(refusedToolConfig !== undefined
          ? { toolConfigOverride: refusedToolConfig }
          : {}),
        eventEmitter,
        taskName: String(ctx.get('task_prompt')),
        subagentId: workflowAgentId,
      },
    );

    try {
      // P5 R1 + R3 (Critical #1 + #3 + wenshao #6): wrap `execute()` in
      // its own try/finally so tokens are reported for every outcome —
      // schema-mode success that returns early (Critical #1), schema-
      // mode / non-schema terminate-mode throws (Critical #3), AND the
      // production ERROR path where AgentHeadless.execute() itself
      // throws (wenshao #6, agent-headless.ts:287-294). Without the
      // inner finally the throw path leaks the dispatch's tokens.
      // `getExecutionSummary()` is valid inside the throw path because
      // AgentHeadless's own outer `finally` finalizes stats before
      // propagating.
      try {
        // runWithAgentContext is load-bearing for workflow subagents: it
        // establishes the ALS frame that isSubagentLikeExecutionContext() reads,
        // so plan lifecycle tools remain blocked if tool filtering changes.
        await runWithAgentContext(workflowAgentId, () =>
          subagent.execute(ctx, dispatchSignal, {
            enforceTimeLimitDuringRetryWait: true,
          }),
        );
      } finally {
        reportTokens(subagent, opts, onTokens);
      }

      if (schemaState) {
        if (schemaState.result !== null) {
          // structured_output captured. Worktree cleanup runs here so the
          // happy path doesn't leak a worktree; the preserved info is
          // operator-visible via debugLogger only — appending a suffix to
          // a structured object would mean either rewrapping the schema
          // (changes the contract the script sees) or stringifying
          // (defeats the structured payload).
          if (worktreeIsolation) {
            const isolation = worktreeIsolation;
            worktreeIsolation = null;
            const preserved = await cleanupWorkflowWorktree(isolation);
            if (preserved) {
              debugLogger.info(
                `[Workflow] Schema-mode subagent preserved worktree at ` +
                  `${preserved.path ?? '(directory removed)'} on branch ` +
                  `${preserved.branch}. The structured payload is returned ` +
                  `verbatim; recover the work from the preserved path / branch.`,
              );
            }
          }
          return schemaState.result as object;
        }
        // No structured_output captured. Caller-side abort takes priority
        // over the schema terminal error so the workflow-level cancellation
        // path is honoured instead of looking like a content failure.
        if (signal?.aborted) {
          throw new DOMException('Workflow aborted.', 'AbortError');
        }
        // R3 review (wenshao M2): the schema path used to throw its
        // structured-output terminal for EVERY non-result outcome —
        // including TIMEOUT (10 min cap), MAX_TURNS (50 cap), and ERROR
        // (model client crash). Those aren't content failures; they're the
        // same terminate-mode outcomes the non-schema branch below already
        // distinguishes. Match that shape here BEFORE attributing the
        // failure to schema.
        const mode = subagent.getTerminateMode();
        if (
          mode !== AgentTerminateMode.GOAL &&
          mode !== AgentTerminateMode.CANCELLED
        ) {
          throw terminalDispatchError(workflowAgentId, mode, subagent);
        }
        // The dispatch aborts via schemaState.abortController on the
        // 3rd failed submission AND on success capture. The success path
        // returns above, so reaching here means the model ended without a
        // valid result after 0, 1 or 2 failed submissions, or the 3rd
        // failed submission stopped it. Nothing between submissions nudges
        // the model, so the message reports only what it submitted.
        //
        // All are the agent's own content failure, not the run's: it
        // answered, just not under the contract. The script sees `null` for
        // that slot and decides what a missing structured result means.
        throw new WorkflowAgentFailedError(
          describeMissingStructuredOutput(schemaState),
          'no_structured_output',
        );
      }

      // Non-schema mode.
      const mode = subagent.getTerminateMode();
      if (mode !== AgentTerminateMode.GOAL) {
        throw terminalDispatchError(workflowAgentId, mode, subagent);
      }
      let finalText: WorkflowAgentResult = toModelVisibleSubagentResult(
        subagent.getFinalText(),
        mode,
      );
      // P5 R1: token reporting moved up to the single site after
      // `subagent.execute()` returns — see the `reportTokens(...)` call
      // above the schema/non-schema branching.
      // Cleanup worktree on the success path while we still have the
      // isolation handle. The preserved suffix (if any) is appended to
      // the final text so the script can see it. The outer finally below
      // only fires the fallback cleanup if THIS branch threw.
      if (worktreeIsolation) {
        const isolation = worktreeIsolation;
        worktreeIsolation = null;
        const preserved = await cleanupWorkflowWorktree(isolation);
        if (preserved && typeof finalText === 'string') {
          finalText = appendWorktreePreservedSuffix(finalText, preserved);
        }
      }
      return finalText;
    } finally {
      // dispose() unregisters per-agent hooks and stops the per-agent
      // ToolRegistry (including any per-agent MCP processes spawned by
      // mcpServers override). Must run in finally; a leaked registry means
      // stdio handles to spawned MCP processes leak past the dispatch.
      await dispose();
    }
  } finally {
    // R3 review (wenshao T2/T5 [M1]): always remove the parent-abort
    // listener if we registered one. Happens regardless of how the
    // dispatch ended — success capture, 3-failure abort, exception in
    // schema setup, exception in execute — so a workflow with many
    // schema-mode calls does not accumulate per-call listeners (and
    // per-call AbortController closures) on the long-lived per-run
    // parent signal.
    if (onParentAbort && signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
    // Release the dispatch context's approval profile (no-op unless it
    // acquired an AUTO override during the run).
    approvalCleanup?.();
    // Outer fallback cleanup: fires only when worktree was provisioned
    // but the success-path cleanup didn't run (createAgentHeadless threw,
    // or execute threw, or the terminateMode check threw, or — after the
    // R3 T0 fix — schema setup / signal chaining threw). Swallow errors
    // here — the original exception (already in flight) is more important
    // than a cleanup failure, but we still log so operators can find the
    // orphaned worktree.
    if (worktreeIsolation) {
      try {
        await cleanupWorkflowWorktree(worktreeIsolation);
      } catch (error) {
        debugLogger.warn(
          `Workflow worktree cleanup in fallback finally failed for ` +
            `${worktreeIsolation.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

/**
 * Result of a worktree-isolation cleanup: nothing when the worktree was
 * cleanly removed (no changes and no unmerged commits), or the path /
 * branch that was preserved on disk so the script (or user) can recover
 * the work. `path` is omitted when the worktree directory itself was
 * removed but the branch could not be safely deleted (the work is on the
 * branch, not at a filesystem path).
 */
interface WorktreePreservedInfo {
  path?: string;
  branch: string;
}

/**
 * In-flight handle for one `agent({isolation:'worktree'})` provision —
 * passed from `provisionWorkflowWorktree` to `cleanupWorkflowWorktree`
 * (plus the outer-finally fallback) so cleanup can address the right
 * worktree without re-discovering it from the filesystem.
 *
 *  - `slug` — the ephemeral `agent-<7hex>` name; used as the
 *    `removeUserWorktree` argument AND as the input to
 *    `hasUnmergedWorktreeCommits` (which resolves the slug to its
 *    branch name internally).
 *  - `path` — absolute worktree directory under
 *    `<projectRoot>/.qwen/worktrees/`; the subagent's rebound cwd.
 *  - `branch` — the branch created for this worktree
 *    (`worktree-<slug>`); appears verbatim in the user-facing preserved
 *    suffix.
 *  - `repoRoot` — the parent project root; the cleanup helper builds a
 *    fresh `GitWorktreeService` anchored here so the worktree-side
 *    git invocations target the right repo.
 */
interface WorkflowWorktreeIsolation {
  slug: string;
  path: string;
  branch: string;
  repoRoot: string;
  worktreeRoot: string;
}

/**
 * Provision an isolation worktree for one `agent({isolation:'worktree'})`
 * call. Mirrors the AgentTool provision path (agent.ts:1849-1963) with
 * the same fail-closed dirty-parent refuse: if the parent working tree
 * has uncommitted changes, `git worktree add` would silently check out
 * the parent's HEAD without those edits and the subagent would see a
 * stale tree. Forcing the user to commit / stash matches AgentTool's
 * UX so model authors can rely on consistent behavior across both call
 * sites.
 */
async function provisionWorkflowWorktree(
  config: Config,
): Promise<WorkflowWorktreeIsolation> {
  const cwd = config.getTargetDir();
  const worktreeRoot = parseWorktreeRoot(config.getWorktreeRoot?.()).normalized;
  if (isPathInsideWorktreeRoot(cwd, DEFAULT_WORKTREE_ROOT)) {
    throw new Error(
      `agent({isolation:'worktree'}): parent is already inside a worktree ` +
        `(${cwd}). Nested isolation worktrees are not supported — the ` +
        `subagent's inherited paths would still reference the outer worktree.`,
    );
  }
  const probe = new GitWorktreeService(cwd, { worktreeRoot });
  const gitCheck = await probe.checkGitAvailable();
  if (!gitCheck.available) {
    throw new Error(
      `agent({isolation:'worktree'}): ${gitCheck.error ?? 'git is not available'}.`,
    );
  }
  if (!(await probe.isGitRepository())) {
    throw new Error(
      `agent({isolation:'worktree'}): ${cwd} is not a git repository.`,
    );
  }
  const projectRoot = (await probe.getRepoTopLevel()) ?? cwd;
  if (
    (await probe.isLinkedWorktree?.()) ||
    isPathInsideWorktreeRoot(cwd, worktreeRoot, projectRoot)
  ) {
    throw new Error(
      `agent({isolation:'worktree'}): parent is already inside a worktree ` +
        `(${cwd}). Nested isolation worktrees are not supported — the ` +
        `subagent's inherited paths would still reference the outer worktree.`,
    );
  }
  const wtService =
    projectRoot === cwd
      ? probe
      : new GitWorktreeService(projectRoot, { worktreeRoot });

  let parentDirty = false;
  try {
    parentDirty = await wtService.hasWorktreeChanges(projectRoot);
  } catch (error) {
    debugLogger.warn(
      `[Workflow] hasWorktreeChanges failed at ${projectRoot}: ${error}`,
    );
    parentDirty = true;
  }
  if (parentDirty) {
    throw new Error(
      `agent({isolation:'worktree'}): parent working tree at ${projectRoot} ` +
        `has uncommitted changes that would not propagate into the isolated ` +
        `worktree. The subagent would see the prior HEAD instead of the ` +
        `current state. Commit or stash the changes, then re-run.`,
    );
  }

  const slug = generateAgentWorktreeSlug();
  let parentBranch: string | undefined;
  try {
    parentBranch = await wtService.getCurrentBranch();
  } catch (error) {
    debugLogger.warn(
      `[Workflow] getCurrentBranch failed at ${projectRoot}: ${error}`,
    );
  }
  const created = await wtService.createUserWorktree(slug, parentBranch, {
    symlinkDirectories: config.getWorktreeSymlinkDirectories(),
  });
  if (!created.success || !created.worktree) {
    throw new Error(
      `agent({isolation:'worktree'}): failed to create worktree: ` +
        `${created.error ?? 'unknown error'}.`,
    );
  }
  try {
    await writeWorktreeSessionMarker(
      created.worktree.path,
      config.getSessionId(),
    );
  } catch (error) {
    debugLogger.warn(
      `[Workflow] failed to write session marker at ${created.worktree.path}: ${error}`,
    );
  }
  return {
    slug,
    path: created.worktree.path,
    branch: created.worktree.branch,
    repoRoot: projectRoot,
    worktreeRoot,
  };
}

/**
 * Decide whether the isolation worktree carries work worth preserving:
 * uncommitted edits OR commits that the parent's history does not yet
 * cover. If either check fails-closed, preserve — the cost of preserving
 * spuriously is a stale worktree on disk that the next session-startup
 * sweep cleans up; the cost of removing spuriously is the user's work.
 *
 * Both checks run concurrently because they have no data dependency and
 * each spawns its own `git` invocation. Mirrors AgentTool's
 * `cleanupWorktreeIsolation` (agent.ts:1607-1698).
 */
async function cleanupWorkflowWorktree(
  isolation: WorkflowWorktreeIsolation,
): Promise<WorktreePreservedInfo | null> {
  const wtService = new GitWorktreeService(isolation.repoRoot, {
    worktreeRoot: isolation.worktreeRoot,
  });
  const [hasChanges, hasUnmerged] = await Promise.all([
    wtService.hasWorktreeChanges(isolation.path).catch((error) => {
      debugLogger.warn(
        `[Workflow] hasWorktreeChanges failed for ${isolation.path}: ${error}`,
      );
      return true;
    }),
    wtService.hasUnmergedWorktreeCommits(isolation.slug).catch((error) => {
      debugLogger.warn(
        `[Workflow] hasUnmergedWorktreeCommits failed for ${isolation.slug}: ${error}`,
      );
      return true;
    }),
  ]);
  if (hasChanges || hasUnmerged) {
    debugLogger.info(
      `[Workflow] Preserving isolation worktree ${isolation.path} ` +
        `(branch ${isolation.branch}, hasChanges=${hasChanges}, hasUnmerged=${hasUnmerged})`,
    );
    return { path: isolation.path, branch: isolation.branch };
  }
  try {
    const result = await wtService.removeUserWorktree(isolation.slug, {
      deleteBranch: true,
      // Isolation worktrees are created named, so the slug ref is theirs
      // even if the agent switched branches.
      branchOwned: true,
    });
    if (!result.success) {
      debugLogger.warn(
        `[Workflow] Failed to remove ephemeral worktree ${isolation.path}: ${result.error}`,
      );
      return { path: isolation.path, branch: isolation.branch };
    }
    if (result.branchPreserved || result.keptBranch) {
      // Directory removed, but a branch survived (a safe `git branch -d`
      // refused, or the checkout's own branch). Surface the branch only;
      // the directory is already gone, so reporting a preservedPath here
      // would point the script at a missing location.
      const kept = result.keptBranch ?? isolation.branch;
      debugLogger.warn(
        `[Workflow] Removed worktree directory ${isolation.path} but kept ` +
          `branch ${kept}`,
      );
      return { branch: kept };
    }
  } catch (error) {
    debugLogger.warn(
      `[Workflow] Failed to remove ephemeral worktree ${isolation.path}: ${error}`,
    );
    return { path: isolation.path, branch: isolation.branch };
  }
  return null;
}

/**
 * Append a single-line suffix to the subagent's final text describing the
 * preserved worktree, so the calling script (and the user reading the
 * workflow result) can find and review the work. The suffix is appended
 * to the existing string return contract — P3 does not widen
 * `WorkflowAgentResult` for this; T4 will widen for the `schema` mode and
 * the suffix is preserved as the fallback shape.
 */
function appendWorktreePreservedSuffix(
  finalText: string,
  preserved: WorktreePreservedInfo,
): string {
  // Wording mirrors AgentTool's formatWorktreeSuffix (agent.ts:1700-1719)
  // verbatim so a user who has seen both tools' worktree-preserved messages
  // sees one consistent shape. AgentTool's version includes the
  // `git worktree add <path> <branch>` recovery hint for the
  // directory-removed-but-branch-preserved race; the Workflow path hits the
  // same race (cleanupWorkflowWorktree's result.branchPreserved branch) so
  // it gets the same hint.
  const sep = finalText.endsWith('\n') ? '\n' : '\n\n';
  if (preserved.path) {
    return `${finalText}${sep}[worktree preserved: ${preserved.path} (branch ${preserved.branch})]`;
  }
  return (
    `${finalText}${sep}[worktree directory removed; branch ${preserved.branch} ` +
    `preserved — recover with \`git worktree add <path> ${preserved.branch}\`]`
  );
}

/**
 * Failed `structured_output` submissions after which the dispatch stops the
 * subagent. A submission can fail validation or any other gate the tool call
 * passes through, so the count is of failed submissions, not of schema
 * validation failures.
 */
const MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS = 3;
const MAX_STRUCTURED_OUTPUT_ERROR_LENGTH = 500;

/**
 * Per-call schema-mode state. The dispatch listens to TOOL_CALL/TOOL_RESULT
 * events from the subagent and updates this object: failed
 * `structured_output` submissions increment `attempts` and record their
 * error (the dispatch aborts after the third), and a successful call
 * captures the validated args as `result` and aborts the dispatch so the
 * subagent stops generating additional tokens.
 *
 * Per-element isolation: each agent({schema}) call gets its own
 * SchemaModeState. Concurrent calls under parallel()/pipeline() do not
 * share counters, errors or results.
 */
interface SchemaModeState {
  result: unknown | null;
  attempts: number;
  /** The most recent failed submission's error, when one carried an error. */
  lastError: string | undefined;
  /** Which submission (1-based) `lastError` came from. */
  lastErrorAttempt: number;
  pendingArgs: Map<string, Record<string, unknown>>;
  abortController: AbortController;
  /** This call's own validator; the captured result is what it accepted. */
  validate: WorkflowSchemaValidate;
}

function createSchemaModeState(
  validate: WorkflowSchemaValidate,
): SchemaModeState {
  return {
    result: null,
    attempts: 0,
    lastError: undefined,
    lastErrorAttempt: 0,
    pendingArgs: new Map(),
    abortController: new AbortController(),
    validate,
  };
}

function recordFailedSubmission(
  state: SchemaModeState,
  error: string | undefined,
): void {
  state.attempts += 1;
  if (typeof error === 'string' && error.trim().length > 0) {
    const clean = sanitizeForErrorMessage(error).trim();
    state.lastError =
      clean.length > MAX_STRUCTURED_OUTPUT_ERROR_LENGTH
        ? `${clean.slice(0, MAX_STRUCTURED_OUTPUT_ERROR_LENGTH)}…`
        : clean;
    state.lastErrorAttempt = state.attempts;
  }
  if (
    state.attempts >= MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS &&
    state.result === null
  ) {
    state.abortController.abort();
  }
}

/**
 * The terminal message for a schema dispatch that ended without a valid
 * result. It states how many submissions failed and the last error one of
 * them carried, and claims nothing the dispatch did not do.
 */
function describeMissingStructuredOutput(state: SchemaModeState): string {
  const attempts = state.attempts;
  if (attempts === 0) {
    return (
      'subagent completed without calling structured_output ' +
      '(no validation attempt — model produced plain-text content).'
    );
  }
  const submissions = `${attempts} failed structured_output submission${attempts === 1 ? '' : 's'}`;
  const head =
    attempts >= MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS
      ? `subagent stopped after ${submissions} without a valid result.`
      : `subagent completed after ${submissions} without a valid result.`;
  if (state.lastError === undefined) {
    return `${head} The failed submissions reported no error detail.`;
  }
  if (state.lastErrorAttempt === attempts) {
    return `${head} Last error: ${state.lastError}`;
  }
  return (
    `${head} Submission ${attempts} reported no error detail; the last ` +
    `error (submission ${state.lastErrorAttempt}): ${state.lastError}`
  );
}

/**
 * Build an AgentEventEmitter that observes `structured_output` tool calls
 * for one subagent. The emitter is single-purpose: it only updates the
 * provided schema state, and ignores every other event type.
 *
 * Why TOOL_CALL captures `args` and TOOL_RESULT decides success: the
 * TOOL_RESULT event in agent-core carries `success` and `error` but not the
 * original arguments, so we snapshot args at TOOL_CALL time keyed by
 * `callId` and look them up when TOOL_RESULT fires. The scheduler validated
 * (and may have coerced) its own clone of those args, so a successful call's
 * args are validated again here, on a copy, with this call's validator: the
 * captured result is the object the validator accepted. A success with no
 * paired call, or whose args do not pass, counts as a failed submission.
 *
 * Abort semantics:
 *   - On successful capture: abort the dispatch signal so the subagent
 *     loop stops emitting tokens. `SyntheticOutputTool.execute()` already
 *     instructs the model to stop, but abort makes termination
 *     deterministic.
 *   - On the third failed submission: abort the dispatch signal so the
 *     subagent stops retrying. The post-execute check in `runOverridePath`
 *     then throws a terminal naming the count and the last error.
 *   - Caller abort: outer code in `runOverridePath` forwards the caller's
 *     signal into this state's controller, so a caller cancellation
 *     propagates straight to the subagent.
 */
function attachSchemaListeners(
  emitter: AgentEventEmitter,
  state: SchemaModeState,
): void {
  const targetTool = ToolNames.STRUCTURED_OUTPUT;
  emitter.on(AgentEventType.TOOL_CALL, (evt: AgentToolCallEvent) => {
    if (evt.name !== targetTool) return;
    // Args are the candidate structured payload. They're stashed pending
    // the matching TOOL_RESULT, then either promoted to `result` (success)
    // or discarded (failure).
    state.pendingArgs.set(evt.callId, evt.args);
  });
  emitter.on(AgentEventType.TOOL_RESULT, (evt: AgentToolResultEvent) => {
    if (evt.name !== targetTool) return;
    const args = state.pendingArgs.get(evt.callId);
    state.pendingArgs.delete(evt.callId);
    if (state.result !== null) return;
    if (!evt.success) {
      recordFailedSubmission(state, evt.error);
      return;
    }
    if (args === undefined) {
      recordFailedSubmission(
        state,
        'structured_output reported success for a call whose arguments were not observed.',
      );
      return;
    }
    const checked = validateStructuredResult(args, state.validate);
    if ('error' in checked) {
      recordFailedSubmission(
        state,
        `structured_output arguments did not pass validation: ${checked.error}`,
      );
      return;
    }
    state.result = checked.value;
    state.abortController.abort();
  });
}

/**
 * Build a Config override whose `getToolRegistry()` returns a fresh
 * registry with a per-call `SyntheticOutputTool` bound to the
 * user-supplied schema. The base registry is rebuilt via
 * `rebuildToolRegistryOnOverride` (the same helper AgentTool /
 * SubagentManager use), so the override carries the full core toolset
 * AND the user's schema-bound tool — both anchored to the override
 * Config, isolating any per-tool caches (FileReadCache, etc.) from the
 * parent.
 *
 * Why a fresh tool instance per call (no caching): each `agent({schema:S})`
 * call may carry a different `S`, and `SyntheticOutputTool`'s parameter
 * schema IS its constructor argument — caching would alias different
 * schemas to the same tool name and let validation pass against the wrong
 * shape. The cost (one tool instantiation per schema call) is bounded by
 * the 1000-agent-per-run cap.
 *
 * Concurrency safety: the override is per-call, so concurrent
 * agent({schema:S1}) and agent({schema:S2}) under parallel()/pipeline()
 * each get their own override Config and their own registry. No shared
 * mutation, no race.
 */
async function createSchemaConfigOverride(
  base: Config,
  schema: Record<string, unknown>,
  validate: WorkflowSchemaValidate,
): Promise<Config> {
  const override = deriveConfig(base, {
    getPlanExecutionMode: () => base.getPlanExecutionMode?.(),
  });
  // Same session-global revision contract as the dir-scoped dispatch
  // wrappers — the schema wrapper is the outermost layer when both
  // apply, so its write-through must also reach the wrapped Config
  // (which may itself be a wrapper; the chain bottoms out at the
  // root Config).
  installSessionWorkflowRevisionWriteThrough(override, base);
  // The subagent may rebuild again for its own skills or MCP servers.
  // Keep that config as the receiver and bind this dispatch's schema each time.
  override.createToolRegistry = async function (this: Config, ...args) {
    const registry = await base.createToolRegistry.call(this, ...args);
    registry.registerTool(new SyntheticOutputTool(schema, validate));
    return registry;
  };
  await rebuildToolRegistryOnOverride(override, base);
  return override;
}

export class WorkflowOrchestrator {
  constructor(private readonly dispatch: WorkflowAgentDispatch) {}

  async run(req: WorkflowRunRequest): Promise<WorkflowRunOutcome> {
    // Signal threading: createProductionDispatch closure-captures a signal
    // for subagent.execute cancellation. P2 additionally derives a per-run
    // scheduler from req.abortOnTimeout?.signal so wall-clock abort drains
    // queued dispatches promptly. Sync-loop protection is the 30s vm
    // timeout in workflow-sandbox.ts; async-loop cancellation flows through
    // dispatch's subagent.execute path.
    //
    // P4b: callers (`WorkflowTool`) may pre-generate `runId` and pass it
    // in so they can register the run with `WorkflowRunRegistry` BEFORE
    // `run()` resolves — necessary because the registry needs the id at
    // emit time, not at resolve time. The orchestrator trusts the caller
    // and does not validate the shape — the only production caller
    // (`WorkflowTool`) uses the same `wf_<8hex>` generator as
    // `generateRunId()`. When omitted, the orchestrator generates one
    // as before.
    const runId = req.runId ?? generateRunId();

    const maxAgents = Math.min(
      resolveMaxAgentsPerRun(),
      req.maxAgents ?? Infinity,
    );
    const signal = req.abortOnTimeout?.signal;

    // P2: the concurrency window throttles AGENT DISPATCHES, not orchestration
    // thunks. parallel()/pipeline() compose promises freely; only the leaf
    // agent() calls acquire a slot. This gives the correct "N agents in flight
    // per run" semantics AND avoids a re-entrancy deadlock (F1, P2 review): if
    // the window sat at the thunk level, a nested parallel()/pipeline() — e.g.
    // a pipeline stage that fans out, the canonical /deep-research shape —
    // would hold every slot while awaiting inner work that can never acquire
    // one. One shared scheduler per run keeps total in-flight agents under the
    // cap across all fan-out calls.
    const scheduler =
      req.scheduler ??
      new WorkflowDispatchScheduler(resolveConcurrencyLimit(), signal);

    // R12 (doudouOUC): entry-gate rejections must settle through the pause
    // gate like every other settlement path below. A bare Promise.reject
    // delivers immediately while the run is `paused`, so a script that
    // catches the rejection keeps executing during pause — silently
    // ineffective pause on the budget / agent-cap path.
    const rejectThroughPauseGate = (error: unknown): Promise<never> =>
      scheduler.waitUntilRunning().then(
        () => {
          throw error;
        },
        () => {
          throw error;
        },
      );

    // Every agent() call — sequential, parallel(), or pipeline() — funnels
    // through this one wrapped dispatch: the counter enforces the per-run agent
    // cap regardless of launch path (increment-then-check: calls 1..max pass,
    // the (max+1)th throws), and scheduler.run enforces the dispatch window.
    let agentCount = 0;
    let dispatchTraceCount = 0;
    const emitter = req.emitter;
    const budget = req.budget;
    const budgetError = (stage: string) => {
      if (!budget || budget.total === null || budget.remaining() > 0) return;
      const [runSpent, runCap] = runBudgetFigures(budget);
      const runExceeded = runCap !== null && runSpent >= runCap;
      const spent = runExceeded ? runSpent : budget.spent();
      const total = runExceeded ? runCap : budget.total;
      debugLogger.warn(
        `[Workflow] budget gate refused dispatch at ${stage}: runId=${runId} spent=${spent} total=${total}`,
      );
      return new WorkflowBudgetExceededError(runId, total, spent);
    };
    const dependencyContext = new AsyncLocalStorage<{ tails: string[] }>();
    const issueDispatchTrace = (
      prompt: string,
      opts: WorkflowAgentOpts,
      cached = false,
      workflowCallId?: string,
    ): string => {
      const id = `dispatch-${(dispatchTraceCount += 1)}`;
      const store = dependencyContext.getStore();
      const dependsOn = Array.from(new Set(store?.tails ?? []));
      if (store) store.tails = [id];
      try {
        emitter?.dispatchQueued?.({
          id,
          ...(opts.stepId !== undefined ? { stepId: opts.stepId } : {}),
          ...(workflowCallId ? { workflowCallId } : {}),
          ...(typeof opts.label === 'string' ? { label: opts.label } : {}),
          prompt,
          dependsOn,
          queuedAt: Date.now(),
          ...(cached ? { cached: true } : {}),
        });
      } catch (e) {
        debugLogger.warn('emitter.dispatchQueued threw:', e);
      }
      return id;
    };

    // P6: resume journal state. `prefixHash` chains across sequential
    // agent() calls; `hadMiss` enforces the "first miss invalidates the
    // suffix" invariant (once any dispatch runs live, no later dispatch
    // trusts the cache). `journalAgentId` numbers journal entries.
    const journal = req.journal;
    const replay = req.resumeReplay;
    // Seed the chain with the run's `args` so a resume with different args
    // produces a disjoint key space (every dispatch misses → re-runs live)
    // rather than silently replaying the prior run's results.
    let prefixHash = deriveArgsSeed(req.args);
    let hadMiss = false;
    const replayPrefix = new Set<string>();
    let replayBarrier: Promise<void> | undefined;
    let executionClosed = false;
    const assertExecutionOpen = (): void => {
      if (executionClosed || signal?.aborted) {
        throw new DOMException('Workflow run has ended.', 'AbortError');
      }
    };
    let journalAgentId = 0;
    // The sandbox is assigned before its script can call countedDispatch.
    // Keeping the reference here lets resume diagnostics enter the sandbox's
    // source-of-truth log buffer as well as the live emitter stream.
    const parentSandboxRef: { current: WorkflowSandbox | undefined } = {
      current: undefined,
    };

    const countedDispatch: WorkflowCountedDispatch = async (
      prompt,
      opts,
      workflowCallId,
    ) => {
      assertExecutionOpen();
      const stepId = readWorkflowStepId(opts.stepId);
      if (stepId !== undefined) opts = { ...opts, stepId };
      // Must run before deriveAgentKey below: hash.update() throws an
      // opaque ERR_INVALID_ARG_TYPE for a non-string prompt, preempting
      // the dispatch's boundary error on the journaled path.
      if (typeof prompt !== 'string' || prompt.length === 0) {
        return rejectThroughPauseGate(
          new Error('agent() requires a non-empty string prompt.'),
        );
      }
      // A schema is prepared before the cache is consulted, synchronously so
      // the key chain below keeps its call order. A schema that cannot be
      // prepared is held as data rather than thrown: the call still takes its
      // key, still misses the cache (a result journaled under a broken schema
      // is not trusted) and still passes the replay barrier and admission,
      // then settles as this agent's own failure before anything dispatches.
      const schemaPreparation =
        opts.schema === undefined
          ? undefined
          : prepareWorkflowSchema(opts.schema);
      const schemaError =
        schemaPreparation !== undefined && !schemaPreparation.ok
          ? schemaPreparation.error
          : undefined;
      // P6: journal cache lookup — runs BEFORE the budget gate + agent
      // counter so a cached result is free (no token spend, no agent-cap
      // slot, no live dispatch). The key is computed SYNCHRONOUSLY here so
      // the rolling prefix chains in deterministic call order even under
      // parallel()/pipeline() fan-out (the thunks' synchronous prefixes run
      // in array/microtask order).
      let journalKey: string | undefined;
      // Captured per-dispatch (NOT read from the shared counter later) so a
      // concurrent dispatch can't clobber the id used in the result append.
      let journalEntryId: string | undefined;
      let respawnLine: string | undefined;
      if (journal) {
        journalKey = deriveAgentKey(prefixHash, prompt, opts);
        prefixHash = journalKey;
        if (!hadMiss && replay && schemaError === undefined) {
          const cached = replay.results.get(journalKey);
          // A journaled structured result is served only if it passes this
          // call's validator: an older runtime could journal one its shared
          // validator skipped. The copy it validated (and may have coerced)
          // is what the script gets; the journal and replay map are
          // untouched. One that fails is a miss and re-runs live.
          let cachedResult = cached?.result;
          let cacheUsable = cached !== undefined;
          if (cached !== undefined && schemaPreparation?.ok) {
            const checked = validateStructuredResult(
              cached.result,
              schemaPreparation.validate,
            );
            if ('error' in checked) {
              debugLogger.info(
                `[Workflow] resume cache entry no longer satisfies its ` +
                  `schema for runId=${runId}; re-running live: ` +
                  sanitizeForErrorMessage(checked.error),
              );
              cacheUsable = false;
            } else {
              cachedResult = checked.value;
            }
          }
          if (cacheUsable) {
            const replayed = cachedResult;
            replayPrefix.add(journalKey);
            // Cache hit: surface dispatch + completion to the registry so
            // the UI counters advance, then return the cached result. A
            // prior `started`-without-`result` for this key means the agent
            // was respawned in an earlier resume — log it for diagnostics.
            const respawns = replay.started.get(journalKey);
            if (respawns && respawns.length > 0) {
              debugLogger.info(
                `[Workflow] resume cache hit after ${respawns.length} prior ` +
                  `respawn(s) for runId=${runId}.`,
              );
            }
            const label =
              typeof opts.label === 'string' ? opts.label : undefined;
            const dispatchId = issueDispatchTrace(
              prompt,
              opts,
              true,
              workflowCallId,
            );
            try {
              emitter?.agentDispatched?.(label);
            } catch (e) {
              debugLogger.warn('emitter.agentDispatched threw:', e);
            }
            try {
              emitter?.agentCompleted?.(label);
            } catch (e) {
              debugLogger.warn('emitter.agentCompleted threw:', e);
            }
            try {
              emitter?.dispatchSettled?.(dispatchId, undefined, Date.now());
            } catch (e) {
              debugLogger.warn('emitter.dispatchSettled threw:', e);
            }
            // Resolve even if the gate aborts: rejecting an already-cached
            // result at teardown would surface an unobserved rejection for
            // fire-and-forget calls on a correctly-cancelled run.
            return scheduler.waitUntilRunning().then(
              () => replayed as WorkflowAgentResult,
              () => replayed as WorkflowAgentResult,
            );
          }
        }
        // Running live over a key the journal started but never finished:
        // the previous run either failed this dispatch or was interrupted
        // with it in flight. Both re-run, but they are worth telling apart —
        // a failure is likely to repeat, an interruption is not — so report
        // which one instead of leaving the operator to infer it from a
        // missing result.
        //
        // A key that HAS a journaled result is excluded even though it is
        // running live: once any call misses, the prefix invariant sends
        // every later call live too, including ones that completed last
        // time. Those are re-run because of what happened upstream of them,
        // and calling that a respawn would blame the invariant on the agent
        // — in the ordinary interrupted fan-out (one agent in flight, its
        // siblings already done) it would report every sibling as
        // interrupted as well.
        const priorStarts = replay?.started.get(journalKey);
        if (
          priorStarts &&
          priorStarts.length > 0 &&
          !replay?.results.has(journalKey)
        ) {
          const name =
            typeof opts.label === 'string'
              ? `"${stripAnsiAndControl(opts.label)}"`
              : 'an agent';
          respawnLine = replay?.failed.has(journalKey)
            ? `[resume] re-running ${name}: it failed in the previous run`
            : `[resume] respawning ${name}: interrupted in a previous run ` +
              `(${priorStarts.length} prior attempt${priorStarts.length === 1 ? '' : 's'})`;
        }
        if (!hadMiss && replay) {
          // Queue the rewrite synchronously, before any concurrent suffix call
          // can dispatch or append. Even an unawaited call must persist it.
          replayBarrier = journal.retainReplayPrefix(new Set(replayPrefix));
          void replayBarrier.catch(() => undefined);
        }
        hadMiss = true;
      }
      if (replayBarrier) await replayBarrier;
      assertExecutionOpen();

      // P5 R3 (wenshao #7): budget gate runs BEFORE `agentCount += 1`
      // so budget-rejected dispatches don't consume agent-cap slots.
      // Previously the order was reversed: budget exhaustion incremented
      // `agentCount` on every subsequent call, eventually tripping the
      // agent-count cap and surfacing the WRONG terminal error
      // (`Workflow exceeded the maximum of N agent() calls per run`)
      // when the real cause was budget exhaustion. Reordering also keeps
      // `agentCount` and `agentsDispatched` (registry counter, fired
      // below) counting the same set of calls.
      //
      // P5: budget gate (entry check). When a per-run token cap is set
      // (QWEN_CODE_MAX_TOKENS_PER_WORKFLOW), fail-fast at fire time if the
      // cap is already busted. Token recording happens inside the production
      // dispatch (createProductionDispatch reads subagent stats and reports
      // back via the onTokens callback the WorkflowTool wires). No-op when
      // `budget.total === null` (no cap), because `budget.remaining()`
      // returns `Infinity` — the check never fires.
      //
      // P5 R1 (Critical #2): a SECOND gate fires inside `scheduler.run` below.
      // Without it, a `parallel([N thunks])` queues all N gate checks
      // synchronously (spent=0 at check time) → every queued dispatch
      // passes the entry gate → budget overshoots by up to
      // `(N-1) × per_dispatch_tokens`, not the documented
      // `(concurrency_window-1) × per_dispatch_tokens`. The in-scheduler
      // re-check observes budget mutations from already-completed in-flight
      // dispatches, restoring the documented overshoot bound.
      const denied = budgetError('entry');
      if (denied) return rejectThroughPauseGate(denied);
      // P5 R3 (wenshao #7): agent-count cap runs AFTER the budget gate.
      // See the reordering rationale at the top of countedDispatch.
      if (agentCount >= maxAgents) {
        return rejectThroughPauseGate(
          new WorkflowAgentCapExceededError(maxAgents),
        );
      }
      agentCount += 1;
      if (journal && journalKey !== undefined) {
        journalEntryId = String((journalAgentId += 1));
      }
      // P4b: emit dispatch-start outside the scheduler so the registry
      // sees "queued" the moment the script issued the call, not after
      // a slot frees. Symmetric agentCompleted fires after the dispatch
      // settles (success or thrown) — defensive try/catch on both so a
      // subscriber error never propagates into the script.
      const label = typeof opts.label === 'string' ? opts.label : undefined;
      const dispatchId = issueDispatchTrace(
        prompt,
        opts,
        false,
        workflowCallId,
      );
      try {
        emitter?.agentDispatched?.(label);
      } catch (e) {
        debugLogger.warn('emitter.agentDispatched threw:', e);
      }
      let completionEmitted = false;
      const emitCompletion = (error?: unknown): void => {
        if (completionEmitted) return;
        completionEmitted = true;
        const message =
          error === undefined
            ? undefined
            : error instanceof Error
              ? error.message
              : String(error);
        try {
          emitter?.agentCompleted?.(label, message);
        } catch (e) {
          debugLogger.warn('emitter.agentCompleted threw:', e);
        }
        try {
          emitter?.dispatchSettled?.(dispatchId, message, Date.now());
        } catch (e) {
          debugLogger.warn('emitter.dispatchSettled threw:', e);
        }
      };
      return scheduler
        .run(async () => {
          try {
            assertExecutionOpen();
            try {
              emitter?.dispatchStarted?.(dispatchId, Date.now());
            } catch (e) {
              debugLogger.warn('emitter.dispatchStarted threw:', e);
            }
            // P5 R1 (Critical #2): re-check the gate at slot-acquire time so
            // queued thunks see budget updates from already-completed in-
            // flight dispatches. Without this, the entry gate above is
            // bypassed by `parallel()` (all N thunks fire-check-queue in one
            // microtask burst with spent=0).
            const slotError = budgetError('slot-acquire');
            if (slotError) throw slotError;
            if (
              journal &&
              journalKey !== undefined &&
              journalEntryId !== undefined
            ) {
              journal
                .append({
                  type: 'started',
                  key: journalKey,
                  agentId: journalEntryId,
                })
                .catch((e) =>
                  debugLogger.warn(`journal started-append failed: ${e}`),
                );
            }
            if (respawnLine) {
              parentSandboxRef.current?.appendLog(respawnLine);
              try {
                emitter?.resumeRespawn?.(respawnLine);
              } catch (e) {
                debugLogger.warn('emitter.resumeRespawn threw:', e);
              }
            }
            if (schemaError !== undefined) {
              throw new Error(schemaError);
            }
            // Retry keys describe the script call, not this start's default.
            const result = await this.dispatch(
              prompt,
              req.defaultModel &&
                opts.model === undefined &&
                opts.agentType === undefined
                ? { ...opts, model: req.defaultModel }
                : opts,
              dispatchId,
              (line) => {
                if (executionClosed || signal?.aborted) return;
                parentSandboxRef.current?.appendLog(line);
                emitter?.logAppended?.(line, true);
              },
            );
            emitCompletion();
            // P6: append the live result to the journal so a later resume
            // serves it from cache. Only JSON-serializable results are
            // resumable; a non-serializable result is skipped (the next
            // resume re-runs that dispatch live). Fire-and-forget — a
            // journal write failure must not fail the dispatch.
            if (!executionClosed && journal && journalKey !== undefined) {
              journal
                .append({
                  type: 'result',
                  key: journalKey,
                  agentId: journalEntryId ?? '',
                  result,
                })
                .catch((e) =>
                  debugLogger.warn(`journal result-append failed: ${e}`),
                );
            }
            // P5: re-snapshot the budget after successful completion so the
            // registry sees the cumulative spent. The dispatch's onTokens
            // callback (when wired) has already called budget.recordSpent
            // before this point. Skipped when no budget — there is nothing
            // for the registry to mirror.
            if (budget) {
              try {
                emitter?.budgetUpdated?.(...runBudgetFigures(budget));
              } catch (e) {
                debugLogger.warn('emitter.budgetUpdated threw:', e);
              }
            }
            return result;
          } catch (err) {
            emitCompletion(err);
            // P5 R3 (bot #1): the dispatch's reportTokens runs in a
            // `finally` (R3 #6), so `budget.spent()` advances even when
            // the dispatch throws. Mirror that mutation to the registry
            // via `budgetUpdated` here, otherwise:
            //  (a) `entry.tokensSpent` (UI) and `budget.spent()` (host)
            //      diverge — a failed dispatch's burn is invisible in
            //      the dialog, and
            //  (b) after R2 #12 dropped `safeEmitUpdate` from
            //      `agentCompleted`, the error arm produces ZERO UI
            //      re-renders, freezing the agent counter until the
            //      next success.
            if (budget) {
              try {
                emitter?.budgetUpdated?.(...runBudgetFigures(budget));
              } catch (e) {
                debugLogger.warn('emitter.budgetUpdated threw:', e);
              }
            }
            // Journal only an admitted agent's own failure. Run-level limits
            // and cancellation leave the call interrupted, not failed.
            if (
              journal &&
              journalKey !== undefined &&
              !executionClosed &&
              !signal?.aborted &&
              !isWorkflowRunLevelError(err)
            ) {
              journal
                .append({
                  type: 'failed',
                  key: journalKey,
                  agentId: journalEntryId ?? '',
                })
                .catch((e) =>
                  debugLogger.warn(`journal failed-append failed: ${e}`),
                );
            }
            if (
              executionClosed ||
              signal?.aborted ||
              isWorkflowRunLevelError(err)
            ) {
              throw err;
            }
            // Every other rejection belongs to this admitted agent. Settle it
            // here so sequential and fan-out calls share one contract even
            // for failures that predate WorkflowAgentFailedError markers.
            if (isWorkflowAgentFailedError(err)) {
              debugLogger.warn(
                `[Workflow] agent settled to null (${err.kind}): ${err.message}`,
              );
            } else {
              debugLogger.warn(
                `[Workflow] agent settled to null: ${extractErrorMessage(err)}`,
              );
            }
            return null;
          }
        })
        .then(
          // Resolve even if the gate aborts: a successful dispatch must not
          // turn into a teardown rejection — for a fire-and-forget call the
          // script never attached a handler, so the rejection would surface
          // as a spurious process-level unhandledRejection alarm on a
          // correctly-cancelled run.
          (result) =>
            scheduler.waitUntilRunning().then(
              () => result,
              () => result,
            ),
          (error) => {
            // A queued job can be rejected by scheduler abort without ever
            // invoking its thunk. Settle the issued counter here as well;
            // emitCompletion's latch keeps dispatch/slot failures exactly-once.
            emitCompletion(error);
            return scheduler.waitUntilRunning().then(
              () => {
                throw error;
              },
              () => {
                throw error;
              },
            );
          },
        );
    };

    const parallelImpl = makeParallelImpl(signal, dependencyContext);
    const pipelineImpl = makePipelineImpl(signal, dependencyContext);

    // P-nested: build the host-side `workflow(nameOrRef, args)` impl. Only
    // wired at the top level (when a resolver is provided). The nested
    // sandbox shares THIS run's countedDispatch (so agentCount cap + budget
    // gate are global across parent + nested), the same concurrency window
    // (every leaf dispatch closes over the shared scheduler),
    // the same budget, and the same emitter (nested phase()/log() and token
    // spend roll into the same registry entry). Crucially the nested sandbox
    // is created WITHOUT a `workflow` impl — that throws on a second-level
    // `workflow()` call, enforcing the single-level nesting limit.
    let workflowCallCount = 0;
    const recordCall = (call: WorkflowCallTrace): void => {
      try {
        emitter?.workflowCallUpdated?.({ ...call });
      } catch (error) {
        debugLogger.warn('emitter.workflowCallUpdated threw:', error);
      }
    };
    const resolveSavedWorkflow = req.resolveSavedWorkflow;
    const workflowImpl = resolveSavedWorkflow
      ? async (
          nameOrRef: string | { scriptPath: string },
          nestedArgs: unknown,
          stepId?: string,
        ): Promise<unknown> => {
          const call: WorkflowCallTrace = {
            id: `workflow-call-${++workflowCallCount}`,
            ...(stepId !== undefined
              ? { stepId: readWorkflowStepId(stepId) }
              : {}),
            ...(typeof nameOrRef === 'string'
              ? { workflowName: nameOrRef }
              : {}),
            status: 'running',
            startedAt: Date.now(),
          };
          const recorded = workflowCallCount <= MAX_WORKFLOW_CALL_TRACES;
          if (recorded) recordCall(call);
          else if (workflowCallCount === MAX_WORKFLOW_CALL_TRACES + 1) {
            try {
              emitter?.workflowCallsTruncated?.();
            } catch (error) {
              debugLogger.warn('emitter.workflowCallsTruncated threw:', error);
            }
          }
          let nestedSandbox: WorkflowSandbox | undefined;
          try {
            const resolved = await resolveSavedWorkflow(nameOrRef);
            if (resolved.name) call.workflowName = resolved.name;
            nestedSandbox = createWorkflowSandbox({
              args: nestedArgs,
              runId,
              // Each sandbox closes over its own call, including parallel and cached dispatches.
              dispatch: (prompt, opts) =>
                countedDispatch(prompt, opts, call.id),
              parallel: parallelImpl,
              pipeline: pipelineImpl,
              abortOnTimeout: req.abortOnTimeout,
              emitter,
              budget,
              scheduler,
              // No workflow implementation: preserve single-level nesting.
            });
            const result = await nestedSandbox.run(resolved.script);
            call.status = signal?.aborted ? 'cancelled' : 'completed';
            return result;
          } catch (error) {
            call.status = signal?.aborted ? 'cancelled' : 'failed';
            try {
              const message =
                typeof error === 'string'
                  ? error
                  : error && typeof error === 'object'
                    ? Object.getOwnPropertyDescriptor(error, 'message')?.value
                    : undefined;
              if (typeof message === 'string') call.error = message;
            } catch {
              // Observing an error must not replace the original rejection.
            }
            throw error;
          } finally {
            call.endedAt = Date.now();
            if (recorded) recordCall(call);
            for (const line of nestedSandbox?.getLogs() ?? []) {
              parentSandboxRef.current?.appendLog(line);
            }
          }
        }
      : undefined;

    const sandbox = createWorkflowSandbox({
      args: req.args,
      maxWallClockMs: req.maxWallClockMs,
      runId,
      dispatch: countedDispatch,
      parallel: parallelImpl,
      pipeline: pipelineImpl,
      workflow: workflowImpl,
      abortOnTimeout: req.abortOnTimeout,
      emitter,
      budget,
      scheduler,
    });
    parentSandboxRef.current = sandbox;
    try {
      let result: unknown;
      try {
        result = await dependencyContext.run({ tails: [] }, () =>
          sandbox.run(req.script),
        );
      } finally {
        executionClosed = true;
        await replayBarrier;
      }
      return {
        runId,
        result,
        phases: sandbox.getPhases(),
        logs: sandbox.getLogs(),
        meta: sandbox.getMeta(),
      };
    } catch (err) {
      // T19 (PR #4732 R1): preserve phases and logs accumulated before the
      // script failed so the caller can surface them in the error display.
      // We only carry primitive strings across the boundary — no host-realm
      // Error instance — to avoid reintroducing the T1 escape vector.
      //
      // Cross-realm `instanceof Error` is false for vm-realm Error objects,
      // so duck-type on `.message` instead. `String(vmError)` would coerce
      // to "Error: <msg>" which is the wrong shape for a clean message.
      throw new WorkflowExecutionError(
        extractErrorMessage(err),
        sandbox.getPhases(),
        sandbox.getLogs(),
        sandbox.getMeta(),
      );
    }
  }
}

/**
 * Settle a batch of thunks into a position-aligned `Array<T|null>` —
 * errors-as-data: a thunk or admitted agent that rejects becomes `null` at
 * its index, never collapsing the batch.
 * `Promise.resolve().then(t)` funnels a synchronously-throwing thunk into the
 * rejection path. Cancellation and run-level dispatch gates reject the whole
 * batch because no later agent call can succeed under either condition.
 * Concurrency is bounded at the dispatch layer (scheduler.run in countedDispatch),
 * not here — so nesting a parallel()/pipeline() inside a thunk cannot deadlock.
 *
 * Abort responsiveness: this function awaits `Promise.allSettled` which only
 * settles after every thunk settles. That is NOT a long wait in practice
 * because the dispatch signal (workflow-orchestrator.ts countedDispatch +
 * createProductionDispatch) is threaded through to `subagent.execute(ctx,
 * signal)`, so each in-flight thunk reacts to abort and rejects promptly. The
 * scheduler's separate `addEventListener('abort')` listener drains the
 * not-yet-started queued thunks instantly. So the apparent "wait for all to
 * complete" is in reality "wait for all to reach an abort-aware rejection",
 * which fires immediately after the signal — not after each subagent's full
 * 10-min internal timeout.
 */
async function settleToNullArray(
  thunks: Array<() => Promise<unknown>>,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const settled = await Promise.allSettled(
    thunks.map((t) => Promise.resolve().then(t)),
  );
  // Use DOMException('AbortError') for consistency with the scheduler's
  // abort path so HOST-side callers seeing this rejection directly can
  // classify it via isAbortError() (utils/errors.ts). NOTE: this name is
  // NOT preserved across the vm boundary — vmAsync (workflow-sandbox.ts)
  // re-throws the script-visible rejection as a fresh vm-realm `new
  // Error(msg)`, and the orchestrator's outer catch then wraps it as
  // WorkflowExecutionError. So isAbortError() at the WorkflowTool layer
  // returns false either way; the DOMException is purely a host-internal
  // consistency choice, not a script-observable one.
  if (signal?.aborted)
    throw new DOMException('Workflow run aborted.', 'AbortError');
  const visitedReasons = new WeakSet<object>();
  const findRunFailureReason = (reason: unknown): unknown | undefined => {
    if (reason === null || typeof reason !== 'object') return undefined;
    if (visitedReasons.has(reason)) return undefined;
    visitedReasons.add(reason);
    try {
      if ((reason as { __wfRunFailure?: unknown }).__wfRunFailure === true) {
        return reason;
      }
      const errors = (reason as { errors?: unknown })?.errors;
      if (!Array.isArray(errors)) return undefined;
      for (const error of errors) {
        const runFailure = findRunFailureReason(error);
        if (runFailure !== undefined) return runFailure;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  for (const result of settled) {
    if (result.status !== 'rejected') continue;
    const runFailure = findRunFailureReason(result.reason);
    if (runFailure !== undefined) throw runFailure;
  }
  // Errors-as-data: a rejected thunk becomes null at its index. Log the
  // discarded rejection reason at debug level so operators investigating a
  // workflow that returned unexpected nulls can disambiguate between (a) a
  // dispatch failure (rate limit / model outage), (b) a pipeline stage
  // exception, and (c) a non-JSON-serializable thunk
  // return — all of which surface as the same `null` to the script by
  // design. The log line is the only operator-side signal of which path
  // fired; the contract to the script stays opaque.
  return settled.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    const reason = r.reason as { message?: unknown };
    debugLogger.warn(
      `Workflow thunk at index ${i} rejected: ${String(reason?.message ?? r.reason)}`,
    );
    return null;
  });
}

/**
 * Build the host-side `parallel(thunks)` impl. Each thunk is a vm-realm
 * function whose agent() calls throttle through the per-run concurrency window
 * at the dispatch layer. A thunk that rejects, or resolves to a non-JSON-
 * serializable value, becomes `null` at its index (errors-as-data). `parallel()`
 * itself rejects when given invalid arguments (non-array, more than
 * `WORKFLOW_BATCH_LIMIT` thunks, non-function element) before any thunk
 * runs, when the run is aborted, or when a token/agent-cap or container
 * policy gate refuses a dispatch. The sandbox wrapper revives the result array
 * into the vm realm (per-element JSON round-trip) — this host array never
 * reaches the script directly.
 */
function makeParallelImpl(
  signal: AbortSignal | undefined,
  dependencyContext: AsyncLocalStorage<{ tails: string[] }>,
): (thunks: Array<() => Promise<unknown>>) => Promise<unknown[]> {
  return (thunks) => {
    if (!Array.isArray(thunks)) {
      return Promise.reject(
        new Error(
          'parallel() expects an array of thunks (functions returning promises).',
        ),
      );
    }
    let batch: unknown[];
    try {
      batch = snapshotBatch('parallel() thunks', thunks);
    } catch (error) {
      return Promise.reject(error);
    }
    for (let i = 0; i < batch.length; i++) {
      if (typeof batch[i] !== 'function') {
        return Promise.reject(
          new Error(
            'parallel() expects an array of functions, not values — wrap each ' +
              'call: parallel([() => agent(...), () => agent(...)]).',
          ),
        );
      }
    }
    const parent = dependencyContext.getStore();
    const inheritedTails = parent?.tails ?? [];
    const branches = (batch as Array<() => Promise<unknown>>).map((thunk) => {
      const store = { tails: [...inheritedTails] };
      return {
        store,
        thunk: () => dependencyContext.run(store, thunk),
      };
    });
    return settleToNullArray(
      branches.map(({ thunk }) => thunk),
      signal,
    ).then((result) => {
      if (parent && branches.length > 0) {
        parent.tails = mergeFanoutTails(
          parent.tails,
          inheritedTails,
          branches.flatMap(({ store }) => store.tails),
        );
      }
      return result;
    });
  };
}

/**
 * Build the host-side `pipeline(items, ...stages)` impl as parallel-of-chains.
 *
 * Each item becomes one chain that runs the stages in sequence — staggered,
 * with NO barrier between stages, so item A can be in stage 3 while item B is
 * still in stage 1. Stage callbacks receive `(prev, item, idx)`; the first
 * stage's `prev` is the item itself. An ordinary stage error, a `null`, or a
 * non-JSON-serializable value drops that item to `null` and skips its remaining
 * stages, leaving other items unaffected. A token/agent-cap refusal rejects
 * the batch. Items and stages are each bounded by `WORKFLOW_BATCH_LIMIT`; a
 * longer list rejects the call before any stage runs. Concurrency is bounded
 * at the dispatch layer, and the result array shares parallel()'s
 * per-element vm-realm revival.
 */
function makePipelineImpl(
  signal: AbortSignal | undefined,
  dependencyContext: AsyncLocalStorage<{ tails: string[] }>,
): (
  items: unknown[],
  ...stages: Array<
    (prev: unknown, item: unknown, idx: number) => Promise<unknown>
  >
) => Promise<unknown[]> {
  return (items, ...stages) => {
    if (!Array.isArray(items)) {
      return Promise.reject(
        new Error(
          'pipeline() expects an array of items as its first argument.',
        ),
      );
    }
    let batch: unknown[];
    try {
      batch = snapshotBatch('pipeline() items', items);
      snapshotBatch('pipeline() stages', stages);
    } catch (error) {
      return Promise.reject(error);
    }
    for (const s of stages) {
      if (typeof s !== 'function') {
        return Promise.reject(
          new Error(
            'pipeline() stages must be functions: ' +
              'pipeline(items, item => ..., result => ...).',
          ),
        );
      }
    }
    const parent = dependencyContext.getStore();
    const inheritedTails = parent?.tails ?? [];
    const branches = batch.map((item, idx) => {
      const store = { tails: [...inheritedTails] };
      return {
        store,
        thunk: () =>
          dependencyContext.run(store, () =>
            runPipelineChain(item, idx, stages),
          ),
      };
    });
    return settleToNullArray(
      branches.map(({ thunk }) => thunk),
      signal,
    ).then((result) => {
      if (parent && branches.length > 0) {
        parent.tails = mergeFanoutTails(
          parent.tails,
          inheritedTails,
          branches.flatMap(({ store }) => store.tails),
        );
      }
      return result;
    });
  };
}

/**
 * Copy one `parallel()` / `pipeline()` list into a host array after checking
 * its length against the batch limit. The length is read once and every later
 * loop runs over the copy, so a Proxy whose length changes, or a custom
 * iterator or `map`, cannot stretch the batch past the check. Holes stay
 * holes: the copy is shallow and keeps the input's sparse positions.
 */
function snapshotBatch(list: string, input: ArrayLike<unknown>): unknown[] {
  let length: unknown;
  try {
    length = input.length;
  } catch {
    length = undefined;
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw new Error(`${list} must be an array with a readable length.`);
  }
  if (length > WORKFLOW_BATCH_LIMIT) {
    throw new Error(describeOversizedBatch(list, length));
  }
  const batch: unknown[] = new Array(length);
  for (let i = 0; i < length; i++) {
    if (i in input) batch[i] = input[i];
  }
  return batch;
}

function mergeFanoutTails(
  currentParentTails: readonly string[],
  inheritedTails: readonly string[],
  branchTails: readonly string[],
): string[] {
  const inherited = new Set(inheritedTails);
  // A dispatching branch always ends on its fresh dispatch id; a branch that
  // never dispatched still carries its inherited seed. Merging that seed back
  // would re-inject ancestor ids as redundant transitive dependsOn edges —
  // unless no branch dispatched at all, where the inherited tails must pass
  // through unchanged (same contract as an empty fan-out).
  const newBranchTails = branchTails.filter((tail) => !inherited.has(tail));
  const merged =
    newBranchTails.length > 0
      ? [
          ...newBranchTails,
          ...currentParentTails.filter((tail) => !inherited.has(tail)),
        ]
      : currentParentTails;
  return Array.from(new Set(merged));
}

/**
 * Run one item through every stage in order. `null` is the universal drop
 * sentinel: a stage that returns `null` (or throws — surfaced as a rejection
 * that the batch maps to `null`) short-circuits the rest of the chain.
 */
async function runPipelineChain(
  item: unknown,
  idx: number,
  stages: Array<
    (prev: unknown, item: unknown, idx: number) => Promise<unknown>
  >,
): Promise<unknown> {
  let prev: unknown = item;
  for (const stage of stages) {
    if (prev === null) break;
    prev = await stage(prev, item, idx);
  }
  return prev;
}

/**
 * Duck-typed message extraction. `instanceof Error` is realm-local; vm-realm
 * Errors raised inside the sandbox are NOT instances of host Error from the
 * orchestrator's perspective, so the standard `err instanceof Error ?
 * err.message : String(err)` pattern produces "Error: msg" via toString().
 * This helper falls back to the .message property regardless of realm.
 */
function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message: unknown }).message;
    if (typeof m === 'string') return m;
    return String(m);
  }
  return String(err);
}
