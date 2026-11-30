/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from './i18n/index.js';
import { isWrappedSystemReminderPart } from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { getLastApiPromptCancellation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  runAgentLoop,
  type AgentLoopResult,
  type AgentLoopRound,
  type AgentLoopSettledCall,
  type AgentLoopToolExecutor,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import type { SendMessageOptions } from '@qwen-code/qwen-code-core/core/client.js';
import type { CompletedToolCall } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { WorkflowRunHandle } from '@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js';

import { shellResultText } from '@qwen-code/qwen-code-core/shellResult';
import type {
  BackgroundTaskStatus,
  ConcurrencyBatch,
  Config,
  CronJob,
  CronScheduler,
  GoalRuntime,
  GoalSnapshotV2,
  GoalTurnHost,
  GoalContinuationTurn,
  GoalTurnPermit,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  RuntimeContentGeneratorView,
  ServerLlmStreamEvent,
  UserPromptAdmission,
} from '@qwen-code/qwen-code-core';
import { formatDuration } from './ui/utils/formatters.js';
import { waitForPendingMemoryTasks } from './nonInteractive/memory-tasks.js';
import { cancelAndSettleWorkflowRuns } from './nonInteractive/workflow-shutdown.js';
import { isSlashCommand } from './ui/utils/commandUtils.js';
import { sanitizeTerminalText } from './ui/utils/textUtils.js';
import { isInlineModelOverrideAllowed } from './utils/acpModelUtils.js';
import type { LoadedSettings } from './config/settings.js';
import {
  executeToolCall,
  shutdownTelemetry,
  isTelemetrySdkInitialized,
  LlmEventType,
  FatalInputError,
  promptIdContext,
  OutputFormat,
  InputFormat,
  LoopType,
  ToolNames,
  goalToolResultProvenance,
  uiTelemetryService,
  parseAndFormatApiError,
  createDebugLogger,
  detectAutonomousSentinel,
  detectLoopSentinel,
  SendMessageType,
  buildSessionRecoveryPlanFromApiHistory,
  restoreWorktreeContext,
  TeamEventType,
  ApprovalMode,
  ToolConfirmationOutcome,
  createDuplicateProviderToolCallResponse,
  findPlanModeEntryBatchBoundaryIndex,
  markDuplicateProviderToolCallResponseSent,
  findRepeatedDuplicateProviderToolCall,
  getCachedToolCallFingerprint,
  isReplayOfHandledToolCall,
  recordHandledToolCall,
  isToolCallConcurrencySafe,
  canonicalToolName,
  Kind,
  parsePositiveIntegerEnv,
  partitionByConcurrencySafety,
  PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
  ToolErrorType,
  finalizeToolResponses,
  clampInlineMediaPart,
  formatFullTurnVisionNotice,
  formatVisionBridgeNotice,
  getFullTurnVisionModelSelector,
  hasImageParts,
  runVisionBridge,
  shouldRunVisionBridge,
  splitImageParts,
  GoalPersistenceUnavailableError,
  GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForHeadlessFailure,
  goalPauseReasonForRunBudget,
  addAgentOutputMessageAttributes,
  endInteractionSpan,
  getErrorType,
  getActiveInteractionSpan,
  buildGoalContinuationParts,
} from '@qwen-code/qwen-code-core';
import type { Content, Part, PartListUnion } from '@google/genai';
import type { CLIUserMessage, PermissionMode } from './nonInteractive/types.js';
import type { JsonOutputAdapterInterface } from './nonInteractive/io/BaseJsonOutputAdapter.js';
import { JsonOutputAdapter } from './nonInteractive/io/JsonOutputAdapter.js';
import { StreamJsonOutputAdapter } from './nonInteractive/io/StreamJsonOutputAdapter.js';
import type { ControlService } from './nonInteractive/control/ControlService.js';

import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { ModSession, type ModTurn } from './services/mod-session.js';
import { frameModPrompt } from './services/mod-prompt-frame.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import { logAgentLoopEntry } from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import { handleAtCommand } from './ui/hooks/atCommandProcessor.js';
import {
  AlreadyReportedError,
  handleError,
  handleToolError,
  handleCancellationError,
  handleMaxTurnsExceededError,
  createMaxTurnsExceededError,
  handleBudgetExceededError,
} from './utils/errors.js';
import { RunBudgetEnforcer } from './utils/runBudget.js';
import {
  settleChatRecording,
  subscribeToHeadlessChatRecordingFailures,
} from './nonInteractive/chat-recording-failure.js';
import { registerCleanup } from './utils/cleanup.js';
import { cleanupReviewWorktreeLeases } from './services/review-worktree-lease.js';

const debugLogger = createDebugLogger('NON_INTERACTIVE_CLI');

export class TurnInterruptedError extends Error {
  constructor() {
    super('Operation cancelled.');
    this.name = 'TurnInterruptedError';
  }
}

/** `$.turn.abort` ends the turn as an interrupt does, in every mode. */
class ModTurnAbortedError extends TurnInterruptedError {
  constructor() {
    super();
    this.message = 'A Mod ended the turn.';
  }
}

const restoredBackgroundAgentSessions = new WeakMap<Config, Set<string>>();

/**
 * Maximum wait, in milliseconds, for in-flight background tasks to emit
 * their terminal `task_notification` after `abortAll()` on the
 * structured-output success path. Tasks are marked cancelled
 * synchronously by `abortAll`, but the natural task handler emits the
 * notification on a later microtask — without a brief holdback the
 * structured-output run would silently drop those events. Capped so a
 * slow agent can't block exit indefinitely.
 */
const STRUCTURED_SHUTDOWN_HOLDBACK_MS = 500;

/**
 * The memory-wait window for a one-shot run whose caller supplied no stop
 * signal (the `llm.tsx` shape). Mirrors the stream-JSON session's
 * `EOF_MEMORY_WAIT_TIMEOUT_MS`; each drain arms its own window.
 */
const ONE_SHOT_MEMORY_WAIT_TIMEOUT_MS = 5_000;

function isHeadlessLoopSentinel(prompt: string): boolean {
  return (
    detectLoopSentinel(prompt) !== null ||
    detectAutonomousSentinel(prompt) !== null
  );
}

/**
 * Body of the synthesised `tool_result` for a `tool_use` block that was
 * suppressed because a sibling `structured_output` call took precedence
 * as the terminal output for the same turn.
 *
 * Two variants — the success-path body drops the trailing "Re-issue this
 * call in a separate turn if needed." sentence because the session
 * terminates immediately after synthesis (no model or SDK consumer can
 * act on the advice). The retry-path body keeps it: when the structured
 * call failed validation, the model is about to receive these parts in
 * the next turn and may legitimately re-issue the suppressed call.
 *
 * Shared between the main-turn and drain-turn synthesis sites so a
 * future wording change can't desync them.
 */
const SUPPRESSED_OUTPUT_SUCCESS =
  "Skipped: this turn's structured_output contract took precedence as the terminal output.";
const SUPPRESSED_OUTPUT_RETRY = `${SUPPRESSED_OUTPUT_SUCCESS} Re-issue this call in a separate turn if needed.`;
function suppressedOutputBody(structuredCaptured: boolean): string {
  return structuredCaptured
    ? SUPPRESSED_OUTPUT_SUCCESS
    : SUPPRESSED_OUTPUT_RETRY;
}

import { normalizePartList } from './utils/normalize-part-list.js';
import {
  extractPartsFromUserMessage,
  buildSystemMessage,
  createToolProgressHandler,
  createAgentToolProgressHandler,
  computeUsageFromMetrics,
  buildInitialSystemReminders,
  insertAfterFunctionResponses,
} from './nonInteractive/nonInteractiveHelpers.js';
import { LoopReason } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { formatLoopDetectedMessage } from './utils/loop-detected-message.js';
import type { LoopStop } from './utils/loop-detected-message.js';

interface HeadlessGoalTurn extends GoalContinuationTurn {
  permit: GoalTurnPermit;
  turnKey: string;
  controller: AbortController;
  origin: 'runtime' | 'user';
}

function sameGoalPermit(
  left: GoalTurnPermit | undefined,
  right: GoalTurnPermit,
): boolean {
  return (
    left?.goalId === right.goalId &&
    left.revision === right.revision &&
    left.turnId === right.turnId
  );
}

/**
 * The TEXT rendering of a Goal control's outcome.
 *
 * Exported so its shape can be pinned directly: the states worth checking --
 * a Goal mid-run, one with no budget, one that has billed nothing -- are far
 * cheaper to construct as snapshots than to drive a headless run into.
 */
export function formatGoalState(
  snapshot: GoalSnapshotV2,
  operation: 'status' | 'set' | 'edit' | 'pause' | 'resume' | 'clear',
): string {
  const goal = snapshot.goal;
  if (!goal) {
    return operation === 'clear' ? 'Goal cleared.' : 'No Goal is set.';
  }
  const status =
    goal.status === 'usage_limited' ? 'usage limited' : goal.status;
  const summary = `Goal ${status}: ${goal.objective}`;
  // Spelled out rather than abbreviated: this output is read in a terminal
  // scrollback and piped into scripts, neither of which is helped by `1.2k`.
  const usage: string[] = [];
  if (goal.turnCount > 0) {
    const turns = goal.turnBudget ?? goal.turnCount;
    usage.push(
      `${goal.turnCount}${goal.turnBudget === undefined ? '' : ` of ${goal.turnBudget}`} ${turns === 1 ? 'turn' : 'turns'}`,
    );
  }
  if (goal.activeTimeMs > 0 && goal.activeTimeBudgetMs !== undefined) {
    usage.push(
      `${formatDuration(goal.activeTimeMs, { hideTrailingZeros: true })} of ${formatDuration(goal.activeTimeBudgetMs, { hideTrailingZeros: true })} active`,
    );
  }
  if (goal.tokensUsed > 0) {
    const used = goal.tokensUsed.toLocaleString('en-US');
    usage.push(
      goal.tokenBudget === undefined
        ? `${used} tokens`
        : `${used} of ${goal.tokenBudget.toLocaleString('en-US')} tokens`,
    );
  }
  const lines = [summary];
  if (usage.length > 0) lines.push(`Usage: ${usage.join(' · ')}`);
  // Every non-active status now carries a reason, so gating on two of them
  // drops a paused Goal's reason from TEXT output while STREAM_JSON still
  // ships it -- and the user doc promises every pause states why.
  // Written to stdout as it is, so it is sanitized: a pause reason can embed
  // a raw provider error.
  if (goal.status !== 'active' && goal.lastReason) {
    lines.push(`Reason: ${sanitizeTerminalText(goal.lastReason)}`);
  }
  return lines.join('\n');
}

async function claimUserGoalTurn(
  runtime: GoalRuntime,
  turnKey: string,
  signal: AbortSignal,
): Promise<GoalTurnPermit | undefined> {
  const immediate =
    runtime.permitForTurn(turnKey) ?? runtime.beginTurn(turnKey);
  if (immediate || runtime.getSnapshot().goal?.status !== 'active') {
    return immediate;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (permit: GoalTurnPermit | undefined, error?: unknown) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      if (error !== undefined) reject(error);
      else resolve(permit);
    };
    const inspect = () => {
      try {
        const permit = runtime.permitForTurn(turnKey);
        if (permit || runtime.getSnapshot().goal?.status !== 'active') {
          finish(permit);
        }
      } catch (error) {
        finish(undefined, error);
      }
    };
    const onAbort = () => finish(undefined);

    unsubscribe = runtime.subscribe(inspect);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else inspect();
  });
}

/**
 * Headless handling for fired loop sentinels. loop.md and autonomous sentinel
 * expansion is interactive-only for now, so a bare sentinel can't be turned into
 * a real prompt here — the tick is skipped (no-op) rather than sent to the model
 * as empty content. Returns true when `job` was a sentinel so the caller skips
 * enqueuing it.
 *
 * A recurring SESSION (non-durable) loop.md job would otherwise stay in
 * `scheduler.sessionSize` and re-fire every interval, pinning the headless run
 * open forever (the hold-open resolves only when sessionSize hits zero); delete
 * it so the run can terminate. Durable jobs are left untouched here — they
 * persist for a future owning session and never count toward sessionSize — and
 * a one-shot job is already removed before it fires.
 *
 * Note: a DURABLE loop.md sentinel never even reaches this callback in headless,
 * because `setSkipDurableFire` filters it at the scheduler before any fire or
 * lastFiredAt persist (otherwise the tick would be marked fired while the work
 * is skipped — silent loss). This guard's durable branch is kept defensive.
 */
export function skipHeadlessLoopSentinel(
  scheduler: CronScheduler,
  job: CronJob,
): boolean {
  if (!isHeadlessLoopSentinel(job.prompt)) {
    return false;
  }
  if (job.recurring && !job.durable) {
    // A user created this recurring loop.md cron via /loop in interactive mode;
    // deleting it here is otherwise silent, so leave a trace of why it vanished
    // from `cron list` when the same workspace is later run headless.
    debugLogger.debug(
      'skipHeadlessLoopSentinel: cleaning up recurring session loop.md cron in headless mode',
      { jobId: job.id },
    );
    // delete() removes the in-memory job synchronously before any await, so the
    // sessionSize check that follows this call sees it gone; the returned promise
    // has no on-disk work for a session job. Fire-and-forget, but swallow a
    // rejection so a future async delete() can't surface as an unhandled
    // rejection (fatal under Node's --unhandled-rejections=throw).
    void scheduler.delete(job.id).catch(() => {
      /* session job: nothing to clean up on a delete failure */
    });
  }
  return true;
}

const PROVIDER_DUPLICATE_ID_LOOP_STOP: LoopStop = {
  loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
  loopReason: LoopReason.PROVIDER_DUPLICATE_ID,
};

function emitLoopDetectedMessage(
  config: Config,
  stop: LoopStop | undefined,
): string {
  const message = formatLoopDetectedMessage(stop);
  // In TEXT mode the adapter swallows LoopDetected, so we print here. In
  // JSON modes the adapter emits a structured result, which is enough.
  if (config.getOutputFormat() !== OutputFormat.TEXT) {
    return message;
  }
  process.stderr.write(`${message}\n`);
  return message;
}

/** Emits a slash command's reply as an assistant message. */
function emitNonInteractiveAssistantText(
  adapter: JsonOutputAdapterInterface,
  message: string,
): void {
  adapter.startAssistantMessage();
  adapter.processEvent({
    type: LlmEventType.Content,
    value: message,
  } as unknown as Parameters<JsonOutputAdapterInterface['processEvent']>[0]);
  adapter.finalizeAssistantMessage();
}

/**
 * Emits a final message for slash command results.
 * Note: systemMessage should already be emitted before calling this function.
 */
async function emitNonInteractiveFinalMessage(params: {
  message: string;
  isError: boolean;
  adapter: JsonOutputAdapterInterface;
  config: Config;
  startTimeMs: number;
  beforeEmit: () => Promise<void>;
}): Promise<void> {
  const { message, isError, adapter, config } = params;

  // JSON output mode: emit assistant message and result
  // (systemMessage should already be emitted by caller)
  emitNonInteractiveAssistantText(adapter, message);

  const metrics = uiTelemetryService.getMetrics();
  const usage = computeUsageFromMetrics(metrics);
  const outputFormat = config.getOutputFormat();
  const stats =
    outputFormat === OutputFormat.JSON
      ? uiTelemetryService.getMetrics()
      : undefined;

  await params.beforeEmit();
  adapter.emitResult({
    isError,
    durationMs: Date.now() - params.startTimeMs,
    apiDurationMs: 0,
    numTurns: 0,
    errorMessage: isError ? message : undefined,
    usage,
    stats,
    summary: message,
  });
}

/**
 * Provides optional overrides for `runNonInteractive` execution.
 *
 * @param abortController - Optional abort controller for cancellation.
 * @param adapter - Optional JSON output adapter for structured output formats.
 * @param userMessage - Optional CLI user message payload for preformatted input.
 * @param controlService - Optional control service for future permission handling.
 */
export interface RunNonInteractiveOptions {
  humanInput?: HumanPromptInput;
  /**
   * A structured SDK message whose `input` also carries blocks that are not
   * text: its text blocks, which the Mods' prompt.submit hooks hear, and its
   * other blocks as `input` serializes them, which follow a rewritten text.
   */
  promptParts?: { text: string; blocks: string[] };
  /**
   * An SDK message no person typed: it carries tool blocks or answers a tool
   * call. The Mods' prompt.submit hooks do not hear it.
   */
  fromTool?: boolean;
  modSession?: ModSession;
  abortController?: AbortController;
  adapter?: JsonOutputAdapterInterface;
  userMessage?: CLIUserMessage;
  controlService?: ControlService;
  sendMessageType?: SendMessageType;
  notificationDisplayText?: string;
  todoWorkChainId?: string;
  captureBackgroundTaskNotifications?: boolean;
  captureBackgroundTaskRegistrations?: boolean;
  captureMonitorNotifications?: boolean;
  captureMonitorRegistrations?: boolean;
  onResultEmitted?: () => void;
  /** Stop memory waiting at the session EOF deadline without cancelling a turn. */
  memoryWaitStopSignal?: AbortSignal;
  /**
   * Emit a terminal result and return from this turn when its controller is
   * aborted with {@link TurnInterruptedError}, instead of exiting the process.
   * Reusable stream-json sessions use this so a protocol interrupt does not
   * tear down the session; one-shot callers retain the process-level default.
   */
  recoverableCancellation?: boolean;
  /**
   * Continue the most recent unfinished turn from chat history instead of
   * submitting `input` (which is ignored). No new user message enters the
   * transcript: an orphaned trailing user entry is re-submitted with Retry
   * semantics, and dangling tool calls are closed with synthesized error
   * functionResponses sent as a ToolResult. When the last turn ended
   * cleanly the run emits a no-op result and exits 0.
   */
  continueInterrupted?: boolean;
}

/**
 * Partition headless tool-call requests into consecutive batches by
 * concurrency safety, mirroring the interactive scheduler
 * (CoreToolScheduler). Consecutive concurrency-safe calls (independent
 * sub-agents, read-only shells, pure reads) merge into a single parallel
 * batch; every unsafe call (edits, writes, mutating shells) forms its own
 * sequential batch. Request order is preserved.
 *
 * Reuses core's `partitionByConcurrencySafety` so the headless and
 * interactive runtimes share one partition algorithm and can't diverge on
 * which tool sets they parallelize. Kinds are resolved from the registry
 * under the tool's canonical name (via `canonicalToolName`, as execution and
 * the interactive scheduler do) so a legacy alias — e.g. `search_file_content`
 * for `grep` — classifies with the same safety and doesn't parallelize
 * differently from the TUI. A valid ToolCall envelope uses its hidden target's
 * identity for the same reason. An unregistered tool resolves to `undefined`,
 * which {@link isToolCallConcurrencySafe} treats as unsafe.
 */
function partitionHeadlessToolCalls(
  requests: ToolCallRequestInfo[],
  config: Config,
): Array<ConcurrencyBatch<ToolCallRequestInfo>> {
  // A PreToolUse or PermissionRequest hook can replace a read-only command
  // after this check, so such a shell call runs alone. A skill earlier in
  // the batch may register those hooks before the call runs.
  let skillBefore = false;
  return partitionByConcurrencySafety(requests, (request) => {
    const executionRequest = getHeadlessExecutionRequest(request, config);
    const canonicalName = canonicalToolName(executionRequest.name);
    const kind = config.getToolRegistry().getTool(canonicalName)?.kind;
    const inputMayChange =
      kind === Kind.Execute &&
      (skillBefore ||
        (!config.getDisableAllHooks() &&
          (config.hasHooksForEvent('PreToolUse') ||
            config.hasHooksForEvent('PermissionRequest'))));
    skillBefore ||= canonicalName === ToolNames.SKILL;
    return (
      !inputMayChange &&
      isToolCallConcurrencySafe(
        executionRequest.name,
        kind,
        executionRequest.args,
      )
    );
  });
}

