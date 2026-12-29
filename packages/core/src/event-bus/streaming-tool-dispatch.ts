/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type {
  AgentLoopDuplicateState,
  AgentLoopOptions,
} from '../core/agent-loop.js';
import type { ToolCallRequestInfo } from '../core/turn.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import {
  getCachedToolCallFingerprint,
  isReplayOfHandledToolCall,
} from '../core/toolCallIdUtils.js';
import { evaluateMediaPolicyToolCall } from '../omni/policy/model-access.js';
import { shouldRequireAutoModeReviewForAllow } from '../permissions/autoMode.js';
import {
  FileReadCacheStage,
  runWithStagedFileReadCache,
} from '../services/fileReadCache.js';
import { shouldRunVisionBridge } from '../services/visionBridge/vision-bridge-service.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import { Kind, type ToolResult } from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getToolConcurrencyLimit } from '../core/tool-concurrency-partition.js';
import { promptIdContext } from '../utils/promptIdContext.js';

const debugLogger = createDebugLogger('STREAMING_TOOL_DISPATCH');

/**
 * Narrow initial allowlist of side-effect-free local read-only built-in tools.
 * External/network tools (web_fetch, web_search, MCP), mutating tools,
 * interactive tools, agents, and shell commands stay on the normal batch path.
 */
export const STREAMING_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
]);

/**
 * Tool lifecycle hook events whose presence disables speculative dispatch so
 * hooks retain exact end-of-stream visibility, blocking, and input mutation
 * semantics.
 */
const TOOL_LIFECYCLE_HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'PermissionRequest',
  'PermissionDenied',
] as const;

/** Terminal cleanup ceiling even while the run signal is still live. */
export const DEFAULT_STREAMING_CLEANUP_TIMEOUT_MS = 10_000;

export interface ClaimedPreDispatchedToolExecution {
  awaitResult(signal: AbortSignal): Promise<ToolResult>;
  getExecutionDurationMs(): number | undefined;
  commitFileReadCache(): void;
  discardFileReadCache(): void;
}

interface SpeculativeEntry {
  readonly callId: string;
  readonly canonicalName: string;
  readonly args: Record<string, unknown>;
  readonly controller: AbortController;
  readonly removeParentAbort: () => void;
  readonly fileReadCacheStage: FileReadCacheStage | undefined;
  readonly executionPromise: Promise<ToolResult>;
  durationMs: number | undefined;
  claimed: boolean;
  discarded: boolean;
  discard(reason: string): void;
}

interface AttemptState {
  readonly round: number;
  readonly attempt: number;
  readonly controller: AbortController;
  readonly removeParentAbort: () => void;
  prefixClosed: boolean;
  cancelled: boolean;
  acceptedCallIds: ReadonlySet<string> | undefined;
  readonly seenCallIds: Set<string>;
  readonly entries: Map<string, SpeculativeEntry>;
  eligibilityChain: Promise<void>;
}

interface StreamingToolDispatchAttemptHandle {
  readonly config: Config;
  readonly entries: Map<string, SpeculativeEntry>;
  disposed: boolean;
}

const streamingToolDispatchContext = new AsyncLocalStorage<
  StreamingToolDispatchAttemptHandle | undefined
>();

