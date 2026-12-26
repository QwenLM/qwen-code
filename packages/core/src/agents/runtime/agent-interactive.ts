/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentInteractive — persistent interactive agent.
 *
 * Composes AgentCore with on-demand message processing. Builds conversation
 * state (messages, pending approvals, live outputs) that the UI reads.
 */

import {
  createAbortController,
  createChildAbortController,
} from '../../utils/abortController.js';
import { childLaunchDepth, runWithAgentContext } from './agent-context.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { type AgentEventEmitter, AgentEventType } from './agent-events.js';
import type {
  AgentApprovalRequestEvent,
  AgentToolOutputUpdateEvent,
  AgentToolResultEvent,
} from './agent-events.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type { AgentCore } from './agent-core.js';
import type { ContextState } from './agent-headless.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type { Content, FunctionDeclaration } from '@google/genai';
import type { RuntimeContentGeneratorView } from './agent-context.js';
import {
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
  type ToolResultDisplay,
} from '../../tools/tools.js';
import { AsyncMessageQueue } from '../../utils/asyncMessageQueue.js';
import { createUserPromptSubmitContextPart } from '../../hooks/user-prompt-submit-context.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import {
  AgentTerminateMode,
  AgentStatus,
  isTerminalStatus,
  type AgentExternalInput,
  type AgentInteractiveConfig,
  type AgentMessage,
} from './agent-types.js';
import type { LoopType } from '../../telemetry/types.js';
import { describeAgentTerminateReason } from './terminate-reason.js';

const debugLogger = createDebugLogger('AGENT_INTERACTIVE');

/**
 * AgentInteractive — persistent interactive agent that processes
 * messages on demand.
 *
 * Three-level cancellation:
 * - `cancelCurrentRound()` — abort the current reasoning loop only
 * - `shutdown()` — graceful: stop accepting messages, wait for cycle
 * - `abort()` — immediate: master abort, set cancelled
 */
export class AgentInteractive {
  readonly config: AgentInteractiveConfig;
  private readonly core: AgentCore;
  private readonly queue = new AsyncMessageQueue<{
    message: string;
    source?: 'user';
  }>();
  private readonly midRoundQueue: AgentExternalInput[] = [];

  /**
   * This agent's nesting depth, captured from the spawner's ambient frame at
   * construction (0 when spawned from the top-level session). start() and
   * runLoop() re-enter the agent identity frame pinned at this depth, so
   * prepareTools()' depth gating and the AgentTool's runtime guards see an
   * in-process interactive agent (Arena, in-process teammate) as an agent —
   * not as the top-level session. Pinning (rather than auto-increment)
   * matters because runLoop() restarts itself from its own finally block and
   * enqueueMessage() may be called from arbitrary chains.
   */
  private readonly agentDepth: number;

  private status: AgentStatus = AgentStatus.INITIALIZING;
  private error: string | undefined;
  private lastRoundError: string | undefined;
  private executionPromise: Promise<void> | undefined;
  private masterAbortController = createAbortController();
  private roundAbortController: AbortController | undefined;
  private chat: LlmChat | undefined;
  private toolsList: FunctionDeclaration[] = [];
  private processing = false;
  private roundCancelledByUser = false;
  private roundHadToolFailure = false;
  private onTurnSettled:
    | ((info: {
        roundError?: string;
        cancelled: boolean;
        hadToolFailure: boolean;
      }) => string | null | undefined | Promise<string | null | undefined>)
    | null = null;

  // Wall-clock timestamp when each currently-executing tool transitioned into
  // the scheduler's `executing` state. Keyed by callId. First TOOL_OUTPUT_UPDATE
  // carrying executionStartTime wins; later events that re-carry it are ignored
  // so the timer is stable. Lives on InteractiveAgent (not AgentCore) because
  // it's only consumed by the interactive UI's elapsed-time indicator.
  private readonly executionStartTimes = new Map<string, number>();

