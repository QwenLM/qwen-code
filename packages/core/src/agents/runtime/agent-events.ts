/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Agent event types, emitter, and lifecycle hooks.
 *
 * Defines the observation/notification contracts for the agent runtime:
 * - Event types emitted during agent execution (streaming, tool calls, etc.)
 * - AgentEventEmitter — typed wrapper around EventEmitter
 * - Lifecycle hooks (pre/post tool use, stop) for synchronous callbacks
 */

import type { ToolLifecycleEvent } from '../../telemetry/tool-lifecycle.js';
import { EventEmitter } from 'events';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolResultBoundaryArtifact,
  ToolResultDisplay,
} from '../../tools/tools.js';
import type { Part, GenerateContentResponseUsageMetadata } from '@google/genai';
import type { AgentStatus } from './agent-types.js';
import type { RetryWaitEvent } from '../../utils/retry-wait.js';

type WithoutConfirmationCallback<T> = T extends unknown
  ? Omit<T, 'onConfirm'>
  : never;

export type AgentConfirmationDetails =
  WithoutConfirmationCallback<ToolCallConfirmationDetails>;

// ─── Event Types ────────────────────────────────────────────

export type AgentEvent =
  | 'start'
  | 'round_start'
  | 'round_end'
  | 'round_text'
  | 'stream_text'
  | 'tool_call'
  | 'tool_result'
  | 'tool_responses_finalized'
  | 'tool_output_update'
  | 'tool_waiting_approval'
  | 'tool_approval_resolved'
  | 'usage_metadata'
  | 'retry_wait'
  | 'external_message'
  | 'finish'
  | 'error'
  | 'status_change';

export enum AgentEventType {
  START = 'start',
  ROUND_START = 'round_start',
  ROUND_END = 'round_end',
  /** Complete round text, emitted once after streaming before tool calls. */
  ROUND_TEXT = 'round_text',
  STREAM_TEXT = 'stream_text',
  TOOL_CALL = 'tool_call',
  TOOL_RESULT = 'tool_result',
  TOOL_RESPONSES_FINALIZED = 'tool_responses_finalized',
  TOOL_OUTPUT_UPDATE = 'tool_output_update',
  TOOL_WAITING_APPROVAL = 'tool_waiting_approval',
  TOOL_APPROVAL_RESOLVED = 'tool_approval_resolved',
  USAGE_METADATA = 'usage_metadata',
  /** Start/end of a retry-owned backoff sleep inside the round's request. */
  RETRY_WAIT = 'retry_wait',
  /** External user message injected mid-run (e.g. via send_message). */
  EXTERNAL_MESSAGE = 'external_message',
  FINISH = 'finish',
  ERROR = 'error',
  STATUS_CHANGE = 'status_change',
}

// ─── Event Payloads ─────────────────────────────────────────

export interface AgentStartEvent {
  subagentId: string;
  name: string;
  model?: string;
  tools: string[];
  timestamp: number;
}

export interface AgentRoundEvent {
  subagentId: string;
  round: number;
  promptId: string;
  timestamp: number;
}

export interface AgentRoundTextEvent {
  subagentId: string;
  runId?: string;
  round: number;
  text: string;
  thoughtText: string;
  usageMetadata?: GenerateContentResponseUsageMetadata;
  timestamp: number;
}

export interface AgentStreamTextEvent {
  subagentId: string;
  runId?: string;
  round: number;
  text: string;
  /** Whether this text is reasoning/thinking content (as opposed to regular output) */
  thought?: boolean;
  timestamp: number;
}

export interface AgentUsageEvent {
  subagentId: string;
  round: number;
  usage: GenerateContentResponseUsageMetadata;
  durationMs?: number;
  timestamp: number;
}

export interface AgentToolCallEvent {
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  args: Record<string, unknown>;
  modelFacingName?: string;
  modelFacingArgs?: Record<string, unknown>;
  description: string;
  /** Whether the tool's output should be rendered as markdown. */
  isOutputMarkdown?: boolean;
  timestamp: number;
}

export interface AgentToolResultEvent {
  lifecycle?: ToolLifecycleEvent;
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  success: boolean;
  error?: string;
  responseParts?: Part[];
  resultDisplay?: ToolResultDisplay;
  /** Path to the temp file where oversized output was saved. */
  outputFile?: string;
  boundaryArtifact?: ToolResultBoundaryArtifact;
  durationMs?: number;
  timestamp: number;
}

export interface AgentToolResponsesFinalizedEvent {
  subagentId: string;
  round: number;
  responses: Array<{
    callId: string;
    responseParts: Part[];
    ruleReminderDigest?: string;
    success?: boolean;
    durationMs?: number;
  }>;
  timestamp: number;
}

export interface AgentToolOutputUpdateEvent {
  lifecycle?: ToolLifecycleEvent;
  subagentId: string;
  round: number;
  callId: string;
  /** Latest accumulated output for this tool call (replaces previous). */
  outputChunk: ToolResultDisplay;
  /** The tool timed out and the owner is still waiting for it to stop. */
  pendingTimeout?: { toolName: string; message: string };
  /** PTY process PID — present when the tool runs in an interactive shell. */
  pid?: number;
  /**
   * Wall-clock timestamp (ms since epoch) when the tool transitioned into
   * `executing` in the scheduler. Emitted once per call, from the first
   * scheduler update that sees the transition. Consumers should keep the
   * first value they see and ignore later events that re-carry it.
   */
  executionStartTime?: number;
  timestamp: number;
}

