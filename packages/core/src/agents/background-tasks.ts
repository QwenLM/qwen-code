/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview BackgroundTaskRegistry — tracks background (async) sub-agents
 * and, with `isBackgrounded: false`, the currently-running synchronous
 * sub-agents whose UI is routed through the same pill+dialog while the
 * parent turn waits on them. Both share the registry (and the dialog
 * wiring) but differ in lifecycle:
 *
 * - `isBackgrounded: true` entries persist across turns, emit a
 *   `<task-notification>` on terminal status (the parent's only return
 *   channel), and contribute to `hasUnfinalizedTasks()` so headless callers
 *   keep their loop alive.
 * - `isBackgrounded: false` entries live for the duration of the parent's
 *   tool-call, are unregistered as soon as `execute()` returns, deliver
 *   their result through the normal tool-result channel (no XML envelope),
 *   and don't participate in the headless holdback.
 */

import {
  AGENT_TOOL_MAX_OUTPUT_CHARS,
  buildTranscriptMarker,
} from '../tools/agent/transcript-marker.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import {
  escapeXml,
  escapeXmlTailWithinBudget,
  escapeXmlWithinBudget,
} from '../utils/xml.js';
import { patchAgentMeta } from './agent-transcript.js';
import { runOutsideAgentContext } from './runtime/agent-context.js';
import {
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentApprovalResolvedEvent,
  type AgentEventEmitter,
} from './runtime/agent-events.js';
import type { AgentExternalInput } from './runtime/agent-types.js';
import type { TaskBase, TaskRegistration, TaskStatus } from './tasks/types.js';

const debugLogger = createDebugLogger('BACKGROUND_TASKS');

const MAX_DESCRIPTION_LENGTH = 40;
/**
 * Cap on each agent's rolling `recentActivities` buffer. Exported so UI
 * consumers that render the buffer (e.g. the detail dialog's Progress
 * section) can bound their display to the same value instead of
 * hardcoding a coincidentally-equal number.
 */
export const MAX_RECENT_ACTIVITIES = 10;
export const DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS = 10;
export const BACKGROUND_AGENT_CONCURRENCY_ENV =
  'QWEN_CODE_MAX_BACKGROUND_AGENTS';

function normalizeBackgroundApprovalOutcome(
  outcome: Parameters<BackgroundApproval['respond']>[0],
  confirmationDetails: BackgroundApproval['confirmationDetails'],
): Parameters<BackgroundApproval['respond']>[0] {
  if (
    outcome === ToolConfirmationOutcome.ProceedAlways ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysProject ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysUser ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysServer ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysTool
  ) {
    if (
      confirmationDetails.type === 'plan' &&
      outcome === ToolConfirmationOutcome.ProceedAlways
    ) {
      return outcome;
    }
    return ToolConfirmationOutcome.Cancel;
  }
  return outcome;
}