  constructor(config: AgentInteractiveConfig, core: AgentCore) {
    this.config = config;
    this.core = core;
    // Ambient capture: reads the SPAWNER's AsyncLocalStorage frame, so this
    // is correct only while construction stays on the spawner's await chain
    // (today: InProcessBackend.spawnAgent, whose entry paths are top-level
    // gated). A future factory/queue/deferred construction would silently
    // record depth 0 — the same deferral-loses-frame failure the resume
    // path solves explicitly by persisting AgentMeta.depth. If construction
    // ever moves off the spawn chain, thread the depth through
    // AgentInteractiveConfig instead.
    this.agentDepth = childLaunchDepth();
    this.setupEventListeners();
  }

  // ─── Lifecycle ──────────────────────────────────────────────

  /**
   * Start the agent. Initializes the chat session, then kicks off
   * processing if an initialTask is configured. Runs inside this agent's
   * identity frame so prepareTools() depth-gates the AgentTool correctly
   * (see agentDepth).
   */
  start(context: ContextState): Promise<void> {
    return runWithAgentContext(
      this.config.agentId,
      () => this.core.runInHookFrame(() => this.startInner(context)),
      this.agentDepth,
    );
  }

  private async startInner(context: ContextState): Promise<void> {
    this.setStatus(AgentStatus.INITIALIZING);

    this.chat = await this.core.createChat(context, {
      interactive: true,
      extraHistory: this.config.chatHistory,
    });
    if (!this.chat) {
      this.error = 'Failed to create chat session';
      this.setStatus(AgentStatus.FAILED);
      return;
    }

    this.toolsList = await this.core.prepareTools();
    this.core.stats.start(Date.now());

    if (this.config.chatHistory?.length) {
      this.addMessage(
        'info',
        `History context from parent session included (${this.config.chatHistory.length} messages)`,
      );
    }

    if (this.config.initialTask) {
      this.queue.enqueue({ message: this.config.initialTask });
      this.executionPromise = this.startRunLoop();
    }
  }

  /**
   * Run loop: process all pending messages, then settle status.
   * Exits when the queue is empty or the agent is aborted. Runs inside this
   * agent's identity frame (pinned at agentDepth) so tool bodies — including
   * a nested `agent` spawn and its depth guard — attribute to this agent
   * rather than the top-level session.
   */
  private runLoop(): Promise<void> {
    return runWithAgentContext(
      this.config.agentId,
      () => this.core.runInHookFrame(() => this.runLoopInner()),
      this.agentDepth,
    );
  }