export interface AgentApprovalRequestEvent {
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  description: string;
  /**
   * Original tool-call arguments. Use this — not `confirmationDetails`
   * — when forwarding to a permission policy, since
   * `confirmationDetails` is the UI-rendering shape (e.g. `fileDiff`,
   * `command`) which differs from the raw tool arguments.
   */
  args: Record<string, unknown>;
  confirmationDetails: AgentConfirmationDetails;
  /** Aborted when this approval is no longer awaiting an answer. */
  approvalSignal?: AbortSignal;
  respond: (
    outcome: ToolConfirmationOutcome,
    payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
  ) => Promise<void>;
  timestamp: number;
}

/** The active approval was retired, before the tool batch returns results. */
export interface AgentApprovalResolvedEvent {
  subagentId: string;
  round: number;
  callId: string;
  timestamp: number;
}

export interface AgentExternalMessageEvent {
  subagentId: string;
  /** Source kind for observability; messages are parent send_message text. */
  kind?: 'message' | 'notification';
  /** Raw message text (without any framing prefix). */
  text: string;
  timestamp: number;
}

export interface AgentFinishEvent {
  subagentId: string;
  terminateReason: string;
  /**
   * Which loop detector fired when terminateReason is LOOP_DETECTED
   * (issue #9450), so stops are attributable in journals/telemetry instead
   * of collapsing into one generic label.
   */
  loopType?: string;
  timestamp: number;
  rounds?: number;
  totalDurationMs?: number;
  totalToolCalls?: number;
  successfulToolCalls?: number;
  failedToolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AgentErrorEvent {
  subagentId: string;
  error: string;
  timestamp: number;
}

export type AgentRetryWaitEvent = RetryWaitEvent & {
  subagentId: string;
  round: number;
  promptId: string;
  timestamp: number;
};

export interface AgentStatusChangeEvent {
  agentId: string;
  previousStatus: AgentStatus;
  newStatus: AgentStatus;
  /** True when the transition to IDLE was caused by user cancelling the round. */
  roundCancelledByUser?: boolean;
  timestamp: number;
}

// ─── Event Map ──────────────────────────────────────────────

/**
 * Maps each event type to its payload type for type-safe emit/on.
 */
export interface AgentEventMap {
  [AgentEventType.START]: AgentStartEvent;
  [AgentEventType.ROUND_START]: AgentRoundEvent;
  [AgentEventType.ROUND_END]: AgentRoundEvent;
  [AgentEventType.ROUND_TEXT]: AgentRoundTextEvent;
  [AgentEventType.STREAM_TEXT]: AgentStreamTextEvent;
  [AgentEventType.TOOL_CALL]: AgentToolCallEvent;
  [AgentEventType.TOOL_RESULT]: AgentToolResultEvent;
  [AgentEventType.TOOL_RESPONSES_FINALIZED]: AgentToolResponsesFinalizedEvent;
  [AgentEventType.TOOL_OUTPUT_UPDATE]: AgentToolOutputUpdateEvent;
  [AgentEventType.TOOL_WAITING_APPROVAL]: AgentApprovalRequestEvent;
  [AgentEventType.TOOL_APPROVAL_RESOLVED]: AgentApprovalResolvedEvent;
  [AgentEventType.USAGE_METADATA]: AgentUsageEvent;
  [AgentEventType.RETRY_WAIT]: AgentRetryWaitEvent;
  [AgentEventType.EXTERNAL_MESSAGE]: AgentExternalMessageEvent;
  [AgentEventType.FINISH]: AgentFinishEvent;
  [AgentEventType.ERROR]: AgentErrorEvent;
  [AgentEventType.STATUS_CHANGE]: AgentStatusChangeEvent;
}

export type AgentEventListener<E extends keyof AgentEventMap> = (
  payload: AgentEventMap[E],
) => void;

// ─── Event Emitter ──────────────────────────────────────────

export class AgentEventEmitter {
  private ee = new EventEmitter();

  on<E extends keyof AgentEventMap>(
    event: E,
    listener: AgentEventListener<E>,
  ): void {
    this.ee.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof AgentEventMap>(
    event: E,
    listener: AgentEventListener<E>,
  ): void {
    this.ee.off(event, listener as (...args: unknown[]) => void);
  }

  rawListeners<E extends keyof AgentEventMap>(
    event: E,
  ): Array<AgentEventListener<E>> {
    return this.ee.rawListeners(event) as Array<AgentEventListener<E>>;
  }

  emit<E extends keyof AgentEventMap>(
    event: E,
    payload: AgentEventMap[E],
  ): void {
    this.ee.emit(event, payload);
  }
}

// ─── Lifecycle Hooks ────────────────────────────────────────

export interface PreToolUsePayload {
  subagentId: string;
  name: string; // subagent name
  toolName: string;
  args: Record<string, unknown>;
  timestamp: number;
}

export interface PostToolUsePayload extends PreToolUsePayload {
  success: boolean;
  durationMs: number;
  errorMessage?: string;
}

export interface AgentStopPayload {
  subagentId: string;
  name: string; // subagent name
  terminateReason: string;
  summary: Record<string, unknown>;
  timestamp: number;
}

export interface AgentHooks {
  preToolUse?(payload: PreToolUsePayload): Promise<void> | void;
  postToolUse?(payload: PostToolUsePayload): Promise<void> | void;
  onStop?(payload: AgentStopPayload): Promise<void> | void;
}