function getHeadlessExecutionRequest(
  request: ToolCallRequestInfo,
  config: Config,
): ToolCallRequestInfo {
  if (canonicalToolName(request.name) !== ToolNames.TOOL_CALL) {
    return request;
  }

  const targetName = request.args['name'];
  let targetArgs = request.args['arguments'];
  if (typeof targetArgs === 'string') {
    try {
      targetArgs = JSON.parse(targetArgs) as unknown;
    } catch {
      return request;
    }
  }
  if (
    typeof targetName !== 'string' ||
    typeof targetArgs !== 'object' ||
    targetArgs === null ||
    Array.isArray(targetArgs)
  ) {
    return request;
  }

  const registry = config.getToolRegistry();
  const target = registry.getTool(canonicalToolName(targetName));
  if (!target || !registry.isDeferredAndHidden(target.name)) {
    return request;
  }

  return {
    ...request,
    name: target.name,
    args: targetArgs as Record<string, unknown>,
  };
}

/**
 * Executes the non-interactive CLI flow for a single request.
 */
export async function runNonInteractive(
  config: Config,
  settings: LoadedSettings,
  input: string,
  prompt_id: string,
  options: RunNonInteractiveOptions = {},
): Promise<number> {
  return promptIdContext.run(prompt_id, async (): Promise<number> => {
    // Create output adapter based on format
    let adapter: JsonOutputAdapterInterface;
    const outputFormat = config.getOutputFormat();

    if (options.adapter) {
      adapter = options.adapter;
    } else if (outputFormat === OutputFormat.STREAM_JSON) {
      adapter = new StreamJsonOutputAdapter(
        config,
        config.getIncludePartialMessages(),
      );
    } else {
      adapter = new JsonOutputAdapter(config);
    }
    const ownsAdapter = options.adapter === undefined;
    const formatTerminalStreamError = (error: unknown): string => {
      const errorText = parseAndFormatApiError(
        error,
        config.getContentGeneratorConfig()?.authType,
        outputFormat === OutputFormat.TEXT ? t : undefined,
      );
      if (outputFormat === OutputFormat.TEXT) {
        process.stderr.write(`${sanitizeTerminalText(errorText)}\n`);
      }
      return errorText;
    };
    const modSession =
      options.modSession ?? ModSession.create(config, settings, adapter);
    const ownsModSession = options.modSession === undefined;
    // The prompt's turn, from its admission to its answer or its exit.
    let modTurn: ModTurn | undefined;
    const unsubscribeRecordingFailure = ownsAdapter
      ? subscribeToHeadlessChatRecordingFailures(config, adapter)
      : undefined;
    let chatRecordingSettlement: Promise<void> | undefined;
    const settleBeforeTerminalOutput = (): Promise<void> => {
      chatRecordingSettlement ??= (async () => {
        // An exit that did not reach the answer ended the turn on its way. A
        // tripped run budget aborts the same controller, but is an error.
        await modTurn?.complete(
          abortController.signal.aborted && !budgetEnforcer.getExceeded()
            ? 'aborted'
            : 'error',
        );
        if (ownsModSession) await modSession?.close();
        modSession?.flushLogs();
        await settleChatRecording(config, { finalize: ownsAdapter });
      })();
      return chatRecordingSettlement;
    };
    // A one-shot run has no session EOF moment. Failure and cancellation
    // terminals still get a bounded window per drain: without one, a failed
    // `qwen -p` run with an extraction in flight stays alive after its error
    // envelope is already on the wire. The success terminal instead waits
    // for the memory writes the same turn started, bounded only by the run's
    // own abort — the base behavior, so a success path never introduces a
    // wait deadline the base did not have.
    const drainPendingMemoryTasks = (
      successTerminal: boolean = false,
    ): Promise<void> => {
      const client = config.getLlmClient();
      if (options.memoryWaitStopSignal) {
        return waitForPendingMemoryTasks(
          client,
          abortController.signal,
          options.memoryWaitStopSignal,
        );
      }
      if (successTerminal) {
        return waitForPendingMemoryTasks(client, abortController.signal);
      }
      const oneShotMemoryWindow = new AbortController();
      const oneShotMemoryWindowTimer = setTimeout(
        () => oneShotMemoryWindow.abort(),
        ONE_SHOT_MEMORY_WAIT_TIMEOUT_MS,
      );
      return waitForPendingMemoryTasks(
        client,
        abortController.signal,
        oneShotMemoryWindow.signal,
      ).finally(() => clearTimeout(oneShotMemoryWindowTimer));
    };
    let resultEmitted = false;
    const emitResult = async (
      result: Parameters<JsonOutputAdapterInterface['emitResult']>[0],
    ): Promise<void> => {
      try {
        await settleBeforeTerminalOutput();
        // Fire the callback only after a successful emit. The continue caller
        // (session.ts) uses it to mark the result as delivered and swallow any
        // later error; if emitResult itself throws, the flag must stay unset so
        // the error still surfaces instead of losing both result and error.
        adapter.emitResult(result);
        resultEmitted = true;
        options.onResultEmitted?.();
        await modSession?.flushOutput();
      } finally {
        // Write the result first, but keep the invocation alive for memory
        // writes — unbounded on a success terminal, as in the base; an
        // error terminal keeps the bounded failure window below.
        await drainPendingMemoryTasks(!result.isError);
      }
    };

    // Get readonly values once at the start
    const sessionId = config.getSessionId();
    const permissionMode = config.getApprovalMode() as PermissionMode;
    const cleanupReviewWorktrees = (gitTimeout?: number) => {
      // Review leases live in the tool-writable workspace in this mode.
      if (config.getShellExecutionSandbox?.()) return;
      cleanupReviewWorktreeLeases({
        sessionId,
        promptId: prompt_id,
        repositoryRoot: config.getProjectRoot(),
        gitTimeout,
      });
    };
    const unregisterReviewWorktreeCleanup = registerCleanup(() =>
      cleanupReviewWorktrees(1_000),
    );

    let turnCount = 0;
    let limitedTurnCount = 0;
    let totalApiDurationMs = 0;
    const startTime = Date.now();
    let activeInteractionPromptId = prompt_id;
    let activeInteractionOwner: ReturnType<typeof getActiveInteractionSpan>;
    const selectActiveInteraction = (
      promptId: string,
      startsInteraction = false,
    ) => {
      if (startsInteraction || activeInteractionPromptId !== promptId) {
        activeInteractionOwner = undefined;
      }
      activeInteractionPromptId = promptId;
    };
    const captureActiveInteractionOwner = () => {
      activeInteractionOwner ??= getActiveInteractionSpan(
        activeInteractionPromptId,
      );
      return activeInteractionOwner;
    };
    const endActiveInteraction = (
      status: 'ok' | 'error' | 'cancelled',
      metadata: {
        errorMessage?: string;
        errorType?: string;
      } = {},
    ) => {
      const owner = captureActiveInteractionOwner();
      if (
        !owner ||
        getActiveInteractionSpan(activeInteractionPromptId) !== owner
      ) {
        return;
      }
      endInteractionSpan(status, {
        promptId: activeInteractionPromptId,
        ...metadata,
      });
    };

    const llmClient = config.getLlmClient();
    const abortController = options.abortController ?? new AbortController();
    const queuedGoalTurns: HeadlessGoalTurn[] = [];
    let activeGoalTurn: HeadlessGoalTurn | undefined;
    let goalRuntimeUnsubscribe: (() => void) | undefined;
    const emitGoalSnapshot = (snapshot: GoalSnapshotV2) => {
      adapter.processEvent({
        type: LlmEventType.GoalState,
        value: snapshot,
      });
    };
    const observeGoalRuntime = (runtime: GoalRuntime) => {
      goalRuntimeUnsubscribe ??= runtime.subscribe(emitGoalSnapshot);
    };
    const stopAtSessionTurnLimit = async (): Promise<never> => {
      await failClosedActiveGoalTurn(
        'Headless Goal stopped after the session turn limit',
      );
      await cancelWorkflowRuns();
      await settleBeforeTerminalOutput();
      if (!ownsAdapter) {
        throw createMaxTurnsExceededError(config);
      }
      return handleMaxTurnsExceededError(config);
    };
    const enforceSessionTurnLimit = async (
      isRuntimeGoalTurn: boolean,
    ): Promise<void> => {
      if (isRuntimeGoalTurn) return;

      limitedTurnCount++;
      const maxSessionTurns = config.getMaxSessionTurns();
      if (maxSessionTurns >= 0 && limitedTurnCount > maxSessionTurns) {
        await stopAtSessionTurnLimit();
      }
    };
    let goalHostUnbind: (() => void) | undefined;
    const goalHost: GoalTurnHost = {
      startGoalTurn: async (input) => {
        if (
          queuedGoalTurns.some(
            ({ permit }) => permit.turnId === input.permit.turnId,
          )
        ) {
          return;
        }
        const { permit, ...continuation } = input;
        queuedGoalTurns.push({
          permit: { ...permit },
          turnKey: `goal-runtime:${permit.turnId}`,
          controller: new AbortController(),
          origin: 'runtime',
          ...continuation,
        });
      },
      preemptGoalTurn: (reason) => {
        for (const turn of queuedGoalTurns.splice(0)) {
          turn.controller.abort(reason);
        }
        activeGoalTurn?.controller.abort(reason);
      },
    };
    const bindGoalHost = () => {
      goalHostUnbind ??= config.bindGoalTurnHost(goalHost);
    };
    const markGoalTurnDelivered = (turn: HeadlessGoalTurn): void => {
      try {
        config.getGoalRuntime().markTurnDelivered(turn.turnKey);
      } catch {
        // Goal runtime is optional during early initialization.
      }
    };
    let settlingGoalTurn: HeadlessGoalTurn | undefined;
    let goalTurnSettlement: Promise<void> | undefined;
    const failClosedActiveGoalTurn = (
      reason: string,
      pauseReason?: string,
    ): Promise<void> => {
      const turn = activeGoalTurn;
      if (!turn) return Promise.resolve();
      if (settlingGoalTurn === turn && goalTurnSettlement) {
        return goalTurnSettlement;
      }

      settlingGoalTurn = turn;
      goalTurnSettlement = (async () => {
        if (!turn.controller.signal.aborted) {
          turn.controller.abort(reason);
        }

        try {
          const runtime = await config.getGoalRuntimeReady();
          if (
            !sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)
          ) {
            return;
          }

          if (runtime.getSnapshot().goal?.status === 'active') {
            try {
              await runtime.dispatch({
                action: 'pause',
                expectedGoalId: turn.permit.goalId,
                expectedRevision: turn.permit.revision,
                reason:
                  pauseReason ?? goalPauseReasonForHeadlessFailure(reason),
              });
            } catch (error) {
              debugLogger.warn('Failed to pause terminal headless Goal', error);
            }
          }

          try {
            await config.getChatRecordingService?.()?.flush();
          } catch (error) {
            debugLogger.warn('Failed to flush terminal headless Goal', error);
          }

          if (
            sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)
          ) {
            await runtime.finishTurn(turn.permit);
          }
        } catch (error) {
          debugLogger.warn('Failed to close terminal headless Goal', error);
        } finally {
          if (activeGoalTurn === turn) {
            activeGoalTurn = undefined;
          }
          if (settlingGoalTurn === turn) {
            settlingGoalTurn = undefined;
            goalTurnSettlement = undefined;
          }
        }
      })();
      return goalTurnSettlement;
    };
    const finishGoalTurn = async (turn: HeadlessGoalTurn): Promise<void> => {
      const runtime = await config.getGoalRuntimeReady();
      if (!sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)) {
        return;
      }

      let abortSettlement: Promise<void> | undefined;
      const pauseOnAbort = () => {
        // Read the enforcer here rather than above: `budgetEnforcer` is
        // declared after `finishGoalTurn`, and this listener only ever runs
        // from call sites that follow its `start()`.
        const exceeded = budgetEnforcer.getExceeded();
        abortSettlement ??= runtime
          .dispatch({
            action: 'pause',
            expectedGoalId: turn.permit.goalId,
            expectedRevision: turn.permit.revision,
            // The only thing that aborts this controller without tripping a
            // budget is a signal or the embedder cancelling the run, which
            // `routeAbort` names a user interrupt. Naming it anything else
            // here would make the recorded reason depend on which side of
            // `finishTurn`'s persistence window the same Ctrl+C landed on.
            reason: exceeded
              ? goalPauseReasonForRunBudget(exceeded.kind)
              : GOAL_PAUSE_REASON_USER_INTERRUPT,
          })
          .then(() => undefined)
          .catch((error) => {
            debugLogger.warn('Failed to pause aborted headless Goal', error);
          });
      };
      abortController.signal.addEventListener('abort', pauseOnAbort, {
        once: true,
      });
      if (abortController.signal.aborted) pauseOnAbort();

      try {
        if (!abortController.signal.aborted) {
          await runtime.finishTurn(turn.permit);
        }
      } finally {
        abortController.signal.removeEventListener('abort', pauseOnAbort);
        await abortSettlement;
      }
    };

    // Run-level budget enforcement for headless / unattended runs
    // (issue #4103). Explicit per-request safety limits still apply to Goal
    // turns; only the generic session turn limit excludes runtime Goal
    // continuations. Tied to the same abortController as user-initiated
    // SIGINT so the existing cancellation plumbing carries the abort;
    // `routeAbort` below interprets the reason so the user sees
    // "budget exceeded" instead of a generic "cancelled" envelope.
    const budgetEnforcer = new RunBudgetEnforcer(
      {
        maxWallTimeSeconds: config.getMaxWallTimeSeconds(),
        maxToolCalls: config.getMaxToolCalls(),
      },
      abortController,
    );
    const stampBudgetAbort = () => {
      const exceeded = budgetEnforcer.getExceeded();
      if (!exceeded) return;
      endActiveInteraction('error', {
        errorMessage: exceeded.message,
        errorType: 'run_budget_exceeded',
      });
    };
    abortController.signal.addEventListener('abort', stampBudgetAbort, {
      once: true,
    });
    budgetEnforcer.start();

    /**
     * Called at every abort-detection site in place of
     * `handleCancellationError` directly. If a budget tripped, surface the
     * structured budget error (exit 55); otherwise fall through to the
     * SIGINT / user-cancel path (exit 130) so existing behavior is
     * preserved for one-shot runs. Caller-owned turns throw to emit their
     * terminal result without exiting the host process.
     */
    let abortExitCommitted = false;
    const markAbortExitCommitted = (): void => {
      abortExitCommitted = true;
    };
    const cancelWorkflowRuns = () =>
      cancelAndSettleWorkflowRuns(config.getWorkflowRunRegistry());
    const routeAbort = async (): Promise<never> => {
      const exceeded = budgetEnforcer.getExceeded();
      const reason: unknown = abortController.signal.reason;
      const recoverable =
        !exceeded &&
        reason instanceof TurnInterruptedError &&
        (options.recoverableCancellation === true ||
          reason instanceof ModTurnAbortedError);
      endActiveInteraction(exceeded ? 'error' : 'cancelled', {
        ...(exceeded
          ? {
              errorMessage: exceeded.message,
              errorType: 'run_budget_exceeded',
            }
          : {}),
      });
      await Promise.all([
        recoverable ? undefined : cancelWorkflowRuns(),
        failClosedActiveGoalTurn(
          exceeded?.message ?? 'Headless Goal execution was cancelled',
          exceeded
            ? goalPauseReasonForRunBudget(exceeded.kind)
            : GOAL_PAUSE_REASON_USER_INTERRUPT,
        ),
      ]);
      await settleBeforeTerminalOutput();
      if (exceeded) {
        if (!ownsAdapter) {
          throw new Error(exceeded.message);
        }
        await handleBudgetExceededError(
          config,
          exceeded,
          markAbortExitCommitted,
        );
        // Explicit unreachable — `handleBudgetExceededError` is `never`
        // in production (it calls `process.exit`). If a test stubs
        // `process.exit` or a future refactor makes the handler
        // resumable, this throw carries the original budget message
        // so the outer catch's `errorMessage` field stays actionable
        // (vs. a useless literal "unreachable").
        throw new Error(exceeded.message);
      }
      if (recoverable) throw reason;
      if (!ownsAdapter) {
        throw new Error('Operation cancelled.');
      }
      await handleCancellationError(config, markAbortExitCommitted);
      throw new Error('Operation cancelled.');
    };

    const logSkippedTerminalToolCalls = (
      requests: readonly ToolCallRequestInfo[],
    ): void => {
      if (requests.length === 0) return;
      const calls = requests
        .map((request) => `${request.name}(${request.callId})`)
        .join(', ');
      debugLogger.warn(
        `[Headless] Skipping buffered tool calls after terminal API error: ${calls}`,
      );
    };

    interface LocalQueueItem {
      displayText: string;
      modelText: string;
      sendMessageType: SendMessageType;
      // A prompt a Mod submitted, which runs as a turn of its own.
      modPrompt?: ModQueuedPrompt;
      todoWorkChainId?: string;
      monitorId?: string;
      workflowHandle?: WorkflowRunHandle;
      sdkNotification?: {
        task_id: string;
        tool_use_id?: string;
        status: BackgroundTaskStatus;
        usage?: {
          total_tokens: number;
          tool_uses: number;
          duration_ms: number;
        };
      };
    }
    const localQueue: LocalQueueItem[] = [];
    // The Mods' own prompts wait for the session to be idle, as the queue's
    // other items do.
    const pullModPrompts = () => {
      for (
        let prompt = modSession?.takeSubmittedPrompt();
        prompt;
        prompt = modSession?.takeSubmittedPrompt()
      )
        localQueue.push({
          displayText: prompt.text,
          modelText: frameModPrompt(prompt),
          sendMessageType: SendMessageType.UserQuery,
          modPrompt: prompt,
        });
    };
    const sdkOnlyMonitorQueue: LocalQueueItem[] = [];
    const isCancelledMonitorEvent = (item: LocalQueueItem) =>
      Boolean(
        item.monitorId &&
          item.sdkNotification?.status === 'running' &&
          config.getMonitorRegistry().get(item.monitorId)?.status ===
            'cancelled',
      );
    const emitNotificationToSdk = (item: LocalQueueItem) => {
      if (item.sendMessageType !== SendMessageType.Notification) return;
      adapter.emitUserMessage([{ text: item.displayText }]);
      if (item.sdkNotification) {
        adapter.emitSystemMessage('task_notification', item.sdkNotification);
      }
    };
    // The client did not send a Mod's prompt, so it learns of it as it does of
    // a notification: the text as a user message, then who submitted it.
    const emitModPromptToSdk = (prompt: ModQueuedPrompt) => {
      adapter.emitUserMessage([{ text: prompt.text }]);
      adapter.emitSystemMessage('mod_prompt', { mod: prompt.plugin });
    };
    const flushQueuedNotificationsToSdk = (queue: LocalQueueItem[]) => {
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (!isCancelledMonitorEvent(item)) {
          emitNotificationToSdk(item);
        }
      }
    };
    let captureMonitorTurnsInLocalQueue = true;
    let oneShotMonitorsFinalized = false;
    const finalizeOneShotMonitors = () => {
      if (
        options.captureMonitorNotifications === false ||
        oneShotMonitorsFinalized
      )
        return;
      oneShotMonitorsFinalized = true;
      captureMonitorTurnsInLocalQueue = false;
      config.getMonitorRegistry().abortAll();
      flushQueuedNotificationsToSdk(sdkOnlyMonitorQueue);
    };
    let backgroundTaskTerminalDrain: Promise<void> | undefined;
    const abortBackgroundTasksAndHoldBackNotifications = async () => {
      // A caller-owned adapter belongs to a reusable host. Its background
      // tasks are session-owned and must survive a turn-scoped error or
      // interrupt; the Session tears them down when the session itself ends.
      if (!ownsAdapter) return;

      // Several terminal routes converge through the outer catch. Share one
      // promise so a route that already drained cannot start a second abort
      // or extend the bounded holdback by another full window.
      backgroundTaskTerminalDrain ??= (async () => {
        const registry = config.getBackgroundTaskRegistry();
        registry.abortAll();
        // `abortAll()` marks each task `cancelled` synchronously, but the
        // matching task_notification is emitted later by the task's natural
        // handler. One-shot terminal paths that call this helper hold back
        // briefly so stream-json can pair task_started with task_notification.
        const holdbackDeadline = Date.now() + STRUCTURED_SHUTDOWN_HOLDBACK_MS;
        while (
          Date.now() < holdbackDeadline &&
          registry.hasUnfinalizedTasks()
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      await backgroundTaskTerminalDrain;
    };

    // EPIPE: don't process.exit here — that bypasses the caller's
    // runExitCleanup → flush() and drops queued JSONL writes. Destroy
    // stdout instead and let the natural return drive cleanup. (Aborting
    // is also wrong: the abort path runs handleCancellationError → exit
    // 130 and re-introduces the same bypass.)
    let pipeBroken = false;
    let workflowApprovalChannelRegistered = false;
    const stdoutErrorHandler = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' && !pipeBroken) {
        pipeBroken = true;
        process.stdout.destroy();
      }
    };
    let stderrPipeBroken = false;
    const stderrErrorHandler = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' && !stderrPipeBroken) {
        stderrPipeBroken = true;
        process.stderr.destroy();
      }
    };

    // Setup signal handlers for graceful shutdown
    const shutdownHandler = () => {
      debugLogger.debug('[runNonInteractive] Shutdown signal received');
      abortController.abort();
    };

    // ─── Teammate message queue ─────────────────────────
    // When teammates send messages to the leader, they
    // accumulate here and are drained into the LLM
    // conversation between turns.
    const pendingTeammateMessages: string[] = [];
    // Track the manager we're currently bound to so we can
    // detach the leader callback and approval listener before
    // a new manager is installed (or in `finally`). Without
    // this, a reused stream-json session could leave callbacks
    // attached to a stale TeamManager.
    let boundManager: import('@qwen-code/qwen-code-core').TeamManager | null =
      null;
    let approvalListener:
      | ((
          event: import('@qwen-code/qwen-code-core').TeammateApprovalRequestEvent,
        ) => void)
      | null = null;
    const detachFromManager = (
      m: import('@qwen-code/qwen-code-core').TeamManager,
    ) => {
      m.setLeaderMessageCallback(null);
      if (approvalListener) {
        m.getEventEmitter().off(
          TeamEventType.TEAMMATE_APPROVAL_REQUEST,
          approvalListener,
        );
        approvalListener = null;
      }
    };
    const onTeamManagerChangeHandler = (
      manager: import('@qwen-code/qwen-code-core').TeamManager | null,
    ) => {
      // Detach from the previous manager before rebinding.
      if (boundManager && boundManager !== manager) {
        detachFromManager(boundManager);
      }
      boundManager = manager;
      if (manager) {
        manager.setLeaderMessageCallback((formatted) => {
          pendingTeammateMessages.push(formatted);
        });

        // Route teammate tool approvals through the session's
        // permission channel.
        if (options.controlService) {
          // Stream-json mode: SDK handles approvals. Catch instead of
          // void: the handler's own error path re-issues a respond()
          // that can reject (teammate terminated mid-request), and a
          // voided rejection here is an unhandledRejection in an SDK
          // session — mirror the headless listeners below.
          approvalListener = (event) => {
            options
              .controlService!.permission.handleTeammateApproval(event)
              .catch((err) => {
                debugLogger.warn('Teammate approval handling failed:', err);
              });
          };
        } else {
          // Headless / non-stream-json mode: there is no UI to
          // surface a prompt, so the only safe options are
          // YOLO (auto-approve) or Cancel. Without this fallback
          // listener, the event has no subscriber and the teammate
          // hangs until its 600s stall timeout fires.
          approvalListener = (event) => {
            const mode = config.getApprovalMode();
            const confirmationDetails = event.confirmationDetails;
            const requiresExplicitHostApproval =
              confirmationDetails?.type !== 'plan' &&
              confirmationDetails !== undefined &&
              'hideAlwaysAllow' in confirmationDetails &&
              confirmationDetails.hideAlwaysAllow === true;
            if (mode === ApprovalMode.YOLO && !requiresExplicitHostApproval) {
              // `respond` may reject if the teammate terminates between the
              // approval request and our response — catch it so it doesn't
              // become an unhandledRejection that can crash the process.
              event
                .respond(ToolConfirmationOutcome.ProceedOnce)
                .catch((err) => {
                  debugLogger.warn(
                    'Teammate approval ProceedOnce failed:',
                    err,
                  );
                });
              return;
            }
            // Surface a clear reason on stderr — otherwise the
            // failure looks like the teammate gave up for no reason.
            const reason = requiresExplicitHostApproval
              ? mode === ApprovalMode.YOLO
                ? `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": this request requires an explicit interactive approval surface and cannot be bypassed by YOLO mode.`
                : `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": this request requires an explicit interactive approval surface, which is unavailable in non-stream-json mode with the current approval mode (${mode}). Use --input-format stream-json --output-format stream-json to review it.`
              : `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": current approval mode (${mode}) cannot prompt in non-stream-json mode. Use --yolo or stream-json to allow teammate tool calls.`;
            process.stderr.write(`[team] ${reason}\n`);
            // Also surface to the leader's LLM, otherwise it just
            // sees the teammate fail without any signal that an
            // approval was needed and the host couldn't prompt.
            pendingTeammateMessages.push(
              `<team_notice>\n${reason}\n</team_notice>`,
            );
            event
              .respond(ToolConfirmationOutcome.Cancel, {
                cancelMessage: reason,
              })
              .catch((err) => {
                debugLogger.warn('Teammate approval Cancel failed:', err);
              });
          };
        }
        manager
          .getEventEmitter()
          .on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, approvalListener);
      }
    };

    // First-turn SendMessageType override for continuation turns; null means
    // the regular options.sendMessageType / UserQuery selection applies.
    let continueSendType: SendMessageType | null = null;

    try {
      process.stdout.on('error', stdoutErrorHandler);
      process.stderr.on('error', stderrErrorHandler);

      process.on('SIGINT', shutdownHandler);
      process.on('SIGTERM', shutdownHandler);

      try {
        await modSession?.initialize(abortController.signal);
      } catch (error) {
        adapter.emitMessage(
          await buildSystemMessage(config, sessionId, permissionMode, settings),
        );
        modSession?.flushLogs();
        throw error;
      }

      if (options.controlService) {
        config
          .getWorkflowRunRegistry()
          .setApprovalRequestCallback((entry, approval, rawArgs, signal) =>
            options.controlService!.permission.handleWorkflowApproval(
              entry.runId,
              approval,
              rawArgs,
              signal,
            ),
          );
        workflowApprovalChannelRegistered = true;
      }

      config.onTeamManagerChange(onTeamManagerChangeHandler);

      // Handle the case where a manager already exists (e.g.,
      // a follow-up turn in a stream-json session that created
      // a team on a previous turn).
      const existingManager = config.getTeamManager();
      if (existingManager) {
        onTeamManagerChangeHandler(existingManager);
      }

      // Emit systemMessage first (always the first message in JSON mode)
      const systemMessage = await buildSystemMessage(
        config,
        sessionId,
        permissionMode,
        settings,
        modSession,
      );
      adapter.emitMessage(systemMessage);
      modSession?.flushLogs();

      const resumedSessionData = config.getResumedSessionData();
      if (resumedSessionData) {
        const restoredSessions =
          restoredBackgroundAgentSessions.get(config) ?? new Set<string>();
        if (!restoredSessions.has(sessionId)) {
          await config.loadPausedBackgroundAgents(sessionId);
          restoredSessions.add(sessionId);
          restoredBackgroundAgentSessions.set(config, restoredSessions);
        }
      }

      let initialPartList: PartListUnion | null = extractPartsFromUserMessage(
        options.userMessage,
      );
      const userMessageContent = options.userMessage?.message.content;
      let submittedPrompt =
        typeof userMessageContent === 'string'
          ? userMessageContent
          : Array.isArray(userMessageContent)
            ? userMessageContent
                .filter((block) => block.type === 'text')
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join(' ')
            : input;
      // Per-turn model override captured from an inline `/model <id> <prompt>`
      // slash command; seeds the loop-scoped `modelOverride` below so the
      // submitted prompt runs on the chosen model without a session switch.
      let inlineModelOverride: string | undefined;
      let promptAdmission: UserPromptAdmission | undefined;
      // The prompt as the Mods' prompt.submit hooks passed it on, the text
      // they rewrote it to, and the context they attached for the model.
      let prompt = input;
      let rewrittenText: string | undefined;
      let promptContext: string[] | undefined;
      // A slash command answered with a message while a Mod's prompt waits:
      // the run starts no turn of its own and goes on to run that prompt.
      let commandReplied = false;
      // The worktree notice a command's reply could not carry; the first
      // request the run sends takes it instead.
      let deferredReminder: string | undefined;

      if (options.continueInterrupted) {
        // Read the full history, not a bounded tail: the Retry send path in
        // client.ts strips the ENTIRE trailing user run, so detection must
        // re-submit exactly that run or the oldest orphans get dropped. This
        // runs once per (rare) continue request, so the full clone is fine.
        const history = llmClient.getChat().getHistory();
        const cancellation = getLastApiPromptCancellation(
          llmClient.getChat().getHistoryShallow(),
          await config.getChatRecordingService()!.readActiveTranscriptChain(),
        );
        const recoveryPlan = buildSessionRecoveryPlanFromApiHistory({
          sessionId,
          apiHistory: cancellation ? [] : history,
          completedToolCallIds: llmClient.getChat().getCompletedToolCallIds?.(),
        });
        debugLogger.info('[runNonInteractive] continueInterrupted recovery', {
          kind: recoveryPlan.kind,
          repairs: recoveryPlan.repairs,
          hasContinuation: recoveryPlan.continuation !== undefined,
        });
        if (!recoveryPlan.continuation) {
          await emitNonInteractiveFinalMessage({
            message: 'No interrupted turn to continue.',
            isError: false,
            adapter,
            config,
            startTimeMs: startTime,
            beforeEmit: settleBeforeTerminalOutput,
          });
          return 0;
        }

        initialPartList = recoveryPlan.continuation.parts;
        if (recoveryPlan.continuation.mode === 'retry_user_parts') {
          continueSendType = SendMessageType.Retry;
        } else {
          continueSendType = SendMessageType.ToolResult;
        }

        const reminderParts = buildInitialSystemReminders(config);
        if (reminderParts.length > 0 && initialPartList) {
          const continuationParts = normalizePartList(initialPartList);
          const hasSystemReminderPart = continuationParts.some(
            isWrappedSystemReminderPart,
          );
          if (!hasSystemReminderPart) {
            initialPartList = insertAfterFunctionResponses(
              continuationParts,
              reminderParts,
            );
          }
        }
      }

      if (!initialPartList) {
        // The person's own message, a slash command too, lets the Mods'
        // prompts start turns again.
        if (
          !options.fromTool &&
          (options.sendMessageType ?? SendMessageType.UserQuery) ===
            SendMessageType.UserQuery
        )
          modSession?.notePersonPrompt();
        let slashHandled = false;
        if (isSlashCommand(input)) {
          const slashCommandResult = await handleSlashCommand(
            input,
            abortController,
            config,
            settings,
            undefined,
            undefined,
            modSession,
            !options.fromTool &&
              (options.sendMessageType ?? SendMessageType.UserQuery) ===
                SendMessageType.UserQuery
              ? async () => {
                  if (abortController.signal.aborted) await routeAbort();
                  promptAdmission = await llmClient.admitUserPrompt(
                    input,
                    prompt_id,
                  );
                  if (abortController.signal.aborted) await routeAbort();
                  return !promptAdmission.blocked;
                }
              : undefined,
          );
          await modSession?.syncSession(
            slashCommandResult.resolvedCommand?.name === 'clear'
              ? 'clear'
              : 'resume',
          );
          switch (slashCommandResult.type) {
            case 'submit_prompt':
              // A slash command can replace the prompt entirely; fall back to @-command processing otherwise.
              initialPartList = slashCommandResult.content;
              // Stacked-skill overflow is a warning: the prompt still runs, so
              // the run keeps its exit code and stderr carries the notice.
              if (slashCommandResult.stackedSkillOverflow) {
                process.stderr.write(
                  `${slashCommandResult.stackedSkillOverflow}\n`,
                );
              }
              // Re-validate provider identity rather than trust the producer:
              // any slash command can set `modelOverride`, so the consumer
              // enforces that it names a model on the active provider before
              // redirecting API calls to it.
              if (
                slashCommandResult.modelOverride !== undefined &&
                isInlineModelOverrideAllowed(
                  config,
                  slashCommandResult.modelOverride,
                )
              ) {
                inlineModelOverride = slashCommandResult.modelOverride;
                debugLogger.debug(
                  `[runNonInteractive] inline model override captured: ${inlineModelOverride}`,
                );
              } else if (slashCommandResult.modelOverride !== undefined) {
                debugLogger.warn(
                  `[runNonInteractive] ignoring model override '${slashCommandResult.modelOverride}': not a model on the active provider`,
                );
              }
              slashHandled = true;
              break;
            case 'goal_control': {
              const { snapshot } = slashCommandResult.response;
              const shouldRunGoalWorker =
                snapshot.goal?.status === 'active' &&
                (slashCommandResult.operation.kind === 'set' ||
                  slashCommandResult.operation.kind === 'edit' ||
                  slashCommandResult.operation.kind === 'resume');
              try {
                observeGoalRuntime(await config.getGoalRuntimeReady());
              } catch (error) {
                // `goalCommand` already degrades a persistence-unavailable
                // `status`/`clear` into a successful empty snapshot; asking
                // for the very runtime that just failed must not turn that
                // answer back into an exit-1 crash. Only a snapshot that
                // still needs a worker genuinely requires the runtime.
                if (
                  shouldRunGoalWorker ||
                  !(error instanceof GoalPersistenceUnavailableError)
                ) {
                  throw error;
                }
                debugLogger.debug(
                  '[runNonInteractive] canonical Goal runtime unavailable; answering goal_control from the degraded snapshot',
                );
              }
              emitGoalSnapshot(snapshot);

              const message = formatGoalState(
                snapshot,
                slashCommandResult.operation.kind,
              );
              if (!shouldRunGoalWorker) {
                await emitNonInteractiveFinalMessage({
                  message,
                  isError: false,
                  adapter,
                  config,
                  startTimeMs: startTime,
                  beforeEmit: settleBeforeTerminalOutput,
                });
                return 0;
              }

              if (outputFormat === OutputFormat.TEXT) {
                process.stdout.write(`${message}\n`);
              }
              bindGoalHost();
              activeGoalTurn = queuedGoalTurns.shift();
              if (!activeGoalTurn) {
                throw new FatalInputError(
                  'The Goal runtime did not schedule a continuation.',
                );
              }
              markGoalTurnDelivered(activeGoalTurn);
              initialPartList = buildGoalContinuationParts(
                activeGoalTurn,
                config.getToolRegistry?.(),
              );
              slashHandled = true;
              break;
            }
            case 'message': {
              // A Mod command that submitted a prompt hands the work on to
              // the model: its reply is shown, and the prompt's turn starts
              // once the run is idle, as after a turn.
              if (
                slashCommandResult.messageType !== 'error' &&
                modSession?.hasSubmittedPrompts
              ) {
                // Text output prints only the run's last answer, which is
                // the Mod turn's, so the reply is written as it comes.
                if (outputFormat === OutputFormat.TEXT)
                  process.stdout.write(`${slashCommandResult.content}\n`);
                else
                  emitNonInteractiveAssistantText(
                    adapter,
                    slashCommandResult.content,
                  );
                commandReplied = true;
                slashHandled = true;
                break;
              }
              // systemMessage already emitted above
              await emitNonInteractiveFinalMessage({
                message: slashCommandResult.content,
                isError: slashCommandResult.messageType === 'error',
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return slashCommandResult.messageType === 'error' ? 1 : 0;
            }
            case 'stream_messages':
              throw new FatalInputError(
                'Stream messages mode is not supported in non-interactive CLI',
              );
            case 'unsupported': {
              await emitNonInteractiveFinalMessage({
                message: slashCommandResult.reason,
                isError: true,
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return 1;
            }
            case 'no_command':
              break;
            default: {
              const _exhaustive: never = slashCommandResult;
              throw new FatalInputError(
                `Unhandled slash command result type: ${(_exhaustive as { type: string }).type}`,
              );
            }
          }
        }

        if (!slashHandled) {
          // The hooks hear what was typed, not the serialized blocks.
          const heard = options.promptParts?.text ?? input;
          if (
            modSession &&
            !options.fromTool &&
            heard.trim() &&
            (options.sendMessageType ?? SendMessageType.UserQuery) ===
              SendMessageType.UserQuery
          ) {
            let submitted: Awaited<ReturnType<ModSession['submitPrompt']>>;
            try {
              submitted = await modSession.submitPrompt(
                heard,
                abortController.signal,
              );
            } catch (error) {
              if (abortController.signal.aborted) await routeAbort();
              throw error;
            }
            if ('drop' in submitted) {
              await emitNonInteractiveFinalMessage({
                message: submitted.drop,
                isError: true,
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return 1;
            }
            if (submitted.text !== heard) {
              rewrittenText = submitted.text;
              prompt = options.promptParts
                ? [rewrittenText, ...options.promptParts.blocks].join('\n')
                : rewrittenText;
              // The transcript keeps the same shape it has without a
              // rewrite: a message's other blocks stay after its text.
              submittedPrompt = prompt;
            }
            promptContext = submitted.context;
          }
          const { processedQuery, shouldProceed } = await handleAtCommand({
            query: prompt,
            config,
            onDebugMessage: () => {},
            messageId: Date.now(),
            signal: abortController.signal,
          });

          if (!shouldProceed || !processedQuery) {
            // An error occurred during @include processing (e.g., file not found).
            // The error message is already logged by handleAtCommand.
            throw new FatalInputError(
              'Exiting due to an error processing the @ command.',
            );
          }
          initialPartList = processedQuery as PartListUnion;
        }
      }

      if (!initialPartList) {
        initialPartList = [{ text: prompt }];
      }

      // Inject a worktree context notice into the model's first prompt.
      // Two sources: the `--worktree` startup flag (set by llm.tsx
      // before loadCliConfig) takes precedence over the Phase C resume
      // restore. TUI does this via historyManager.addItem(INFO); here in
      // headless we prepend a `<system-reminder>` block since there is
      // no UI history to write into.
      const withReminder = (
        existing: PartListUnion,
        text: string,
      ): PartListUnion => {
        const reminderPart: Part = {
          text: `<system-reminder>\n${text}\n</system-reminder>\n\n`,
        };
        return Array.isArray(existing)
          ? [reminderPart, ...existing]
          : [reminderPart, existing];
      };

      // Continuation turns must not prepend reminder text: a ToolResult
      // payload's functionResponse parts have to stay at the HEAD of the
      // user message or Anthropic-compatible backends reject the pairing.
      // A command's reply sends the model nothing, so its notice waits for
      // the first request the run sends.
      const remind = (text: string) => {
        if (commandReplied) deferredReminder = text;
        else initialPartList = withReminder(initialPartList ?? [], text);
      };
      const startupNotice = options.continueInterrupted
        ? null
        : config.consumePendingStartupWorktreeNotice();
      if (startupNotice) {
        remind(startupNotice);
        adapter.emitSystemMessage('worktree_started', {
          notice: startupNotice,
        });
      } else if (!options.continueInterrupted && resumedSessionData) {
        try {
          const sessionPath = config
            .getSessionService()
            .getWorktreeSessionPath(sessionId);
          const restored = await restoreWorktreeContext(
            sessionPath,
            (error) => {
              debugLogger.warn('worktree restore warning:', error);
              if (
                error instanceof Error &&
                error.name === 'WorktreeRestoreRefusedError'
              ) {
                process.stderr.write(`⚠ ${error.message}\n`);
              }
            },
            sessionId,
            config.getWorktreeRoot?.(),
          );
          if (restored.contextMessage) {
            remind(restored.contextMessage);
            // Surface the notice in the JSON stream so SDK consumers
            // can react to it (logging, UI hints, etc.).
            adapter.emitSystemMessage('worktree_restored', {
              slug: restored.session?.slug,
              path: restored.session?.worktreePath,
              branch: restored.session?.worktreeBranch,
            });
          }
        } catch (error) {
          debugLogger.warn(`worktree restore failed (non-fatal):`, error);
        }
      }

      const recoveredAgentsNotice =
        resumedSessionData &&
        !options.continueInterrupted &&
        !isSlashCommand(input)
          ? config.consumePendingRecoveredAgentsNotice()
          : null;
      if (recoveredAgentsNotice) {
        initialPartList = withReminder(initialPartList, recoveredAgentsNotice);
      }

      let initialParts = normalizePartList(initialPartList);
      let fullTurnModelOverride: string | undefined;
      let fullTurnRuntimeView: RuntimeContentGeneratorView | undefined;
      const emitVisionNotice = (subtype: string, notice: string) => {
        if (outputFormat === OutputFormat.TEXT) {
          process.stderr.write(`${notice}\n`);
        } else {
          adapter.emitSystemMessage(subtype, { notice });
        }
      };
      if (
        inlineModelOverride === undefined &&
        shouldRunVisionBridge(config) &&
        hasImageParts(initialParts)
      ) {
        const fullTurnModel = config.getDefaultVisionBridgeModel();
        if (fullTurnModel?.agentCapable) {
          const fullTurnParts = initialParts.map((part) =>
            clampInlineMediaPart(part),
          );
          initialParts = fullTurnParts;
          if (hasImageParts(fullTurnParts)) {
            fullTurnModelOverride =
              getFullTurnVisionModelSelector(fullTurnModel);
            fullTurnRuntimeView = await config
              .getBaseLlmClient()
              .resolveForModel(fullTurnModelOverride.slice(0, -1), {
                failClosed: true,
              });
            emitVisionNotice(
              'vision_routing',
              formatFullTurnVisionNotice(fullTurnModel),
            );
          }
        } else {
          try {
            const bridgeResult = await runVisionBridge({
              config,
              parts: initialParts,
              signal: abortController.signal,
            });
            if (
              bridgeResult.status !== 'skipped' ||
              bridgeResult.egressOccurred
            ) {
              emitVisionNotice(
                'vision_bridge',
                formatVisionBridgeNotice(bridgeResult),
              );
            }
            initialParts =
              bridgeResult.applied && bridgeResult.parts != null
                ? normalizePartList(bridgeResult.parts)
                : splitImageParts(initialParts).nonImageParts;
          } catch (error) {
            debugLogger.debug(
              `vision bridge: failed before replacement; falling back to text-only parts error=${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            emitVisionNotice(
              'vision_bridge_failed',
              'Vision bridge failed; proceeding without the image(s).',
            );
            initialParts = splitImageParts(initialParts).nonImageParts;
          }
        }
      }
      const initialSendType =
        continueSendType ??
        options.sendMessageType ??
        SendMessageType.UserQuery;
      if (
        !activeGoalTurn &&
        !commandReplied &&
        initialSendType === SendMessageType.UserQuery
      ) {
        try {
          const runtime = await config.getGoalRuntimeReady();
          observeGoalRuntime(runtime);
          if (runtime.getSnapshot().goal?.status === 'active') {
            const permit = await claimUserGoalTurn(
              runtime,
              prompt_id,
              abortController.signal,
            );
            if (abortController.signal.aborted) {
              await routeAbort();
            }
            if (permit) {
              const goal = runtime.getSnapshot().goal;
              if (!goal) {
                throw new Error('Goal turn admission lost its active Goal');
              }
              const verifierFeedback = runtime.getVerifierFeedback(permit);
              activeGoalTurn = {
                permit,
                turnKey: prompt_id,
                controller: new AbortController(),
                origin: 'user',
                continuationContext: goal.objective,
                ...(verifierFeedback ? { verifierFeedback } : {}),
              };
              bindGoalHost();
            }
          }
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) {
            throw error;
          }
        }
      }
      let currentMessages: Content[] = [{ role: 'user', parts: initialParts }];

      // Register the callback early so background agents launched during the main
      // tool-call chain can push completions onto the queue.
      const registry = config.getBackgroundTaskRegistry();
      if (options.captureBackgroundTaskNotifications !== false) {
        registry.setNotificationCallback((displayText, modelText, meta) => {
          localQueue.push({
            displayText,
            modelText,
            sendMessageType: SendMessageType.Notification,
            todoWorkChainId: meta.todoWorkChainId,
            sdkNotification: {
              task_id: meta.agentId,
              tool_use_id: meta.toolUseId,
              status: meta.status,
              usage: meta.stats
                ? {
                    total_tokens: meta.stats.totalTokens,
                    tool_uses: meta.stats.toolUses,
                    duration_ms: meta.stats.durationMs,
                  }
                : undefined,
            },
          });
        });
      }

      if (options.captureBackgroundTaskRegistrations !== false) {
        registry.setRegisterCallback((entry) => {
          adapter.emitSystemMessage('task_started', {
            task_id: entry.agentId,
            tool_use_id: entry.toolUseId,
            description: entry.description,
            subagent_type: entry.subagentType,
          });
        });
      }

      const workflowRegistry = config.getWorkflowRunRegistry();
      workflowRegistry.setCompletionCallback((displayText, modelText, meta) => {
        localQueue.push({
          displayText,
          modelText,
          sendMessageType: SendMessageType.Notification,
          todoWorkChainId: meta.todoWorkChainId,
          workflowHandle: workflowRegistry.getHandle(meta.runId),
        });
      });
      // The model may act on a resume hint immediately. Wait for that runner
      // to release the ID, while still letting other prompts run.
      const isReadyForModel = ({ workflowHandle }: LocalQueueItem): boolean =>
        !workflowHandle ||
        workflowRegistry.getHandle(workflowHandle.runId) !== workflowHandle;

      const monitorRegistry = config.getMonitorRegistry();
      if (options.captureMonitorNotifications !== false) {
        // One-shot headless runs capture monitor notifications locally so any
        // events already emitted before exit can be surfaced to the SDK/model.
        // Persistent stream-json sessions own this callback at the Session
        // layer instead, so future monitor events can continue after the
        // originating turn has already completed.
        monitorRegistry.setNotificationCallback(
          (displayText, modelText, meta) => {
            if (
              meta.status === 'running' &&
              typeof monitorRegistry.get === 'function'
            ) {
              const entry = monitorRegistry.get(meta.monitorId);
              if (!entry || entry.status !== 'running') return;
            }

            const queueItem = {
              displayText,
              modelText,
              sendMessageType: SendMessageType.Notification,
              todoWorkChainId: meta.todoWorkChainId,
              monitorId: meta.monitorId,
              sdkNotification: {
                task_id: meta.monitorId,
                tool_use_id: meta.toolUseId,
                status: meta.status,
              },
            };

            if (captureMonitorTurnsInLocalQueue) {
              localQueue.push(queueItem);
            } else {
              sdkOnlyMonitorQueue.push(queueItem);
              flushQueuedNotificationsToSdk(sdkOnlyMonitorQueue);
            }
          },
        );
      }

      if (options.captureMonitorRegistrations !== false) {
        monitorRegistry.setRegisterCallback((entry) => {
          adapter.emitSystemMessage('task_started', {
            task_id: entry.monitorId,
            tool_use_id: entry.toolUseId,
            description: entry.description,
          });
        });
      }

      let isFirstTurn = true;
      let isFirstGoalSegment = activeGoalTurn !== undefined;
      let hasUnsentToolResponse = false;
      let modelOverride: string | undefined =
        inlineModelOverride ?? fullTurnModelOverride;
      // An explicit inline `/model <id> <prompt>` override wins for the whole
      // turn: while active, skill-tool `modelOverride` writes (including the
      // undefined-clears case) are skipped so they cannot silently revert the
      // submitted prompt to the session model mid-turn. Unlike useLlmStream's
      // ref-based `applyModelOverride`/`clearModelOverride` helpers, this is a
      // run-scoped const — non-interactive mode is single-turn, so there is no
      // retry-clearing or skill-tool takeover to guard against, just the
      // within-turn precedence above.
      const inlineModelOverrideActive = inlineModelOverride !== undefined;
      const fullTurnModelOverrideActive = fullTurnModelOverride !== undefined;
      if (inlineModelOverrideActive) {
        debugLogger.debug(
          `[runNonInteractive] inline model override active for turn: ${inlineModelOverride}`,
        );
      }
      // Session-scoped because the synthetic `structured_output` tool can
      // be invoked from EITHER the main assistant-turn loop or from a
      // drain-turn (queued notification / cron prompt); whichever fires
      // first wins, and both paths need to surface the same structured
      // result envelope.
      let structuredSubmission: unknown = undefined;
      // Captures the first ~200 chars of model-emitted plain text across
      // turns. Used only to enrich the --json-schema "produced plain
      // text" error: the user/operator gets a hint of what the model
      // actually said instead of a static, context-free message.
      let plainTextPreview = '';
      const PLAIN_TEXT_PREVIEW_LIMIT = 200;
      let loopDetected = false;
      let loopDetectedMessage = formatLoopDetectedMessage(undefined);

      // Shared terminal block for the structured-output success
      // contract. Both the main-turn loop and the drain-turn post-loop
      // previously reproduced this block verbatim
      // (`registry.abortAll()` → bounded holdback for in-flight
      // background-task `task_notification` events → flush localQueue →
      // finalize one-shot monitors → `adapter.emitResult` → return 0).
      // `finalizeOneShotMonitors` is idempotent (the
      // `oneShotMonitorsFinalized` guard makes the second call a
      // no-op), so unconditional invocation is safe even when the drain
      // path already finalized monitors before reaching here.
      const emitStructuredSuccess = async (): Promise<0> => {
        await modTurn?.complete();
        const owner = captureActiveInteractionOwner();
        if (
          owner &&
          getActiveInteractionSpan(activeInteractionPromptId) === owner
        ) {
          let responseText: string | undefined;
          try {
            responseText = JSON.stringify(structuredSubmission);
          } catch {
            responseText = undefined;
          }
          if (responseText !== undefined) {
            addAgentOutputMessageAttributes(
              config,
              owner,
              responseText,
              'tool_call',
            );
          }
          endActiveInteraction('ok');
        }
        await failClosedActiveGoalTurn(
          'Headless Goal ended with structured output',
          GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
        );
        await abortBackgroundTasksAndHoldBackNotifications();
        await cancelWorkflowRuns();
        flushQueuedNotificationsToSdk(localQueue);
        finalizeOneShotMonitors();
        const metrics = uiTelemetryService.getMetrics();
        const usage = computeUsageFromMetrics(metrics);
        const stats =
          outputFormat === OutputFormat.JSON
            ? uiTelemetryService.getMetrics()
            : undefined;
        await emitResult({
          isError: false,
          durationMs: Date.now() - startTime,
          apiDurationMs: totalApiDurationMs,
          numTurns: turnCount,
          usage,
          stats,
          structuredResult: structuredSubmission,
        });
        return 0;
      };

      const emitLoopDetectedResult = async (): Promise<1> => {
        endActiveInteraction('error', {
          errorMessage: 'loop detected',
          errorType: 'loop_detected',
        });
        await failClosedActiveGoalTurn(
          'Headless Goal stopped after loop detection',
        );
        await abortBackgroundTasksAndHoldBackNotifications();
        await cancelWorkflowRuns();
        flushQueuedNotificationsToSdk(localQueue);
        finalizeOneShotMonitors();

        if (outputFormat === OutputFormat.TEXT) {
          await settleBeforeTerminalOutput();
          try {
            await drainPendingMemoryTasks();
          } catch {
            // Keep the marker for the loop error already written to stderr.
            throw new AlreadyReportedError(loopDetectedMessage);
          }
          return 1;
        }

        const metrics = uiTelemetryService.getMetrics();
        const usage = computeUsageFromMetrics(metrics);
        const stats =
          outputFormat === OutputFormat.JSON
            ? uiTelemetryService.getMetrics()
            : undefined;
        await emitResult({
          isError: true,
          durationMs: Date.now() - startTime,
          apiDurationMs: totalApiDurationMs,
          numTurns: turnCount,
          errorMessage: loopDetectedMessage,
          usage,
          stats,
        });
        return 1;
      };

      const emitRetryProgress = (
        event: ServerLlmStreamEvent,
        discardedToolCallCount: number,
        preserveText: boolean,
      ): void => {
        if (event.type === LlmEventType.ModelFallback) {
          process.stderr.write(
            `Falling back from ${event.fromModel} to ${event.toModel} (${discardedToolCallCount} buffered tool call(s) discarded).\n`,
          );
          return;
        }
        if (event.type !== LlmEventType.Retry) return;
        if (!event.retryInfo) {
          const diagnostics = event.retryDiagnostics;
          const diagnosticText = diagnostics
            ? ` [kind=${diagnostics.kind}, reason=${diagnostics.reason}` +
              `${diagnostics.transportCode ? `, transportCode=${diagnostics.transportCode}` : ''}` +
              `${diagnostics.statusCode !== undefined ? `, statusCode=${diagnostics.statusCode}` : ''}` +
              ']'
            : '';
          process.stderr.write(
            `Retrying provider attempt (${discardedToolCallCount} buffered tool call(s) discarded${
              preserveText ? '; preserving delivered text' : ''
            })${diagnosticText}.\n`,
          );
          return;
        }
        const { attempt, maxRetries, delayMs, message } = event.retryInfo;
        const delaySeconds = Math.ceil(delayMs / 1000);
        process.stderr.write(
          `Retrying in ${delaySeconds}s (attempt ${attempt}/${maxRetries})${
            message ? `: ${message}` : ''
          }\n`,
        );
      };

      const discardAbandonedAttempt = (
        event: ServerLlmStreamEvent,
        pendingRequests: ToolCallRequestInfo[],
        onDiscardText?: () => void,
      ): void => {
        if (
          event.type !== LlmEventType.Retry &&
          event.type !== LlmEventType.ModelFallback
        ) {
          return;
        }
        const discardedToolCalls = pendingRequests.splice(0);
        const preserveText =
          event.type === LlmEventType.Retry && event.isContinuation === true;
        adapter.restartAttempt(preserveText, discardedToolCalls);
        if (!preserveText) {
          onDiscardText?.();
        }
        const retryInfo =
          event.type === LlmEventType.Retry ? event.retryInfo : undefined;
        adapter.emitSystemMessage('retry', {
          reason:
            event.type === LlmEventType.Retry ? 'retry' : 'model_fallback',
          ...(retryInfo
            ? {
                attempt: retryInfo.attempt,
                maxRetries: retryInfo.maxRetries,
                delayMs: retryInfo.delayMs,
              }
            : {}),
          discardedToolCalls: discardedToolCalls.length,
          preserveText,
        });
        emitRetryProgress(event, discardedToolCalls.length, preserveText);
      };

      /**
       * Shared per-turn tool-call dispatch for the main-turn loop and
       * `drainBatch`. Both call sites used to reproduce ~120 lines of
       * near-identical logic that filtered `structured_output` to its
       * own pre-scan when `--json-schema` is active, executed each
       * request through `executeToolCall`, captured the `structured_output`
       * args into the session-scoped `structuredSubmission`, and
       * synthesised `tool_result` events for every suppressed sibling
       * `tool_use`. The two blocks differed only by variable name
       * prefixes (`requestsToExecute` vs `itemRequestsToExecute`, etc.)
       * and which scope's `modelOverride` to update — passed in as
       * `setModelOverride` so the caller controls binding.
       *
       * The helper mutates the closure-captured `structuredSubmission`
       * directly (it's session-scoped on purpose: whichever turn
       * captures it terminates the run). The caller is responsible for
       * acting on a non-undefined `structuredSubmission` after the
       * helper returns (main-turn → emitStructuredSuccess(); drain-turn
       * → return so the post-drain code emits success).
       */
      // Fresh map per call today; copy so a future cached accessor cannot
      // turn this run's cross-turn recording into shared-state mutation.
      const handledToolCallFingerprints = new Map(
        llmClient.getHistoryToolCallFingerprints(),
      );
      // Tracks duplicate-error responses emitted during this headless run.
      // Once a provider id reaches this set, seeing it again is terminal for
      // the current tool batch so we do not send partial tool responses.
      const duplicateProviderToolCallResponseIds = new Set<string>();

      type ToolCallBatchResult = {
        responseParts: Part[];
        repeatedDuplicateProviderToolCall: boolean;
        terminateTurn: boolean;
      };

      const processToolCallBatch = async (
        batchRequests: ToolCallRequestInfo[],
        setModelOverride: (override: string | undefined) => boolean,
        runtimeView?: RuntimeContentGeneratorView,
      ): Promise<ToolCallBatchResult> => {
        let terminateTurn = false;
        const responseByRequest = new Map<
          ToolCallRequestInfo,
          ToolCallResponseInfo
        >();
        const statusByResponse = new Map<
          ToolCallResponseInfo,
          'success' | 'error' | 'cancelled'
        >();
        const executionRequestByResponse = new Map<
          ToolCallResponseInfo,
          ToolCallRequestInfo
        >();
        const structuredOutputActive =
          config.getJsonSchema() &&
          batchRequests.some((r) => r.name === ToolNames.STRUCTURED_OUTPUT);
        const getProviderResponseId = (
          request: ToolCallRequestInfo,
        ): string | undefined =>
          request.providerCallId ??
          (structuredOutputActive ? undefined : request.callId || undefined);
        const seenBatchCallIds = new Set<string>();
        const duplicateBatchRequests: ToolCallRequestInfo[] = [];
        const uniqueBatchRequests = batchRequests.filter((request) => {
          if (request.callId) {
            if (seenBatchCallIds.has(request.callId)) {
              if (
                structuredOutputActive &&
                request.name === ToolNames.STRUCTURED_OUTPUT
              ) {
                return true;
              }
              debugLogger.debug(
                `Dropping duplicate non-interactive tool callId=${request.callId} name=${request.name}`,
              );
              duplicateBatchRequests.push(request);
              return false;
            }
            seenBatchCallIds.add(request.callId);
          }
          return true;
        });
        const isReplayOfHandledRequest = (
          request: ToolCallRequestInfo,
        ): boolean => {
          const providerCallId = getProviderResponseId(request);
          return providerCallId
            ? isReplayOfHandledToolCall(
                handledToolCallFingerprints,
                providerCallId,
                getCachedToolCallFingerprint(
                  request,
                  request.name,
                  request.args,
                ),
              )
            : false;
        };
        const repeatedDuplicateRequest = findRepeatedDuplicateProviderToolCall(
          [...uniqueBatchRequests, ...duplicateBatchRequests],
          getProviderResponseId,
          isReplayOfHandledRequest,
          duplicateProviderToolCallResponseIds,
        );
        if (repeatedDuplicateRequest) {
          const providerCallId =
            repeatedDuplicateRequest.providerCallId ??
            repeatedDuplicateRequest.callId;
          debugLogger.debug(
            `[runNonInteractive] Dropping batch after repeated duplicate provider tool-call id: ${providerCallId} (tool: ${repeatedDuplicateRequest.name})`,
          );
          return {
            responseParts: [],
            repeatedDuplicateProviderToolCall: true,
            terminateTurn: false,
          };
        }

        const respondedRequests = new Set<ToolCallRequestInfo>();
        const executableBatchRequests: ToolCallRequestInfo[] = [];
        for (const requestInfo of uniqueBatchRequests) {
          const providerCallId = getProviderResponseId(requestInfo);
          if (!providerCallId) {
            executableBatchRequests.push(requestInfo);
            continue;
          }

          if (!isReplayOfHandledRequest(requestInfo)) {
            recordHandledToolCall(
              handledToolCallFingerprints,
              providerCallId,
              getCachedToolCallFingerprint(
                requestInfo,
                requestInfo.name,
                requestInfo.args,
              ),
            );
            executableBatchRequests.push(requestInfo);
            continue;
          }

          markDuplicateProviderToolCallResponseSent(
            providerCallId,
            duplicateProviderToolCallResponseIds,
          );

          const toolResponse =
            createDuplicateProviderToolCallResponse(requestInfo);
          debugLogger.debug(
            `[runNonInteractive] Suppressing duplicate provider tool-call id: ${providerCallId} (tool: ${requestInfo.name})`,
          );
          respondedRequests.add(requestInfo);
          adapter.emitToolResult(requestInfo, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
        }

        // Pre-scan: when --json-schema is active and the model emitted
        // a `structured_output` call alongside other tools in the same
        // turn, the structured call is the terminal contract. Execute
        // every structured_output in original order until one succeeds,
        // suppress every non-structured sibling. See the multi-shape
        // examples in the main loop's prior comment for the
        // [bad/good/side-effect] permutations.
        let requestsToExecute = executableBatchRequests;
        if (structuredOutputActive) {
          requestsToExecute = executableBatchRequests.filter(
            (r) => r.name === ToolNames.STRUCTURED_OUTPUT,
          );
        }
        const planModeEntryBoundaryIndex = findPlanModeEntryBatchBoundaryIndex(
          requestsToExecute.map((request) => request.name),
        );
        const planModeEntryBoundary =
          planModeEntryBoundaryIndex === undefined
            ? undefined
            : requestsToExecute[planModeEntryBoundaryIndex];
        const executedRequests = new Set<ToolCallRequestInfo>(
          respondedRequests,
        );

        // Partition this batch by concurrency safety, then run each
        // partition. Tools that are safe to run concurrently (agent
        // sub-agents, read-only shell, pure reads) run in parallel;
        // everything with side effects (edits, writes, mutating shell)
        // runs sequentially in original order. This mirrors the
        // interactive CoreToolScheduler (partitionToolCalls /
        // runConcurrently) via the shared isToolCallConcurrencySafe rule,
        // so `qwen -p` and the TUI agree on which tools parallelise — a
        // model turn that emits N parallel agent calls no longer executes
        // them one-at-a-time. Regardless of execution order, results are
        // finalised (emitted, recorded, appended to `toolResponseParts`)
        // strictly in original request order, so the model and the event
        // log always see a deterministic sequence.
        const toolBatches = modSession?.hasToolHooks
          ? requestsToExecute.map((request) => ({
              concurrent: false,
              calls: [request],
            }))
          : partitionHeadlessToolCalls(requestsToExecute, config);

        // Tick BEFORE the call so that --max-tool-calls=N caps the run
        // at exactly N executions: the (N+1)th tick aborts before the
        // tool runs. Ticking after would let the (N+1)th tool execute
        // and only then abort. See issue #4103. In a parallel batch the
        // tick still runs serially and in order before each launch, so
        // the cap fires on the same call it would serially.
        //
        // Exempt `structured_output` ONLY when `--json-schema` is
        // active: under --json-schema this is the terminal "I'm done"
        // contract tool, not real work, and counting it would abort
        // an otherwise-valid completion at the budget edge (budget=3,
        // model used 3 tools then emits structured_output as call #4
        // → exit 55 instead of success). Guarding on
        // `getJsonSchema()` keeps the exemption tied to the feature
        // that owns the tool name — an MCP server that registers an
        // unrelated tool literally named `structured_output` would
        // otherwise inherit a free pass.
        //
        // Caveat: failed structured_output calls (Ajv validation
        // failure) also skip the tick, so a model stuck in a
        // validation-retry loop is not bounded by --max-tool-calls.
        // Documented in docs/users/features/headless.md → "Scope".
        // Combine with --max-session-turns or --max-wall-time.
        const isBudgetExempt = (requestInfo: ToolCallRequestInfo): boolean =>
          requestInfo.name === ToolNames.STRUCTURED_OUTPUT &&
          config.getJsonSchema?.() !== undefined;

        // Build the progress/permission callbacks and START a tool call,
        // returning the in-flight promise. Budget ticking and abort
        // checks are the caller's responsibility (sequenced before the
        // launch) so --max-tool-calls stays exact even in a parallel
        // batch. `async` so a synchronous throw while building the
        // callbacks (e.g. getInputFormat / getToolCallUpdateCallback)
        // surfaces as a rejected promise that Promise.allSettled collects
        // below, instead of aborting the launch loop and leaving the
        // already-launched siblings as unawaited fire-and-forget. The
        // launch/settle debug lines identify which call in a parallel batch
        // is slow or stuck (the serial path made that obvious for free).
        const launchToolCall = async (
          requestInfo: ToolCallRequestInfo,
        ): Promise<ToolCallResponseInfo> => {
          const executionRequest = getHeadlessExecutionRequest(
            requestInfo,
            config,
          );
          debugLogger.debug(
            `[runNonInteractive] launching tool call ${requestInfo.callId} (${executionRequest.name})`,
          );
          const inputFormat =
            typeof config.getInputFormat === 'function'
              ? config.getInputFormat()
              : InputFormat.TEXT;
          const toolCallUpdateCallback =
            inputFormat === InputFormat.STREAM_JSON && options.controlService
              ? options.controlService.permission.getToolCallUpdateCallback()
              : undefined;

          // Build outputUpdateHandler for this tool call. Agent tool
          // has its own complex handler (subagent messages). All other
          // tools with canUpdateOutput=true (e.g., MCP tools) get a
          // generic handler that emits progress via the adapter.
          const isAgentTool = executionRequest.name === ToolNames.AGENT;
          const { handler: outputUpdateHandler } = isAgentTool
            ? createAgentToolProgressHandler(
                config,
                requestInfo.callId,
                adapter,
              )
            : createToolProgressHandler(executionRequest, adapter);

          const response = await executeToolCall(
            config,
            requestInfo,
            activeGoalTurn
              ? AbortSignal.any([
                  abortController.signal,
                  activeGoalTurn.controller.signal,
                ])
              : abortController.signal,
            {
              recordToolResult: false,
              modToolCall: modSession?.toolCall(() =>
                budgetEnforcer.tickToolCall(),
              ),
              onToolResultFullTurnModel: (model) => {
                if (inlineModelOverrideActive) return false;
                return setModelOverride(model);
              },
              outputUpdateHandler,
              onAllToolCallsComplete: async (completedCalls) => {
                for (const call of completedCalls) {
                  statusByResponse.set(call.response, call.status);
                  executionRequestByResponse.set(call.response, call.request);
                }
              },
              runtimeView,
              ...(toolCallUpdateCallback && {
                onToolCallsUpdate: toolCallUpdateCallback,
              }),
            },
          );
          debugLogger.debug(
            `[runNonInteractive] tool call ${requestInfo.callId} (${executionRequest.name}) settled${
              response.error ? ' with error' : ''
            }`,
          );
          return response;
        };

        // Emit + record a completed tool call in the caller's order.
        // Returns true when this was the terminal structured_output
        // success (the "first valid call ends the session" contract).
        const finalizeToolCall = (
          requestInfo: ToolCallRequestInfo,
          toolResponse: ToolCallResponseInfo,
        ): boolean => {
          const executionRequest =
            executionRequestByResponse.get(toolResponse) ??
            getHeadlessExecutionRequest(requestInfo, config);
          if (toolResponse.error) {
            // In JSON/STREAM_JSON mode, tool errors are tolerated and
            // formatted as tool_result blocks. handleToolError detects
            // mode from config and allows the session to continue so
            // the LLM can decide what to do next. In text mode, we
            // still log the error.
            handleToolError(
              executionRequest.name,
              toolResponse.error,
              config,
              toolResponse.errorType || 'TOOL_EXECUTION_ERROR',
              shellResultText(toolResponse.resultDisplay),
              { approvalRequired: toolResponse.approvalRequired === true },
            );
          }

          adapter.emitToolResult(executionRequest, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
          terminateTurn ||= toolResponse.terminateTurn === true;
          config
            .getLlmClient()
            .recordCompletedToolCall(
              executionRequest.name,
              executionRequest.args as Record<string, unknown>,
            );

          // Capture model override from skill tool results.
          // Use `in` so that undefined (from inherit/no-model skills)
          // clears a prior override, while non-skill tools (field
          // absent) leave the current override intact.
          if ('modelOverride' in toolResponse) {
            setModelOverride(toolResponse.modelOverride);
          }

          if (
            requestInfo.name === ToolNames.STRUCTURED_OUTPUT &&
            !toolResponse.error
          ) {
            // Honour the "first valid call ends the session" contract.
            // Captured after the responseParts/modelOverride handling
            // above so future changes to SyntheticOutputTool can't
            // silently drop those signals. structuredSubmission is the
            // session-scoped binding from the enclosing scope.
            structuredSubmission = requestInfo.args;
            return true;
          }
          return false;
        };

        const finalizePlanModeEntrySiblingSkip = (
          requestInfo: ToolCallRequestInfo,
        ): void => {
          const error = new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE);
          const responseParts: Part[] = [
            {
              functionResponse: {
                id: requestInfo.callId,
                name: requestInfo.name,
                response: { error: error.message },
              },
            },
          ];
          adapter.emitToolResult(requestInfo, {
            callId: requestInfo.callId,
            responseParts,
            resultDisplay: error.message,
            error,
            errorType: ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          });
          responseByRequest.set(requestInfo, {
            callId: requestInfo.callId,
            responseParts,
            resultDisplay: error.message,
            error,
            errorType: ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          });
          executedRequests.add(requestInfo);
        };

        const maxToolConcurrency = parsePositiveIntegerEnv(
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'],
          10,
        );

        let sessionEnded = false;
        for (const batch of toolBatches) {
          if (sessionEnded) break;

          if (batch.concurrent && batch.calls.length > 1) {
            // Parallel batch. Tick the budget for each call serially and
            // in order (so --max-tool-calls caps at exactly N and the
            // abort fires on the same call it would serially), launch only
            // the calls that fit the budget — capped at
            // QWEN_CODE_MAX_TOOL_CONCURRENCY in flight — then finalise in
            // request order once all launched calls have settled.
            const launched: Array<{
              requestInfo: ToolCallRequestInfo;
              promise: Promise<ToolCallResponseInfo>;
            }> = [];
            const inFlight = new Set<Promise<void>>();
            for (const requestInfo of batch.calls) {
              if (
                planModeEntryBoundary &&
                requestInfo !== planModeEntryBoundary
              ) {
                finalizePlanModeEntrySiblingSkip(requestInfo);
                continue;
              }
              if (!isBudgetExempt(requestInfo)) {
                budgetEnforcer.tickToolCall();
              }
              // A tick that trips the budget (or an external SIGINT) aborts
              // here; stop launching and route the abort after the
              // already-launched calls settle. Mark the request executed
              // only once it is actually launched, so a
              // budget-tripped-but-unlaunched call still lands in
              // unexecutedCalls and gets a synthetic skipped-output response
              // (matters only if routeAbort ever becomes resumable — today it
              // throws before that synthesis runs).
              if (abortController.signal.aborted) break;
              executedRequests.add(requestInfo);
              const promise = launchToolCall(requestInfo);
              launched.push({ requestInfo, promise });
              // Track a never-rejecting settle marker for the in-flight
              // cap so Promise.race can't throw mid-launch and abandon
              // siblings. The real outcome is read from `promise` below.
              const marker = promise
                .then(
                  () => {},
                  () => {},
                )
                .finally(() => {
                  inFlight.delete(marker);
                });
              inFlight.add(marker);
              if (inFlight.size >= maxToolConcurrency) {
                await Promise.race(inFlight);
              }
            }

            const settled = await Promise.allSettled(
              launched.map((l) => l.promise),
            );
            for (let i = 0; i < launched.length; i++) {
              const outcome = settled[i];
              if (outcome.status === 'rejected') {
                // Preserve the serial contract: an unexpected rejection
                // (a scheduling failure, not a tool-level error, which
                // surfaces as toolResponse.error) aborts the turn.
                throw outcome.reason;
              }
              if (finalizeToolCall(launched[i].requestInfo, outcome.value)) {
                sessionEnded = true;
                break;
              }
            }

            if (!sessionEnded && abortController.signal.aborted) {
              // A budget overrun (or SIGINT) tripped mid-launch; finalise the
              // launched calls above, then unwind. Note this is not fully
              // equivalent to the serial path: serial awaits each in-budget
              // call to completion before the tick that trips, whereas here
              // the in-budget siblings were launched before the aborting tick,
              // so when their execution reaches the scheduler's abort re-check
              // they resolve as cancelled rather than completing. The run still
              // exits identically (budget overrun → 55, SIGINT → 130;
              // routeAbort discerns) and sends nothing to the model.
              await routeAbort();
            }
          } else {
            // Sequential batch (a single tool, or a side-effecting tool):
            // identical to the pre-parallelisation behaviour.
            for (const requestInfo of batch.calls) {
              if (
                planModeEntryBoundary &&
                requestInfo !== planModeEntryBoundary
              ) {
                finalizePlanModeEntrySiblingSkip(requestInfo);
                continue;
              }
              if (!isBudgetExempt(requestInfo)) {
                budgetEnforcer.tickToolCall();
              }
              if (abortController.signal.aborted) await routeAbort();
              executedRequests.add(requestInfo);
              const toolResponse = await launchToolCall(requestInfo);
              if (finalizeToolCall(requestInfo, toolResponse)) {
                sessionEnded = true;
                break;
              }
            }
          }
        }

        // Synthesise tool_result events + retry parts for every
        // tool_use block from the prior assistant message that we did
        // NOT actually execute — non-structured siblings that were
        // suppressed up front, plus any structured_output calls left
        // unexecuted after an earlier one in the batch already
        // succeeded. Runs for both the success and retry paths so the
        // emitted event log pairs every tool_use with a tool_result
        // AND the retry-turn payload (when reached) doesn't leave
        // Anthropic / OpenAI staring at unpaired tool_use blocks.
        const unexecutedCalls = executableBatchRequests.filter(
          (r) => !executedRequests.has(r),
        );
        if (unexecutedCalls.length > 0) {
          const skippedOutput = suppressedOutputBody(
            structuredSubmission !== undefined,
          );
          for (const call of unexecutedCalls) {
            const responseParts: Part[] = [
              {
                functionResponse: {
                  id: call.callId,
                  name: call.name,
                  response: { output: skippedOutput },
                },
              },
            ];
            const toolResponse: ToolCallResponseInfo = {
              callId: call.callId,
              responseParts,
              resultDisplay: skippedOutput,
              error: undefined,
              errorType: undefined,
              executionStatus: 'not_started',
            };
            adapter.emitToolResult(call, toolResponse);
            responseByRequest.set(call, toolResponse);
          }
        }

        for (const requestInfo of duplicateBatchRequests) {
          const providerCallId = getProviderResponseId(requestInfo);
          if (!providerCallId) continue;
          markDuplicateProviderToolCallResponseSent(
            providerCallId,
            duplicateProviderToolCallResponseIds,
          );

          const toolResponse =
            createDuplicateProviderToolCallResponse(requestInfo);
          adapter.emitToolResult(requestInfo, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
        }

        const orderedResponses = batchRequests.flatMap((request) => {
          const response = responseByRequest.get(request);
          return response ? [{ request, response }] : [];
        });
        const resolvedResponses = orderedResponses.map(
          ({ request, response }) => ({
            request,
            response,
            executionRequest:
              executionRequestByResponse.get(response) ??
              getHeadlessExecutionRequest(request, config),
          }),
        );
        const finalized = await finalizeToolResponses(
          config,
          resolvedResponses.map(({ request, response, executionRequest }) => ({
            callId: request.callId,
            toolName: executionRequest.name,
            responseParts: response.responseParts,
            persistedOutputFiles: response.persistedOutputFiles,
            artifacts: response.artifacts,
          })),
          new Map(
            orderedResponses.map(({ request }) => [
              request.callId,
              request.prompt_id,
            ]),
          ),
        );

        const chatRecordingService = config.getChatRecordingService?.();
        const toolResponseParts: Part[] = [];
        for (let index = 0; index < resolvedResponses.length; index++) {
          const { request, response, executionRequest } =
            resolvedResponses[index];
          const finalizedParts = finalized[index].responseParts;
          toolResponseParts.push(...finalizedParts);
          const goalProvenance = goalToolResultProvenance(
            executionRequest,
            finalizedParts,
          );
          chatRecordingService?.recordToolResult?.(
            finalizedParts,
            {
              callId: request.callId,
              status:
                statusByResponse.get(response) ??
                (response.error ? 'error' : 'success'),
              resultDisplay: response.resultDisplay,
              persistedOutputFiles: finalized[index].persistedOutputFiles,
              artifacts: finalized[index].artifacts,
              error: response.error,
              errorType: response.errorType,
              executionStatus: response.executionStatus,
            },
            ...(goalProvenance ? ([goalProvenance] as const) : ([] as const)),
          );
        }

        return {
          responseParts: toolResponseParts,
          repeatedDuplicateProviderToolCall: false,
          terminateTurn,
        };
      };

      // `experimental.unifiedAgentLoop`: model rounds and tool batches run on
      // the shared agent loop. Each `sharedAgentLoop` branch below replaces
      // the current code next to it, which stays unchanged while the setting
      // exists.
      const sharedAgentLoop =
        config.isUnifiedAgentLoopEnabled?.('headless') === true;
      logAgentLoopEntry(config, 'headless');
      type SharedLoopScope = {
        maxRounds?: number;
        runtimeView?: RuntimeContentGeneratorView;
        setModelOverride: (override: string | undefined) => boolean;
        nextRound?: (round: number, parts: Part[]) => AgentLoopRound;
        endsOnTerminateTurn: () => boolean;
        onRoundStart: (round: number) => void;
        // Hears each model event once the adapter has it.
        onEvent?: (event: ServerLlmStreamEvent) => void;
        tracksPreview: boolean;
      };
      const runOnSharedLoop = (
        first: AgentLoopRound,
        scope: SharedLoopScope,
      ): Promise<AgentLoopResult> => {
        const inputFormat =
          typeof config.getInputFormat === 'function'
            ? config.getInputFormat()
            : InputFormat.TEXT;
        const toolCallUpdateCallback =
          inputFormat === InputFormat.STREAM_JSON && options.controlService
            ? options.controlService.permission.getToolCallUpdateCallback()
            : undefined;
        const onToolResultFullTurnModel = (model: string) =>
          !inlineModelOverrideActive && scope.setModelOverride(model);
        let structuredOutputActive = false;
        let planModeSiblings = new Set<ToolCallRequestInfo>();
        let roundStartedAt = 0;
        let attemptPreviewLength = 0;
        let terminalApiError: string | undefined;
        let terminalTurnLimitExceeded = false;
        // Mods with tool hooks wrap each call, so those calls run one at a
        // time, as they do today. Scheduled one by one, they also skip a
        // plan-mode entry's siblings here rather than in the scheduler.
        const modExecutor: AgentLoopToolExecutor = {
          run: async (requests, signal, hooks) => {
            const settled: AgentLoopSettledCall[] = [];
            const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
              requests.map((request) => request.name),
            );
            for (const [index, request] of requests.entries()) {
              if (planModeEntry !== undefined && index !== planModeEntry) {
                const error = new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE);
                settled.push({
                  status: 'error',
                  request,
                  response: {
                    callId: request.callId,
                    responseParts: [
                      {
                        functionResponse: {
                          id: request.callId,
                          name: request.name,
                          response: { error: error.message },
                        },
                      },
                    ],
                    resultDisplay: error.message,
                    error,
                    errorType: ToolErrorType.EXECUTION_DENIED,
                    executionStatus: 'not_started',
                  },
                });
                continue;
              }
              if (!hooks.beforeLaunch(request, settled)) continue;
              let call: CompletedToolCall | undefined;
              const response = await executeToolCall(config, request, signal, {
                recordToolResult: false,
                isFinished: hooks.isFinished,
                modToolCall: modSession?.toolCall(() =>
                  budgetEnforcer.tickToolCall(),
                ),
                onToolResultFullTurnModel: (model) =>
                  !hooks.isFinished?.() && onToolResultFullTurnModel(model),
                outputUpdateHandler: hooks.output,
                onAllToolCallsComplete: async (calls) => {
                  call = calls[0];
                },
                runtimeView: scope.runtimeView,
                ...(toolCallUpdateCallback && {
                  onToolCallsUpdate: (calls) => {
                    if (!hooks.isFinished?.()) toolCallUpdateCallback(calls);
                  },
                }),
              });
              settled.push({
                status: call?.status ?? (response.error ? 'error' : 'success'),
                request: call?.request ?? request,
                response,
              });
            }
            return settled;
          },
        };
        const ended = (result: AgentLoopResult): AgentLoopResult => {
          if (result.reason !== 'hook_stopped') return result;
          // The turn ends here, so the results answer the calls in history.
          llmClient.addHistory({ role: 'user', parts: result.parts ?? [] });
          if (outputFormat === OutputFormat.TEXT) {
            const notice = t('A hook stopped the turn: {{reason}}', {
              reason: sanitizeTerminalText(result.hookStopReason ?? ''),
            });
            process.stderr.write(`${notice}\n`);
          }
          return result;
        };
        return runAgentLoop({
          client: llmClient,
          config,
          useEventBus: config.isEventBusAgentLoopEnabled?.('headless') === true,
          signal: abortController.signal,
          ...(activeGoalTurn && {
            toolSignal: AbortSignal.any([
              abortController.signal,
              activeGoalTurn.controller.signal,
            ]),
          }),
          first,
          maxRounds: scope.maxRounds,
          duplicates: {
            handled: handledToolCallFingerprints,
            responded: duplicateProviderToolCallResponseIds,
          },
          scheduler: {
            onToolResultFullTurnModel,
            ...(toolCallUpdateCallback && {
              onToolCallsUpdate: toolCallUpdateCallback,
            }),
          },
          ...(modSession?.hasToolHooks && { executor: modExecutor }),
          runtimeView: scope.runtimeView,
          // Record the results of the calls a cancelled batch started, as the
          // current loop does; the abort then ends the run.
          keepCancelledResults: 'launched',
          host: {
            onRoundStart: (round) => {
              roundStartedAt = Date.now();
              attemptPreviewLength = plainTextPreview.length;
              terminalApiError = undefined;
              terminalTurnLimitExceeded = false;
              scope.onRoundStart(round);
              adapter.startAssistantMessage();
            },
            onModelEvent: async (event, discardedCalls) => {
              captureActiveInteractionOwner();
              if (abortController.signal.aborted) {
                adapter.finalizeAssistantMessage();
                await abortBackgroundTasksAndHoldBackNotifications();
                flushQueuedNotificationsToSdk(localQueue);
                finalizeOneShotMonitors();
                await routeAbort();
              }
              discardAbandonedAttempt(
                event,
                [...discardedCalls],
                scope.tracksPreview
                  ? () => {
                      plainTextPreview = plainTextPreview.slice(
                        0,
                        attemptPreviewLength,
                      );
                    }
                  : undefined,
              );
              adapter.processEvent(event);
              scope.onEvent?.(event);
              if (
                event.type === LlmEventType.HookSystemMessage &&
                outputFormat === OutputFormat.TEXT
              ) {
                process.stderr.write(`${sanitizeTerminalText(event.value)}\n`);
              }
              if (
                scope.tracksPreview &&
                event.type === LlmEventType.Content &&
                plainTextPreview.length < PLAIN_TEXT_PREVIEW_LIMIT
              ) {
                const remaining =
                  PLAIN_TEXT_PREVIEW_LIMIT - plainTextPreview.length;
                plainTextPreview += String(event.value).slice(0, remaining);
              }
              if (event.type === LlmEventType.LoopDetected) {
                if (!loopDetected) {
                  loopDetectedMessage = emitLoopDetectedMessage(
                    config,
                    event.value,
                  );
                }
                loopDetected = true;
              }
              if (event.type === LlmEventType.MaxSessionTurns) {
                terminalTurnLimitExceeded = true;
              }
              if (event.type === LlmEventType.Error) {
                // Let the provider finish its post-yield bookkeeping before
                // the host routes the failure, on both shared loop engines.
                terminalApiError ??= formatTerminalStreamError(
                  event.value.error,
                );
              }
            },
            onRoundEnd: async (_round, model) => {
              captureActiveInteractionOwner();
              adapter.finalizeAssistantMessage();
              totalApiDurationMs += Date.now() - roundStartedAt;
              if (abortController.signal.aborted) {
                await abortBackgroundTasksAndHoldBackNotifications();
                flushQueuedNotificationsToSdk(localQueue);
                finalizeOneShotMonitors();
                await routeAbort();
              }
              if (terminalTurnLimitExceeded) {
                await stopAtSessionTurnLimit();
              }
              if (terminalApiError) {
                logSkippedTerminalToolCalls(model.calls);
                throw new AlreadyReportedError(terminalApiError);
              }
            },
            nextRound: scope.nextRound,
            selectCalls: (executable, batch) => {
              structuredOutputActive =
                Boolean(config.getJsonSchema()) &&
                batch.some((r) => r.name === ToolNames.STRUCTURED_OUTPUT);
              const selected = structuredOutputActive
                ? executable.filter(
                    (r) => r.name === ToolNames.STRUCTURED_OUTPUT,
                  )
                : executable;
              const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
                selected.map((r) => r.name),
              );
              planModeSiblings = new Set(
                planModeEntry === undefined
                  ? []
                  : selected.filter((_, index) => index !== planModeEntry),
              );
              return selected;
            },
            beforeToolLaunch: (request, settled) => {
              if (abortController.signal.aborted) return false;
              // A plan-mode sibling skip is not counted, as today.
              if (planModeSiblings.has(request)) return true;
              // The first valid structured_output ends the session. The tool is
              // not concurrency-safe, so an earlier one has settled by now.
              if (
                structuredOutputActive &&
                settled.some(
                  (call) =>
                    call.request.name === ToolNames.STRUCTURED_OUTPUT &&
                    !call.response.error,
                )
              ) {
                return false;
              }
              // Tick before the launch so --max-tool-calls=N stops at
              // exactly N; structured_output is exempt under --json-schema.
              if (
                request.name !== ToolNames.STRUCTURED_OUTPUT ||
                config.getJsonSchema?.() === undefined
              ) {
                budgetEnforcer.tickToolCall();
              }
              return !abortController.signal.aborted;
            },
            outputHandler: (request) => {
              const executionRequest = getHeadlessExecutionRequest(
                request,
                config,
              );
              return executionRequest.name === ToolNames.AGENT
                ? createAgentToolProgressHandler(
                    config,
                    request.callId,
                    adapter,
                  ).handler
                : createToolProgressHandler(executionRequest, adapter).handler;
            },
            onToolResult: ({ request, executionRequest, response, origin }) => {
              if (origin !== 'executed') {
                adapter.emitToolResult(request, response);
                return false;
              }
              const siblingSkip = planModeSiblings.has(request);
              if (response.error && !siblingSkip) {
                handleToolError(
                  executionRequest.name,
                  response.error,
                  config,
                  response.errorType || 'TOOL_EXECUTION_ERROR',
                  shellResultText(response.resultDisplay),
                  { approvalRequired: response.approvalRequired === true },
                );
              }
              adapter.emitToolResult(
                siblingSkip ? request : executionRequest,
                response,
              );
              if ('modelOverride' in response) {
                scope.setModelOverride(response.modelOverride);
              }
              if (
                request.name === ToolNames.STRUCTURED_OUTPUT &&
                !response.error
              ) {
                structuredSubmission = request.args;
                return true;
              }
              return false;
            },
            skippedOutput: () =>
              suppressedOutputBody(structuredSubmission !== undefined),
            endsOnTerminateTurn: scope.endsOnTerminateTurn,
          },
        }).then(ended);
      };

      let currentPromptId = prompt_id;
      // A teammate turn mints its own prompt id (registered as a background
      // interaction so the ledger excludes it). Track whether the active turn
      // is a teammate turn so its ToolResult continuations keep that id, while
      // a later foreground turn restores the base id — otherwise the registered
      // teammate id would drop every later foreground send from the ledger for
      // the rest of the run (R8-F2).
      let teammateTurnActive = false;
      while (true) {
        // Drain pending teammate messages into the conversation.
        // sendMessageStream only reads currentMessages[0].parts,
        // so teammate text must be merged into that same parts
        // array to avoid being silently dropped.
        // Skip on the first turn to avoid replacing the user's
        // initial query — early teammate messages will be picked
        // up on the next iteration.
        let isTeammateTurn = false;
        if (!isFirstTurn && pendingTeammateMessages.length > 0) {
          const batch = pendingTeammateMessages.splice(0);
          const teammatePart = { text: batch.join('\n\n') };
          if ((hasUnsentToolResponse || activeGoalTurn) && currentMessages[0]) {
            currentMessages[0].parts = [
              ...(currentMessages[0].parts || []),
              teammatePart,
            ];
          } else {
            currentMessages = [{ role: 'user', parts: [teammatePart] }];
          }
          // Treat BOTH the standalone and the merged-into-tool-response
          // cases as a teammate turn. Teammate text is fresh external
          // input, so the loop detector must reset — otherwise a leader
          // that polls task_list while teammate messages keep merging
          // into its tool-response turns climbs the identical-tool-call
          // counter and trips a false LoopDetected. The Teammate send
          // path prepends nothing to the request, so a merged turn's
          // leading functionResponse parts stay paired with their
          // functionCall.
          isTeammateTurn = true;
        }
        hasUnsentToolResponse = false;

        // A command's reply is not a turn: the run goes straight on to the
        // end of a turn, where the Mods' prompts start.
        const replyOnly = commandReplied;
        commandReplied = false;
        if (!replyOnly) turnCount++;
        const goalTurn = activeGoalTurn;
        if (!replyOnly)
          await enforceSessionTurnLimit(goalTurn?.origin === 'runtime');

        let sendType: SendMessageType;
        if (goalTurn && isFirstGoalSegment) {
          sendType =
            goalTurn.origin === 'runtime'
              ? SendMessageType.Goal
              : SendMessageType.UserQuery;
        } else if (isTeammateTurn) {
          sendType = SendMessageType.Teammate;
        } else if (goalTurn) {
          sendType = SendMessageType.ToolResult;
        } else if (isFirstTurn) {
          sendType =
            continueSendType ??
            options.sendMessageType ??
            SendMessageType.UserQuery;
        } else {
          sendType = SendMessageType.ToolResult;
        }
        if (isTeammateTurn && sendType === SendMessageType.Teammate) {
          selectActiveInteraction(currentPromptId);
          endActiveInteraction('ok');
          currentPromptId = `${prompt_id}/teammate/${turnCount}`;
          teammateTurnActive = true;
        } else if (!teammateTurnActive) {
          // Foreground turn (or a continuation of one): restore the base id so
          // a prior teammate turn's registered id does not exclude this send.
          // A foreground Goal first segment that coincides with a teammate
          // batch keeps the base id too — it is a Goal/UserQuery send, not a
          // Teammate send, so it must not wear (or rotate the ledger key to)
          // the teammate id (R14 deferred).
          currentPromptId = prompt_id;
        }
        selectActiveInteraction(
          currentPromptId,
          sendType !== SendMessageType.ToolResult,
        );

        const roundOptions: SendMessageOptions = {
          type: sendType,
          modelOverride,
          ...(options.fromTool && { skipUserPromptSubmit: true }),
          workflowModeEligible:
            isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !goalTurn &&
            !options.continueInterrupted &&
            !isSlashCommand(input),
          // The prompt, or the interrupted turn it continues, is a turn the
          // Mods hear once UserPromptSubmit admits it.
          ...(modSession &&
            isFirstTurn &&
            (sendType === SendMessageType.UserQuery ||
              options.continueInterrupted) && {
              onPromptAdmitted: () => {
                modTurn = modSession.startTurn(
                  options.continueInterrupted
                    ? ''
                    : (rewrittenText ?? options.humanInput?.text ?? input),
                  abortController.signal,
                  () => {
                    if (abortController.signal.aborted) return false;
                    abortController.abort(new ModTurnAbortedError());
                    return true;
                  },
                  currentPromptId,
                );
              },
            }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !goalTurn &&
            !options.continueInterrupted &&
            !isSlashCommand(input) &&
            options.humanInput &&
            !isSlashCommand(options.humanInput.text) && {
              humanInput:
                rewrittenText !== undefined
                  ? { text: rewrittenText }
                  : options.humanInput,
            }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            promptContext?.length && { promptContext }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !options.continueInterrupted &&
            submittedPrompt.trim().length > 0 && { submittedPrompt }),
          ...(isFirstTurn && promptAdmission && { promptAdmission }),
          ...(isFirstTurn &&
            options.notificationDisplayText && {
              notificationDisplayText: options.notificationDisplayText,
            }),
          ...(isFirstTurn &&
            options.todoWorkChainId !== undefined && {
              todoWorkChainId: options.todoWorkChainId,
            }),
          ...(goalTurn
            ? {
                goalPermit: goalTurn.permit,
                goalTurnKey: goalTurn.turnKey,
                goalSignal: goalTurn.controller.signal,
                goalOrigin: goalTurn.origin,
                getInterruptedGoalPauseReason: (interruption) => {
                  const exceeded = budgetEnforcer.getExceeded();
                  if (exceeded) {
                    return goalPauseReasonForRunBudget(exceeded.kind);
                  }
                  if (abortController.signal.aborted) {
                    return GOAL_PAUSE_REASON_USER_INTERRUPT;
                  }
                  if (interruption?.cause === 'stop-hook-cap') {
                    return goalPauseReasonForHeadlessFailure(
                      'a Stop hook blocked this session too many times in a row',
                    );
                  }
                  // A turn that died with an error did not end cleanly, so
                  // it must not read as the run simply finishing first --
                  // but it stays in the headless register, which never
                  // tells the reader to run a slash command.
                  return interruption?.failure
                    ? goalPauseReasonForHeadlessFailure(interruption.failure)
                    : GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED;
                },
              }
            : {}),
          // A runtime Goal run keeps the foreground turn's prompt_id for
          // identity but opens its own ledger turn, so a fallback the
          // foreground turn exhausted is re-probed for the Goal run. The key
          // is stable across the run's segments (goalTurn.turnKey), so sticky
          // marks still persist within the run, as continuations do.
          ...(goalTurn &&
            goalTurn.origin === 'runtime' && {
              ledgerTurnKey: `${prompt_id}/goal/${goalTurn.turnKey}`,
            }),
        };
        let shouldFinalizeTurn: boolean;
        if (replyOnly) {
          isFirstTurn = false;
          shouldFinalizeTurn = true;
        } else if (sharedAgentLoop) {
          const result = await runOnSharedLoop(
            {
              parts: currentMessages[0]?.parts || [],
              promptId: currentPromptId,
              options: roundOptions,
            },
            {
              maxRounds: 1,
              runtimeView: fullTurnRuntimeView,
              setModelOverride: (override) => {
                if (inlineModelOverrideActive) return false;
                if (fullTurnModelOverrideActive && modelOverride !== override) {
                  return false;
                }
                if (
                  modelOverride?.endsWith('\0') &&
                  modelOverride !== override
                ) {
                  return false;
                }
                modelOverride = override;
                return true;
              },
              endsOnTerminateTurn: () => activeGoalTurn !== undefined,
              onRoundStart: () => {
                isFirstTurn = false;
                isFirstGoalSegment = false;
              },
              onEvent: (event) => modTurn?.saw(event),
              tracksPreview: true,
            },
          );
          switch (result.reason) {
            case 'surface_ended':
              // Awaited, so the run's finally closes the Mods after it.
              return await emitStructuredSuccess();
            case 'duplicate_provider_call':
              loopDetectedMessage = emitLoopDetectedMessage(
                config,
                PROVIDER_DUPLICATE_ID_LOOP_STOP,
              );
              return await emitLoopDetectedResult();
            case 'loop_detected':
              return await emitLoopDetectedResult();
            case 'cancelled':
              // Awaited, so a recoverable interrupt reaches the catch below and
              // ends with its result, as on the current loop.
              return await routeAbort();
            case 'max_session_turns':
              // The client counts turns across the whole session (#15325).
              return await stopAtSessionTurnLimit();
            case 'next_round':
              currentMessages = [{ role: 'user', parts: result.parts ?? [] }];
              hasUnsentToolResponse = true;
              shouldFinalizeTurn = false;
              break;
            case 'tool_ended_turn': {
              shouldFinalizeTurn = true;
              if (!activeGoalTurn) break;
              await modTurn?.complete();
              llmClient.addHistory({ role: 'user', parts: result.parts ?? [] });
              await config.getChatRecordingService?.()?.flush();
              await finishGoalTurn(activeGoalTurn);
              activeGoalTurn = undefined;
              selectActiveInteraction(currentPromptId);
              endActiveInteraction('ok');
              const nextGoalTurn = queuedGoalTurns.shift();
              if (nextGoalTurn) {
                teammateTurnActive = false;
                activeGoalTurn = nextGoalTurn;
                markGoalTurnDelivered(nextGoalTurn);
                isFirstGoalSegment = true;
                currentMessages = [
                  {
                    role: 'user',
                    parts: buildGoalContinuationParts(
                      nextGoalTurn,
                      config.getToolRegistry?.(),
                    ),
                  },
                ];
                hasUnsentToolResponse = false;
                continue;
              }
              break;
            }
            default:
              shouldFinalizeTurn = true;
          }
        } else {
          const toolCallRequests: ToolCallRequestInfo[] = [];
          const attemptPreviewLength = plainTextPreview.length;
          const apiStartTime = Date.now();
          let terminalApiError: string | undefined;
          let terminalTurnLimitExceeded = false;
          const responseStream = llmClient.sendMessageStream(
            currentMessages[0]?.parts || [],
            abortController.signal,
            currentPromptId,
            roundOptions,
          );
          isFirstTurn = false;
          isFirstGoalSegment = false;

          // Start assistant message for this turn
          adapter.startAssistantMessage();

          for await (const event of responseStream) {
            captureActiveInteractionOwner();
            if (abortController.signal.aborted) {
              // Pair the startAssistantMessage() above so stream-json mode
              // doesn't leave an unterminated message_start when a budget /
              // SIGINT abort lands mid-stream. Symmetric with the drain-item
              // loop fix below.
              adapter.finalizeAssistantMessage();
              await abortBackgroundTasksAndHoldBackNotifications();
              flushQueuedNotificationsToSdk(localQueue);
              finalizeOneShotMonitors();
              await routeAbort();
            }
            discardAbandonedAttempt(event, toolCallRequests, () => {
              plainTextPreview = plainTextPreview.slice(
                0,
                attemptPreviewLength,
              );
            });
            // Process fallback metadata only after the abandoned attempt has
            // been reset, so batch adapters do not roll the system event back.
            adapter.processEvent(event);
            modTurn?.saw(event);
            if (
              event.type === LlmEventType.HookSystemMessage &&
              outputFormat === OutputFormat.TEXT
            ) {
              process.stderr.write(`${sanitizeTerminalText(event.value)}\n`);
            }
            if (event.type === LlmEventType.ToolCallRequest) {
              toolCallRequests.push(event.value);
            }
            if (
              event.type === LlmEventType.Content &&
              plainTextPreview.length < PLAIN_TEXT_PREVIEW_LIMIT
            ) {
              const remaining =
                PLAIN_TEXT_PREVIEW_LIMIT - plainTextPreview.length;
              plainTextPreview += String(event.value).slice(0, remaining);
            }
            if (event.type === LlmEventType.LoopDetected) {
              if (!loopDetected) {
                loopDetectedMessage = emitLoopDetectedMessage(
                  config,
                  event.value,
                );
              }
              loopDetected = true;
            }
            if (event.type === LlmEventType.MaxSessionTurns) {
              terminalTurnLimitExceeded = true;
            }
            if (event.type === LlmEventType.Error) {
              // Drain provider post-yield work before reporting the failure.
              terminalApiError ??= formatTerminalStreamError(event.value.error);
            }
          }
          captureActiveInteractionOwner();

          // Finalize assistant message
          adapter.finalizeAssistantMessage();
          totalApiDurationMs += Date.now() - apiStartTime;

          if (abortController.signal.aborted) {
            await abortBackgroundTasksAndHoldBackNotifications();
            flushQueuedNotificationsToSdk(localQueue);
            finalizeOneShotMonitors();
            await routeAbort();
          }
          if (terminalTurnLimitExceeded) {
            await stopAtSessionTurnLimit();
          }
          if (terminalApiError) {
            logSkippedTerminalToolCalls(toolCallRequests);
            throw new AlreadyReportedError(terminalApiError);
          }

          if (loopDetected) {
            return await emitLoopDetectedResult();
          }

          shouldFinalizeTurn = toolCallRequests.length === 0;
          if (toolCallRequests.length > 0) {
            // Dispatch the per-turn tool-call batch through the shared
            // helper (see processToolCallBatch above). The helper handles
            // the `--json-schema` pre-scan, executes each request, writes
            // the first valid `structured_output` call's args into the
            // session-scoped `structuredSubmission`, and synthesises
            // tool_result events for every suppressed sibling. The
            // `modelOverride` setter is the only call-site-specific
            // binding — the main turn updates the session-scoped
            // `modelOverride` so the next turn's sendMessageStream sees
            // it; the drain turn updates a per-item `itemModelOverride`
            // scoped to that drain item.
            const {
              responseParts: toolResponseParts,
              repeatedDuplicateProviderToolCall,
              terminateTurn,
            } = await processToolCallBatch(
              toolCallRequests,
              (override) => {
                if (inlineModelOverrideActive) return false;
                if (fullTurnModelOverrideActive && modelOverride !== override) {
                  return false;
                }
                if (
                  modelOverride?.endsWith('\0') &&
                  modelOverride !== override
                ) {
                  return false;
                }
                modelOverride = override;
                return true;
              },
              fullTurnRuntimeView,
            );

            if (structuredSubmission !== undefined) {
              // Single-shot terminal contract; aborts in-flight background
              // agents, holds back briefly for their terminal
              // task_notification events to land, then emits the
              // structured success envelope. Same helper as the drain-turn
              // post-loop branch — see emitStructuredSuccess above.
              // Awaited, so the run's finally closes the Mods after it.
              return await emitStructuredSuccess();
            }
            if (
              repeatedDuplicateProviderToolCall &&
              toolResponseParts.length === 0
            ) {
              loopDetectedMessage = emitLoopDetectedMessage(
                config,
                PROVIDER_DUPLICATE_ID_LOOP_STOP,
              );
              return await emitLoopDetectedResult();
            }
            if (terminateTurn && activeGoalTurn) {
              await modTurn?.complete();
              llmClient.addHistory({
                role: 'user',
                parts: toolResponseParts,
              });
              await config.getChatRecordingService?.()?.flush();
              await finishGoalTurn(activeGoalTurn);
              activeGoalTurn = undefined;
              selectActiveInteraction(currentPromptId);
              endActiveInteraction('ok');
              const nextGoalTurn = queuedGoalTurns.shift();
              if (nextGoalTurn) {
                teammateTurnActive = false;
                activeGoalTurn = nextGoalTurn;
                markGoalTurnDelivered(nextGoalTurn);
                isFirstGoalSegment = true;
                currentMessages = [
                  {
                    role: 'user',
                    parts: buildGoalContinuationParts(
                      nextGoalTurn,
                      config.getToolRegistry?.(),
                    ),
                  },
                ];
                hasUnsentToolResponse = false;
                continue;
              }
              shouldFinalizeTurn = true;
            }
            if (!shouldFinalizeTurn) {
              currentMessages = [{ role: 'user', parts: toolResponseParts }];
              hasUnsentToolResponse = true;
            }
          }
        }
        if (shouldFinalizeTurn) {
          // The turn ended; a subsequent foreground turn must not inherit a
          // teammate turn's registered prompt id (R8-F2).
          teammateTurnActive = false;
          await modTurn?.complete();
          if (activeGoalTurn) {
            const completedGoalTurn = activeGoalTurn;
            await config.getChatRecordingService?.()?.flush();
            await finishGoalTurn(completedGoalTurn);
            if (activeGoalTurn === completedGoalTurn) {
              activeGoalTurn = undefined;
            }
            selectActiveInteraction(currentPromptId);
            endActiveInteraction('ok');
            const nextGoalTurn = queuedGoalTurns.shift();
            if (nextGoalTurn) {
              activeGoalTurn = nextGoalTurn;
              markGoalTurnDelivered(nextGoalTurn);
              isFirstGoalSegment = true;
              currentMessages = [
                {
                  role: 'user',
                  parts: buildGoalContinuationParts(
                    nextGoalTurn,
                    config.getToolRegistry?.(),
                  ),
                },
              ];
              hasUnsentToolResponse = false;
              continue;
            }
          }

          // No more tool calls — check if teammates are active.
          const teamManager = config.getTeamManager();
          if (teamManager?.hasActiveTeammates()) {
            // If all remaining teammates are stalled, abort them,
            // inject a final status, and let the leader wrap up.
            if (teamManager.allRemainingStalled()) {
              teamManager.abortStalledTeammates();
              const status = teamManager.buildTeamStatusSummary();
              pendingTeammateMessages.push(status);
              continue;
            }

            // Wait for messages or termination. On timeout,
            // wait again — don't inject status summaries that
            // cause the leader to poll task_list in a loop.
            // Only break out when a real message arrives or
            // all teammates finish.
            while (
              teamManager.hasActiveTeammates() &&
              !abortController.signal.aborted
            ) {
              if (pendingTeammateMessages.length > 0) {
                break;
              }
              if (teamManager.allRemainingStalled()) {
                teamManager.abortStalledTeammates();
                const status = teamManager.buildTeamStatusSummary();
                pendingTeammateMessages.push(status);
                break;
              }
              const waitResult = await teamManager.waitForTeammateActivity(
                undefined,
                abortController.signal,
              );
              // Without this log a per-call 120s timeout silently
              // retries until the 600s stall threshold trips —
              // making "teammate stuck" debugging painful in
              // production. `terminated`/`aborted` exit on their
              // own through the loop conditions, so logging
              // `timeout` is enough.
              if (waitResult === 'timeout') {
                debugLogger.warn(
                  '[runNonInteractive] waitForTeammateActivity timed ' +
                    'out (120s); will continue waiting until stall ' +
                    'threshold or messages arrive.',
                );
              }
            }

            // Drain messages and loop back.
            if (pendingTeammateMessages.length > 0) {
              continue;
            }
            // All terminated with no messages — fall through.
          }

          // If the session was aborted (e.g. Ctrl+C), stop
          // immediately instead of falling through to the
          // success path.
          if (abortController.signal.aborted) {
            await routeAbort();
          }

          // Force one final inbox drain before deciding to exit.
          // A teammate may have written its final send_message
          // and gone IDLE between the last 500ms poll and now —
          // without this, that message is lost.
          if (teamManager) {
            await teamManager.drainLeaderInbox();
          }

          // Also drain any final teammate messages.
          if (pendingTeammateMessages.length > 0) {
            continue;
          }

          // Drain-turns count toward getMaxSessionTurns() for symmetry with the main
          // loop — otherwise a looping cron or a model that keeps replying to
          // notifications could exceed the cap silently in headless runs.
          const drainBatch = async (start: number) => {
            // Batch contiguous ready items of the same type. Cron prompts
            // run individually for their own preprocessing and approvals.
            const first = localQueue[start]!;
            const targetType = first.sendMessageType;
            let end = start + 1;
            if (targetType !== SendMessageType.Cron && !first.modPrompt) {
              while (
                end < localQueue.length &&
                localQueue[end]!.sendMessageType === targetType &&
                localQueue[end]!.todoWorkChainId === first.todoWorkChainId &&
                isReadyForModel(localQueue[end]!)
              ) {
                end++;
              }
            }
            const batch = localQueue
              .splice(start, end - start)
              .filter((item) => !isCancelledMonitorEvent(item));

            if (batch.length === 0) return;

            for (const queueItem of batch) {
              emitNotificationToSdk(queueItem);
            }
            if (batch[0]?.modPrompt) emitModPromptToSdk(batch[0].modPrompt);

            const item = {
              displayText: batch.map((i) => i.displayText).join('; '),
              modelText: batch.map((i) => i.modelText).join('\n\n'),
              sendMessageType: targetType,
              todoWorkChainId: batch[0]?.todoWorkChainId,
            };
            const modPrompt = batch[0]?.modPrompt;

            turnCount++;
            await enforceSessionTurnLimit(false);

            const itemParts = deferredReminder
              ? (withReminder(
                  [{ text: item.modelText }],
                  deferredReminder,
                ) as Part[])
              : [{ text: item.modelText }];
            deferredReminder = undefined;
            let itemMessages: Content[] = [{ role: 'user', parts: itemParts }];
            let itemIsFirstTurn = true;
            let itemModelOverride: string | undefined;
            const itemPromptId = `${prompt_id}/automatic/${turnCount}`;
            let itemTurn: ModTurn | undefined;
            const firstOptions: SendMessageOptions = modPrompt
              ? {
                  type: SendMessageType.UserQuery,
                  modelOverride: itemModelOverride,
                  submittedPrompt: modPrompt.text,
                  submittedByMod: modPrompt.plugin,
                  ...(modPrompt.asUser && { submittedAsUser: true }),
                  // Recall looks for what the Mod asked, not the frame.
                  memoryRecallQuery: modPrompt.text,
                  ...(modPrompt.context?.length && {
                    promptContext: modPrompt.context,
                  }),
                  ...(modSession && {
                    onPromptAdmitted: () => {
                      itemTurn = modTurn = modSession.startTurn(
                        modPrompt.text,
                        abortController.signal,
                        () => {
                          if (abortController.signal.aborted) return false;
                          abortController.abort(new ModTurnAbortedError());
                          return true;
                        },
                        itemPromptId,
                      );
                    },
                  }),
                }
              : {
                  type: item.sendMessageType,
                  modelOverride: itemModelOverride,
                  notificationDisplayText: item.displayText,
                  todoWorkChainId: item.todoWorkChainId,
                };

            if (sharedAgentLoop) {
              const result = await runOnSharedLoop(
                {
                  parts: itemMessages[0]?.parts || [],
                  promptId: itemPromptId,
                  options: firstOptions,
                },
                {
                  setModelOverride: (override) => {
                    if (
                      itemModelOverride?.endsWith('\0') &&
                      itemModelOverride !== override
                    ) {
                      return false;
                    }
                    itemModelOverride = override;
                    return true;
                  },
                  nextRound: (_round, parts) => ({
                    parts,
                    promptId: itemPromptId,
                    options: {
                      type: SendMessageType.ToolResult,
                      modelOverride: itemModelOverride,
                    },
                  }),
                  endsOnTerminateTurn: () => false,
                  onRoundStart: (round) =>
                    selectActiveInteraction(itemPromptId, round === 0),
                  onEvent: (event) => itemTurn?.saw(event),
                  tracksPreview: false,
                },
              );
              if (result.reason === 'duplicate_provider_call') {
                loopDetectedMessage = emitLoopDetectedMessage(
                  config,
                  PROVIDER_DUPLICATE_ID_LOOP_STOP,
                );
                loopDetected = true;
              } else if (result.reason === 'cancelled') {
                await routeAbort();
              } else if (result.reason === 'max_session_turns') {
                await stopAtSessionTurnLimit();
              }
              // A duplicate provider call raises no LoopDetected event, so the
              // turn ends as an error here, as it does on the legacy loop.
              await itemTurn?.complete(
                result.reason === 'duplicate_provider_call'
                  ? 'error'
                  : undefined,
              );
              return;
            }

            while (true) {
              const itemToolCallRequests: ToolCallRequestInfo[] = [];
              const itemApiStartTime = Date.now();
              let itemTerminalApiError: string | undefined;
              let itemTurnLimitExceeded = false;
              selectActiveInteraction(itemPromptId, itemIsFirstTurn);
              const itemStream = llmClient.sendMessageStream(
                itemMessages[0]?.parts || [],
                abortController.signal,
                itemPromptId,
                itemIsFirstTurn
                  ? { ...firstOptions, modelOverride: itemModelOverride }
                  : {
                      type: SendMessageType.ToolResult,
                      modelOverride: itemModelOverride,
                    },
              );
              itemIsFirstTurn = false;

              adapter.startAssistantMessage();

              for await (const event of itemStream) {
                captureActiveInteractionOwner();
                if (abortController.signal.aborted) {
                  // Pair the startAssistantMessage() above so stream-json
                  // mode doesn't leave an unterminated message_start, then
                  // route through `routeAbort` so a budget overrun in the
                  // final drain item surfaces as exit code 55 instead of
                  // being silently swallowed by the outer success path
                  // (drain-loop fall-through; see issue #4103 review).
                  //
                  // Also flush queued task notifications and finalize
                  // one-shot monitors here. Previously this site used a
                  // bare `return` and let control fall through to the
                  // outer holdback loop, which did the flushing before
                  // exiting; routing through `routeAbort` skips that
                  // path, so we re-do it inline to preserve the
                  // task_started↔task_notification pairing invariant.
                  adapter.finalizeAssistantMessage();
                  await abortBackgroundTasksAndHoldBackNotifications();
                  flushQueuedNotificationsToSdk(localQueue);
                  finalizeOneShotMonitors();
                  await routeAbort();
                }
                discardAbandonedAttempt(event, itemToolCallRequests);
                itemTurn?.saw(event);
                adapter.processEvent(event);
                if (
                  event.type === LlmEventType.HookSystemMessage &&
                  outputFormat === OutputFormat.TEXT
                ) {
                  process.stderr.write(
                    `${sanitizeTerminalText(event.value)}\n`,
                  );
                }
                if (event.type === LlmEventType.ToolCallRequest) {
                  itemToolCallRequests.push(event.value);
                }
                if (event.type === LlmEventType.LoopDetected) {
                  if (!loopDetected) {
                    loopDetectedMessage = emitLoopDetectedMessage(
                      config,
                      event.value,
                    );
                  }
                  loopDetected = true;
                }
                if (event.type === LlmEventType.MaxSessionTurns) {
                  itemTurnLimitExceeded = true;
                }
                if (event.type === LlmEventType.Error) {
                  // Match the main loop: drain provider post-yield work before
                  // surfacing the terminal error.
                  itemTerminalApiError ??= formatTerminalStreamError(
                    event.value.error,
                  );
                }
              }
              captureActiveInteractionOwner();

              adapter.finalizeAssistantMessage();
              totalApiDurationMs += Date.now() - itemApiStartTime;

              if (abortController.signal.aborted) {
                await abortBackgroundTasksAndHoldBackNotifications();
                flushQueuedNotificationsToSdk(localQueue);
                finalizeOneShotMonitors();
                await routeAbort();
              }
              if (itemTurnLimitExceeded) {
                await stopAtSessionTurnLimit();
              }
              if (itemTerminalApiError) {
                logSkippedTerminalToolCalls(itemToolCallRequests);
                throw new AlreadyReportedError(itemTerminalApiError);
              }

              if (loopDetected) {
                return;
              }

              if (itemToolCallRequests.length > 0) {
                // Same shared dispatch as the main-turn loop. The only
                // call-site difference is `itemModelOverride` is local to
                // the drain item (so the next iteration's
                // sendMessageStream picks up the per-item override),
                // while the main loop binds to the session-scoped
                // `modelOverride`.
                const {
                  responseParts: itemToolResponseParts,
                  repeatedDuplicateProviderToolCall,
                } = await processToolCallBatch(
                  itemToolCallRequests,
                  (override) => {
                    if (
                      itemModelOverride?.endsWith('\0') &&
                      itemModelOverride !== override
                    ) {
                      return false;
                    }
                    itemModelOverride = override;
                    return true;
                  },
                );

                if (structuredSubmission !== undefined) {
                  // Stop processing further turns for this drain item;
                  // the post-drain code will emit the terminal result.
                  return;
                }
                if (
                  repeatedDuplicateProviderToolCall &&
                  itemToolResponseParts.length === 0
                ) {
                  loopDetectedMessage = emitLoopDetectedMessage(
                    config,
                    PROVIDER_DUPLICATE_ID_LOOP_STOP,
                  );
                  loopDetected = true;
                  return;
                }
                itemMessages = [{ role: 'user', parts: itemToolResponseParts }];
              } else {
                break;
              }
            }
            await itemTurn?.complete();
          };

          // Single-flight drain: concurrent callers wait for the running drain so
          // cron jobs firing mid-stream don't produce overlapping turns.
          //
          // Clear via outer `.finally()` rather than inside the async body: when the
          // queue is empty the body runs synchronously, so an inner finally would
          // null the slot BEFORE the outer `drainPromise = p` assignment and leave
          // it stuck forever.
          let drainPromise: Promise<void> | null = null;
          const drainLocalQueue = (): Promise<void> => {
            if (drainPromise) return drainPromise;
            const p = (async () => {
              while ((pullModPrompts(), localQueue.length > 0)) {
                if (loopDetected) return;
                // Stop draining once a queued item's structured_output
                // call captured the terminal contract — no point running
                // more queued prompts that can't influence the result.
                if (structuredSubmission !== undefined) return;
                const start = localQueue.findIndex(isReadyForModel);
                if (start < 0) return;
                await drainBatch(start);
              }
            })().finally(() => {
              if (drainPromise === p) drainPromise = null;
            });
            drainPromise = p;
            return p;
          };

          // Start cron scheduler — fires enqueue onto the shared queue.
          // Durable support is fully enabled: file tasks load, the lock
          // is acquired or probed, and missed one-shots are detected —
          // start() below flushes them onto the queue so they execute
          // during this run. The hold-open stays keyed on session-only
          // jobs (plus gates already running), so durable jobs never pin
          // the process: once session jobs, running gates and the drain
          // are done, stop() releases the lock and the run exits;
          // durable jobs persist for a future owning session.
          const scheduler = !config.isCronEnabled()
            ? null
            : config.getCronScheduler();

          if (scheduler) {
            // A headless run can't expand loop sentinels, so durable loop jobs
            // must be skipped at the scheduler level — firing one here would
            // stamp+persist its lastFiredAt while the work is skipped (see
            // skipHeadlessLoopSentinel), silently consuming a tick the owning
            // interactive session should run. Set BEFORE enableDurable so a
            // buffered catch-up flush at start() honors it too.
            scheduler.setSkipDurableFire((job) =>
              isHeadlessLoopSentinel(job.prompt),
            );
            // Durable tasks live under ~/.qwen (user-owned, not in the
            // working tree), so no folder-trust gate is needed here.
            await scheduler
              .enableDurable(config.getSessionId())
              .catch((err) => {
                debugLogger.warn(
                  `Durable cron init failed — persistent tasks will not fire in this run: ${err}`,
                );
              });
            await new Promise<void>((resolve, reject) => {
              // Resolve on SIGINT/SIGTERM too — recurring cron jobs never
              // drop scheduler.sessionSize to 0 on their own, so without
              // this the hold-back loop below is unreachable after an abort.
              const onAbort = () => {
                scheduler.stop();
                resolve();
              };
              if (abortController.signal.aborted) {
                onAbort();
                return;
              }
              abortController.signal.addEventListener('abort', onAbort, {
                once: true,
              });

              const checkCronDone = () => {
                if (loopDetected) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                  return;
                }
                // A drain-turn structured_output makes the rest of the
                // cron schedule moot: we already have a terminal result
                // and the post-drain emit is about to fire. Stop the
                // scheduler so no further jobs enqueue.
                if (structuredSubmission !== undefined) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                  return;
                }
                // A gate still running is a fire already consumed — durable
                // ones too (a flushed catch-up is stamped before its gate
                // decides) — so stopping here would abort it and lose the
                // slot. Its settlement re-checks through onFire or the
                // gate-skipped listener.
                if (
                  scheduler.sessionSize === 0 &&
                  !scheduler.hasGatesInFlight() &&
                  !drainPromise
                ) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                }
              };

              // Propagate drain failures. Without this, a rejected
              // drainLocalQueue() (e.g. a text-mode API error surfacing
              // out of drainBatch) would be swallowed by `void` and
              // checkCronDone would never fire — hanging the run.
              const onDrainError = (err: unknown) => {
                abortController.signal.removeEventListener('abort', onAbort);
                scheduler.stop();
                reject(err);
              };

              // A gate that settles quietly reaches no consumer, so nothing
              // above would re-check after the final fire of a one-shot or
              // an expiring recurring job; the scheduler reports it here.
              scheduler.setGateSkippedListener(checkCronDone);
              scheduler.start((job: CronJob) => {
                // A bare loop sentinel can't expand in a headless run, so the
                // tick is skipped. skipHeadlessLoopSentinel also deletes a
                // recurring session job so it stops re-firing and sessionSize
                // can fall to zero — otherwise checkCronDone never resolves and
                // the run hangs. Full headless loop support is a follow-up.
                if (skipHeadlessLoopSentinel(scheduler, job)) {
                  checkCronDone();
                  return;
                }
                const label = job.prompt.slice(0, 40);
                localQueue.push({
                  displayText: `${job.cronExpr === '@wakeup' ? 'Loop' : 'Cron'}: ${label}`,
                  modelText: job.prompt,
                  sendMessageType: SendMessageType.Cron,
                  todoWorkChainId: job.todoWorkChainId,
                });
                drainLocalQueue().then(checkCronDone, onDrainError);
              });

              // Check immediately in case jobs were already deleted
              checkCronDone();
            });
          }

          // Wait for background work before emitting the final result.
          while (true) {
            if (abortController.signal.aborted) {
              await abortBackgroundTasksAndHoldBackNotifications();
              // Flush queued terminal notifications before routeAbort
              // exits so stream-json consumers always see a task_notification
              // paired with every task_started.
              flushQueuedNotificationsToSdk(localQueue);
              finalizeOneShotMonitors();
              await routeAbort();
            }
            // Once we enter the final holdback loop, monitor events should no
            // longer extend one-shot runtime. Already-queued events still drain
            // through the model, but later monitor output is SDK-only.
            captureMonitorTurnsInLocalQueue = false;
            await drainLocalQueue();
            if (loopDetected) return await emitLoopDetectedResult();
            // A drain-turn structured_output captured the terminal
            // contract — bail out of the holdback loop early and let the
            // post-loop code emit the success result.
            if (structuredSubmission !== undefined) break;
            // Wait for every background task's terminal notification, not
            // just the running ones: cancel() marks status 'cancelled'
            // synchronously but the notification is emitted later by the
            // natural handler, and SDK consumers need every task_started
            // paired with one. Monitors are different: they intentionally
            // continue in the background, so final result emission is not
            // gated on monitor lifetime.
            // Workflow completions belong to this prompt in both adapter modes.
            const workflowsSettled = () =>
              !workflowRegistry.hasRunningEntries() &&
              !workflowRegistry
                .list()
                .some(
                  ({ runId, status }) =>
                    (status === 'completed' || status === 'failed') &&
                    workflowRegistry.getHandle(runId),
                );
            if (!ownsAdapter) {
              if (localQueue.length === 0 && workflowsSettled()) {
                // Preserve the final cancellation checkpoint for reusable
                // sessions without polling the registry-global task set. An
                // interrupt queued by the just-finished stream gets one event
                // loop turn to land, but an earlier turn's task cannot hold
                // this result beyond that checkpoint.
                await new Promise((resolve) => setTimeout(resolve, 0));
                if (
                  !abortController.signal.aborted &&
                  localQueue.length === 0 &&
                  workflowsSettled()
                ) {
                  break;
                }
                continue;
              }
            } else if (
              !registry.hasUnfinalizedTasks() &&
              workflowsSettled() &&
              localQueue.length === 0
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }

          finalizeOneShotMonitors();

          const metrics = uiTelemetryService.getMetrics();
          const usage = computeUsageFromMetrics(metrics);
          // Get stats for JSON format output
          const stats =
            outputFormat === OutputFormat.JSON
              ? uiTelemetryService.getMetrics()
              : undefined;

          // A drain-turn structured_output captured the terminal contract
          // — emit the structured success envelope rather than falling
          // through to the "Model produced plain text..." failure path.
          // Same helper as the main-turn path; recomputes its own
          // metrics snapshot after the holdback so any task notifications
          // that landed during shutdown contribute to the totals.
          if (structuredSubmission !== undefined) {
            // Awaited, so the run's finally closes the Mods after it.
            return await emitStructuredSuccess();
          }

          // --json-schema contract: the model MUST terminate via the
          // structured_output tool. Reaching this branch means it emitted
          // plain text instead — surface as an error rather than silently
          // returning whatever free-form summary the adapter collected.
          // Returning a non-zero exit code (rather than throwing) avoids
          // the outer catch re-emitting the result a second time.
          if (config.getJsonSchema()) {
            // Enrich the static contract message with diagnostic context:
            // turn count (how many tries the model got) + a preview of
            // what it actually said (truncated). Operators debugging a
            // headless run shouldn't have to scrape `--output-format
            // json` to understand why the contract failed.
            const previewSnippet = plainTextPreview.trim();
            const previewSuffix = previewSnippet
              ? ` Output preview (${plainTextPreview.length}${
                  plainTextPreview.length >= PLAIN_TEXT_PREVIEW_LIMIT ? '+' : ''
                } chars): ${JSON.stringify(previewSnippet)}.`
              : '';
            const errorMessage =
              `Model produced plain text instead of calling the structured_output tool as required by --json-schema after ${turnCount} turn(s).` +
              previewSuffix;
            endActiveInteraction('error', {
              errorMessage: 'model did not produce structured output',
              errorType: 'structured_output_missing',
            });
            await emitResult({
              isError: true,
              durationMs: Date.now() - startTime,
              apiDurationMs: totalApiDurationMs,
              numTurns: turnCount,
              errorMessage,
              usage,
              stats,
            });
            return 1;
          }

          await emitResult({
            isError: false,
            durationMs: Date.now() - startTime,
            apiDurationMs: totalApiDurationMs,
            numTurns: turnCount,
            usage,
            stats,
          });
          return 0;
        }
      }
    } catch (error) {
      const budgetExceeded = budgetEnforcer.getExceeded();
      const failureMessage =
        error instanceof Error ? error.message : String(error);
      endActiveInteraction(
        budgetExceeded || !abortController.signal.aborted
          ? 'error'
          : 'cancelled',
        {
          ...(budgetExceeded
            ? {
                errorMessage: budgetExceeded.message,
                errorType: 'run_budget_exceeded',
              }
            : abortController.signal.aborted
              ? {}
              : {
                  errorMessage: 'headless invocation failed',
                  errorType: getErrorType(error),
                }),
        },
      );
      await failClosedActiveGoalTurn(
        error instanceof Error
          ? error.message
          : 'Headless Goal execution failed',
        budgetExceeded
          ? goalPauseReasonForRunBudget(budgetExceeded.kind)
          : undefined,
      );
      // Ensure message_start / message_stop (and content_block events) are
      // properly paired even when an error aborts the turn mid-stream.
      // The call is safe when no message was started (throws → caught) or
      // when already finalized (idempotent guard inside the adapter).
      try {
        adapter.finalizeAssistantMessage();
      } catch {
        // Expected when no message was started or already finalized
      }

      await abortBackgroundTasksAndHoldBackNotifications();
      flushQueuedNotificationsToSdk(localQueue);
      finalizeOneShotMonitors();

      // If a run-level budget tripped during an awaited stream / tool
      // call, the underlying fetch's AbortError lands here before our
      // explicit `routeAbort` sites can fire. Capture the reason so we
      // can (a) include the friendly "Run aborted: …" message in the
      // adapter's terminal result envelope (STREAM_JSON consumers
      // depend on that envelope to close the stream cleanly) and (b)
      // exit with the budget handler's exit code 55 instead of the
      // generic `handleError` exit code 1 from a raw "AbortError".
      const recoverableCancellation =
        !budgetExceeded &&
        abortController.signal.reason instanceof TurnInterruptedError &&
        (options.recoverableCancellation === true ||
          abortController.signal.reason instanceof ModTurnAbortedError);

      // For JSON and STREAM_JSON modes, compute usage from metrics
      const message = budgetExceeded
        ? budgetExceeded.message
        : recoverableCancellation
          ? abortController.signal.reason.message
          : failureMessage;
      const metrics = uiTelemetryService.getMetrics();
      const usage = computeUsageFromMetrics(metrics);
      // Get stats for JSON format output
      const stats =
        outputFormat === OutputFormat.JSON
          ? uiTelemetryService.getMetrics()
          : undefined;

      // In TEXT mode the adapter's emitResult writes errorMessage straight
      // to stderr, which would duplicate the line the stream-error handler
      // has already printed. AlreadyReportedError marks the case where the
      // user-facing line is already on the wire — skip the adapter call
      // entirely in that case so we don't emit a phantom blank line.
      // JSON / STREAM_JSON modes still emit normally; the adapter is the
      // primary output channel there, not a duplicate of stderr.
      const isAlreadyReportedError = error instanceof AlreadyReportedError;
      const skipAdapterEmit =
        outputFormat === OutputFormat.TEXT && isAlreadyReportedError;

      // This path must settle independently because skipAdapterEmit bypasses
      // emitResult(), which normally performs the settle step.
      await settleBeforeTerminalOutput();
      try {
        if (!skipAdapterEmit && !resultEmitted) {
          // Wrap in try/catch: emitResult eventually hits stdout.write, which
          // can throw on EPIPE / ERR_STREAM_WRITE_AFTER_END when a piped
          // consumer closes early (`qwen -p ... | head -n 1` is the common
          // case). Letting that throw bubble out skips `handleBudgetExceededError`
          // / `handleError` below, dropping the documented exit code 55
          // contract — precisely when stdout is in trouble. Best-effort emit
          // and continue to the exit handler.
          await emitResult({
            isError: true,
            durationMs: Date.now() - startTime,
            apiDurationMs: totalApiDurationMs,
            numTurns: turnCount,
            errorMessage: message,
            usage,
            stats,
          });
        } else {
          await drainPendingMemoryTasks();
        }
      } catch (emitErr) {
        if (!abortController.signal.aborted) {
          debugLogger.error(
            `Failed to emit terminal result envelope: ${
              emitErr instanceof Error ? emitErr.message : String(emitErr)
            }`,
          );
          if (
            outputFormat === OutputFormat.STREAM_JSON &&
            (isAlreadyReportedError || !ownsAdapter || recoverableCancellation)
          ) {
            process.stderr.write(`${sanitizeTerminalText(message)}\n`);
          }
        }
      }
      // Preserve terminal output without entering exit cleanup a second time.
      if (abortExitCommitted) throw error;
      // Abort or budget expiry can arrive during the memory wait, after the
      // result was written. Re-read the reason without emitting another result.
      if (abortController.signal.aborted) {
        try {
          await routeAbort();
        } catch (abortError) {
          if (
            abortError instanceof TurnInterruptedError &&
            abortError === abortController.signal.reason &&
            (options.recoverableCancellation === true ||
              abortError instanceof ModTurnAbortedError)
          ) {
            return 130;
          }
          throw abortError;
        }
      }
      if (!recoverableCancellation) await cancelWorkflowRuns();
      if (budgetExceeded) {
        // Always exit AFTER emitResult so STREAM_JSON / JSON consumers
        // see a terminal result envelope before the process dies.
        if (!ownsAdapter) {
          throw new AlreadyReportedError(budgetExceeded.message);
        }
        await handleBudgetExceededError(
          config,
          budgetExceeded,
          markAbortExitCommitted,
        );
      }
      if (recoverableCancellation) {
        return 130;
      }
      // A caller-supplied adapter belongs to a persistent host (for example
      // the stream-json SDK session). The result above completes this turn;
      // process-level error handling would run global exit cleanup and tear
      // down the reusable Config. Let the host observe the rejection instead.
      if (!ownsAdapter) {
        throw error;
      }
      await handleError(
        error,
        config,
        undefined,
        outputFormat === OutputFormat.TEXT ? t : undefined,
      );
    } finally {
      // A prompt a Mod submitted that this run did not start does not wait
      // for the next one, which a stream-json session runs on the same Mods.
      modSession?.discardSubmittedPrompts();
      if (ownsModSession) await modSession?.close();
      await modSession?.flushOutput();
      await failClosedActiveGoalTurn(
        'Headless Goal host stopped before its permit was released',
      );
      goalRuntimeUnsubscribe?.();
      goalRuntimeUnsubscribe = undefined;
      goalHostUnbind?.();
      goalHostUnbind = undefined;
      if (workflowApprovalChannelRegistered) {
        config.getWorkflowRunRegistry().setApprovalRequestCallback(undefined);
      }
      cleanupReviewWorktrees();
      unregisterReviewWorktreeCleanup();
      // Unsubscribe the leader message callback and approval
      // listener, but do NOT tear down the team itself — in
      // stream-json sessions the same Config is reused across
      // turns, so the team must survive. Full team cleanup
      // happens via Config.shutdown() / cleanupTeamRuntime()
      // when the session ends.
      config.onTeamManagerChange(null, onTeamManagerChangeHandler);
      if (boundManager) {
        detachFromManager(boundManager);
        boundManager = null;
      }

      // Cancel the wall-clock timer so it doesn't fire after a successful
      // run completes — important for callers (e.g. the `qwen serve`
      // daemon, SDK) that reuse a single process across many runs.
      budgetEnforcer.stop();
      abortController.signal.removeEventListener('abort', stampBudgetAbort);

      const reg = config.getBackgroundTaskRegistry();
      if (options.captureBackgroundTaskNotifications !== false) {
        reg.setNotificationCallback(undefined);
      }
      if (options.captureBackgroundTaskRegistrations !== false) {
        reg.setRegisterCallback(undefined);
      }
      config.getWorkflowRunRegistry().setCompletionCallback(undefined);
      const monReg = config.getMonitorRegistry();
      // In one-shot (non-Session) runs, abort all running monitors so their
      // piped stdio refs don't keep the Node event loop alive after the result
      // is emitted. Session runs manage monitor lifecycle independently.
      if (options.captureMonitorNotifications !== false) {
        if (!oneShotMonitorsFinalized) {
          monReg.abortAll({ notify: false });
        }
        monReg.setNotificationCallback(undefined);
      }
      if (options.captureMonitorRegistrations !== false) {
        monReg.setRegisterCallback(undefined);
      }

      unsubscribeRecordingFailure?.();

      process.stdout.removeListener('error', stdoutErrorHandler);
      process.stderr.removeListener('error', stderrErrorHandler);
      // Cleanup signal handlers
      process.removeListener('SIGINT', shutdownHandler);
      process.removeListener('SIGTERM', shutdownHandler);
      if (isTelemetrySdkInitialized()) {
        await shutdownTelemetry();
      }
    }
    // Unreachable in practice: the catch block awaits handleError() which
    // returns Promise<never> (it always exits the process or rethrows).
    // This return exists only so TS sees the function as total.
    return 1;
  });
}