  private async runLoopInner(): Promise<void> {
    this.processing = true;
    try {
      let entry = this.queue.dequeue();
      while (entry !== null && !this.masterAbortController.signal.aborted) {
        await this.runOneRound(entry.message, entry.source);
        if (
          this.queue.size === 0 &&
          !this.masterAbortController.signal.aborted &&
          this.onTurnSettled
        ) {
          const followUp = await this.onTurnSettled({
            roundError: this.lastRoundError,
            cancelled: this.roundCancelledByUser,
            hadToolFailure: this.roundHadToolFailure,
          });
          if (typeof followUp === 'string' && followUp.trim().length > 0) {
            this.queue.enqueue({ message: followUp });
          }
        }
        entry = this.queue.dequeue();
      }

      if (this.masterAbortController.signal.aborted) {
        this.setStatus(AgentStatus.CANCELLED);
      } else {
        this.settleRoundStatus();
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.setStatus(AgentStatus.FAILED);
      debugLogger.error('AgentInteractive processing failed:', err);
    } finally {
      this.processing = false;
      // A message enqueued during the synchronous IDLE STATUS_CHANGE
      // emit (e.g. TeamManager flushing a held message the moment the
      // agent settles) arrives after the dequeue loop's final empty
      // check but while `processing` is still true — enqueueMessage
      // sees the loop as live and won't restart it, stranding the
      // message in the queue. Re-check here, after the flag flips.
      // The sync prefix of the restarted loop re-arms `processing`
      // before any interleaved enqueueMessage can observe it false,
      // so the two restart paths can't double-run.
      if (
        this.queue.size > 0 &&
        !this.masterAbortController.signal.aborted &&
        !isTerminalStatus(this.status)
      ) {
        this.executionPromise = this.startRunLoop();
      }
    }
  }

  /**
   * Run a single reasoning round for one message.
   * Creates a per-round AbortController so cancellation is scoped.
   */
  private async runOneRound(message: string, source?: 'user'): Promise<void> {
    if (!this.chat) return;

    this.setStatus(AgentStatus.RUNNING);
    this.lastRoundError = undefined;
    this.roundCancelledByUser = false;
    this.roundHadToolFailure = false;
    this.roundAbortController = createChildAbortController(
      this.masterAbortController,
    );

    try {
      const parts = [{ text: message }];
      if (source === 'user') {
        const hooks = this.core.runtimeContext.getHookSystem();
        if (hooks?.hasHooksForEvent('UserPromptSubmit')) {
          const output = await hooks
            .getEventHandler()
            .firePortableSubagentPrompt(
              message,
              this.roundAbortController.signal,
            );
          if (this.roundAbortController.signal.aborted) return;
          if (output?.isBlockingDecision()) {
            this.addMessage(
              'info',
              stripAnsiAndControl(output.getEffectiveReason()),
            );
            return;
          }
          const context = output?.getAdditionalContext();
          if (context) parts.push(createUserPromptSubmitContextPart(context));
        }
      }
      this.addMessage('user', message);
      const initialMessages = [{ role: 'user' as const, parts }];

      const result = await this.core.runReasoningLoop(
        this.chat,
        initialMessages,
        this.toolsList,
        this.roundAbortController,
        {
          maxTurns: this.config.maxTurnsPerMessage,
          maxTimeMinutes: this.config.maxTimeMinutesPerMessage,
          getExternalMessages: () => this.midRoundQueue.splice(0),
        },
      );

      // Surface non-normal termination as a visible info message and as
      // lastRoundError so Arena can distinguish limit stops from successes.
      if (
        result.terminateMode &&
        result.terminateMode !== AgentTerminateMode.GOAL
      ) {
        const msg = terminateModeMessage(result.terminateMode, result.loopType);
        const hookNotice =
          result.terminateMode === AgentTerminateMode.HOOK_STOPPED
            ? stripAnsiAndControl(result.text.replace(/\s+/g, ' ')).trim()
            : undefined;
        if (msg) {
          this.addMessage('info', hookNotice || msg.text, {
            metadata: { level: msg.level },
          });
        }
        const detail = hookNotice || result.loopType;
        this.lastRoundError = detail
          ? `Terminated: ${result.terminateMode} (${detail})`
          : `Terminated: ${result.terminateMode}`;
      }
    } catch (err) {
      // User-initiated cancellation already logged by cancelCurrentRound().
      if (this.roundCancelledByUser) return;
      // Agent survives round errors — log and settle status in runLoop.
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.lastRoundError = errorMessage;
      debugLogger.error('AgentInteractive round error:', err);
      this.addMessage('info', errorMessage, { metadata: { level: 'error' } });
    } finally {
      // Helper's reverse-cleanup detaches the parent listener automatically
      // when the round controller aborts; abort here so cleanup fires whether
      // or not the round was already cancelled.
      this.roundAbortController?.abort();
      this.roundAbortController = undefined;
      // Preserve any mid-round inputs that arrived after the loop's final
      // drain check so they run as follow-up messages instead of stranding,
      // unless the agent is aborting or settling into a failed round.
      if (this.midRoundQueue.length > 0) {
        const leftover = this.midRoundQueue.splice(0);
        if (
          !this.masterAbortController.signal.aborted &&
          !this.lastRoundError
        ) {
          for (const input of leftover) {
            this.queue.enqueue({
              message: typeof input === 'string' ? input : input.text,
            });
          }
        }
      }
    }
  }

  // ─── Cancellation ──────────────────────────────────────────

  /**
   * Cancel only the current reasoning round.
   * Adds a visible "cancelled" info message and clears pending approvals.
   */
  cancelCurrentRound(): void {
    this.roundCancelledByUser = true;
    this.roundAbortController?.abort();
    this.core.clearPendingApprovals();
    this.addMessage('info', 'Agent round cancelled.', {
      metadata: { level: 'warning' },
    });
  }

  /**
   * Graceful shutdown: stop accepting messages and wait for current
   * processing to finish.
   */
  async shutdown(): Promise<void> {
    this.midRoundQueue.length = 0;
    this.queue.drain();
    if (this.executionPromise) {
      await this.executionPromise;
    }
    // If no processing cycle ever ran (no initialTask, no messages),
    // ensure the agent reaches a terminal status.
    if (!isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.COMPLETED);
    }
  }