function linkAbortSignal(
  parent: AbortSignal,
  child: AbortController,
): () => void {
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => child.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

/**
 * Fail-closed check for any registered tool lifecycle hook.
 */
export function hasToolLifecycleHooks(config: Config): boolean {
  if (typeof config.hasHooksForEvent !== 'function') {
    return false;
  }
  try {
    return TOOL_LIFECYCLE_HOOK_EVENTS.some((eventName) =>
      config.hasHooksForEvent(eventName),
    );
  } catch (error) {
    debugLogger.warn(
      'Failed to check tool lifecycle hooks; disabling streaming tool dispatch:',
      error,
    );
    return true;
  }
}

/**
 * Determine whether a run on the event-bus kernel may activate speculative
 * streaming tool dispatch.
 */
export function shouldEnableStreamingToolDispatch(
  options: AgentLoopOptions,
): boolean {
  if (options.streamingToolDispatch === false) return false;
  if (options.config.isStreamingToolDispatchEnabled?.() !== true) return false;
  // Custom executors only participate when explicitly opted in by the caller
  // (e.g. shared-loop-round / AgentCore, which settle through CoreToolScheduler).
  if (
    options.executor !== undefined &&
    options.streamingToolDispatch !== true
  ) {
    return false;
  }
  if (options.config.getSessionExecutionEngine?.() === 'managed') return false;
  if (hasToolLifecycleHooks(options.config)) return false;
  return true;
}

function isVisionBridgePdfRead(
  canonicalName: string,
  args: Record<string, unknown>,
  config: Config,
): boolean {
  if (canonicalName !== ToolNames.READ_FILE) return false;
  const candidate =
    typeof args['file_path'] === 'string'
      ? args['file_path']
      : typeof args['absolute_path'] === 'string'
        ? args['absolute_path']
        : typeof args['path'] === 'string'
          ? args['path']
          : undefined;
  if (!candidate || !candidate.toLowerCase().endsWith('.pdf')) return false;
  try {
    return shouldRunVisionBridge(config);
  } catch {
    return true;
  }
}

function isToolDeniedByConfig(config: Config, canonicalName: string): boolean {
  const disabledTools = config.getDisabledTools?.();
  if (disabledTools?.has(canonicalName)) {
    return true;
  }
  const pm = config.getPermissionManager?.();
  if (!pm) return false;
  if (pm.isToolDisabledByCoreToolsAllowList?.(canonicalName) === true) {
    return true;
  }
  if (
    pm.findMatchingDenyRule?.({
      toolName: canonicalName,
    })
  ) {
    return true;
  }
  return false;
}

/**
 * Claim a pre-dispatched execution for `request` when the authoritative
 * scheduler is ready to execute it. Returns `undefined` if no valid matching
 * speculative execution exists, causing the scheduler to run normally.
 */
export function claimPreDispatchedToolExecution(
  request: ToolCallRequestInfo,
  canonicalName: string,
  config: Config,
): ClaimedPreDispatchedToolExecution | undefined {
  const handle = streamingToolDispatchContext.getStore();
  if (!handle || handle.disposed || handle.config !== config) {
    return undefined;
  }
  const entry = handle.entries.get(request.callId);
  if (!entry || entry.claimed || entry.discarded) {
    return undefined;
  }
  if (
    entry.canonicalName !== canonicalName ||
    !isDeepStrictEqual(entry.args, request.args) ||
    entry.controller.signal.aborted ||
    (entry.fileReadCacheStage && !entry.fileReadCacheStage.isValid())
  ) {
    entry.discard('mismatch_or_stale_at_claim');
    return undefined;
  }

  entry.claimed = true;
  // Hand off abort ownership exclusively to CoreToolScheduler's execSignal so
  // attempt-level cleanup cannot prematurely abort an already-claimed call.
  entry.removeParentAbort();
  return {
    awaitResult(execSignal: AbortSignal): Promise<ToolResult> {
      const detach = linkAbortSignal(execSignal, entry.controller);
      return entry.executionPromise.finally(detach);
    },
    getExecutionDurationMs(): number | undefined {
      return entry.durationMs;
    },
    commitFileReadCache(): void {
      entry.fileReadCacheStage?.commit();
    },
    discardFileReadCache(): void {
      entry.fileReadCacheStage?.discard();
    },
  };
}

/**
 * Discard an unclaimed pre-dispatched execution early when the scheduler
 * decides not to execute it (e.g. refused, awaiting approval, skipped sibling,
 * or cancelled before launch).
 */
export function discardPreDispatchedToolExecution(
  callId: string,
  config: Config,
  reason = 'scheduler_declined',
): void {
  const handle = streamingToolDispatchContext.getStore();
  if (!handle || handle.disposed || handle.config !== config) {
    return;
  }
  const entry = handle.entries.get(callId);
  if (entry && !entry.claimed && !entry.discarded) {
    entry.discard(reason);
  }
}

/**
 * Re-enter the active streaming tool dispatch context inside a callback that
 * restores a different `AsyncLocalStorage.snapshot()` (such as
 * `startSharedLoopRound`'s `inTurn`).
 */
export function preserveStreamingToolDispatchContext<T>(
  runInSnapshot: (fn: () => T) => T,
  fn: () => T,
): T {
  const handle = streamingToolDispatchContext.getStore();
  return runInSnapshot(() =>
    handle ? streamingToolDispatchContext.run(handle, fn) : fn(),
  );
}

export interface StreamingToolDispatchControllerOptions {
  config: Config;
  runSignal: AbortSignal;
  toolSignal: AbortSignal;
  duplicates: AgentLoopDuplicateState;
  duplicateStateForCall?: (
    request: ToolCallRequestInfo,
  ) => AgentLoopDuplicateState;
  getHistoryToolCallFingerprints?: () => ReadonlyMap<string, string>;
  canDispatchToolEarly?: (request: ToolCallRequestInfo) => boolean;
  withToolExecution?: AgentLoopOptions['withToolExecution'];
  refuseToolCall?: (request: ToolCallRequestInfo) => string | undefined;
  cleanupTimeoutMs?: number;
}

/**
 * Coordinates speculative streaming dispatch for a single event-bus agent loop
 * run. Scopes all early calls and staged FileReadCache updates by
 * `(round, attempt)` so retries (including reused call IDs), fallbacks,
 * skips, and aborts never leak stale results or cache entries.
 */
export class StreamingToolDispatchController {
  private readonly config: Config;
  private readonly runSignal: AbortSignal;
  private readonly toolSignal: AbortSignal;
  private readonly duplicates: AgentLoopDuplicateState;
  private readonly duplicateStateForCall?: (
    request: ToolCallRequestInfo,
  ) => AgentLoopDuplicateState;
  private readonly getHistoryToolCallFingerprints?: () => ReadonlyMap<
    string,
    string
  >;
  private readonly canDispatchToolEarly?: (
    request: ToolCallRequestInfo,
  ) => boolean;
  private readonly withToolExecution?: AgentLoopOptions['withToolExecution'];
  private readonly refuseToolCall?: (
    request: ToolCallRequestInfo,
  ) => string | undefined;
  private readonly cleanupTimeoutMs: number;
  private readonly maxConcurrency: number;

  private readonly attempts = new Map<string, AttemptState>();
  private readonly unsettled = new Set<Promise<void>>();
  private readonly slotWaiters: Array<() => void> = [];
  private activeExecutions = 0;
  private disposed = false;

  constructor(options: StreamingToolDispatchControllerOptions) {
    this.config = options.config;
    this.runSignal = options.runSignal;
    this.toolSignal = options.toolSignal;
    this.duplicates = options.duplicates;
    this.duplicateStateForCall = options.duplicateStateForCall;
    this.getHistoryToolCallFingerprints =
      options.getHistoryToolCallFingerprints;
    this.canDispatchToolEarly = options.canDispatchToolEarly;
    this.withToolExecution = options.withToolExecution;
    this.refuseToolCall = options.refuseToolCall;
    this.cleanupTimeoutMs =
      options.cleanupTimeoutMs ?? DEFAULT_STREAMING_CLEANUP_TIMEOUT_MS;
    this.maxConcurrency = getToolConcurrencyLimit();
  }

  private attemptKey(round: number, attempt: number): string {
    return `${round}:${attempt}`;
  }

  private getOrCreateAttempt(round: number, attempt: number): AttemptState {
    const key = this.attemptKey(round, attempt);
    let state = this.attempts.get(key);
    if (!state) {
      const controller = new AbortController();
      const removeToolAbort = linkAbortSignal(this.toolSignal, controller);
      state = {
        round,
        attempt,
        controller,
        removeParentAbort: removeToolAbort,
        prefixClosed: false,
        cancelled: false,
        acceptedCallIds: undefined,
        seenCallIds: new Set(),
        entries: new Map(),
        eligibilityChain: Promise.resolve(),
      };
      this.attempts.set(key, state);
    }
    return state;
  }

  private trackUnsettled(promise: Promise<void>): void {
    this.unsettled.add(promise);
    void promise.finally(() => {
      this.unsettled.delete(promise);
    });
  }

  private async acquireSlot(signal: AbortSignal): Promise<boolean> {
    while (this.activeExecutions >= this.maxConcurrency) {
      if (this.disposed || signal.aborted) return false;
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          const index = this.slotWaiters.indexOf(wake);
          if (index !== -1) this.slotWaiters.splice(index, 1);
          resolve();
        };
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.slotWaiters.push(wake);
      });
    }
    if (this.disposed || signal.aborted) {
      this.slotWaiters.shift()?.();
      return false;
    }
    this.activeExecutions++;
    return true;
  }

  private releaseSlot(): void {
    this.activeExecutions = Math.max(0, this.activeExecutions - 1);
    if (this.activeExecutions < this.maxConcurrency) {
      this.slotWaiters.shift()?.();
    }
  }

  /**
   * Handle an arriving `llm.tool_call` event synchronously so the model stream
   * never blocks waiting for tool execution.
   */
  onToolCall(round: number, attempt: number, call: ToolCallRequestInfo): void {
    if (this.disposed || this.toolSignal.aborted || this.runSignal.aborted) {
      return;
    }
    const attemptState = this.getOrCreateAttempt(round, attempt);
    if (attemptState.cancelled || attemptState.prefixClosed) {
      return;
    }
    if (
      !call.callId ||
      call.streamingReady !== true ||
      call.hadIncompleteArguments === true ||
      call.source === 'code_mode'
    ) {
      attemptState.prefixClosed = true;
      return;
    }
    if (attemptState.seenCallIds.has(call.callId)) {
      return;
    }
    attemptState.seenCallIds.add(call.callId);

    // Serialize eligibility checks within the attempt so a later call cannot
    // race ahead of an earlier ineligible/approval-gated barrier call, while
    // launching each approved read-only call concurrently.
    const nextCheck = attemptState.eligibilityChain.then(() =>
      this.evaluateAndLaunch(attemptState, call),
    );
    attemptState.eligibilityChain = nextCheck.catch((error) => {
      debugLogger.warn(
        `Streaming eligibility evaluation failed for ${call.name} (${call.callId}):`,
        error,
      );
      attemptState.prefixClosed = true;
    });
    this.trackUnsettled(attemptState.eligibilityChain);
  }

  private async evaluateAndLaunch(
    attemptState: AttemptState,
    call: ToolCallRequestInfo,
  ): Promise<void> {
    if (
      this.disposed ||
      attemptState.cancelled ||
      attemptState.prefixClosed ||
      attemptState.controller.signal.aborted
    ) {
      return;
    }

    if (hasToolLifecycleHooks(this.config)) {
      attemptState.prefixClosed = true;
      return;
    }

    const dupState = this.duplicateStateForCall?.(call) ?? this.duplicates;
    const providerKey = call.providerCallId ?? (call.callId || undefined);
    if (providerKey) {
      const fingerprint = getCachedToolCallFingerprint(
        call,
        call.name,
        call.args,
      );
      const historyFingerprints = this.getHistoryToolCallFingerprints?.();
      if (
        isReplayOfHandledToolCall(dupState.handled, providerKey, fingerprint) ||
        (historyFingerprints !== undefined &&
          isReplayOfHandledToolCall(
            historyFingerprints,
            providerKey,
            fingerprint,
          ))
      ) {
        attemptState.prefixClosed = true;
        return;
      }
    }

    if (this.canDispatchToolEarly && !this.canDispatchToolEarly(call)) {
      attemptState.prefixClosed = true;
      return;
    }

    const tool = this.config.getToolRegistry?.()?.getTool(call.name);
    if (!tool || tool instanceof DiscoveredMCPTool) {
      attemptState.prefixClosed = true;
      return;
    }

    const canonicalName = canonicalToolName(tool.name);
    if (
      !STREAMING_READ_ONLY_TOOL_NAMES.has(canonicalName) ||
      (tool.kind !== Kind.Read && tool.kind !== Kind.Search)
    ) {
      attemptState.prefixClosed = true;
      return;
    }

    if (isVisionBridgePdfRead(canonicalName, call.args, this.config)) {
      attemptState.prefixClosed = true;
      return;
    }

    const policyGate = evaluateMediaPolicyToolCall({
      config: this.config,
      tool,
      args: call.args,
      executionOrigin: call.executionOrigin,
    });
    if (policyGate.outcome === 'reject') {
      attemptState.prefixClosed = true;
      return;
    }

    if (this.refuseToolCall?.({ ...call, name: canonicalName }) !== undefined) {
      attemptState.prefixClosed = true;
      return;
    }

    if (isToolDeniedByConfig(this.config, canonicalName)) {
      attemptState.prefixClosed = true;
      return;
    }

    let invocation;
    try {
      invocation = tool.build(call.args);
    } catch (error) {
      debugLogger.debug(
        `Skipping early dispatch for ${call.name} (${call.callId}): tool.build threw:`,
        error,
      );
      attemptState.prefixClosed = true;
      return;
    }

    let flowResult;
    try {
      flowResult = await evaluatePermissionFlow(
        this.config,
        invocation,
        canonicalName,
        call.args,
        attemptState.controller.signal,
      );
    } catch (error) {
      debugLogger.debug(
        `Skipping early dispatch for ${call.name} (${call.callId}): evaluatePermissionFlow threw:`,
        error,
      );
      attemptState.prefixClosed = true;
      return;
    }

    if (
      this.disposed ||
      attemptState.cancelled ||
      attemptState.prefixClosed ||
      attemptState.controller.signal.aborted
    ) {
      return;
    }

    if (
      flowResult.finalPermission !== 'allow' ||
      flowResult.requiresUserInteraction ||
      flowResult.pmForcedAsk ||
      (this.config.getApprovalMode() === ApprovalMode.AUTO &&
        (await shouldRequireAutoModeReviewForAllow(
          invocation,
          flowResult.pmCtx,
          canonicalName,
          this.config,
          flowResult.pmExplicitAllow,
        )))
    ) {
      attemptState.prefixClosed = true;
      return;
    }

    if (
      this.disposed ||
      attemptState.cancelled ||
      attemptState.prefixClosed ||
      attemptState.controller.signal.aborted ||
      (attemptState.acceptedCallIds !== undefined &&
        !attemptState.acceptedCallIds.has(call.callId))
    ) {
      return;
    }

    const entryController = new AbortController();
    const removeParentAbort = linkAbortSignal(
      attemptState.controller.signal,
      entryController,
    );
    const fileReadCacheStage =
      !this.config.getFileReadCacheDisabled?.() &&
      typeof this.config.getFileReadCache === 'function'
        ? new FileReadCacheStage(this.config.getFileReadCache())
        : undefined;

    const entry: SpeculativeEntry = {
      callId: call.callId,
      canonicalName,
      args: call.args,
      controller: entryController,
      removeParentAbort,
      fileReadCacheStage,
      executionPromise: undefined as unknown as Promise<ToolResult>,
      durationMs: undefined,
      claimed: false,
      discarded: false,
      discard(reason: string) {
        if (this.discarded) return;
        this.discarded = true;
        this.fileReadCacheStage?.discard();
        this.removeParentAbort();
        if (!this.controller.signal.aborted) {
          this.controller.abort(new Error(reason));
        }
      },
    };

    const executionPromise = (async (): Promise<ToolResult> => {
      const acquired = await this.acquireSlot(entryController.signal);
      if (!acquired) {
        const abortError = new Error('Streaming tool dispatch cancelled');
        abortError.name = 'AbortError';
        throw abortError;
      }
      const startedAt = performance.now();
      try {
        const execute = () =>
          promptIdContext.run(call.prompt_id, () =>
            invocation.execute(entryController.signal),
          );
        const run = () =>
          fileReadCacheStage
            ? runWithStagedFileReadCache(fileReadCacheStage, execute)
            : execute();
        const result = await (this.withToolExecution
          ? this.withToolExecution(run)
          : run());
        entry.durationMs = Math.round(performance.now() - startedAt);
        if (entry.discarded) {
          fileReadCacheStage?.discard();
        }
        return result;
      } catch (error) {
        entry.durationMs = Math.round(performance.now() - startedAt);
        fileReadCacheStage?.discard();
        throw error;
      } finally {
        this.releaseSlot();
        removeParentAbort();
      }
    })();

    (entry as { executionPromise: Promise<ToolResult> }).executionPromise =
      executionPromise;

    // Prevent unhandledRejection when a speculative call is discarded or fails
    // before settlement claims it.
    const settledTracker = executionPromise.then(
      () => {},
      () => {},
    );
    this.trackUnsettled(settledTracker);

    attemptState.entries.set(call.callId, entry);
    debugLogger.debug(
      `Dispatched ${canonicalName} (${call.callId}) early in round=${attemptState.round} attempt=${attemptState.attempt}`,
    );
  }

  /**
   * Cancel early calls matching `(round, attempt)`. Omitting `attempt` cancels
   * every attempt in `round`; omitting `round` cancels every attempt in the run.
   */
  cancelAttempt(
    round?: number,
    attempt?: number,
    reason = 'cancelled',
    includeClaimed = false,
  ): void {
    for (const [key, state] of [...this.attempts]) {
      if (round !== undefined && state.round !== round) continue;
      if (attempt !== undefined && state.attempt !== attempt) continue;
      state.cancelled = true;
      state.prefixClosed = true;
      for (const entry of state.entries.values()) {
        if (includeClaimed || !entry.claimed) {
          entry.discard(reason);
        }
      }
      state.removeParentAbort();
      if (!state.controller.signal.aborted) {
        state.controller.abort(new Error(reason));
      }
      this.attempts.delete(key);
    }
  }

  /**
   * Bind the winning attempt's speculative entries to `CoreToolScheduler` for
   * the duration of `run`, discarding any skipped calls up front and any
   * unclaimed calls when the batch finishes.
   */
  async runBatchWithAttempt<T>(
    round: number,
    attempt: number,
    acceptedCallIds: ReadonlySet<string>,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = this.attemptKey(round, attempt);
    const attemptState = this.attempts.get(key);
    if (!attemptState || attemptState.cancelled || this.disposed) {
      return run();
    }

    // Record the accepted set before awaiting any in-flight eligibility check
    // so calls dropped by `selectCalls` never launch even if still evaluating.
    attemptState.acceptedCallIds = acceptedCallIds;
    attemptState.prefixClosed = true;
    await attemptState.eligibilityChain;

    for (const [callId, entry] of attemptState.entries) {
      if (!acceptedCallIds.has(callId)) {
        entry.discard('skipped_by_batch');
      }
    }

    const handle: StreamingToolDispatchAttemptHandle = {
      config: this.config,
      entries: attemptState.entries,
      disposed: false,
    };

    try {
      return await streamingToolDispatchContext.run(handle, run);
    } finally {
      handle.disposed = true;
      for (const entry of attemptState.entries.values()) {
        if (!entry.claimed) {
          entry.discard('unclaimed_after_batch');
        }
      }
      attemptState.removeParentAbort();
      this.attempts.delete(key);
    }
  }

  /**
   * Cancel all outstanding early calls and await their settlement up to the
   * bounded deadline (default 10s), even when the run signal is still live.
   */
  async waitForCleanup(
    reason = 'terminal_cleanup',
    timeoutMs = this.cleanupTimeoutMs,
  ): Promise<void> {
    this.disposed = true;
    this.cancelAttempt(undefined, undefined, reason, true);
    while (this.slotWaiters.length > 0) {
      this.slotWaiters.shift()?.();
    }
    if (this.unsettled.size === 0) return;

    const remaining = Math.max(0, timeoutMs);
    if (remaining === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.unsettled]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