export function resolveMaxConcurrentBackgroundAgents(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[BACKGROUND_AGENT_CONCURRENCY_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS;
  }

  // Parse through the shared helper so only plain decimal integers are
  // accepted; Number() alone would let "0x10"/"1e2"/"1.0" slip through.
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${BACKGROUND_AGENT_CONCURRENCY_ENV}=${JSON.stringify(raw)}, ` +
        `using default (${DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS})`,
    );
    return DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS;
  }

  return parsed;
}

export const MAX_CONCURRENT_BACKGROUND_AGENTS =
  resolveMaxConcurrentBackgroundAgents();

/**
 * Normalize the `agents.maxParallelAgentsByModel` setting into a clean
 * model-ID → cap map. Drops entries whose key is blank or whose value is not
 * a positive integer (mirrors the validation the global cap goes through) so
 * a malformed settings file degrades to "no per-model cap" rather than
 * throwing at construction.
 */
function normalizePerModelConcurrency(
  raw: ReadonlyMap<string, number> | Record<string, number> | undefined,
): Map<string, number> {
  const result = new Map<string, number>();
  if (!raw) {
    return result;
  }
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [model, value] of entries) {
    const key = model?.trim();
    if (!key) {
      continue;
    }
    if (!Number.isInteger(value) || value < 1) {
      debugLogger.warn(
        `Invalid maxParallelAgentsByModel[${JSON.stringify(model)}]=` +
          `${JSON.stringify(value)}; ignoring (must be a positive integer).`,
      );
      continue;
    }
    result.set(key, value);
  }
  return result;
}

/**
 * Cap on how many fully-finalized terminal entries (those that have
 * already emitted their terminal `task-notification`) the registry
 * retains. Without this cap, every short-lived background subagent
 * leaves a row in the Background tasks dialog and pill forever,
 * crowding out the running entries the user actually opened the
 * dialog to find. Mirrors the rationale + retention pattern in
 * `MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS` and
 * `BackgroundShellRegistry.MAX_RETAINED_TERMINAL_SHELLS`.
 *
 * Entries that are still `running`, `paused`, or `cancelled` but
 * not yet notified are NEVER evicted — pruning a not-yet-notified
 * cancelled entry would break the SDK contract that every
 * `register` pairs with exactly one terminal `task-notification`.
 */
export const MAX_RETAINED_TERMINAL_AGENTS = 32;

// Grace period after cancel() before emitting a fallback cancelled
// notification. The natural handler (bgBody) almost always settles and
// emits the terminal notification with the real partial result well
// within this window; the timeout only fires for pathological tools
// that ignore AbortSignal. Must be long enough that normal scheduler
// unwind wins the race, short enough that a stuck headless wait loop
// doesn't feel hung.
const CANCEL_GRACE_MS = 5000;

/**
 * Outcome used to auto-reject a parked approval that can no longer be
 * answered (the agent terminated, or the entry was gone when the event
 * arrived). `Cancel` resolves the parked tool call as denied so the
 * agent's reasoning loop unblocks instead of hanging.
 */
const REJECTED_OUTCOME = ToolConfirmationOutcome.Cancel;

/**
 * Single source of truth for the human-facing label of a background
 * entry. Shared by the notification payload (model-facing) and the TUI
 * dialog (user-facing) so the two surfaces never drift.
 *
 * When `includePrefix` is true (default), returns `subagentType: desc`;
 * when false, returns the bare truncated description — used where the
 * subagent type is already rendered separately (e.g. the dialog header).
 */
export function buildBackgroundEntryLabel(
  entry: { description: string; subagentType?: string },
  options: { includePrefix?: boolean } = {},
): string {
  const { includePrefix = true } = options;
  let raw = entry.description;
  if (
    entry.subagentType &&
    raw.toLowerCase().startsWith(entry.subagentType.toLowerCase() + ':')
  ) {
    raw = raw.slice(entry.subagentType.length + 1).trimStart();
  }
  const truncated =
    raw.length > MAX_DESCRIPTION_LENGTH
      ? raw.slice(0, MAX_DESCRIPTION_LENGTH - 1) + '\u2026'
      : raw;
  return includePrefix && entry.subagentType
    ? `${entry.subagentType}: ${truncated}`
    : truncated;
}

/**
 * A result as its `<result>` element carries it: whole when it fits the
 * budget, otherwise its end after a line naming the transcript that holds
 * the whole text — the shape the foreground path gives an oversized result.
 * Without a transcript path nothing is cut, since nothing else would hold
 * the dropped start; with a transcript a record failed to reach, the start
 * and the end are kept instead, since the file cannot be counted on.
 */
function notificationResultXml(
  text: string,
  outputFile: string,
  transcriptFailed: boolean,
): string {
  const whole = escapeXmlWithinBudget(text, AGENT_TOOL_MAX_OUTPUT_CHARS);
  if (!whole.truncated) return whole.text;
  if (!outputFile) return escapeXml(text);
  if (transcriptFailed) return startAndEnd(text, AGENT_TOOL_MAX_OUTPUT_CHARS);
  const marker = escapeXml(buildTranscriptMarker(outputFile));
  const tail = escapeXmlTailWithinBudget(
    text,
    AGENT_TOOL_MAX_OUTPUT_CHARS - marker.length,
  ).text;
  return marker + tail;
}

const ERROR_RESULT_PREFIX = 'Error: ';

/** Sits between the kept start and end of a long text, inside the budget. */
const TRUNCATION_SEPARATOR = '\n...[truncated]...\n';

/**
 * The start and the end of a text too long for `budget`, in the 1 : 4 split
 * the repository's other model-facing truncators use.
 */
function startAndEnd(text: string, budget: number): string {
  const room = budget - TRUNCATION_SEPARATOR.length;
  const head = escapeXmlWithinBudget(text, Math.floor(room / 5)).text;
  const tail = escapeXmlTailWithinBudget(text, room - head.length).text;
  return head + TRUNCATION_SEPARATOR + tail;
}

/**
 * An error as its `<result>` element carries it, prefix included in the
 * budget: whole when it fits, otherwise its start and its end in the 1 : 4
 * split the repository's other model-facing truncators use. An error is read
 * by its start, where the reason is, and it can end with what a crashed
 * agent left behind (a preserved worktree). No file holds a thrown error's
 * text, so there is nothing to point to; the registry entry keeps it whole.
 */
function notificationErrorXml(text: string): string {
  const budget = AGENT_TOOL_MAX_OUTPUT_CHARS - ERROR_RESULT_PREFIX.length;
  const whole = escapeXmlWithinBudget(text, budget);
  if (!whole.truncated) return ERROR_RESULT_PREFIX + whole.text;
  return ERROR_RESULT_PREFIX + startAndEnd(text, budget);
}

// Subagent-produced strings (description, result, error) can contain `<`,
// `>`, or literal `</task-notification>` — without escaping, a subagent
// summarizing HTML or another agent's notification could close the
// envelope early and forge sibling tags (e.g. a faked <status>) that the
// parent model would treat as trusted metadata. Use the shared helper.

/**
 * @deprecated Use `TaskStatus` from `./tasks/types.js`. Kept as a one-release
 * alias so existing consumers (notably `nonInteractiveCli.ts`) compile
 * unchanged; the underlying union is identical.
 */
export type BackgroundTaskStatus = TaskStatus;

export interface AgentCompletionStats {
  totalTokens: number;
  outputTokens: number;
  toolUses: number;
  durationMs: number;
}

/**
 * A tool call from a background agent that is parked waiting for the user
 * to approve or reject it from the parent session's UI ("permission
 * bubbling"). Without this, a background agent whose `approvalMode` still
 * requires confirmation for some call would be auto-denied — defeating the
 * point of backgrounding. The entry holds everything the shared
 * confirmation component needs to render plus the `respond` callback that
 * resumes the parked tool call.
 *
 * `confirmationDetails` deliberately omits `onConfirm` (the runtime owns
 * that via `respond`) — the UI renders the rest and calls `respond` with
 * the chosen outcome.
 */
export interface BackgroundApproval {
  /** Tool-call id the approval belongs to. */
  callId: string;
  /** Tool name (e.g. `Shell`) — drives the row/notification label. */
  name: string;
  /** Render-friendly one-line description of the call. */
  description: string;
  /** Everything the confirmation UI needs except the owned `onConfirm`. */
  confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
  /** Resolve the parked call with the user's outcome. */
  respond: AgentApprovalRequestEvent['respond'];
  /** Emission timestamp (ms) — newest-first ordering in the UI. */
  at: number;
  /**
   * Set ONLY for approvals bridged from a NESTED agent onto this entry
   * (see AgentTool's nested approval bridge): the nested runtime's
   * subagentId (`<name>-<suffix>`), so the UI can say which descendant is
   * actually waiting. Undefined for the entry's own approvals — the
   * runtime id and the registry agentId use different suffixes, so
   * comparing them cannot distinguish own from nested; the bridge caller
   * declares it instead.
   */
  subagentId?: string;
}

/**
 * A compact record of a recent tool invocation — drives the Progress
 * section of the detail dialog. The Agent tool maintains a rolling
 * buffer of these on each background entry by subscribing to the
 * subagent's event emitter.
 */
export interface BackgroundActivity {
  /** Tool name (e.g. `Bash`, `Read`). */
  name: string;
  /** Short one-line description — the tool's own render-friendly summary. */
  description: string;
  /** Emission timestamp (ms). */
  at: number;
  /** Present for a timeout notice that should disappear when the call settles. */
  pendingToolCallId?: string;
}

/**
 * A tool call a foreground agent is waiting on through the parent session's
 * inline confirmation prompt. Display-only: unlike {@link BackgroundApproval}
 * it carries no `respond`, because the prompt is answered inline, not from
 * the Background tasks dialog.
 */
export interface InlineApprovalNotice {
  /** Tool-call id the prompt belongs to. */
  callId: string;
  /** Tool name (e.g. `grep_search`). */
  name: string;
  /** Render-friendly one-line description of the call. */
  description: string;
  /** Emission timestamp (ms). */
  at: number;
}

/** `entry` is the foreground agent that waits. */
export type InlineApprovalListener = (
  event: AgentApprovalRequestEvent,
  entry: AgentTask,
) => void;

/**
 * Agent kind of `TaskState`. Tracks one running subagent — either a
 * synchronous foreground run (`isBackgrounded: false`, awaited by the
 * parent's tool-call) or an async background run (`isBackgrounded: true`,
 * persists across turns and emits a terminal `<task-notification>`).
 *
 * Carries the shared `TaskBase` envelope plus agent-specific state:
 * subagent config, prompt, stats, recent activity buffer, persisted
 * sidecar metadata path, message queue, and resume hooks.
 */
export interface AgentTask extends TaskBase {
  sourceTurnId?: string;
  kind: 'agent';
  /**
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   */
  agentId: string;
  subagentType?: string;
  /**
   * Concrete model ID this agent runs with (resolved from the subagent's
   * model selector at launch time). Used to enforce per-model concurrency
   * caps (`agents.maxParallelAgentsByModel`); undefined when the model
   * could not be resolved, in which case a background entry is bounded only
   * by the global cap (foreground per-model claims are keyed by their own
   * resolved model and excluded from the global budget).
   */
  model?: string;
  /**
   * AgentId of the sub-agent that spawned this one; null when launched
   * from the top-level session. Drives the nested-agent tree display in
   * the LiveAgentPanel and BackgroundTasksDialog. Mirrors
   * `AgentMeta.parentAgentId`.
   */
  parentAgentId?: string | null;
  /**
   * Display name (`subagentType`) of the spawning sub-agent, captured at
   * registration time. Display-only: lets the orphan annotation
   * ("· from <parent>") survive the parent's eviction from the registry.
   */
  parentName?: string;
  /**
   * Launch depth (0-based; 0 = spawned by the top-level session). Same
   * value as `AgentMeta.depth` / `childLaunchDepth()`. User-facing level
   * = depth + 1.
   */
  depth?: number;
  /**
   * True if the task is running asynchronously (parent has moved on, the
   * task persists across turns and emits a terminal XML notification).
   * False if the parent's tool-call is synchronously awaiting it; the
   * result is delivered through the normal tool-result channel and no
   * XML envelope fires. Replaces the older `flavor: 'foreground' |
   * 'background'` discriminator — same binary fact, named after the
   * question every read site asks.
   */
  isBackgrounded: boolean;
  /** The live run has its own working directory and survives session relocation. */
  workspacePinned?: boolean;
  status: TaskStatus;
  result?: string;
  error?: string;
  /**
   * True when a cancelled task's `result` is the text of an error it threw,
   * not text it produced. No transcript holds a thrown error, so the task
   * notification keeps its start and its end instead of pointing at a
   * transcript.
   */
  resultIsError?: boolean;
  /**
   * True when a record of the run failed to reach the agent's transcript, so
   * the file cannot be counted on for the start a long result drops: the
   * task notification then keeps the start and the end instead of naming it.
   */
  transcriptFailed?: boolean;
  /**
   * Present when the task cannot accept input or be continued, including
   * one-shot executors and paused tasks blocked from recovery.
   */
  resumeBlockedReason?: string;
  /**
   * Asked once, as the terminal notification is built: text the session
   * adds to it for the model, outside the agent's own result, or undefined.
   */
  notificationFollowUp?: () => string | undefined;
  /**
   * Present when `send_message` must not reach the running task, though
   * its own inputs (a Monitor it started) still do.
   */
  messagesBlockedReason?: string;
  stats?: AgentCompletionStats;
  toolUseId?: string;
  /**
   * The original user-supplied prompt for the background task. Surfaced
   * verbatim in the detail dialog's Prompt section. Optional because
   * resume-restored entries may not have it.
   */
  prompt?: string;
  /**
   * Rolling buffer (newest last, capped at MAX_RECENT_ACTIVITIES) of
   * recent tool invocations by this agent. Feeds the detail dialog's
   * Progress section. Replaced as a new array each time an activity is
   * appended so reference-based change detection works. Optional:
   * callers may register without providing it, and `appendActivity`
   * initializes the array lazily.
   */
  recentActivities?: readonly BackgroundActivity[];
  /**
   * Tool calls this background agent has parked awaiting user approval
   * (permission bubbling). Empty/absent unless the agent opted into
   * bubbling AND a tool call reached `awaiting_approval`. Each is answered
   * via its `respond` callback; answering removes it from this list.
   * Newest last, mirroring `recentActivities`.
   */
  pendingApprovals?: readonly BackgroundApproval[];
  /**
   * Tool calls this FOREGROUND agent is waiting on through the parent
   * session's inline confirmation prompt, newest last. Display-only, so
   * the live panel can say the agent is waiting for approval instead of
   * showing its last activity as if it were still running. Set by
   * {@link BackgroundTaskRegistry.trackInlineApprovals}.
   */
  inlineApprovals?: readonly InlineApprovalNotice[];
  /** Absolute path to the agent's sidecar metadata file. */
  metaPath?: string;
  /**
   * Inputs queued for delivery between tool rounds.
   * Strings are parent `send_message` payloads; notification objects are
   * owner-routed Monitor notifications.
   */
  pendingMessages?: AgentExternalInput[];
  /**
   * Persisted sidecar status to write when the current cancellation settles.
   * Explicit user cancellation uses `cancelled`; shutdown interruption keeps
   * `running` so `/resume` can recover the work later.
   */
  persistedCancellationStatus?: Extract<TaskStatus, 'running' | 'cancelled'>;
}

/**
 * @deprecated Renamed to `AgentTask`. Kept as a one-release type alias for
 * external SDK consumers; will be removed in the release after PR 2 lands.
 */
export type BackgroundTaskEntry = AgentTask;

/**
 * Shape callers pass to {@link BackgroundTaskRegistry.register}; the
 * registry derives the shared `TaskBase` envelope (`id`, `kind`,
 * `outputOffset`, `notified`) from these and the surrounding context.
 * `outputFile` is required here because every agent run reserves a JSONL
 * transcript path at registration.
 */
export type AgentTaskRegistration = TaskRegistration<AgentTask>;

export interface BackgroundTaskRegisterOptions {
  suppressRegisterCallback?: boolean;
  preserveNotificationState?: boolean;
  slotReservation?: BackgroundSlotReservation;
}

export interface NotificationMeta {
  sourceTurnId?: string;
  agentId: string;
  status: TaskStatus;
  stats?: AgentCompletionStats;
  toolUseId?: string;
  todoWorkChainId?: string;
  label?: string;
}

export type BackgroundNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: NotificationMeta,
) => void;

export type BackgroundRegisterCallback = (entry: AgentTask) => void;

interface BackgroundTaskCancelOptions {
  notify?: boolean;
  persistedStatus?: Extract<TaskStatus, 'running' | 'cancelled'>;
}

/**
 * Fires on entry status transitions: `register`, `complete`, `fail`,
 * `cancel`, `finalizeCancelled`, `finalizeCancellationIfPending`,
 * `abandon`, `unregisterForeground`, and `reset`. Intentionally does
 * NOT fire on `appendActivity` so consumers that only care about the
 * roster don't re-render on every tool call a background agent makes.
 *
 * Ordering relative to the registry mutation falls into two camps:
 *   - **Keeps the entry around** (`register` / `complete` / `fail` /
 *     `cancel` / `finalizeCancelled` /
 *     `finalizeCancellationIfPending` / `abandon`): emit while the
 *     entry is still in the Map (the status field has been mutated
 *     in place to its terminal value), so a callback that re-reads
 *     `registry.get(entry.agentId)` sees the entry. Snapshot-style
 *     consumers calling `getAll()` see the new status too.
 *   - **Removes the entry** (`unregisterForeground`, `reset`):
 *     deletes from the Map BEFORE emitting so snapshot-style
 *     consumers drop the row. The `entry` arg carries the agent's
 *     last live state for log / display consumers; `registry.get`
 *     and `getAll` already reflect the deletion.
 */
export type BackgroundStatusChangeCallback = (entry?: AgentTask) => void;

/** Fires on `appendActivity` — scoped to detail-view consumers. */
export type BackgroundActivityChangeCallback = (entry: AgentTask) => void;

/**
 * Fires when a background agent's pending-approval queue changes (a tool
 * call is parked for confirmation, or a parked one is answered/cleared).
 * Distinct from `statusChange` so the footer pill and roster snapshot can
 * react to "needs approval" without re-rendering on every tool call, and
 * distinct from `activityChange` so a consumer can subscribe to approvals
 * alone. The arg carries the affected entry (with its current
 * `pendingApprovals`).
 */
export type BackgroundApprovalChangeCallback = (entry: AgentTask) => void;

export type ResidentAgentContinuationResult =
  | 'continued'
  | 'fallback'
  | 'capacity_wait'
  | 'not_completed';

/**
 * Session-scoped handle for a background agent whose runtime remains alive
 * after a completed turn. The handle is deliberately not part of AgentTask:
 * task state is serializable, while the live runtime is process-local.
 */
export interface ResidentBackgroundAgent {
  continue(input: AgentExternalInput): ResidentAgentContinuationResult;
  dispose(): void;
}

type MessageWaiter = () => void;

export interface BackgroundTaskRegistryOptions {
  maxConcurrentBackgroundAgents?: number;
  /**
   * Per-model concurrency caps keyed by concrete model ID. Each value is the
   * maximum number of top-level sub-agents (background and foreground
   * alike) that may run concurrently on that model. A model not present here
   * falls back to the global `maxConcurrentBackgroundAgents` cap for
   * background launches and is uncapped for foreground launches — list a
   * model here to bound its foreground fan-out. Useful when a model has a
   * lower concurrency capacity than the rest of the fleet.
   */
  maxConcurrentBackgroundAgentsByModel?:
    | ReadonlyMap<string, number>
    | Record<string, number>;
}

export interface BackgroundSlotReservation {
  readonly id: symbol;
  /**
   * Concrete model ID the slot was reserved for; undefined when the launch
   * path could not resolve a model. Carried so the per-model cap can be
   * checked consistently across reserve → consume → release.
   */
  readonly model?: string;
}

interface BackgroundSlotWaiter {
  readonly signal?: AbortSignal;
  /** Concrete model ID the waiter needs a slot for (per-model cap check). */
  readonly model?: string;
  /**
   * Owner whose notification should count this launch. Undefined preserves
   * the legacy behavior for callers that do not provide owner information.
   */
  readonly ownerId: string | null | undefined;
  readonly resolve: (reservation: BackgroundSlotReservation) => void;
  readonly reject: (error: Error) => void;
  readonly onAbort: () => void;
}

interface BackgroundSlotClaim {
  readonly model: string | undefined;
  /** Undefined means the caller did not opt into owner tracking. */
  readonly ownerId: string | null | undefined;
  /**
   * True for a top-level FOREGROUND launch that reserves only against the
   * per-model cap. Foreground claims are counted in the per-model tally (so
   * background and foreground share one model's cap) but excluded from the
   * global background budget, owner-scoped outstanding-launch notifications,
   * and headless liveness — none of which should treat a synchronous
   * foreground run as a background launch.
   */
  readonly foreground?: boolean;
}

const BACKGROUND_SLOT_WAIT_CANCELLED =
  'Agent launch cancelled while waiting for a background slot.';

export const FOREGROUND_MODEL_SLOT_WAIT_CANCELLED =
  'Agent launch cancelled while waiting for a model slot.';

export class BackgroundTaskRegistry {
  private readonly agents = new Map<string, AgentTask>();
  private readonly residentAgents = new Map<string, ResidentBackgroundAgent>();
  private readonly messageWaiters = new Map<string, Set<MessageWaiter>>();
  private readonly finishingAgents = new Set<string>();
  private readonly finishingWaiters = new Map<
    string,
    Set<(settled: boolean) => void>
  >();
  private readonly waitQueue: BackgroundSlotWaiter[] = [];
  // Waiters for a foreground per-model slot. Kept separate from `waitQueue`
  // because a foreground waiter is admitted on per-model headroom alone and
  // must not be gated by the global background budget that `drainWaitQueue`
  // enforces.
  private readonly foregroundWaitQueue: BackgroundSlotWaiter[] = [];
  // Maps each outstanding slot reservation to the concrete model ID and the
  // owner that initiated it. A Map rather than a Set lets concurrency checks
  // count the model while owner-scoped notifications count launches that have
  // not reached register() yet.
  private readonly reservedBackgroundSlots = new Map<
    symbol,
    BackgroundSlotClaim
  >();
  private readonly maxConcurrentBackgroundAgents: number;
  // Per-model concurrency caps keyed by concrete model ID. Empty when no
  // `agents.maxParallelAgentsByModel` is configured, in which case
  // background launches fall back to the global cap and foreground launches
  // are uncapped.
  private readonly maxConcurrentBackgroundAgentsByModel: Map<string, number>;
  private notificationCallback?: BackgroundNotificationCallback;
  private registerCallback?: BackgroundRegisterCallback;
  private statusChangeCallback?: BackgroundStatusChangeCallback;
  private activityChangeCallback?: BackgroundActivityChangeCallback;
  private approvalChangeCallback?: BackgroundApprovalChangeCallback;
  private readonly inlineApprovalListeners = new Set<InlineApprovalListener>();

  constructor(options: BackgroundTaskRegistryOptions = {}) {
    const configured =
      options.maxConcurrentBackgroundAgents ?? MAX_CONCURRENT_BACKGROUND_AGENTS;
    this.maxConcurrentBackgroundAgents =
      Number.isInteger(configured) && configured >= 1
        ? configured
        : MAX_CONCURRENT_BACKGROUND_AGENTS;
    this.maxConcurrentBackgroundAgentsByModel = normalizePerModelConcurrency(
      options.maxConcurrentBackgroundAgentsByModel,
    );
  }

  /**
   * Whether a new background agent may start. Always bounded by the global
   * cap; when `model` is given and a per-model cap is configured for it, the
   * per-model cap must also have room.
   */
  canStartBackgroundAgent(model?: string): boolean {
    if (
      this.getClaimedBackgroundSlotCount() >= this.maxConcurrentBackgroundAgents
    ) {
      return false;
    }
    const perModelCap = this.resolvePerModelCap(model);
    if (
      perModelCap !== undefined &&
      this.getClaimedBackgroundSlotCount(model) >= perModelCap
    ) {
      return false;
    }
    return true;
  }

  getMaxConcurrentBackgroundAgents(): number {
    return this.maxConcurrentBackgroundAgents;
  }

  assertCanStartBackgroundAgent(model?: string): void {
    const claimed = this.getClaimedBackgroundSlotCount();
    if (claimed >= this.maxConcurrentBackgroundAgents) {
      debugLogger.warn(
        `Background agent concurrency cap reached: ` +
          `${claimed}/${this.maxConcurrentBackgroundAgents}. ` +
          `Refusing new background agent.`,
      );
      throw new Error(
        `Cannot start background agent: maximum concurrent background agents ` +
          `(${this.maxConcurrentBackgroundAgents}) reached. Stop an existing ` +
          `agent first.`,
      );
    }
    const perModelCap = this.resolvePerModelCap(model);
    if (perModelCap !== undefined) {
      const claimedForModel = this.getClaimedBackgroundSlotCount(model);
      if (claimedForModel >= perModelCap) {
        debugLogger.warn(
          `Background per-model concurrency cap reached for ` +
            `${JSON.stringify(model)}: ${claimedForModel}/${perModelCap} ` +
            `(foreground sub-agent claims included). Refusing new background agent.`,
        );
        const foregroundClaims = this.countForegroundClaimsOnModel(model);
        const reason =
          foregroundClaims > 0
            ? `a running foreground sub-agent counts toward it. Wait for it to ` +
              `finish or stop an agent on that model first.`
            : `it is already held by running background agents. Wait for one to ` +
              `finish or stop an agent on that model first.`;
        throw new Error(
          `Cannot start background agent: the concurrency cap ` +
            `for model "${model}" (${perModelCap}) reached — ${reason}`,
        );
      }
    }
  }

  /** Configured per-model cap for `model`, or undefined when none applies. */
  resolvePerModelCap(model?: string): number | undefined {
    if (model === undefined) {
      return undefined;
    }
    return this.maxConcurrentBackgroundAgentsByModel.get(model);
  }

  async waitForBackgroundSlot(
    signal?: AbortSignal,
    model?: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation> {
    if (signal?.aborted) {
      throw new Error(BACKGROUND_SLOT_WAIT_CANCELLED);
    }
    const reservation = this.tryReserveBackgroundSlot(model, ownerId);
    if (reservation) {
      return reservation;
    }

    return new Promise<BackgroundSlotReservation>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waitQueue.indexOf(waiter);
        if (index !== -1) {
          this.waitQueue.splice(index, 1);
        }
        reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
      };
      const waiter: BackgroundSlotWaiter = {
        signal,
        model,
        ownerId,
        resolve,
        reject,
        onAbort,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  tryReserveBackgroundSlot(
    model?: string,
    ownerId?: string | null,
  ): BackgroundSlotReservation | undefined {
    if (!this.canStartBackgroundAgent(model)) {
      return undefined;
    }
    return this.reserveBackgroundSlot(model, ownerId);
  }

  /**
   * Reserve a per-model slot for a top-level FOREGROUND launch. Consults only
   * the per-model cap — never the global background budget — so a foreground
   * run is never blocked by background agents running on other models. Returns
   * `undefined` when the model has no configured cap (the caller should not
   * wait) or when the model's per-model cap is already full.
   */
  tryReserveForegroundModelSlot(
    model: string,
    ownerId?: string | null,
  ): BackgroundSlotReservation | undefined {
    const cap = this.resolvePerModelCap(model);
    if (cap === undefined) {
      return undefined;
    }
    if (this.getClaimedBackgroundSlotCount(model) >= cap) {
      return undefined;
    }
    return this.reserveBackgroundSlot(model, ownerId, true);
  }

  /**
   * Reserve a foreground per-model slot, waiting if the model's cap is full.
   * Returns `undefined` immediately when the model has no configured cap, so
   * the caller can treat "no cap" and "reserved" uniformly.
   */
  async reserveForegroundModelSlotOrWait(
    signal: AbortSignal | undefined,
    model: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation | undefined> {
    if (this.resolvePerModelCap(model) === undefined) {
      return undefined;
    }
    const immediate = this.tryReserveForegroundModelSlot(model, ownerId);
    if (immediate) {
      return immediate;
    }
    return await this.waitForForegroundModelSlot(signal, model, ownerId);
  }

  /**
   * Wait for a foreground per-model slot to free. Rejects with a
   * foreground-specific cancellation message (not the background one) so an
   * aborted foreground launch is not reported as a background-subsystem
   * failure.
   */
  async waitForForegroundModelSlot(
    signal: AbortSignal | undefined,
    model: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation> {
    if (signal?.aborted) {
      throw new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED);
    }
    const reservation = this.tryReserveForegroundModelSlot(model, ownerId);
    if (reservation) {
      return reservation;
    }
    return new Promise<BackgroundSlotReservation>((resolve, reject) => {
      const onAbort = () => {
        const index = this.foregroundWaitQueue.indexOf(waiter);
        if (index !== -1) {
          this.foregroundWaitQueue.splice(index, 1);
        }
        reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
      };
      const waiter: BackgroundSlotWaiter = {
        signal,
        model,
        ownerId,
        resolve,
        reject,
        onAbort,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.foregroundWaitQueue.push(waiter);
    });
  }

  getQueuedCount(): number {
    return this.waitQueue.length;
  }

  /** Number of foreground launches currently waiting on a per-model slot. */
  getForegroundQueuedCount(): number {
    return this.foregroundWaitQueue.length;
  }

  /**
   * Number of slots currently claimed on `model` — running background agents
   * plus outstanding foreground and background claims. Lets a caller render
   * occupancy (`claimed/cap`) rather than only queue depth when a launch is
   * blocked behind a running agent, which is the common case the queue-depth
   * text alone cannot describe.
   */
  getClaimedModelSlotCount(model: string): number {
    return this.getClaimedBackgroundSlotCount(model);
  }

  releaseBackgroundSlot(reservation: BackgroundSlotReservation): void {
    if (this.reservedBackgroundSlots.delete(reservation.id)) {
      this.drainQueues();
    }
  }

  register(
    registration: AgentTaskRegistration,
    options: BackgroundTaskRegisterOptions = {},
  ): AgentTask {
    const existing = this.agents.get(registration.agentId);
    const wasRunningBackground =
      existing?.isBackgrounded === true && existing.status === 'running';
    if (registration.status === 'running' && registration.isBackgrounded) {
      const isReplacingRunning = existing?.status === 'running';
      if (!isReplacingRunning) {
        if (options.slotReservation) {
          this.consumeBackgroundSlot(options.slotReservation);
        } else {
          this.assertCanStartBackgroundAgent(registration.model);
        }
      }
    }
    if (existing && existing !== registration) {
      this.disposeResidentAgent(registration.agentId);
    }

    // Mutate the registration in place to graduate it to an `AgentTask`.
    // Returning the same reference lets callers (e.g. the resume service)
    // continue using their local variable post-register and lets external
    // consumers see updates the registry makes without an extra `get()`.
    const entry = registration as AgentTask;
    entry.id = registration.agentId;
    entry.kind = 'agent';
    entry.outputOffset = options.preserveNotificationState
      ? ((registration as AgentTask).outputOffset ?? 0)
      : 0;
    entry.notified = options.preserveNotificationState
      ? ((registration as AgentTask).notified ?? false)
      : false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    if (!options.preserveNotificationState) {
      entry.sourceTurnId =
        getInvocationContext()?.promptId ?? promptIdContext.getStore();
    }
    entry.pendingMessages = registration.pendingMessages ?? [];
    // Resolve the parent's display name at registration time — before the
    // parent can evict — so the UI's orphan annotation survives it. Owned
    // here rather than at call sites so every registration path that
    // carries a parentAgentId (spawn, resume, future flavors) gets it
    // without remembering to. A caller-provided name wins.
    if (entry.parentName === undefined && entry.parentAgentId != null) {
      entry.parentName = this.agents.get(entry.parentAgentId)?.subagentType;
    }
    this.agents.set(entry.agentId, entry);
    this.releaseFinishingWaiters(entry.agentId, true);
    debugLogger.info(`Registered background agent: ${entry.agentId}`);
    if (
      wasRunningBackground &&
      (!entry.isBackgrounded || entry.status !== 'running')
    ) {
      this.drainQueues();
    }

    // Foreground entries are paired with a synchronous tool-call result on
    // the parent's response and never emit a terminal `task_notification`
    // (see emitNotification's isBackgrounded gate). Letting them fire the
    // register callback would emit a `task_started` SDK event without a
    // matching completion event, breaking the lifecycle contract for SDK
    // consumers.
    if (
      entry.isBackgrounded &&
      this.registerCallback &&
      !options.suppressRegisterCallback
    ) {
      try {
        this.registerCallback(entry);
      } catch (error) {
        debugLogger.error('Failed to emit register callback:', error);
      }
    }
    this.emitStatusChange(entry);
    return entry;
  }

  /**
   * Restart a completed background task for another turn while preserving its
   * resident runtime. Capacity is checked before mutating the entry so a
   * rejected restart leaves the completed task intact.
   */
  restartCompletedAgent(
    agentId: string,
    abortController: AbortController,
  ): AgentTask | undefined {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.isBackgrounded || entry.status !== 'completed') {
      return undefined;
    }

    this.assertCanStartBackgroundAgent(entry.model);

    entry.status = 'running';
    entry.startTime = Date.now();
    entry.endTime = undefined;
    entry.abortController = abortController;
    entry.result = undefined;
    entry.error = undefined;
    entry.resumeBlockedReason = undefined;
    entry.stats = undefined;
    entry.recentActivities = [];
    entry.pendingApprovals = [];
    entry.persistedCancellationStatus = undefined;
    entry.todoWorkChainId = todoWorkChainContext.getStore();

    return this.register(entry);
  }

  registerResidentAgent(
    agentId: string,
    resident: ResidentBackgroundAgent,
  ): void {
    const existing = this.residentAgents.get(agentId);
    if (existing === resident) return;
    if (existing) {
      this.disposeResidentAgent(agentId, existing);
    }
    this.residentAgents.set(agentId, resident);
  }

  continueResidentAgent(
    agentId: string,
    message: string,
  ): ResidentAgentContinuationResult {
    const entry = this.agents.get(agentId);
    const resident = this.residentAgents.get(agentId);
    if (entry?.status !== 'completed') return 'not_completed';
    if (!resident) return 'fallback';
    return resident.continue(message);
  }

  unregisterResidentAgent(
    agentId: string,
    resident?: ResidentBackgroundAgent,
  ): boolean {
    const current = this.residentAgents.get(agentId);
    if (!current || (resident && current !== resident)) return false;
    return this.residentAgents.delete(agentId);
  }

  disposeResidentAgent(
    agentId: string,
    resident?: ResidentBackgroundAgent,
  ): boolean {
    const current = this.residentAgents.get(agentId);
    if (!current || (resident && current !== resident)) return false;
    this.residentAgents.delete(agentId);
    try {
      current.dispose();
    } catch (error) {
      debugLogger.error(
        `Failed to dispose resident background agent ${agentId}:`,
        error,
      );
    }
    return true;
  }

  disposeResidentAgents(): void {
    this.disposeAllResidentAgents();
  }

  // Transition a still-running entry to 'completed' and emit the terminal
  // notification. No-op if the entry is already terminal *and* has been
  // notified — protects against duplicate emission when cancel aborts the
  // signal and the natural handler also races to completion.
  complete(
    agentId: string,
    result: string,
    stats?: AgentCompletionStats,
    options?: { transcriptFailed?: boolean },
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    // Allow running → completed (normal path) and cancelled → completed
    // (cancel raced the natural handler: the reasoning loop finished with
    // a real result before the abort landed, and we prefer to surface that
    // real result over the bare cancel).
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    const wasCancelled = entry.status === 'cancelled';
    entry.status = 'completed';
    entry.endTime = Date.now();
    entry.result = result;
    entry.stats = stats;
    entry.transcriptFailed = options?.transcriptFailed === true;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Background agent completed: ${agentId}`);

    this.rejectPendingApprovals(entry);
    if (wasCancelled) {
      this.disposeResidentAgent(agentId);
    }
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.drainQueues();
  }

  /**
   * Remove a foreground entry from the registry without emitting any
   * terminal notification. Called by the foreground tool-call's `finally`
   * path, which has already delivered the result through the tool-result
   * channel — the registry entry has served its UI-surfacing purpose.
   * Background entries must go through complete/fail/finalizeCancelled
   * instead, so this throws if asked to remove one.
   */
  unregisterForeground(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.isBackgrounded) {
      throw new Error(
        `unregisterForeground called on non-foreground entry ${agentId} ` +
          `(isBackgrounded=true). ` +
          `Background entries must terminate via complete/fail/finalizeCancelled.`,
      );
    }
    // Delete BEFORE emitting so snapshot-style consumers (those that
    // re-pull `getAll()` from inside the callback) no longer include
    // this entry. The reverse order (emit-then-delete) caused the
    // foreground agent to linger as `status='running'` in the footer
    // pill / dialog: the callback's `getAll()` still saw it, and no
    // second status-change fired after the deletion. Diverges from
    // complete/fail/cancel/finalize ordering on purpose — those
    // keep the entry around (terminal state) so callbacks can inspect
    // it on re-read; unregister removes it outright.
    this.deleteAgent(agentId);
    this.emitStatusChange(entry);
    debugLogger.info(`Unregistered foreground agent: ${agentId}`);
    this.drainQueues();
  }

  // See complete() for the cancelled → terminal path rationale.
  fail(agentId: string, error: string, stats?: AgentCompletionStats): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    entry.status = 'failed';
    entry.endTime = Date.now();
    entry.error = error;
    entry.stats = stats;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Background agent failed: ${agentId}`);

    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Cancellation aborts the signal and marks the entry as cancelled, but
  // does *not* emit the terminal notification immediately. The natural
  // completion path (bgBody) fires complete()/fail()/finalizeCancelled()
  // with the real partial/final result, which carries far more information
  // than a bare "cancelled" message. A deferred fallback handles the rare
  // case where a tool ignores AbortSignal and bgBody never settles — the
  // timeout lands on finalizeCancellationIfPending(), which is a no-op
  // once the natural handler has already emitted.
  //
  // Foreground entries (`isBackgrounded === false`) take a partial path
  // through this method: status flips to 'cancelled' and the meta sidecar
  // is patched, but the Map entry is *not* removed. Removal is the caller's
  // responsibility via `unregisterForeground()` in the tool-call's finally
  // path — without that follow-up, the foreground entry leaks. Callers
  // outside `agent.ts` that invoke `cancel()` on a foreground entry must
  // pair it with `unregisterForeground()`.
  cancel(agentId: string, options: BackgroundTaskCancelOptions = {}): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return;
    const persistedStatus = options.persistedStatus ?? 'cancelled';

    // Reject parked approvals BEFORE aborting. Order matters: abort()
    // synchronously unwinds the agent's awaiting tool batch, which emits a
    // synthetic TOOL_RESULT for the parked call — the approval bridge's
    // onResult then clears the queue, and a reject that ran after the abort
    // would find nothing left to answer. Rejecting first guarantees each
    // parked call's `respond(Cancel)` actually fires, and the bridge's
    // subsequent clear is a no-op on the already-emptied queue.
    this.rejectPendingApprovals(entry);
    entry.abortController.abort();
    entry.status = 'cancelled';
    entry.endTime = Date.now();
    entry.persistedCancellationStatus = persistedStatus;
    this.releaseFinishingWaiters(agentId, true);
    this.disposeResidentAgent(agentId);
    if (entry.metaPath) {
      patchAgentMeta(entry.metaPath, {
        status: persistedStatus,
        lastUpdatedAt: new Date().toISOString(),
        lastError: undefined,
      });
    }
    debugLogger.info(`Background agent cancelled: ${agentId}`);
    this.emitStatusChange(entry);
    this.drainQueues();

    // Foreground entries don't emit XML notifications and unregister
    // themselves in the tool-call's finally path, so the grace timer
    // would only ever no-op for them.
    if (!entry.isBackgrounded) return;

    if (options.notify === false) {
      // Session reset paths intentionally suppress the old task's terminal
      // notification so it cannot leak into a new conversation.
      entry.notified = true;
      this.drainQueues();
      return;
    }

    const timer = setTimeout(() => {
      this.finalizeCancellationIfPending(agentId);
    }, CANCEL_GRACE_MS);
    timer.unref?.();
  }

  /**
   * Marks a paused interrupted task as intentionally discarded/cancelled
   * without emitting a task-notification. Used when the user explicitly
   * abandons a recovered task instead of resuming it.
   */
  abandon(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'paused') return;

    entry.status = 'cancelled';
    entry.endTime = Date.now();
    entry.notified = true;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Abandoned paused background agent: ${agentId}`);
    this.rejectPendingApprovals(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Emit the terminal cancelled notification once the agent's natural
  // handler has confirmed that the reasoning loop ended because of the
  // abort (terminateMode === CANCELLED). Attaches the partial result and
  // stats so the parent model still sees whatever work the agent had
  // captured before the abort landed, instead of a bare "cancelled" line.
  // `options.error` marks the text as an error the agent threw while the
  // abort landed, which no transcript holds; `options.transcriptFailed` that
  // a record of the run failed to reach the transcript.
  finalizeCancelled(
    agentId: string,
    partialResult: string,
    stats?: AgentCompletionStats,
    options?: { error?: boolean; transcriptFailed?: boolean },
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    entry.status = 'cancelled';
    entry.endTime ??= Date.now();
    if (partialResult) {
      entry.result = partialResult;
      if (options?.error) entry.resultIsError = true;
    }
    entry.transcriptFailed = options?.transcriptFailed === true;
    entry.stats = stats;
    this.releaseFinishingWaiters(agentId, true);
    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Emit the terminal cancelled notification for entries that were cancelled
  // but for which no natural handler delivered a follow-up complete()/fail()/
  // finalizeCancelled(). Used by shutdown paths (abortAll) to guarantee the
  // SDK contract (every registered agent produces exactly one
  // task-notification).
  finalizeCancellationIfPending(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'cancelled' || entry.notified) return;
    // Defensive: the entry is already 'cancelled', which only cancel() /
    // finalizeCancelled() / abandon() produce, and all of those reject
    // parked approvals — so this is normally a no-op. Kept so the
    // one-notification-per-agent shutdown fallback can never settle an
    // entry while a parked respond() callback is still outstanding.
    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  /**
   * Append a recent tool activity to a running entry's rolling buffer.
   * No-op if the entry is not running — late events after a cancellation
   * shouldn't leak into the Progress section.
   */
  appendActivity(agentId: string, activity: BackgroundActivity): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return;

    const prior = entry.recentActivities ?? [];
    const next = [...prior, activity];
    if (next.length > MAX_RECENT_ACTIVITIES) {
      next.splice(0, next.length - MAX_RECENT_ACTIVITIES);
    }
    entry.recentActivities = next;
    this.emitActivityChange(entry);
  }

  clearPendingToolActivity(agentId: string, callId: string): void {
    const entry = this.agents.get(agentId);
    const activities = entry?.recentActivities;
    if (!entry || !activities) return;
    const next = activities.filter(
      (activity) => activity.pendingToolCallId !== callId,
    );
    if (next.length === activities.length) return;
    entry.recentActivities = next;
    this.emitActivityChange(entry);
  }

  /**
   * Park a tool call awaiting user approval ("permission bubbling").
   * Returns a discriminated result — mirroring the workflow registry's
   * `parkPendingApproval` — so the bridge can tell an expected duplicate
   * (an already-parked call whose event the scheduler re-emitted) apart
   * from an unparkable entry (gone or terminal), which the caller
   * auto-rejects so the agent's reasoning loop doesn't block forever.
   * Late approvals after cancellation must not resurrect a parked prompt;
   * duplicate callIds are ignored so a re-emitted event can't double-list
   * the same call.
   */
  addPendingApproval(
    agentId: string,
    approval: BackgroundApproval,
  ): 'parked' | 'duplicate' | 'unavailable' {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.isBackgrounded || entry.status !== 'running') {
      return 'unavailable';
    }
    const prior = entry.pendingApprovals ?? [];
    // Identity is (subagentId, callId), mirroring the workflow registry's
    // source key: generated callIds (`call_qwen_N`) are only unique per
    // conversation, so multiple nested runtimes bridged onto one entry can
    // share a callId. Own approvals stay unstamped (undefined), so a
    // same-call re-emission from the entry's own runtime still dedupes.
    if (
      prior.some(
        (a) =>
          a.callId === approval.callId && a.subagentId === approval.subagentId,
      )
    )
      return 'duplicate';
    entry.pendingApprovals = [...prior, approval];
    debugLogger.info(
      `Parked approval for background agent ${agentId} ` +
        `(call ${approval.callId}` +
        (approval.subagentId ? `, nested ${approval.subagentId}` : '') +
        `, ${entry.pendingApprovals.length} pending)`,
    );
    this.emitApprovalChange(entry);
    return 'parked';
  }

  /**
   * Answer a parked approval with the user's outcome. Invokes the parked
   * call's `respond` callback (which re-enters the agent's runtime frames
   * and resumes the tool), removes it from the queue, and fires an approval
   * change. No-op if the call isn't parked (already answered or cleared).
   */
  async resolvePendingApproval(
    agentId: string,
    callId: string,
    outcome: Parameters<BackgroundApproval['respond']>[0],
    payload?: Parameters<BackgroundApproval['respond']>[1],
    subagentId?: string,
  ): Promise<boolean> {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    const approval = entry.pendingApprovals?.find(
      (a) => a.callId === callId && a.subagentId === subagentId,
    );
    if (!approval) return false;
    // Remove before responding so a re-entrant read inside the respond
    // chain (or a racing TOOL_RESULT clear) sees the call already gone.
    entry.pendingApprovals = (entry.pendingApprovals ?? []).filter(
      (a) => !(a.callId === callId && a.subagentId === subagentId),
    );
    this.emitApprovalChange(entry);
    try {
      const normalizedOutcome = normalizeBackgroundApprovalOutcome(
        outcome,
        approval.confirmationDetails,
      );
      await approval.respond(
        normalizedOutcome,
        normalizedOutcome === outcome ? payload : undefined,
      );
    } catch (error) {
      debugLogger.error(
        `Failed to resolve background approval for ${agentId}/${callId}` +
          (subagentId ? ` (nested ${subagentId})` : '') +
          ':',
        error,
      );
      this.fail(
        agentId,
        `Failed to resolve background approval: ${callId}` +
          (subagentId ? ` (nested ${subagentId})` : ''),
      );
      entry.abortController.abort();
      return false;
    }
    return true;
  }

  /**
   * Drop a parked approval WITHOUT responding. Used when the underlying
   * tool call settled through another path (e.g. the scheduler resolved it
   * via an IDE confirmation handler) so the stale prompt must clear without
   * double-answering. Mirrors the foreground `pendingConfirmation` clear in
   * the Agent tool's TOOL_RESULT handler.
   */
  clearPendingApproval(
    agentId: string,
    callId: string,
    subagentId?: string,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry?.pendingApprovals?.length) return;
    const next = entry.pendingApprovals.filter(
      (a) => !(a.callId === callId && a.subagentId === subagentId),
    );
    if (next.length === entry.pendingApprovals.length) return;
    entry.pendingApprovals = next;
    this.emitApprovalChange(entry);
  }

  /** Read a background agent's parked approvals (empty if none). */
  getPendingApprovals(agentId: string): readonly BackgroundApproval[] {
    return this.agents.get(agentId)?.pendingApprovals ?? [];
  }

  /**
   * Subscribe to a background agent's tool-call event stream and bridge
   * approval requests into this registry's parked-approval queue. Returns
   * an unsubscribe function the caller MUST invoke when the agent
   * terminates. Only wire this up when the agent opted into permission
   * bubbling — otherwise the scheduler auto-denies before any
   * `TOOL_WAITING_APPROVAL` fires and this would never see an event anyway.
   *
   * On agent termination any still-parked approval is auto-rejected via its
   * `respond` callback (handled by the caller's cleanup of the agent), so
   * the reasoning loop never hangs on an unanswered prompt.
   */
  bridgeApprovalEvents(
    agentId: string,
    emitter: AgentEventEmitter,
    options?: {
      /**
       * The emitter belongs to a NESTED agent whose approvals are parked
       * on this (ancestor) entry. Stamps each parked approval with the
       * event's subagentId so the UI can name the actual waiter.
       */
      nestedSource?: boolean;
    },
  ): () => void {
    const onWaiting = (event: AgentApprovalRequestEvent) => {
      const parked = this.addPendingApproval(agentId, {
        callId: event.callId,
        name: event.name,
        description: event.description,
        confirmationDetails: event.confirmationDetails,
        respond: event.respond,
        at: event.timestamp,
        ...(options?.nestedSource ? { subagentId: event.subagentId } : {}),
      });
      if (parked === 'duplicate') {
        // Expected: the scheduler re-notifies the whole batch on every
        // status transition and agent-core re-emits TOOL_WAITING_APPROVAL
        // for every still-awaiting call, so an already-parked call's event
        // can arrive again. Leave the parked prompt untouched — rejecting
        // here would cancel the waiting call while its dialog is still
        // visible, and the runtime's responded set would then no-op the
        // user's real answer. Debug level because re-emissions are
        // frequent while any approval is parked.
        debugLogger.debug(
          `Dropped re-emitted approval event for already-parked call ` +
            `${agentId}/${event.callId}` +
            (options?.nestedSource ? ` (nested ${event.subagentId})` : ''),
        );
        return;
      }
      if (parked === 'unavailable') {
        // The entry is already gone/terminal — reject so the agent's
        // reasoning loop doesn't block forever on this call. `.catch()`
        // rather than try/catch: respond is async and a late rejection
        // (frames torn down post-termination) must not escape as an
        // unhandledRejection.
        void event.respond(REJECTED_OUTCOME).catch((error) => {
          debugLogger.error(
            `Failed to reject unparkable approval ${agentId}/${event.callId}` +
              (options?.nestedSource ? ` (nested ${event.subagentId})` : '') +
              ':',
            error,
          );
        });
      }
    };
    const onSettled = (event: AgentApprovalResolvedEvent) => {
      // Scheduler resolution can precede the batch's tool results. Clear
      // the stale prompt without responding again. Stamp the nested runtime
      // exactly as onWaiting does so one runtime's result cannot clear a
      // colliding callId parked by another runtime.
      this.clearPendingApproval(
        agentId,
        event.callId,
        options?.nestedSource ? event.subagentId : undefined,
      );
    };
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
    emitter.on(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
    emitter.on(AgentEventType.TOOL_RESULT, onSettled);
    return () => {
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
      emitter.off(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
      emitter.off(AgentEventType.TOOL_RESULT, onSettled);
    };
  }

  /**
   * Record a FOREGROUND agent's inline approval prompts on its entry.
   * The prompt itself stays inline in the parent session; this only keeps
   * `inlineApprovals` in step with it: a `TOOL_WAITING_APPROVAL` adds the
   * call (re-emissions for a call already listed are ignored). Scheduler
   * resolution removes it before the batch ends, including automatic or IDE
   * decisions. The prompt's owner also removes it when the user answers
   * ({@link clearInlineApproval}); `TOOL_RESULT` and terminal transitions
   * provide fallback cleanup.
   * Returns an unsubscribe function the caller MUST invoke when the agent
   * terminates.
   */
  trackInlineApprovals(
    agentId: string,
    emitter: AgentEventEmitter,
  ): () => void {
    const onWaiting = (event: AgentApprovalRequestEvent) => {
      const entry = this.agents.get(agentId);
      if (!entry || entry.isBackgrounded || entry.status !== 'running') return;
      const prior = entry.inlineApprovals ?? [];
      if (prior.some((notice) => notice.callId === event.callId)) return;
      entry.inlineApprovals = [
        ...prior,
        {
          callId: event.callId,
          name: event.name,
          description: event.description,
          at: event.timestamp,
        },
      ];
      this.emitApprovalChange(entry);
      for (const listener of this.inlineApprovalListeners) {
        listener(event, entry);
      }
    };
    const onSettled = (event: AgentApprovalResolvedEvent) =>
      this.clearInlineApproval(agentId, event.callId);
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
    emitter.on(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
    emitter.on(AgentEventType.TOOL_RESULT, onSettled);
    return () => {
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
      emitter.off(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
      emitter.off(AgentEventType.TOOL_RESULT, onSettled);
    };
  }

  /**
   * Drop a call from a foreground agent's `inlineApprovals` once its
   * inline prompt has been answered. No-op if it is not listed.
   */
  clearInlineApproval(agentId: string, callId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry?.inlineApprovals?.length) return;
    const next = entry.inlineApprovals.filter(
      (notice) => notice.callId !== callId,
    );
    if (next.length === entry.inlineApprovals.length) return;
    entry.inlineApprovals = next;
    this.emitApprovalChange(entry);
  }

  get(agentId: string): AgentTask | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Snapshot of every entry regardless of status. Used by the TUI
   * footer/dialog to render rows for still-running AND terminal-state
   * tasks; the headless holdback loop keys off `hasUnfinalizedTasks`
   * instead, so callers that only need the running slice can filter
   * this snapshot at the call site.
   */
  getAll(): AgentTask[] {
    return Array.from(this.agents.values());
  }

  // Counts backgrounded agents that still occupy a slot: running, or
  // cancelled-but-not-yet-finalized. When `model` is given, only agents on
  // that model are counted (per-model cap); otherwise all of them (global).
  private getRunningBackgroundCount(model?: string): number {
    let count = 0;
    for (const entry of this.agents.values()) {
      const occupiesSlot =
        entry.isBackgrounded &&
        (entry.status === 'running' ||
          (entry.status === 'cancelled' && !entry.notified));
      if (!occupiesSlot) {
        continue;
      }
      if (model === undefined || entry.model === model) {
        count++;
      }
    }
    return count;
  }

  private getReservedBackgroundSlotCount(model?: string): number {
    if (model === undefined) {
      // Global background budget: foreground per-model claims are excluded —
      // a synchronous foreground run must not consume background capacity.
      let count = 0;
      for (const claim of this.reservedBackgroundSlots.values()) {
        if (!claim.foreground) {
          count++;
        }
      }
      return count;
    }
    // Per-model tally: foreground and background claims both count, so the
    // two paths share one model's cap.
    let count = 0;
    for (const claim of this.reservedBackgroundSlots.values()) {
      if (claim.model === model) {
        count++;
      }
    }
    return count;
  }

  private getClaimedBackgroundSlotCount(model?: string): number {
    return (
      this.getRunningBackgroundCount(model) +
      this.getReservedBackgroundSlotCount(model)
    );
  }

  /**
   * Number of FOREGROUND per-model claims currently held on `model`. Used to
   * word the per-model refusal message by the real occupant: a background
   * launch refused on a model held by a foreground sub-agent should be told to
   * wait for that sub-agent, while one refused on a model held only by other
   * background agents should not be sent chasing a foreground sub-agent that
   * is not there.
   */
  private countForegroundClaimsOnModel(model?: string): number {
    if (model === undefined) {
      return 0;
    }
    let count = 0;
    for (const claim of this.reservedBackgroundSlots.values()) {
      if (claim.foreground && claim.model === model) {
        count++;
      }
    }
    return count;
  }

  private getOutstandingBackgroundLaunchCount(ownerId: string | null): number {
    let count = 0;
    for (const waiter of this.waitQueue) {
      if (waiter.ownerId !== undefined && waiter.ownerId === ownerId) {
        count++;
      }
    }
    for (const claim of this.reservedBackgroundSlots.values()) {
      // Foreground per-model claims are not background launches and must not
      // appear in owner-scoped outstanding-launch notifications.
      if (claim.foreground) {
        continue;
      }
      if (claim.ownerId !== undefined && claim.ownerId === ownerId) {
        count++;
      }
    }
    return count;
  }

  private reserveBackgroundSlot(
    model?: string,
    ownerId?: string | null,
    foreground?: boolean,
  ): BackgroundSlotReservation {
    const id = Symbol('background-slot');
    this.reservedBackgroundSlots.set(id, { model, ownerId, foreground });
    return { id, model };
  }

  private consumeBackgroundSlot(reservation: BackgroundSlotReservation): void {
    if (!this.reservedBackgroundSlots.delete(reservation.id)) {
      throw new Error(
        'Invalid background agent slot reservation; it may have been invalidated by session reset.',
      );
    }
  }

  /**
   * Re-scan both wait queues after capacity frees. Foreground waiters are
   * admitted first: a parked foreground launch blocks the user's
   * synchronous turn, whereas a background waiter's caller already expects
   * its result later as a task-notification, so the blocking call must not
   * be starved by continuing background traffic on the same model. The
   * background drain still runs afterward because queued background launches
   * on other models depend on it, and a foreground-first drain cannot trip
   * `drainWaitQueue`'s global-budget break (foreground claims are excluded
   * from that count).
   */
  private drainQueues(): void {
    this.drainForegroundWaitQueue();
    this.drainWaitQueue();
  }

  private drainWaitQueue(): void {
    for (let i = 0; i < this.waitQueue.length; ) {
      // Once the global cap is hit no remaining waiter can be served,
      // regardless of model — bail out instead of scanning the rest.
      if (
        this.getClaimedBackgroundSlotCount() >=
        this.maxConcurrentBackgroundAgents
      ) {
        break;
      }
      const waiter = this.waitQueue[i]!;
      // A waiter whose model is at its per-model cap stays queued even while
      // a different model's waiter behind it can still be served.
      if (!this.canStartBackgroundAgent(waiter.model)) {
        i++;
        continue;
      }
      this.waitQueue.splice(i, 1);
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
        continue;
      }
      waiter.resolve(this.reserveBackgroundSlot(waiter.model, waiter.ownerId));
    }
  }

  /**
   * Admit foreground waiters whose model now has per-model headroom. Unlike
   * `drainWaitQueue`, this never consults the global background budget — a
   * foreground launch is bounded only by its model's cap.
   */
  private drainForegroundWaitQueue(): void {
    for (let i = 0; i < this.foregroundWaitQueue.length; ) {
      const waiter = this.foregroundWaitQueue[i]!;
      const cap = this.resolvePerModelCap(waiter.model);
      if (
        cap === undefined ||
        this.getClaimedBackgroundSlotCount(waiter.model) >= cap
      ) {
        i++;
        continue;
      }
      this.foregroundWaitQueue.splice(i, 1);
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
        continue;
      }
      waiter.resolve(
        this.reserveBackgroundSlot(waiter.model, waiter.ownerId, true),
      );
    }
  }

  private rejectWaitQueue(): void {
    const waiters = this.waitQueue.splice(0);
    for (const waiter of waiters) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
    }
    const fgWaiters = this.foregroundWaitQueue.splice(0);
    for (const waiter of fgWaiters) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
    }
    this.reservedBackgroundSlots.clear();
  }

  /**
   * True if any registered task has not yet emitted its terminal
   * task-notification. Covers `running` (still executing) and
   * `cancelled`-but-not-finalized (cancel requested, but the natural
   * handler hasn't fired finalizeCancelled() yet). Headless callers
   * must keep their event loop alive while this returns true, so every
   * task_started is paired with a matching task_notification.
   */
  hasUnfinalizedTasks(): boolean {
    for (const entry of this.agents.values()) {
      // Foreground entries block the parent tool-call synchronously, so the
      // headless event loop is already pinned by the `await` on the caller's
      // promise — counting them here would be redundant and would also keep
      // the loop alive for entries that don't even emit a notification.
      if (!entry.isBackgrounded) continue;
      if (entry.status === 'running') return true;
      if (entry.status === 'cancelled' && !entry.notified) return true;
    }
    return false;
  }

  /**
   * The agent ids behind `hasUnfinalizedTasks()`, in registration order.
   *
   * Callers that must *name* the outstanding work — rather than just know
   * that some exists — use this. The daemon's active-work snapshot builds
   * one hold per id so a restart controller and the session-retention path
   * both see the same set the registry itself would report, with no second
   * ledger to drift out of sync. Deliberately shares
   * `hasUnfinalizedTasks()`'s predicate (and not `hasRunningTasks()`'s):
   * a cancelled entry still owes its terminal task-notification, and
   * dropping it here would let the daemon reap the session inside the
   * cancel → finalizeCancelled() window.
   */
  listUnfinalizedBackgroundAgentIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.agents.values()) {
      if (!entry.isBackgrounded) continue;
      if (
        entry.status === 'running' ||
        (entry.status === 'cancelled' && !entry.notified)
      ) {
        ids.push(entry.agentId);
      }
    }
    return ids;
  }

  /**
   * True while any background entry is still actually executing. Unlike
   * `hasUnfinalizedTasks()`, a `cancelled`-but-not-yet-finalized entry
   * does NOT count: its work has already been aborted and only the
   * terminal task-notification is outstanding. Session-switch gates
   * (/clear, /resume) key off this instead — they abort-and-reset the
   * registry right after passing the gate, which suppresses that very
   * notification, so blocking on it made the command silently no-op
   * when the user cleared immediately after cancelling (issue #5949).
   * Headless holdback loops must keep using `hasUnfinalizedTasks()` so
   * every task_started still pairs with a task_notification.
   */
  hasRunningTasks(): boolean {
    for (const entry of this.agents.values()) {
      if (!entry.isBackgrounded) continue;
      if (entry.status === 'running') return true;
    }
    return false;
  }

  /**
   * Drops every in-memory entry without touching sidecar state.
   *
   * Used only when switching to a different session after the caller has
   * already established that no live work from the current session is still
   * running. Paused/interrupted entries remain recoverable from disk because
   * their sidecars keep the persisted status.
   */
  reset(): void {
    const firstEntry = this.agents.values().next().value as
      | AgentTask
      | undefined;
    if (!firstEntry) {
      this.releaseAllFinishingWaiters(false);
      this.disposeAllResidentAgents();
      this.rejectWaitQueue();
      return;
    }
    for (const entry of this.agents.values()) {
      // Defensive: callers (session switch via /resume, /clear) gate on
      // hasBlockingBackgroundWork() and so only reach reset() once every
      // entry is terminal — at which point parked approvals were already
      // rejected. Reject again here so a future caller that drops the guard
      // can't strand a parked respond() callback (a hung agent loop).
      this.rejectPendingApprovals(entry);
      this.wakeMessageWaiters(entry.agentId);
    }
    this.rejectWaitQueue();
    this.releaseAllFinishingWaiters(false);
    this.agents.clear();
    this.disposeAllResidentAgents();
    this.emitStatusChange(firstEntry);
  }

  /**
   * Enqueue a message for delivery to a running background agent.
   * The agent drains this queue between tool rounds.
   */
  queueMessage(agentId: string, message: string): boolean {
    return this.queueExternalInput(agentId, message);
  }

  /**
   * Enqueue generalized external input for an agent. Use queueMessage for the
   * parent send_message text path; this lower-level API also accepts
   * structured inputs such as owner-routed Monitor notifications.
   */
  queueExternalInput(agentId: string, input: AgentExternalInput): boolean {
    const entry = this.agents.get(agentId);
    if (
      !entry ||
      entry.resumeBlockedReason !== undefined ||
      entry.status !== 'running' ||
      this.finishingAgents.has(agentId)
    ) {
      return false;
    }
    const queue = entry.pendingMessages!;
    queue.push(input);
    debugLogger.info(
      `Queued message for background agent ${agentId} (${queue.length} pending)`,
    );
    this.wakeMessageWaiters(agentId);
    return true;
  }

  /** Close the input queue after its final drain but before async teardown. */
  beginFinishing(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return false;
    this.finishingAgents.add(agentId);
    return true;
  }

  isFinishing(agentId: string): boolean {
    return this.finishingAgents.has(agentId);
  }

  /** Wait until a finishing task publishes its terminal state. */
  waitForFinishing(agentId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.finishingAgents.has(agentId)) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      const settle = (settled: boolean) => {
        signal.removeEventListener('abort', onAbort);
        const waiters = this.finishingWaiters.get(agentId);
        waiters?.delete(settle);
        if (waiters?.size === 0) this.finishingWaiters.delete(agentId);
        resolve(settled);
      };
      const onAbort = () => settle(false);
      const waiters = this.finishingWaiters.get(agentId) ?? new Set();
      waiters.add(settle);
      this.finishingWaiters.set(agentId, waiters);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  /**
   * Drain all pending messages for an agent. Returns the messages
   * and clears the queue. Called by the agent's reasoning loop.
   */
  drainMessages(agentId: string): AgentExternalInput[] {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.pendingMessages!.length) return [];
    const messages = entry.pendingMessages!.splice(0);
    debugLogger.info(
      `Drained ${messages.length} message(s) for background agent ${agentId}`,
    );
    return messages;
  }

  async waitForMessages(
    agentId: string,
    signal: AbortSignal,
  ): Promise<AgentExternalInput[]> {
    const immediate = this.drainMessages(agentId);
    if (immediate.length > 0) return immediate;

    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running' || signal.aborted) return [];

    return new Promise<AgentExternalInput[]>((resolve) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        const waiters = this.messageWaiters.get(agentId);
        if (!waiters) return;
        waiters.delete(onWake);
        if (waiters.size === 0) {
          this.messageWaiters.delete(agentId);
        }
      };
      const resolveWithDrain = () => {
        cleanup();
        resolve(this.drainMessages(agentId));
      };
      const onWake = () => resolveWithDrain();
      const onAbort = () => {
        cleanup();
        resolve([]);
      };

      let waiters = this.messageWaiters.get(agentId);
      if (!waiters) {
        waiters = new Set<MessageWaiter>();
        this.messageWaiters.set(agentId, waiters);
      }
      waiters.add(onWake);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        cleanup();
        resolve([]);
        return;
      }
    });
  }

  wakeExternalInputWaiters(agentId: string): void {
    this.wakeMessageWaiters(agentId);
  }

  setNotificationCallback(
    cb: BackgroundNotificationCallback | undefined,
  ): void {
    this.notificationCallback = cb;
  }

  setRegisterCallback(cb: BackgroundRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  setStatusChangeCallback(
    cb: BackgroundStatusChangeCallback | undefined,
  ): void {
    this.statusChangeCallback = cb;
  }

  /**
   * Retract `cb`, but only if it is still the installed one.
   *
   * The slot holds a single callback, so a subscriber that clears it
   * unconditionally on teardown can unhook whoever claimed it afterwards. This
   * makes the retraction safe to call from any owner's dispose path without
   * having to know whether it is still the owner.
   */
  clearStatusChangeCallback(cb: BackgroundStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) {
      this.statusChangeCallback = undefined;
    }
  }

  setActivityChangeCallback(
    cb: BackgroundActivityChangeCallback | undefined,
  ): void {
    this.activityChangeCallback = cb;
  }

  setApprovalChangeCallback(
    cb: BackgroundApprovalChangeCallback | undefined,
  ): void {
    this.approvalChangeCallback = cb;
  }

  /**
   * Receives each approval that a foreground agent waits for, at any depth,
   * once. For sessions that have a host to ask instead of an inline prompt.
   */
  onInlineApproval(listener: InlineApprovalListener): () => void {
    this.inlineApprovalListeners.add(listener);
    return () => this.inlineApprovalListeners.delete(listener);
  }

  abortAll(options: BackgroundTaskCancelOptions = {}): void {
    const cancelOptions: BackgroundTaskCancelOptions = {
      persistedStatus: 'running',
      ...options,
    };
    for (const entry of Array.from(this.agents.values())) {
      if (entry.status === 'running') {
        this.cancel(entry.agentId, cancelOptions);
      }

      if (cancelOptions.notify === false) {
        entry.notified = true;
        continue;
      }

      // Shutdown path: no natural handler will run, so emit the cancelled
      // notification here to honour the one-notification-per-agent contract.
      this.finalizeCancellationIfPending(entry.agentId);
    }
    this.disposeAllResidentAgents();
    debugLogger.info('Aborted all background agents');
  }

  private buildDisplayLabel(entry: AgentTask): string {
    return buildBackgroundEntryLabel(entry);
  }

  private emitNotification(entry: AgentTask): void {
    // Mark notified *before* invoking the callback so that a re-entrant
    // terminal call inside the callback chain (cancel → complete race)
    // sees the flag and short-circuits, rather than firing twice.
    if (entry.notified) return;
    entry.notified = true;
    let followUp: string | undefined;
    try {
      followUp = entry.notificationFollowUp?.();
    } catch (error) {
      debugLogger.error('Failed to build a notification follow-up:', error);
    }

    // Foreground entries return their result through the parent's normal
    // tool-result channel (the `returnDisplay` field on the synchronous
    // tool-call). Emitting the XML envelope on top would feed the parent
    // model the same payload twice.
    if (!entry.isBackgrounded) return;

    if (!this.notificationCallback) return;

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';

    const label = this.buildDisplayLabel(entry);
    const displayLine = `Background agent "${label}" ${statusText}.`;

    const ownerId = entry.parentAgentId ?? null;
    let remaining = 0;
    for (const candidate of this.agents.values()) {
      if (
        candidate.isBackgrounded &&
        (candidate.parentAgentId ?? null) === ownerId &&
        (candidate.status === 'running' || candidate.status === 'paused')
      ) {
        remaining++;
      }
    }
    remaining += this.getOutstandingBackgroundLaunchCount(ownerId);

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.agentId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      `<status>${escapeXml(entry.status)}</status>`,
      `<summary>Agent "${escapeXml(entry.description)}" ${statusText}.</summary>`,
      `<remaining>${remaining}</remaining>`,
      `<all-terminal>${remaining === 0}</all-terminal>`,
    );
    if (entry.result) {
      xmlParts.push(
        entry.resultIsError
          ? `<result>${notificationErrorXml(entry.result)}</result>`
          : `<result>${notificationResultXml(entry.result, entry.outputFile, entry.transcriptFailed === true)}</result>`,
      );
    }
    if (entry.error) {
      xmlParts.push(`<result>${notificationErrorXml(entry.error)}</result>`);
    }
    if (entry.outputFile) {
      xmlParts.push(
        `<output-file>${escapeXml(entry.outputFile)}</output-file>`,
      );
    }
    if (entry.stats) {
      xmlParts.push(
        '<usage>',
        `<total_tokens>${entry.stats.totalTokens}</total_tokens>`,
        `<tool_uses>${entry.stats.toolUses}</tool_uses>`,
        `<duration_ms>${entry.stats.durationMs}</duration_ms>`,
        '</usage>',
      );
    }
    if (followUp) {
      xmlParts.push(`<follow-up>${escapeXml(followUp)}</follow-up>`);
    }
    xmlParts.push('</task-notification>');

    const meta: NotificationMeta = {
      agentId: entry.agentId,
      sourceTurnId: entry.sourceTurnId,
      status: entry.status,
      stats: entry.stats,
      toolUseId: entry.toolUseId,
      todoWorkChainId: entry.todoWorkChainId,
      label: buildBackgroundEntryLabel(entry, { includePrefix: false }),
    };

    try {
      // The terminal transition (complete/fail/cancel) that reaches this
      // point runs inside the finished agent's AsyncLocalStorage frame, and
      // ALS context follows every async continuation the callback starts —
      // including the React state update that drains the notification into
      // a new conversation turn. Without exiting the frame here, that turn
      // resolves Config.getModel() to the SUBAGENT's model and the main
      // session's history can overflow its smaller context window (#7156).
      // A notification is main-session-owned, so emit it with no agent
      // frame at all.
      runOutsideAgentContext(() =>
        this.notificationCallback!(displayLine, xmlParts.join('\n'), meta),
      );
    } catch (error) {
      debugLogger.error('Failed to emit background notification:', error);
    }
  }

  private emitStatusChange(entry?: AgentTask): void {
    if (entry && entry.status !== 'running' && entry.recentActivities) {
      entry.recentActivities = entry.recentActivities.filter(
        (activity) => activity.pendingToolCallId === undefined,
      );
    }
    this.pruneTerminalEntries();
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background status change:', error);
    }
  }

  /**
   * Evict the oldest fully-finalized terminal entries (those with
   * `notified === true`) once their count exceeds
   * `MAX_RETAINED_TERMINAL_AGENTS`. Sorted by `endTime` (then
   * `startTime` as a tiebreaker for entries that share an endTime).
   *
   * Running, paused, and cancelled-but-not-yet-notified entries are
   * excluded from the eviction set:
   *   - running / paused: the user explicitly cares about live work,
   *     and pruning a paused entry would silently drop a recoverable
   *     task without giving the user a chance to resume / abandon it.
   *   - cancelled but not notified: the natural handler (or grace
   *     timer) is still going to fire `finalizeCancelled` /
   *     `finalizeCancellationIfPending`. Evicting now would break the
   *     SDK contract that every `register` pairs with exactly one
   *     terminal `task-notification`.
   *
   * The caller (typically `emitStatusChange`) is responsible for
   * invoking this after every transition that mutates `notified` or
   * `endTime`. Cap-exceeded eviction is a best-effort: a transition
   * that sets `notified = true` outside the status-change path (the
   * `cancel({ notify: false })` shortcut and `abortAll`'s loop body)
   * may briefly carry a few extra entries until the next transition
   * triggers another prune. Both of those paths are reset / shutdown
   * adjacent — the registry is about to be cleared via `reset()`
   * anyway, so the extra retention does not leak across sessions.
   */
  private pruneTerminalEntries(): void {
    const evictable = Array.from(this.agents.values())
      .filter((entry) => entry.notified === true)
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (evictable.length > MAX_RETAINED_TERMINAL_AGENTS) {
      const oldest = evictable.shift();
      if (oldest) {
        this.deleteAgent(oldest.agentId);
      }
    }
  }

  private deleteAgent(agentId: string): boolean {
    this.releaseFinishingWaiters(agentId, false);
    this.disposeResidentAgent(agentId);
    return this.agents.delete(agentId);
  }

  private releaseFinishingWaiters(agentId: string, settled: boolean): void {
    this.finishingAgents.delete(agentId);
    const waiters = this.finishingWaiters.get(agentId);
    if (!waiters) return;
    this.finishingWaiters.delete(agentId);
    for (const resolve of waiters) resolve(settled);
  }

  private releaseAllFinishingWaiters(settled: boolean): void {
    for (const agentId of Array.from(this.finishingAgents)) {
      this.releaseFinishingWaiters(agentId, settled);
    }
  }

  private disposeAllResidentAgents(): void {
    for (const agentId of Array.from(this.residentAgents.keys())) {
      this.disposeResidentAgent(agentId);
    }
  }

  private wakeMessageWaiters(agentId: string): void {
    const waiters = this.messageWaiters.get(agentId);
    if (!waiters) return;
    this.messageWaiters.delete(agentId);
    for (const waiter of waiters) {
      waiter();
    }
  }

  private emitActivityChange(entry: AgentTask): void {
    if (!this.activityChangeCallback) return;
    try {
      this.activityChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background activity change:', error);
    }
  }

  private emitApprovalChange(entry: AgentTask): void {
    if (!this.approvalChangeCallback) return;
    try {
      this.approvalChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background approval change:', error);
    }
  }

  /**
   * Auto-reject and drop every parked approval for an entry. Called when
   * the entry reaches a terminal state so the agent's reasoning loop never
   * hangs on a prompt no one will answer, and the UI surface clears. Each
   * parked call is resolved with `Cancel` (denied). Safe to call on entries
   * with no parked approvals.
   */
  private rejectPendingApprovals(entry: AgentTask): void {
    // A foreground agent's inline prompts are answered (or torn down) by
    // the parent session; only the display record needs clearing here.
    const hadInline = (entry.inlineApprovals?.length ?? 0) > 0;
    if (hadInline) entry.inlineApprovals = [];
    const parked = entry.pendingApprovals;
    if (!parked?.length) {
      if (hadInline) this.emitApprovalChange(entry);
      return;
    }
    entry.pendingApprovals = [];
    for (const approval of parked) {
      // `respond` is async — a `.catch()` on the promise is the only thing
      // that actually intercepts its rejection (a surrounding try/catch
      // would only see synchronous throws and let the rejection escape as
      // an unhandledRejection).
      void approval.respond(REJECTED_OUTCOME).catch((error) => {
        debugLogger.error(
          `Failed to auto-reject parked approval ${entry.agentId}/${approval.callId}` +
            (approval.subagentId ? ` (nested ${approval.subagentId})` : '') +
            ':',
          error,
        );
      });
    }
    this.emitApprovalChange(entry);
  }
}