  /**
   * Immediate abort: cancel everything and set status to cancelled.
   */
  abort(): void {
    this.masterAbortController.abort();
    this.midRoundQueue.length = 0;
    this.queue.drain();
    this.core.clearPendingApprovals();
    // When no run loop is in flight (idle/initializing agent), nothing
    // will ever observe the aborted signal and settle status — the
    // agent would sit non-terminal forever and lifecycle gates like
    // TeamManager's allTeammatesTerminated() would never fire. Settle
    // it here; a live loop exits via its own aborted check instead.
    if (!this.processing && !isTerminalStatus(this.status)) {
      this.setStatus(AgentStatus.CANCELLED);
    }
  }

  // ─── Message Queue ─────────────────────────────────────────

  /**
   * Enqueue a message for the agent to process.
   */
  enqueueMessage(message: string, source?: 'user'): void {
    this.queue.enqueue({ message, source });
    if (!this.processing) {
      this.executionPromise = this.startRunLoop();
    }
  }

  /**
   * Switch the agent to `newModel` in place while preserving chat history.
   * Only allowed while idle/stopped (never mid-turn or after terminal exit).
   */
  async switchModel(
    newModel: string,
    options?: {
      runtimeView?: RuntimeContentGeneratorView;
      notice?: string;
    },
  ): Promise<void> {
    if (this.processing || this.status === AgentStatus.RUNNING) {
      throw new Error(
        `Cannot switch model while agent "${this.config.agentName}" is actively running.`,
      );
    }
    if (isTerminalStatus(this.status)) {
      throw new Error(
        `Cannot switch model for agent "${this.config.agentName}" in terminal state "${this.status}".`,
      );
    }
    const trimmed = newModel.trim();
    if (!trimmed) {
      throw new Error('Target model name must be a non-empty string.');
    }

    const previousModel = this.core.getModel();
    const nextChat = await this.core.switchModel(this.chat, trimmed, {
      interactive: true,
      ...(options && 'runtimeView' in options
        ? { runtimeView: options.runtimeView }
        : {}),
    });
    if (!nextChat) {
      throw new Error(
        `Failed to recreate chat session for agent "${this.config.agentName}" on model "${trimmed}".`,
      );
    }
    this.chat = nextChat;
    this.addMessage(
      'info',
      `Switched model from ${previousModel} to ${trimmed}.`,
      { metadata: { level: 'info' } },
    );
    if (options?.notice && options.notice.trim().length > 0) {
      this.enqueueMessage(options.notice);
    }
  }

  /**
   * Registers an optional turn-end callback invoked after each round before
   * settling to IDLE (used by SwarmWakeEngine for DeferPark / CheckStop).
   */
  setOnTurnSettled(
    cb:
      | ((info: {
          roundError?: string;
          cancelled: boolean;
          hadToolFailure: boolean;
        }) => string | null | undefined | Promise<string | null | undefined>)
      | null,
  ): void {
    this.onTurnSettled = cb;
  }

  /** Returns the current curated LlmChat history snapshot (for fork/revival). */
  getChatHistory(): Content[] {
    return this.chat ? this.chat.getHistory(true) : [];
  }

  /** Returns the agent's currently active model identifier. */
  getModel(): string {
    return this.core.getModel();
  }

  /**
   * Inject a high-priority external input into the currently executing
   * reasoning loop so it is delivered at the next tool-round boundary.
   * Returns false if no round is actively running.
   */
  injectExternalMessage(input: AgentExternalInput): boolean {
    if (this.status !== AgentStatus.RUNNING || !this.roundAbortController) {
      return false;
    }
    this.midRoundQueue.push(input);
    return true;
  }

  // ─── State Accessors (delegates to AgentCore) ──────────────

  getMessages(): readonly AgentMessage[] {
    return this.core.getMessages();
  }

  getStatus(): AgentStatus {
    return this.status;
  }

  getError(): string | undefined {
    return this.error;
  }

  getLastRoundError(): string | undefined {
    return this.lastRoundError;
  }

  getStats(): AgentStatsSummary {
    return this.core.getExecutionSummary();
  }

  /** The prompt token count from the most recent model call. */
  getLastPromptTokenCount(): number {
    return this.core.lastPromptTokenCount;
  }

  getCore(): AgentCore {
    return this.core;
  }

  getEventEmitter(): AgentEventEmitter {
    return this.core.getEventEmitter();
  }

  /**
   * Returns tool calls currently awaiting user approval.
   * Keyed by callId → full ToolCallConfirmationDetails (with onConfirm).
   * The UI reads this to render confirmation dialogs inside ToolGroupMessage.
   */
  getPendingApprovals(): ReadonlyMap<string, ToolCallConfirmationDetails> {
    return this.core.getPendingApprovals();
  }

  /**
   * Returns live output for currently-executing tools.
   * Keyed by callId → latest ToolResultDisplay (replaces on each update).
   * Entries are cleared when TOOL_RESULT arrives for the call.
   */
  getLiveOutputs(): ReadonlyMap<string, ToolResultDisplay> {
    return this.core.getLiveOutputs();
  }

  /**
   * Returns PTY PIDs for currently-executing interactive shell tools.
   * Keyed by callId → PID. Populated from TOOL_OUTPUT_UPDATE when pid is
   * present; cleared when TOOL_RESULT arrives. The UI uses this to enable
   * interactive shell input via HistoryItemDisplay's activeShellPtyId prop.
   */
  getShellPids(): ReadonlyMap<string, number> {
    return this.core.getShellPids();
  }

  /**
   * Returns wall-clock start timestamps (ms since epoch) for currently-
   * executing tools, from the scheduler's `→ executing` transition.
   * Keyed by callId; entries are cleared when TOOL_RESULT arrives. The UI
   * uses this to render an elapsed-time indicator that excludes approval
   * and scheduling wait.
   */
  getExecutionStartTimes(): ReadonlyMap<string, number> {
    return this.executionStartTimes;
  }

  /**
   * Wait for the run loop to finish (used by InProcessBackend).
   */
  async waitForCompletion(): Promise<void> {
    if (this.executionPromise) {
      await this.executionPromise;
    }
  }

  // ─── Private Helpers ───────────────────────────────────────

  private startRunLoop(): Promise<void> {
    if (this.config.runInContext) {
      return this.config.runInContext(() => this.runLoop());
    }
    return this.runLoop();
  }

  /**
   * Settle status after the run loop empties.
   * On success → IDLE (agent stays alive for follow-up messages).
   * On error → FAILED (terminal).
   */
  private settleRoundStatus(): void {
    if (this.lastRoundError && !this.roundCancelledByUser) {
      this.setStatus(AgentStatus.FAILED);
    } else if (this.config.completeOnIdle) {
      this.setStatus(AgentStatus.COMPLETED);
    } else {
      this.setStatus(AgentStatus.IDLE);
    }
  }

  private setStatus(newStatus: AgentStatus): void {
    const previousStatus = this.status;
    if (previousStatus === newStatus) return;

    this.status = newStatus;

    this.core.eventEmitter?.emit(AgentEventType.STATUS_CHANGE, {
      agentId: this.config.agentId,
      previousStatus,
      newStatus,
      roundCancelledByUser: this.roundCancelledByUser || undefined,
      timestamp: Date.now(),
    });
  }

  private addMessage(
    role: AgentMessage['role'],
    content: string,
    options?: { thought?: boolean; metadata?: Record<string, unknown> },
  ): void {
    this.core.pushMessage(role, content, options);
  }

  /**
   * Wraps TOOL_WAITING_APPROVAL's onConfirm so a Cancel outcome aborts
   * the current round (headless agents bypass this path entirely).
   * Core already owns the message / live-output / shell-PID listeners.
   */
  private setupEventListeners(): void {
    const emitter = this.core.eventEmitter;

    emitter.on(
      AgentEventType.TOOL_OUTPUT_UPDATE,
      (event: AgentToolOutputUpdateEvent) => {
        if (
          event.executionStartTime !== undefined &&
          !this.executionStartTimes.has(event.callId)
        ) {
          this.executionStartTimes.set(event.callId, event.executionStartTime);
        }
      },
    );

    emitter.on(AgentEventType.TOOL_RESULT, (event: AgentToolResultEvent) => {
      this.executionStartTimes.delete(event.callId);
      if (!event.success) {
        this.roundHadToolFailure = true;
      }
    });

    emitter.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      (event: AgentApprovalRequestEvent) => {
        const fullDetails = {
          ...event.confirmationDetails,
          onConfirm: async (
            outcome: Parameters<ToolCallConfirmationDetails['onConfirm']>[0],
            payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
          ) => {
            this.core.deletePendingApproval(event.callId);
            // Nudge the UI to re-render so the tool transitions visually
            // from Confirming → Executing without waiting for the first
            // real TOOL_OUTPUT_UPDATE from the tool's execution.
            this.core.eventEmitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
              subagentId: this.core.subagentId,
              round: event.round,
              callId: event.callId,
              outputChunk: '',
              timestamp: Date.now(),
            });
            await event.respond(outcome, payload);
            // When the user denies a tool, cancel the round immediately
            // so the agent doesn't waste a turn "acknowledging" the denial.
            if (outcome === ToolConfirmationOutcome.Cancel) {
              this.cancelCurrentRound();
            }
          },
        } as ToolCallConfirmationDetails;

        this.core.setPendingApproval(event.callId, fullDetails);
      },
    );
  }
}

// Total on purpose: a new AgentTerminateMode has to pick a severity here,
// or `tsc` fails. `null` means "worded nowhere, or reported elsewhere" —
// GOAL never reaches this function, and a level on CANCELLED would
// double-report what cancelCurrentRound() already warned about.
const TERMINATE_MODE_LEVEL: Record<
  AgentTerminateMode,
  'warning' | 'error' | null
> = {
  [AgentTerminateMode.MAX_TURNS]: 'warning',
  [AgentTerminateMode.TIMEOUT]: 'warning',
  [AgentTerminateMode.ERROR]: 'error',
  [AgentTerminateMode.LOOP_DETECTED]: 'error',
  [AgentTerminateMode.GOAL]: null,
  [AgentTerminateMode.CANCELLED]: null,
  [AgentTerminateMode.SHUTDOWN]: null,
  [AgentTerminateMode.HOOK_STOPPED]: 'warning',
};

/**
 * Map a non-GOAL terminate mode to a visible status message for the UI,
 * or return null to suppress the message entirely. The wording is shared
 * with the non-interactive callers; only the severity is decided here.
 *
 * CANCELLED and SHUTDOWN have no wording, so they stay suppressed:
 * cancelCurrentRound() already emits its own warning, and SHUTDOWN is a
 * normal lifecycle end.
 */
function terminateModeMessage(
  mode: AgentTerminateMode,
  loopType?: LoopType | null,
): { text: string; level: 'info' | 'warning' | 'error' } | null {
  const text = describeAgentTerminateReason(mode, loopType);
  const level = TERMINATE_MODE_LEVEL[mode];
  // Wording and severity live in different files; a mode missing either
  // stays silent rather than being guessed at.
  if (!text || !level) return null;
  return { text, level };
}
