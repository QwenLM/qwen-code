/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  recordedSkillActivation,
  toolSkillActivation,
} from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import {
  parseHookLifecycle,
  type HookLifecycleEvent,
} from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';

import {
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
  parseBackgroundNotificationTurn,
} from '../bridgeTypes.js';
import type {
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
// Use the Node-free transcriptRecords subpath so the browser replay bundle
// does not pull in the full core package barrel.
import {
  isInternalCodeModeToolResult,
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
  type TranscriptProjectionDiagnostic,
  type TranscriptRecordInput,
  type TranscriptReplayGapInput,
} from '@qwen-code/qwen-code-core/transcriptRecords';
// Pure enum module so the browser replay bundle stays Node-free.
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/compression-status.js';
import {
  resolveBuiltinToolName,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
// Telemetry event names, matched against the `ui_telemetry` records this
// module projects. Its own Node-free subpath: `constants.ts` imports nothing,
// and core's `utils/` layer may not re-export a value from outside itself.
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from '@qwen-code/qwen-code-core/telemetryConstants';
// Node-free like the subpaths above: the compaction utils' only runtime
// import is the pure shell-result helper, so the browser replay bundle
// stays Node-free.
import { compactToolResultDisplayForRecording } from '@qwen-code/qwen-code-core/utils/toolResultDisplayCompaction.js';
import {
  GOAL_PAUSE_REASON_COMMAND,
  isGoalCheckpointBookkeepingRecord,
  parseGoalSnapshotV2,
  parseGoalStateCause,
  parseGoalStateRecordPayloadV2,
  projectGoalCard,
  type GoalSnapshotV2,
  type GoalStateCause,
} from '@qwen-code/qwen-code-core/goalWire';
// Type-only (erased): this module ships in the browser replay bundle.
import type {
  AgentMentionRemoteTarget,
  AgentMessageTokenUsage,
  QwenAgentMessageMeta,
  SessionAgentAuthor,
  SessionAgentStep,
  SessionAgentTerminalStatus,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import {
  META_KEYS,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';

export const MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE =
  'Tool result missing from saved history; the previous run likely ended ' +
  'before this tool completed.';
const MAX_RESULT_PREVIEW_TEXT_LENGTH = 100_000;

export interface TranscriptReplayEmission {
  readonly sourceRecordId: string;
  readonly sourceTimestamp?: string;
  readonly emissionOrdinal: number;
  readonly update: SessionUpdate;
}

export interface TranscriptReplayUsageState {
  readonly promptTokens: number;
  readonly cachedTokens: number;
  readonly candidateTokens: number;
  readonly apiTimeMs: number;
}

export interface PendingTranscriptToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly resolvedToolName?: string;
  readonly sourceRecordId: string;
  readonly sourceTimestamp?: string;
  /**
   * The transcript's own id when dedup renamed `callId` (`<id>:2`). Skip
   * sets derived from chat history hold RAW ids, so finalize must match
   * against both.
   */
  readonly rawCallId?: string;
  /**
   * Set once a timing frame has claimed this call, so a second telemetry
   * record naming the same recorded id resolves to the next allocation
   * instead of re-claiming this one. Persisted with the rest of the pending
   * entry because a page can split between a call and its telemetry.
   */
  readonly timingMatched?: true;
  readonly toolLifecycleExecutionId?: string;
}

function pendingBuiltinName(pending: PendingTranscriptToolCall) {
  const target = pending.resolvedToolName;
  return target
    ? (resolveBuiltinToolName(target) ??
        resolveBuiltinToolName(target.toLowerCase()))
    : resolveBuiltinToolName(pending.toolName);
}

const MAX_AMBIGUOUS_IDS = 32;
const MAX_AMBIGUOUS_ID_LENGTH = 128;

export interface TranscriptReplayStateV1 {
  readonly v: 1;
  /** Forward cursor only. On overflow, do not bind any unmatched timing by ID. */
  readonly ambiguousTimingIds?: readonly string[] | true;
  readonly pendingToolCalls: readonly PendingTranscriptToolCall[];
  readonly cumulativeUsage: TranscriptReplayUsageState;
  readonly goalState?: GoalSnapshotV2;
  readonly goalCause?: GoalStateCause;
  readonly hasConversationContent?: boolean;
  readonly lastModelId?: string;
  readonly lastReasoningEffort?: string;
  readonly hasRecordedSessionModel?: boolean;
  readonly rewindRebindActive?: boolean;
}

export interface TranscriptReplayToolMetadata {
  readonly title: string;
  /** Present when the producer knows whether this title is machine text. */
  readonly titleIsMachine?: boolean;
  readonly locations: readonly ToolCallLocation[];
  readonly kind: ToolKind;
}

export interface TranscriptReplayPresentationAdapter {
  resolveToolMetadata(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): TranscriptReplayToolMetadata;
  formatHistoryGap(gap: TranscriptReplayGapInput): string;
  buildToolResultContentPrefix?(
    resultDisplay: unknown,
  ): readonly ToolCallContent[];
}

export interface TranscriptReplayMachineOptions {
  readonly initialState?: TranscriptReplayStateV1;
  readonly gaps?: readonly TranscriptReplayGapInput[];
  readonly presentation?: TranscriptReplayPresentationAdapter;
  readonly onDiagnostic?: (diagnostic: TranscriptProjectionDiagnostic) => void;
  readonly skipFinalizeCallIds?: ReadonlySet<string>;
  /**
   * Emit a timing frame for every `ui_telemetry` record (see
   * {@link createTranscriptTimingUpdate}). Off by default: these frames add
   * one update per recorded request and per recorded tool call, and the bulk
   * `session/load` replay is capped at a fixed number of updates. Paged
   * replay, which is bounded by records and bytes per page, turns it on.
   */
  readonly includeTiming?: boolean;
}

export interface TranscriptReplayMachine {
  project(record: TranscriptRecordInput): Iterable<TranscriptReplayEmission>;
  finalize(): Iterable<TranscriptReplayEmission>;
  snapshot(): TranscriptReplayStateV1;
}

interface UpdateMetaOptions {
  /** Recorded ID when replay had to allocate a different display ID. */
  readonly rawCallId?: string;
  readonly timestamp?: string | number;
  readonly sourceRecordIds?: readonly string[];
  readonly planToolCallId?: string;
  readonly todoPlanId?: string;
  readonly resultPreviewText?: string;
  /**
   * Explicit `qwenTranscript.segmentId`. Set only where live and replay must
   * agree on a segment id the record alone determines (session agent
   * records); the replay machine then keeps it instead of deriving one.
   */
  readonly segmentId?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface TranscriptMessageUpdateOptions extends UpdateMetaOptions {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly thought?: boolean;
}

export interface TranscriptToolCallStartOptions extends UpdateMetaOptions {
  readonly toolName: string;
  readonly callId: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly metadata: TranscriptReplayToolMetadata;
  readonly asUpdate?: boolean;
}

export interface TranscriptToolCallResultOptions extends UpdateMetaOptions {
  readonly toolName: string;
  readonly callId: string;
  readonly success: boolean;
  readonly message?: readonly unknown[];
  readonly resultDisplay?: unknown;
  readonly errorMessage?: string;
  readonly artifacts?: readonly unknown[];
  readonly contentPrefix?: readonly ToolCallContent[];
  /**
   * Producer identity for the AgentTool call this result closes. Rebuilt by
   * replay from the `task_execution` display so a reloaded session carries
   * the same `_meta.agent` the live wire had.
   */
  readonly agent?: {
    agentName: string;
    depth: number;
    kind: 'subagent';
  };
}

export interface TranscriptTodoItem {
  readonly id?: string;
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly blockedBy?: readonly string[];
}

export interface TranscriptTodoPlan {
  readonly planId?: string;
  readonly sessionWorkflow?: boolean;
  readonly todos: TranscriptTodoItem[];
}

export interface TranscriptUsageUpdateOptions extends UpdateMetaOptions {
  readonly text?: string;
}

export interface TranscriptUsageMetadataInput {
  readonly promptTokenCount?: unknown;
  readonly candidatesTokenCount?: unknown;
  readonly totalTokenCount?: unknown;
  readonly thoughtsTokenCount?: unknown;
  readonly cachedContentTokenCount?: unknown;
}

const TRANSCRIPT_GOAL_STATUS_KINDS = new Set([
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  // A paused goal is not running, and dropping the card here is not neutral:
  // the replay stream is what feeds the goal renderer, so the older `set` card
  // stays newest and every surface keeps claiming autonomous work is under way.
  // Kept in step with `GOAL_CARD_KINDS` in core's `goal-legacy-cards.ts`,
  // which the daemon-side readers validate the same on-disk cards against.
  'paused',
  'checking',
]);

interface TranscriptGoalStatus {
  readonly kind: string;
  readonly condition: string;
  readonly iterations?: number;
  readonly setAt?: number;
  readonly durationMs?: number;
  readonly lastReason?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function replaceTextPartsForDisplay(
  parts: readonly unknown[] | undefined,
  displayText: string,
): readonly unknown[] {
  const projected: unknown[] = [];
  let replacedText = false;
  for (const part of parts ?? []) {
    if (isObjectRecord(part) && typeof part['text'] === 'string') {
      if (!replacedText && displayText.length > 0) {
        projected.push({ text: displayText });
      }
      replacedText = true;
    } else {
      projected.push(part);
    }
  }
  if (!replacedText && displayText.length > 0) {
    projected.push({ text: displayText });
  }
  return projected;
}

export function toTranscriptEpochMs(
  timestamp?: string | number,
): number | undefined {
  if (typeof timestamp === 'number') {
    return Number.isFinite(timestamp) ? timestamp : undefined;
  }
  if (typeof timestamp !== 'string') return undefined;
  const epochMs = new Date(timestamp).getTime();
  return Number.isFinite(epochMs) ? epochMs : undefined;
}

function buildUpdateMeta(
  options: UpdateMetaOptions,
): Record<string, unknown> | undefined {
  const timestamp = toTranscriptEpochMs(options.timestamp);
  const sourceRecordIds = dedupeStrings(options.sourceRecordIds ?? []);
  const qwenTranscript = {
    ...(options.rawCallId ? { rawCallId: options.rawCallId } : {}),
    ...(sourceRecordIds.length > 0 ? { sourceRecordIds } : {}),
    ...(options.planToolCallId
      ? { planToolCallId: options.planToolCallId }
      : {}),
    ...(options.resultPreviewText
      ? { resultPreviewText: options.resultPreviewText }
      : {}),
    ...(options.segmentId ? { segmentId: options.segmentId } : {}),
  };
  const meta: Record<string, unknown> = {
    ...(options.extra ?? {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(Object.keys(qwenTranscript).length > 0
      ? { [META_KEYS.transcript]: qwenTranscript }
      : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function createTranscriptMessageUpdate(
  options: TranscriptMessageUpdateOptions,
): SessionUpdate {
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate:
      options.role === 'user'
        ? 'user_message_chunk'
        : options.thought
          ? 'agent_thought_chunk'
          : 'agent_message_chunk',
    content: { type: 'text', text: options.text },
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

const AGENT_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
  'indeterminate',
] satisfies SessionAgentTerminalStatus[]);

/** `SubagentValidator`'s name constraint, re-checked on the replay side. */
const SUBAGENT_NAME_PATTERN = /^[\p{L}\p{N}_-]+$/u;

function parseAgentAuthor(value: unknown): SessionAgentAuthor | undefined {
  if (
    !isObjectRecord(value) ||
    typeof value['agentId'] !== 'string' ||
    typeof value['name'] !== 'string'
  ) {
    return undefined;
  }
  const program = value['program'];
  return {
    agentId: value['agentId'],
    name: value['name'],
    ...(typeof value['color'] === 'string' ? { color: value['color'] } : {}),
    ...(program === 'qwen' || program === 'claude' || program === 'codex'
      ? { program }
      : {}),
    ...(typeof value['runtimeId'] === 'string'
      ? { runtimeId: value['runtimeId'] }
      : {}),
    ...(typeof value['squadName'] === 'string' && value['squadName']
      ? { squadName: value['squadName'] }
      : {}),
    ...(typeof value['memberSquadName'] === 'string' && value['memberSquadName']
      ? { memberSquadName: value['memberSquadName'] }
      : {}),
  };
}

function parseAgentSteps(value: unknown): SessionAgentStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps = value.flatMap((step): SessionAgentStep[] =>
    isObjectRecord(step) &&
    typeof step['id'] === 'string' &&
    typeof step['title'] === 'string' &&
    (step['status'] === 'running' ||
      step['status'] === 'completed' ||
      step['status'] === 'failed')
      ? [{ id: step['id'], title: step['title'], status: step['status'] }]
      : [],
  );
  return steps.length > 0 ? steps : undefined;
}

function parseAgentTimestamp(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0 && value.length <= 64) {
    return value;
  }
  return undefined;
}

function parseAgentMessageUsage(
  value: unknown,
): AgentMessageTokenUsage | undefined {
  if (!isObjectRecord(value)) return undefined;
  const out: AgentMessageTokenUsage = {};
  const keys = [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'thoughtTokens',
    'cachedReadTokens',
  ] as const;
  let hasField = false;
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      out[key] = raw;
      hasField = true;
    }
  }
  return hasField ? out : undefined;
}

function parseAgentRemoteTarget(
  value: unknown,
): AgentMentionRemoteTarget | undefined {
  if (!isObjectRecord(value)) return undefined;
  if (
    typeof value['targetKey'] !== 'string' ||
    value['targetKey'].length === 0 ||
    typeof value['displayName'] !== 'string' ||
    value['displayName'].length === 0
  ) {
    return undefined;
  }
  return {
    targetKey: value['targetKey'],
    displayName: value['displayName'],
    ...(typeof value['remoteSessionId'] === 'string' &&
    value['remoteSessionId'].length > 0
      ? { remoteSessionId: value['remoteSessionId'] }
      : {}),
    ...(typeof value['remotePromptId'] === 'string' &&
    value['remotePromptId'].length > 0
      ? { remotePromptId: value['remotePromptId'] }
      : {}),
    ...(typeof value['workspaceCwd'] === 'string' &&
    value['workspaceCwd'].length > 0
      ? { workspaceCwd: value['workspaceCwd'] }
      : {}),
    ...(typeof value['instanceLabel'] === 'string' &&
    value['instanceLabel'].length > 0
      ? { instanceLabel: value['instanceLabel'] }
      : {}),
  };
}

export interface AgentRecordTranscriptUpdateInput {
  /** uuid of the `agent_message` / `agent_mention` record. */
  readonly recordId: string;
  readonly subtype: 'agent_message' | 'agent_mention';
  /** The record's `systemPayload`; validated here. */
  readonly payload: unknown;
  readonly timestamp?: string | number;
  /** Durable idempotency key persisted on the record, when known. */
  readonly recordKey?: string;
}

/**
 * The one session update a session multi-agent record projects to. Shared by
 * replay (`projectUserRecord`) and the ACP child's live emission when it
 * writes the record, so both carry the same role, text, `_meta.qwenAgentMessage`
 * and `qwenTranscript.{segmentId, sourceRecordIds}` and reconcile.
 *
 * - `agent_message`: an assistant chunk authored by the agent, segment
 *   `agent:<runId>`.
 * - `agent_mention`: a user chunk, segment `mention:<recordId>`.
 *
 * Returns `undefined` for a payload without display text.
 */
export function createAgentRecordTranscriptUpdate(
  input: AgentRecordTranscriptUpdateInput,
): SessionUpdate | undefined {
  const payload = isObjectRecord(input.payload) ? input.payload : undefined;
  if (!payload || typeof payload['displayText'] !== 'string') return undefined;
  const displayText = payload['displayText'];
  const author = parseAgentAuthor(payload['author']);
  const recordKey =
    typeof input.recordKey === 'string' && input.recordKey.length > 0
      ? input.recordKey
      : undefined;
  const includeInModelContext =
    typeof payload['includeInModelContext'] === 'boolean'
      ? payload['includeInModelContext']
      : undefined;
  if (input.subtype === 'agent_message') {
    const runId =
      typeof payload['runId'] === 'string' && payload['runId'].length > 0
        ? payload['runId']
        : undefined;
    const status =
      typeof payload['status'] === 'string' &&
      AGENT_TERMINAL_STATUSES.has(payload['status'])
        ? (payload['status'] as SessionAgentTerminalStatus)
        : undefined;
    const error =
      typeof payload['error'] === 'string' && payload['error'].length > 0
        ? payload['error']
        : undefined;
    const steps = parseAgentSteps(payload['steps']);
    const nativeSessionId =
      typeof payload['nativeSessionId'] === 'string' &&
      payload['nativeSessionId'].length > 0
        ? payload['nativeSessionId']
        : undefined;
    const triggerRecordId =
      typeof payload['triggerRecordId'] === 'string' &&
      payload['triggerRecordId'].length > 0
        ? payload['triggerRecordId']
        : undefined;
    const totalTokens =
      typeof payload['totalTokens'] === 'number' &&
      Number.isFinite(payload['totalTokens'])
        ? payload['totalTokens']
        : undefined;
    const startedAt = parseAgentTimestamp(payload['startedAt']);
    const endedAt = parseAgentTimestamp(payload['endedAt']);
    const durationMs =
      typeof payload['durationMs'] === 'number' &&
      Number.isFinite(payload['durationMs']) &&
      payload['durationMs'] >= 0
        ? payload['durationMs']
        : undefined;
    const usage = parseAgentMessageUsage(payload['usage']);
    // A failed run can end with no reply text; show why instead of nothing.
    // TODO(multi-agent): UI copy for an empty failed reply is a placeholder.
    const squadOutcome =
      payload['squadOutcome'] === 'no_action' ? 'no_action' : undefined;
    // An empty chunk is dropped by the client's normalizer, so a squad
    // leader's silent "no action" turn carries a short placeholder; the UI
    // renders it from `squadOutcome`, not from this text.
    const text =
      displayText.length > 0
        ? displayText
        : status && status !== 'completed'
          ? (error ?? `Agent run ${status}.`)
          : squadOutcome
            ? 'No action needed.'
            : '';
    if (text.length === 0) return undefined;
    const agentMeta: QwenAgentMessageMeta = {
      kind: 'agent_message',
      ...(recordKey ? { recordId: input.recordId, recordKey } : {}),
      ...(author ? { author } : {}),
      ...(runId ? { runId } : {}),
      ...(status ? { status } : {}),
      ...(error ? { error } : {}),
      ...(steps ? { steps } : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(triggerRecordId ? { triggerRecordId } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(usage ? { usage } : {}),
      ...(squadOutcome ? { squadOutcome } : {}),
      ...(includeInModelContext === false ? { includeInModelContext } : {}),
    };
    return createTranscriptMessageUpdate({
      role: 'assistant',
      text,
      timestamp: input.timestamp,
      sourceRecordIds: [input.recordId],
      // TODO(multi-agent): a record without runId falls back to its uuid.
      segmentId: runId ? `agent:${runId}` : `agent-record:${input.recordId}`,
      extra: {
        source: 'agent_message',
        [QWEN_AGENT_MESSAGE_META_KEY]: agentMeta,
        [META_KEYS.discreteMessage]: true,
      },
    });
  }
  if (displayText.length === 0) return undefined;
  const mentionedAgentIds = Array.isArray(payload['mentionedAgentIds'])
    ? payload['mentionedAgentIds'].filter(
        (id): id is string => typeof id === 'string',
      )
    : [];
  const mentionedSquadIds = Array.isArray(payload['mentionedSquadIds'])
    ? payload['mentionedSquadIds'].filter(
        (id): id is string => typeof id === 'string',
      )
    : [];
  const mentionError =
    typeof payload['error'] === 'string' && payload['error'].length > 0
      ? payload['error']
      : undefined;
  const sentTo = isObjectRecord(payload['sentTo'])
    ? payload['sentTo']
    : undefined;
  const remoteTarget = parseAgentRemoteTarget(payload['remoteTarget']);
  const mentionMeta: QwenAgentMessageMeta = {
    kind: 'agent_mention',
    ...(recordKey ? { recordId: input.recordId, recordKey } : {}),
    mentionedAgentIds,
    ...(sentTo &&
    typeof sentTo['sessionId'] === 'string' &&
    typeof sentTo['workspaceCwd'] === 'string'
      ? {
          sentTo: {
            sessionId: sentTo['sessionId'],
            workspaceCwd: sentTo['workspaceCwd'],
            ...(typeof sentTo['title'] === 'string'
              ? { title: sentTo['title'] }
              : {}),
          },
        }
      : {}),
    ...(remoteTarget ? { remoteTarget } : {}),
    ...(mentionedSquadIds.length > 0 ? { mentionedSquadIds } : {}),
    ...(mentionError ? { error: mentionError } : {}),
    ...(author ? { author } : {}),
    ...(includeInModelContext === false ? { includeInModelContext } : {}),
  };
  return createTranscriptMessageUpdate({
    role: 'user',
    text: displayText,
    timestamp: input.timestamp,
    sourceRecordIds: [input.recordId],
    // The contract comment says `mention:<recordKey>`; the record uuid is
    // what both live and replay know, so it is the key here.
    segmentId: `mention:${input.recordId}`,
    extra: {
      source: 'agent_mention',
      [QWEN_AGENT_MESSAGE_META_KEY]: mentionMeta,
      [META_KEYS.discreteMessage]: true,
    },
  });
}

export function createTranscriptImageUpdate(
  options: UpdateMetaOptions & {
    readonly data: string;
    readonly mimeType: string;
  },
): SessionUpdate {
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', data: options.data, mimeType: options.mimeType },
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

function createTranscriptAttachmentReferenceUpdate(
  reference: Record<string, unknown>,
  options: UpdateMetaOptions,
): SessionUpdate | undefined {
  if (
    (reference['type'] !== 'image' && reference['type'] !== 'resource') ||
    typeof reference['attachmentId'] !== 'string' ||
    typeof reference['mimeType'] !== 'string' ||
    typeof reference['size'] !== 'number'
  ) {
    return undefined;
  }
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate: 'user_message_chunk',
    content: {
      type: reference['type'],
      attachmentId: reference['attachmentId'],
      mimeType: reference['mimeType'],
      size: reference['size'],
    },
    ...(meta ? { _meta: meta } : {}),
  } as unknown as SessionUpdate;
}

export function createTranscriptUsageUpdate(
  usageMetadata: TranscriptUsageMetadataInput,
  options: TranscriptUsageUpdateOptions = {},
): SessionUpdate {
  const usage = {
    inputTokens: finiteNumber(usageMetadata.promptTokenCount) ?? 0,
    outputTokens: finiteNumber(usageMetadata.candidatesTokenCount) ?? 0,
    totalTokens: finiteNumber(usageMetadata.totalTokenCount) ?? 0,
    ...(finiteNumber(usageMetadata.thoughtsTokenCount) !== undefined
      ? { thoughtTokens: finiteNumber(usageMetadata.thoughtsTokenCount) }
      : {}),
    ...(finiteNumber(usageMetadata.cachedContentTokenCount) !== undefined
      ? {
          cachedReadTokens: finiteNumber(usageMetadata.cachedContentTokenCount),
        }
      : {}),
  };
  // ACP's usage fields are numeric, so an unreported side is sent as 0. The
  // marker keeps "not reported" distinguishable from a measured zero for
  // readers that chart or rank per-request usage.
  const usageMissing = [
    ...(finiteNumber(usageMetadata.promptTokenCount) === undefined
      ? ['input']
      : []),
    ...(finiteNumber(usageMetadata.candidatesTokenCount) === undefined
      ? ['output']
      : []),
  ];
  const meta = buildUpdateMeta({
    ...options,
    extra: {
      usage,
      ...(usageMissing.length > 0 ? { usageMissing } : {}),
      ...(options.extra ?? {}),
    },
  });
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: options.text ?? '' },
    _meta: meta,
  } as SessionUpdate;
}

/**
 * Recorded timing for one model request or one tool call, read back from the
 * `ui_telemetry` records the telemetry loggers persist alongside the
 * conversation.
 *
 * Every field but `kind` and `durationMs` is optional and is only ever set
 * from a recorded value: a trajectory that shows a fabricated duration is
 * worse than one that shows none.
 */
export interface TranscriptTimingMeta {
  readonly executionId?: string;
  readonly kind: 'request' | 'tool';
  /**
   * Epoch ms. A request is logged when its stream ends, so its start time is
   * a real subtraction from a real end time. A tool call carries one only when
   * its record does (`started_at_ms`): tool calls can be logged in one loop
   * after their whole batch settles, so the record's timestamp is the batch's
   * end and subtracting a tool's own duration from it would misplace it.
   */
  readonly startedAt?: number;
  readonly durationMs: number;
  /** `kind === 'request'`: dispatch to first user-visible content. */
  readonly ttftMs?: number;
  /** `kind === 'request'`: request start to first user-visible content. */
  readonly firstVisibleOffsetMs?: number;
  /** `kind === 'request'`: 'error' comes from an `api_error` record. */
  readonly status?: 'ok' | 'error';
  readonly responseId?: string;
  readonly promptId?: string;
  readonly model?: string;
  /** `kind === 'tool'`: pairs the frame with its `tool_call` update. */
  readonly callId?: string;
  readonly toolName?: string;
  readonly toolStatus?: 'success' | 'error' | 'cancelled';
  /** Set when a subagent issued the request or tool call. */
  readonly subagentId?: string;
}

/**
 * Build a timing frame: an empty-text assistant chunk carrying `_meta.timing`.
 *
 * The carrier matches the usage frame's shape on purpose. An empty-text chunk
 * opens no message segment, and clients that do not know the key normalize it
 * to nothing, so the frame is inert for every existing reader.
 *
 * It deliberately carries no `_meta.usage`: a present `usage.durationMs` is
 * what tells the daemon host a frame came from a live model round rather than
 * replay, and reusing it here would double-count into the metrics ring.
 */
export function createTranscriptTimingUpdate(
  timing: TranscriptTimingMeta,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  const meta = buildUpdateMeta({
    ...options,
    extra: { timing, ...(options.extra ?? {}) },
  });
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: meta,
  } as SessionUpdate;
}

export type TranscriptToolLifecycle = {
  readonly v: 1;
  readonly kind: 'tool';
  readonly executionId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly subagentId?: string;
} & (
  | {
      readonly phase: 'started';
      readonly executionStatus: 'running';
      readonly startedAt: number;
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'not_started';
      readonly endedAt: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'success' | 'error' | 'cancelled';
      readonly startedAt: number;
      readonly endedAt: number;
      readonly executionDurationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
);

export function parseToolLifecycle(
  value: unknown,
): TranscriptToolLifecycle | undefined {
  if (!isObjectRecord(value) || value['v'] !== 1 || value['kind'] !== 'tool')
    return undefined;
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'callId', 'toolName']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  )
    return undefined;
  const shared = {
    v: 1 as const,
    kind: 'tool' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    callId: strings['callId']!,
    toolName: strings['toolName']!,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  const startedAt = finiteNumber(value['startedAt']);
  if (value['phase'] === 'started') {
    if (
      value['executionStatus'] !== 'running' ||
      startedAt === undefined ||
      startedAt < 0 ||
      value['endedAt'] !== undefined ||
      value['outcome'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return {
      ...shared,
      phase: 'started',
      executionStatus: 'running',
      startedAt,
    };
  }
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = finiteNumber(value['endedAt']);
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < 0 ||
    (outcome !== 'success' && outcome !== 'error' && outcome !== 'cancelled')
  )
    return undefined;
  const executionStatus = value['executionStatus'];
  if (executionStatus === 'not_started') {
    if (
      value['startedAt'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return { ...shared, phase: 'ended', executionStatus, endedAt, outcome };
  }
  const executionDurationMs = finiteNumber(value['executionDurationMs']);
  if (
    (executionStatus !== 'success' &&
      executionStatus !== 'error' &&
      executionStatus !== 'cancelled') ||
    startedAt === undefined ||
    startedAt < 0 ||
    endedAt < startedAt ||
    executionDurationMs === undefined ||
    executionDurationMs < 0
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    executionStatus,
    startedAt,
    endedAt,
    executionDurationMs,
    outcome,
  };
}

export function createTranscriptToolLifecycleUpdate(
  toolLifecycle: TranscriptToolLifecycle,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: toolLifecycle.callId,
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), toolLifecycle },
    }),
  } as SessionUpdate;
}

export type TranscriptExecutionLifecycle = {
  readonly v: 1;
  readonly kind: 'request';
  readonly executionId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly model: string;
  readonly startedAt: number;
  readonly subagentId?: string;
} & (
  | { readonly phase: 'started' }
  | {
      readonly phase: 'ended';
      readonly endedAt: number;
      readonly durationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled' | 'interrupted';
      readonly reason?: 'consumer_closed';
    }
);

export function parseExecutionLifecycle(
  value: unknown,
): TranscriptExecutionLifecycle | undefined {
  if (
    !isObjectRecord(value) ||
    value['v'] !== 1 ||
    value['kind'] !== 'request'
  ) {
    return undefined;
  }
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'promptId', 'model']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const startedAt = finiteNumber(value['startedAt']);
  if (startedAt === undefined || startedAt < 0) return undefined;
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  ) {
    return undefined;
  }
  const shared = {
    v: 1 as const,
    kind: 'request' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    promptId: strings['promptId']!,
    model: strings['model']!,
    startedAt,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  if (value['phase'] === 'started') return { ...shared, phase: 'started' };
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = finiteNumber(value['endedAt']);
  const durationMs = finiteNumber(value['durationMs']);
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < startedAt ||
    durationMs === undefined ||
    durationMs < 0 ||
    (outcome !== 'success' &&
      outcome !== 'error' &&
      outcome !== 'cancelled' &&
      outcome !== 'interrupted')
  ) {
    return undefined;
  }
  if (
    value['reason'] !== undefined &&
    (value['reason'] !== 'consumer_closed' || outcome !== 'interrupted')
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    endedAt,
    durationMs,
    outcome,
    ...(value['reason'] === 'consumer_closed'
      ? { reason: 'consumer_closed' as const }
      : {}),
  };
}

export function createTranscriptHookLifecycleUpdate(
  hookLifecycle: HookLifecycleEvent,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), hookLifecycle },
    }),
  } as SessionUpdate;
}

export function createTranscriptExecutionLifecycleUpdate(
  executionLifecycle: TranscriptExecutionLifecycle,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), executionLifecycle },
    }),
  } as SessionUpdate;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A subagent round's prompt id is `<sessionId>#<agentId>#<round>`; the main
 * session's is `<sessionId>########<n>`, which splits into nine parts rather
 * than three. Kept in step with `extractSubagentSuffix` in core's
 * `openaiLogger.ts`, the canonical reader of this shape.
 */
function isSubagentPromptId(promptId: string | undefined): boolean {
  if (promptId === undefined) return false;
  const parts = promptId.split('#');
  if (parts.length !== 3) return false;
  const [, agentId, round] = parts;
  return Boolean(agentId) && /^\d+$/.test(round ?? '');
}

function parseToolTimingStatus(
  value: unknown,
): TranscriptTimingMeta['toolStatus'] {
  return value === 'success' || value === 'error' || value === 'cancelled'
    ? value
    : undefined;
}

/**
 * Project a `ui_telemetry` record's payload into a timing frame's metadata,
 * or `undefined` when the record carries no usable timing.
 *
 * Response text, tool arguments and token counts are deliberately left behind:
 * the first two are large and already in the conversation, and token counts
 * already ride on the usage frame.
 */
function parseTelemetryTiming(
  payload: unknown,
): TranscriptTimingMeta | undefined {
  const uiEvent = isObjectRecord(payload)
    ? isObjectRecord(payload['uiEvent'])
      ? payload['uiEvent']
      : undefined
    : undefined;
  // Classifier API metrics are replayed into session stats only.
  if (!uiEvent || uiEvent['permission_classifier'] === true) return undefined;
  const eventName = uiEvent['event.name'];
  if (
    eventName !== EVENT_API_RESPONSE &&
    eventName !== EVENT_API_ERROR &&
    eventName !== EVENT_TOOL_CALL
  ) {
    return undefined;
  }
  const durationMs = finiteNumber(uiEvent['duration_ms']);
  if (durationMs === undefined || durationMs < 0) return undefined;

  const shared = {
    durationMs,
    ...(nonEmptyString(uiEvent['response_id']) !== undefined
      ? { responseId: nonEmptyString(uiEvent['response_id']) }
      : {}),
    ...(nonEmptyString(uiEvent['prompt_id']) !== undefined
      ? { promptId: nonEmptyString(uiEvent['prompt_id']) }
      : {}),
    ...(nonEmptyString(uiEvent['subagent_id']) !== undefined
      ? { subagentId: nonEmptyString(uiEvent['subagent_id']) }
      : {}),
  };

  if (eventName === EVENT_TOOL_CALL) {
    // Without a call id the frame cannot be paired with anything.
    const callId = nonEmptyString(uiEvent['call_id']);
    if (callId === undefined) return undefined;
    const toolName = nonEmptyString(uiEvent['function_name']);
    const toolStatus = parseToolTimingStatus(uiEvent['status']);
    // Earlier panel development builds recorded the same value as started_at.
    const startedAt = finiteNumber(
      uiEvent['started_at_ms'] ?? uiEvent['started_at'],
    );
    // Legacy non-success records use zero for missing timing. A recorded start
    // distinguishes a measured zero duration from that placeholder.
    if (
      durationMs === 0 &&
      toolStatus !== 'success' &&
      (startedAt === undefined || startedAt < 0)
    )
      return undefined;
    return {
      kind: 'tool',
      ...shared,
      ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
      callId,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolStatus !== undefined ? { toolStatus } : {}),
    };
  }

  const ttftMs = finiteNumber(uiEvent['ttft_ms']);
  const firstVisibleOffsetMs = finiteNumber(uiEvent['first_visible_offset_ms']);
  const model = nonEmptyString(uiEvent['model']);
  // A request is logged the moment its stream ends, so its `event.timestamp`
  // really is this span's end and the start time follows from the duration.
  // Tool calls are logged in a batch loop after the whole batch settles, so
  // the same subtraction would misplace a tool; theirs is read from the
  // record above — see `startedAt` on the type.
  const endMs = toTranscriptEpochMs(
    typeof uiEvent['event.timestamp'] === 'string'
      ? uiEvent['event.timestamp']
      : undefined,
  );
  return {
    kind: 'request',
    ...shared,
    ...(nonEmptyString(uiEvent['execution_id']) !== undefined
      ? { executionId: nonEmptyString(uiEvent['execution_id']) }
      : {}),
    ...(endMs !== undefined ? { startedAt: endMs - durationMs } : {}),
    status: eventName === EVENT_API_RESPONSE ? 'ok' : 'error',
    ...(ttftMs !== undefined && ttftMs >= 0 && ttftMs <= durationMs
      ? { ttftMs }
      : {}),
    ...(firstVisibleOffsetMs !== undefined &&
    firstVisibleOffsetMs >= 0 &&
    firstVisibleOffsetMs <= durationMs
      ? { firstVisibleOffsetMs }
      : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export function createTranscriptToolCallStartUpdate(
  options: TranscriptToolCallStartOptions,
): SessionUpdate {
  const provenance = resolveToolProvenance(options.toolName);
  return {
    sessionUpdate: options.asUpdate ? 'tool_call_update' : 'tool_call',
    toolCallId: options.callId,
    status: options.status ?? 'pending',
    title: options.metadata.title,
    content: [],
    locations: [...options.metadata.locations],
    kind: options.metadata.kind,
    rawInput: options.args ?? {},
    _meta: buildUpdateMeta({
      ...options,
      extra: {
        toolName: options.toolName,
        ...toolSkillActivation(options.toolName, options.args),
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        ...(options.extra ?? {}),
        ...(options.metadata.titleIsMachine !== undefined
          ? { titleIsMachine: options.metadata.titleIsMachine }
          : {}),
      },
    }),
  } as SessionUpdate;
}

export function createTranscriptToolCallResultUpdate(
  options: TranscriptToolCallResultOptions,
): SessionUpdate {
  const provenance = resolveToolProvenance(options.toolName);
  // Live results reach the daemon's replay journal uncompacted, and every
  // session/load embeds that journal. A single edit of a large file carries
  // the whole old and new file contents twice (diff content + rawOutput),
  // which ballooned one observed load response to ~40 MB (#16171). Emit the
  // same bounded display the recorder persists, so warm replay matches what
  // cold replay from the transcript already shows. Idempotent for the
  // already-sanitized displays cold replay passes in.
  const resultDisplay = compactToolResultDisplayForRecording(
    options.resultDisplay as ToolResultDisplay | undefined,
  );
  const content = buildToolResultContent({ ...options, resultDisplay });
  const update: Record<string, unknown> = {
    sessionUpdate: 'tool_call_update',
    toolCallId: options.callId,
    status: options.success ? 'completed' : 'failed',
    content,
    _meta: buildUpdateMeta({
      ...options,
      resultPreviewText: getToolContentText(options.contentPrefix),
      extra: {
        toolName: options.toolName,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        ...(options.artifacts && options.artifacts.length > 0
          ? { artifacts: options.artifacts }
          : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.extra ?? {}),
      },
    }),
  };
  const rawOutput = getReplayRawOutput(resultDisplay);
  if (rawOutput !== undefined) update['rawOutput'] = rawOutput;
  return update as unknown as SessionUpdate;
}

function getToolContentText(
  content: readonly ToolCallContent[] | undefined,
): string | undefined {
  let text = '';
  for (const entry of content ?? []) {
    if (entry.type !== 'content' || entry.content.type !== 'text') continue;
    const next = entry.content.text;
    if (
      text.length + (text ? 1 : 0) + next.length >
      MAX_RESULT_PREVIEW_TEXT_LENGTH
    ) {
      return undefined;
    }
    text += `${text ? '\n' : ''}${next}`;
  }
  return text || undefined;
}

function getReplayRawOutput(resultDisplay: unknown): unknown {
  if (!isTruncatedSessionDiffDisplay(resultDisplay)) return resultDisplay;
  if (
    resultDisplay['fileDiffTruncated'] === true ||
    typeof resultDisplay['fileDiff'] !== 'string'
  ) {
    return undefined;
  }
  return {
    fileName: resultDisplay['fileName'],
    fileDiff: resultDisplay['fileDiff'],
  };
}

export function createTranscriptPlanUpdate(
  todos: readonly TranscriptTodoItem[],
  cumulativeUsage?: TranscriptReplayUsageState,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  const meta = buildUpdateMeta({
    ...options,
    extra: {
      ...(cumulativeUsage ? { stats: { ...cumulativeUsage } } : {}),
      ...(options.todoPlanId
        ? { qwenTodoPlan: { id: options.todoPlanId } }
        : {}),
      ...(options.extra ?? {}),
    },
  });
  return {
    sessionUpdate: 'plan',
    entries: todos.map((todo) => ({
      content: todo.content,
      priority: 'medium' as const,
      status: todo.status,
      ...(todo.id || todo.blockedBy
        ? {
            _meta: {
              qwenTodo: {
                ...(todo.id ? { id: todo.id } : {}),
                ...(todo.blockedBy ? { blockedBy: [...todo.blockedBy] } : {}),
              },
            },
          }
        : {}),
    })),
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

export function extractTranscriptTodos(
  resultDisplay: unknown,
  args?: Readonly<Record<string, unknown>>,
): TranscriptTodoItem[] | null {
  return extractTranscriptTodoPlan(resultDisplay, args)?.todos ?? null;
}

export function extractTranscriptTodoPlan(
  resultDisplay: unknown,
  args?: Readonly<Record<string, unknown>>,
): TranscriptTodoPlan | null {
  const fromDisplay = extractTodoPlanFromDisplay(resultDisplay);
  if (fromDisplay) return fromDisplay;
  if (resultDisplay !== null && resultDisplay !== undefined) return null;
  return args && Array.isArray(args['todos'])
    ? { todos: normalizeTodos(args['todos']) }
    : null;
}

export function createTranscriptReplayMachine(
  options: TranscriptReplayMachineOptions = {},
): TranscriptReplayMachine {
  return new DefaultTranscriptReplayMachine(options);
}

class DefaultTranscriptReplayMachine implements TranscriptReplayMachine {
  private readonly pendingToolCalls = new Map<
    string,
    PendingTranscriptToolCall
  >();
  private readonly usedToolCallIds = new Set<string>();
  private ambiguousTimingIds: Set<string> | true = new Set();
  private readonly gapByChild = new Map<string, TranscriptReplayGapInput>();
  private readonly usage: {
    promptTokens: number;
    cachedTokens: number;
    candidateTokens: number;
    apiTimeMs: number;
  };
  private finalized = false;
  private goalState: GoalSnapshotV2 | undefined;
  private goalCause: GoalStateCause | undefined;
  private hasConversationContent = false;
  private lastModelId: string | undefined;
  private lastReasoningEffort: string | undefined;
  private hasRecordedSessionModel = false;
  private rewindRebindActive = false;

  constructor(private readonly options: TranscriptReplayMachineOptions) {
    const initialState = parseInitialState(
      options.initialState,
      options.onDiagnostic,
    );
    const ambiguous = initialState.ambiguousTimingIds;
    if (ambiguous) {
      this.ambiguousTimingIds = ambiguous === true ? true : new Set(ambiguous);
    }
    this.usage = { ...initialState.cumulativeUsage };
    this.goalState = initialState.goalState;
    this.goalCause = initialState.goalCause;
    this.hasConversationContent = initialState.hasConversationContent === true;
    this.lastModelId = initialState.lastModelId;
    this.lastReasoningEffort = initialState.lastReasoningEffort;
    this.hasRecordedSessionModel =
      initialState.hasRecordedSessionModel === true;
    this.rewindRebindActive = initialState.rewindRebindActive === true;
    for (const pending of initialState.pendingToolCalls) {
      this.pendingToolCalls.set(pending.callId, pending);
      this.usedToolCallIds.add(pending.callId);
    }
    for (const gap of options.gaps ?? []) {
      if (!this.gapByChild.has(gap.childUuid)) {
        this.gapByChild.set(gap.childUuid, gap);
      }
    }
  }

  *project(record: TranscriptRecordInput): Iterable<TranscriptReplayEmission> {
    if (this.finalized) {
      throw new Error(
        'Cannot project records after transcript replay finalize.',
      );
    }
    let ordinal = 0;
    let activeSegmentLane: string | undefined;
    let activeSegmentId: string | undefined;
    const backgroundTurn = parseBackgroundNotificationTurn(
      record.subtype === 'background_task_completed'
        ? undefined
        : (record as unknown as Record<string, unknown>)['backgroundTurn'],
    );
    const emit = (update: SessionUpdate): TranscriptReplayEmission => {
      if (backgroundTurn)
        update = { ...update, _meta: { ...update._meta, backgroundTurn } };
      const emissionOrdinal = ordinal++;
      const lane = transcriptSegmentLane(update);
      if (lane && (lane !== activeSegmentLane || !activeSegmentId)) {
        activeSegmentLane = lane;
        activeSegmentId = `${record.uuid}:${emissionOrdinal}`;
      } else if (!lane && isTranscriptSegmentBoundary(update)) {
        activeSegmentLane = undefined;
        activeSegmentId = undefined;
      }
      // An update that already names its segment (session agent records)
      // keeps it, so the live emission and this replay reconcile.
      const projectedUpdate =
        lane && activeSegmentId && !hasExplicitTranscriptSegmentId(update)
          ? withTranscriptSegmentId(update, activeSegmentId)
          : update;
      if (isTranscriptDiscreteMessage(update)) {
        activeSegmentLane = undefined;
        activeSegmentId = undefined;
      }
      return {
        sourceRecordId: record.uuid,
        ...(record.timestamp ? { sourceTimestamp: record.timestamp } : {}),
        emissionOrdinal,
        update: projectedUpdate,
      };
    };
    const meta = {
      timestamp: record.timestamp,
      sourceRecordIds: [record.uuid],
      ...(record.subtype === 'realtime_message'
        ? {
            extra: {
              source: 'realtime_voice',
              [META_KEYS.discreteMessage]: true,
            },
          }
        : {}),
    };

    const gap = this.gapByChild.get(record.uuid);
    if (gap) {
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: this.formatGap(gap),
          ...meta,
          extra: { source: 'history_gap', [META_KEYS.discreteMessage]: true },
        }),
      );
    }

    // `rewindRecording` and `restoreToolBranch` re-append the live
    // session-model binding (directly or after the restored tool result and
    // other metadata) so a cold restore still sees it. Those re-appends carry
    // no transition metadata, so without this the inference in
    // `projectSystemRecord` would rebuild the divider the rewind removed.
    if (record.type === 'system' && record.subtype === 'rewind') {
      this.rewindRebindActive = true;
    } else if (record.type === 'user' || record.type === 'assistant') {
      this.rewindRebindActive = false;
    }
    const isRewindRebind = this.rewindRebindActive;

    switch (record.type) {
      case 'user':
        this.hasConversationContent = true;
        yield* this.projectUserRecord(record, emit, meta);
        break;
      case 'assistant': {
        this.hasConversationContent = true;
        const assistantRecord = record as {
          model?: unknown;
          sessionModelId?: unknown;
        };
        // `model` is the serving model (may be a fallback); only
        // `sessionModelId` reflects the live session binding.
        const seedModel = (value: unknown): string =>
          typeof value === 'string' ? value.trim() : '';
        const seedModelId =
          seedModel(assistantRecord.sessionModelId) ||
          seedModel(assistantRecord.model);
        if (!this.hasRecordedSessionModel && seedModelId) {
          this.lastModelId = seedModelId;
        }
        yield* this.projectAssistantRecord(record, emit, meta);
        break;
      }
      case 'tool_result':
        if (!isInternalCodeModeToolResult(record)) {
          yield* this.projectToolResult(record, emit, meta);
        }
        break;
      case 'system':
        yield* this.projectSystemRecord(record, emit, meta, isRewindRebind);
        break;
      default:
        this.report(
          'unknown_record_or_part',
          'Skipped an unknown transcript record type.',
          record.uuid,
        );
    }
  }

  *finalize(): Iterable<TranscriptReplayEmission> {
    if (this.finalized) return;
    this.finalized = true;
    const skip = this.options.skipFinalizeCallIds;
    let ordinal = 0;
    for (const pending of [...this.pendingToolCalls.values()]) {
      if (
        skip &&
        (skip.has(pending.callId) ||
          (pending.rawCallId !== undefined && skip.has(pending.rawCallId)))
      )
        continue;
      this.pendingToolCalls.delete(pending.callId);
      this.report(
        'missing_tool_result',
        'A transcript tool call has no persisted result.',
        pending.sourceRecordId,
      );
      yield {
        sourceRecordId: pending.sourceRecordId,
        ...(pending.sourceTimestamp
          ? { sourceTimestamp: pending.sourceTimestamp }
          : {}),
        emissionOrdinal: ordinal++,
        update: createTranscriptToolCallResultUpdate({
          toolName: pending.toolName,
          callId: pending.callId,
          success: false,
          errorMessage: MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE,
          timestamp: pending.sourceTimestamp,
          sourceRecordIds: [pending.sourceRecordId],
        }),
      };
    }
  }

  snapshot(): TranscriptReplayStateV1 {
    return {
      v: 1,
      ...(this.ambiguousTimingIds === true
        ? { ambiguousTimingIds: true as const }
        : this.ambiguousTimingIds.size
          ? { ambiguousTimingIds: [...this.ambiguousTimingIds] }
          : {}),
      pendingToolCalls: [...this.pendingToolCalls.values()].map((pending) => ({
        ...pending,
      })),
      cumulativeUsage: { ...this.usage },
      ...(this.goalState ? { goalState: this.goalState } : {}),
      ...(this.goalCause ? { goalCause: this.goalCause } : {}),
      ...(this.hasConversationContent ? { hasConversationContent: true } : {}),
      ...(this.lastModelId ? { lastModelId: this.lastModelId } : {}),
      ...(this.lastReasoningEffort
        ? { lastReasoningEffort: this.lastReasoningEffort }
        : {}),
      ...(this.hasRecordedSessionModel
        ? { hasRecordedSessionModel: true }
        : {}),
      ...(this.rewindRebindActive ? { rewindRebindActive: true } : {}),
    };
  }

  private *projectUserRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    // Records written before element validation (or by a hostile writer) can
    // hold non-object entries; skip them individually so valid tags on the
    // same record still restore, matching the live echo the client rendered.
    const savedInputAnnotations: unknown =
      payload?.[DAEMON_INPUT_ANNOTATIONS_META_KEY];
    const savedInputAnnotationList: unknown[] = Array.isArray(
      savedInputAnnotations,
    )
      ? savedInputAnnotations
      : [];
    const replayedInputAnnotations =
      savedInputAnnotationList.filter(isObjectRecord);
    const omitted = payload?.['omittedArtifacts'];
    const sessionArtifacts = Array.isArray(omitted)
      ? omitted.flatMap((item: unknown) => {
          if (!isObjectRecord(item)) return [];
          const { title, artifactId, reason } = item;
          return typeof title === 'string' &&
            typeof artifactId === 'string' &&
            typeof reason === 'string'
            ? [{ title, metadata: { artifactId, portableStatus: reason } }]
            : [];
        })
      : [];
    const activation = record.subtype ? {} : recordedSkillActivation(payload);
    const userMeta: UpdateMetaOptions = {
      ...meta,
      extra: {
        ...meta.extra,
        ...activation,
        ...('skillActivation' in activation && record.promptId
          ? { promptId: record.promptId }
          : {}),
        ...(sessionArtifacts.length ? { sessionArtifacts } : {}),
        ...(typeof record.daemonPromptId === 'string' &&
        record.daemonPromptId.trim().length > 0
          ? { promptId: record.daemonPromptId }
          : {}),
        ...(replayedInputAnnotations.length > 0
          ? { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: replayedInputAnnotations }
          : {}),
      },
    };
    if (
      record.subtype === 'agent_message' ||
      record.subtype === 'agent_mention'
    ) {
      // `message` holds the model envelope; project the authored display
      // text through the helper the live emission uses.
      const update = createAgentRecordTranscriptUpdate({
        recordId: record.uuid,
        subtype: record.subtype,
        payload: record.systemPayload,
        timestamp: record.timestamp,
        ...(typeof record.externalRecordKey === 'string'
          ? { recordKey: record.externalRecordKey }
          : {}),
      });
      if (update) yield emit(update);
      return;
    }
    const replayMeta: UpdateMetaOptions =
      record.subtype === 'mid_turn_user_message'
        ? {
            ...userMeta,
            extra: {
              ...userMeta.extra,
              source: 'mid_turn_message_injected',
              [META_KEYS.discreteMessage]: true,
            },
          }
        : userMeta;
    if (
      record.subtype === 'goal_runtime' ||
      record.subtype === 'notification' ||
      record.subtype === 'cron' ||
      record.subtype === 'mid_turn_user_message'
    ) {
      const displayText =
        payload && typeof payload['displayText'] === 'string'
          ? stripGeneratedAttachmentTokens(payload['displayText'], payload)
          : undefined;
      if (record.subtype === 'mid_turn_user_message' && displayText === '') {
        const media = [
          ...this.projectUserAttachmentReferences(payload, emit, replayMeta),
        ];
        if (media.length > 0) {
          yield* media;
          return;
        }
      }
      if (displayText) {
        const isNotification = record.subtype === 'notification';
        const backgroundTask =
          payload && isObjectRecord(payload['backgroundTask'])
            ? payload['backgroundTask']
            : undefined;
        yield emit(
          createTranscriptMessageUpdate({
            role: 'user',
            text: displayText,
            ...replayMeta,
            ...(isNotification
              ? {
                  extra: {
                    source: 'background_notification',
                    [META_KEYS.discreteMessage]: true,
                    ...(backgroundTask ? { backgroundTask } : {}),
                  },
                }
              : record.subtype === 'cron'
                ? { extra: { source: 'cron' } }
                : record.subtype === 'goal_runtime'
                  ? { extra: { source: 'goal_runtime' } }
                  : {}),
          }),
        );
        yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
        return;
      }
      if (record.subtype !== 'mid_turn_user_message') return;
    }

    const projection = projectUserTranscriptForDisplay(record);
    if (projection.displayText !== undefined) {
      const displayText = stripGeneratedAttachmentTokens(
        projection.displayText,
        payload,
      );
      yield* this.projectMessageParts(
        record,
        'user',
        emit,
        replayMeta,
        undefined,
        replaceTextPartsForDisplay(record.message?.parts, displayText),
      );
      yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
      return;
    }

    yield* this.projectMessageParts(
      record,
      'user',
      emit,
      replayMeta,
      undefined,
      projection.parts,
    );
    yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
  }

  private *projectUserAttachmentReferences(
    payload: Record<string, unknown> | undefined,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const references = payload?.['attachmentReferences'];
    for (const reference of Array.isArray(references) ? references : []) {
      if (!isObjectRecord(reference)) continue;
      const update = createTranscriptAttachmentReferenceUpdate(reference, meta);
      if (update) yield emit(update);
    }
    const resourceLinks = payload?.['resourceLinks'];
    for (const link of Array.isArray(resourceLinks) ? resourceLinks : []) {
      if (
        !isObjectRecord(link) ||
        link['type'] !== 'resource_link' ||
        typeof link['uri'] !== 'string' ||
        link['uri'].length === 0 ||
        typeof link['name'] !== 'string'
      ) {
        continue;
      }
      const updateMeta = buildUpdateMeta(meta);
      yield emit({
        sessionUpdate: 'user_message_chunk',
        content: structuredClone(link),
        ...(updateMeta ? { _meta: updateMeta } : {}),
      } as SessionUpdate);
    }
  }

  private *projectAssistantRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const usageMetadata = isObjectRecord(record.usageMetadata)
      ? record.usageMetadata
      : undefined;
    let usageEmitted = false;
    const takeUsageUpdate = (): SessionUpdate | undefined => {
      if (!usageMetadata || usageEmitted) return undefined;
      usageEmitted = true;
      this.addUsage(usageMetadata);
      return createTranscriptUsageUpdate(usageMetadata, meta);
    };
    yield* this.projectMessageParts(
      record,
      'assistant',
      emit,
      meta,
      takeUsageUpdate,
    );
    const trailingUsage = takeUsageUpdate();
    if (trailingUsage) yield emit(trailingUsage);
  }

  private *projectMessageParts(
    record: TranscriptRecordInput,
    role: 'user' | 'assistant',
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
    beforeToolCall?: () => SessionUpdate | undefined,
    partsOverride?: readonly unknown[],
  ): Iterable<TranscriptReplayEmission> {
    const parts = partsOverride ?? record.message?.parts;
    if (!parts) return;
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      if (!isObjectRecord(part)) {
        this.report(
          'malformed_part',
          'Skipped a malformed transcript message part.',
          record.uuid,
          `message.parts[${partIndex}]`,
        );
        continue;
      }
      let recognized = false;
      if (typeof part['text'] === 'string' && part['text'].length > 0) {
        recognized = true;
        yield emit(
          createTranscriptMessageUpdate({
            role,
            text: part['text'],
            thought: role === 'assistant' && part['thought'] === true,
            ...meta,
          }),
        );
      }
      const inlineData = isObjectRecord(part['inlineData'])
        ? part['inlineData']
        : undefined;
      if (inlineData) {
        recognized = true;
        const data = inlineData['data'];
        const mimeType = inlineData['mimeType'];
        if (
          role === 'user' &&
          typeof data === 'string' &&
          typeof mimeType === 'string' &&
          mimeType.startsWith('image/')
        ) {
          yield emit(createTranscriptImageUpdate({ data, mimeType, ...meta }));
        } else {
          this.report(
            'malformed_part',
            'Skipped an unsupported or malformed inline transcript part.',
            record.uuid,
            `message.parts[${partIndex}].inlineData`,
          );
        }
      }
      const functionCall = isObjectRecord(part['functionCall'])
        ? part['functionCall']
        : undefined;
      if (functionCall) {
        recognized = true;
        const toolName =
          typeof functionCall['name'] === 'string' ? functionCall['name'] : '';
        const args = isObjectRecord(functionCall['args'])
          ? functionCall['args']
          : {};
        if (!toolName) {
          this.report(
            'malformed_part',
            'Skipped a tool call without a tool name.',
            record.uuid,
            `message.parts[${partIndex}].functionCall`,
          );
          continue;
        }
        const preToolUpdate = beforeToolCall?.();
        if (preToolUpdate) yield emit(preToolUpdate);
        if (toolName === 'todo_write') continue;
        const explicitId =
          typeof functionCall['id'] === 'string' &&
          functionCall['id'].length > 0
            ? functionCall['id']
            : undefined;
        const callId = this.allocateToolCallId(
          explicitId ?? `qwen-replay-tool:${record.uuid}:${partIndex}`,
        );
        const recorded =
          explicitId !== undefined && explicitId !== callId
            ? { rawCallId: explicitId }
            : {};
        const update = createTranscriptToolCallStartUpdate({
          ...recorded,
          toolName,
          callId,
          args,
          status: 'in_progress',
          metadata: this.resolveToolMetadata(toolName, args, record.uuid),
          ...meta,
        });
        yield emit(update);
        if (role === 'assistant') {
          this.pendingToolCalls.set(callId, {
            callId,
            toolName,
            ...(toolName === 'tool_call' &&
            typeof args['name'] === 'string' &&
            args['name'].trim()
              ? { resolvedToolName: args['name'].trim() }
              : {}),
            sourceRecordId: record.uuid,
            ...(record.timestamp ? { sourceTimestamp: record.timestamp } : {}),
            ...recorded,
          });
        }
      }
      if (!recognized && !('functionResponse' in part)) {
        this.report(
          'unknown_record_or_part',
          'Skipped an unknown transcript message part.',
          record.uuid,
          `message.parts[${partIndex}]`,
        );
      }
    }
  }

  private *projectToolResult(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const result = isObjectRecord(record.toolCallResult)
      ? record.toolCallResult
      : undefined;
    const toolName = extractToolName(record);
    if (!toolName) {
      this.report(
        'malformed_part',
        'A transcript tool result has no tool name.',
        record.uuid,
        'message.parts',
      );
    }
    const explicitCallId = extractToolResultCallId(record, result);
    const pending = explicitCallId
      ? this.findPendingCall(explicitCallId, toolName)
      : undefined;
    // A page can start at a result, and todo_write starts are intentionally omitted.
    if (explicitCallId && !pending && toolName && toolName !== 'todo_write') {
      const unresolved = [...this.pendingToolCalls.values()].some(
        (call) => call.rawCallId === explicitCallId,
      );
      this.report(
        'ambiguous_tool_call_correlation',
        'No unique pending tool call for this recorded result.',
        record.uuid,
        undefined,
        unresolved,
      );
    }
    const callId = explicitCallId
      ? (pending?.callId ?? this.allocateToolCallId(explicitCallId))
      : this.correlateResultCallId(toolName, record.uuid);
    const closed = this.pendingToolCalls.get(callId);
    if (
      this.options.includeTiming &&
      closed?.rawCallId &&
      this.ambiguousTimingIds !== true
    ) {
      this.ambiguousTimingIds.add(closed.rawCallId);
      if (
        closed.rawCallId.length > MAX_AMBIGUOUS_ID_LENGTH ||
        this.ambiguousTimingIds.size > MAX_AMBIGUOUS_IDS
      ) {
        this.ambiguousTimingIds = true;
      }
    }
    this.pendingToolCalls.delete(callId);

    const resultDisplay = result?.['resultDisplay'];
    if (toolName === 'todo_write') {
      const plan = extractTranscriptTodoPlan(resultDisplay);
      if (plan) {
        yield emit(
          createTranscriptPlanUpdate(plan.todos, this.usage, {
            ...meta,
            planToolCallId: callId,
            todoPlanId: plan.planId,
            ...(plan.sessionWorkflow
              ? {
                  extra: {
                    ...meta.extra,
                    qwenSessionWorkflow: true,
                  },
                }
              : {}),
          }),
        );
      }
      return;
    }

    yield emit(
      createTranscriptToolCallResultUpdate({
        toolName,
        callId,
        success:
          result?.['status'] === undefined
            ? !result?.['error']
            : result['status'] === 'success' && !result['error'],
        errorMessage: extractErrorMessage(result?.['error']),
        message: record.message?.parts,
        resultDisplay,
        artifacts: Array.isArray(result?.['artifacts'])
          ? result['artifacts']
          : undefined,
        contentPrefix: this.buildToolResultContentPrefix(
          resultDisplay,
          record.uuid,
        ),
        // The live wire stamps `_meta.agent` on the AgentTool call from
        // `SubAgentTracker`; persistence keeps only the `subagentName` in the
        // `task_execution` display, so rebuild the root-parented identity
        // here to keep a reloaded session attributable.
        ...(isTaskExecutionDisplay(resultDisplay)
          ? { agent: agentIdentityFromTaskExecution(resultDisplay) }
          : {}),
        ...meta,
        ...(result?.['status'] === 'cancelled' && toolName.startsWith('mcp__')
          ? { extra: { ...meta.extra, wasCancelled: true } }
          : {}),
      }),
    );

    if (isTaskExecutionDisplay(resultDisplay)) {
      const usage = usageFromTaskExecution(resultDisplay);
      if (Object.keys(usage).length > 0) {
        this.addUsage(usage);
        yield emit(
          createTranscriptUsageUpdate(usage, {
            ...meta,
            extra: { ...meta.extra, parentToolCallId: callId },
          }),
        );
      }
    }
  }

  private *projectSystemRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
    isRewindRebind: boolean,
  ): Iterable<TranscriptReplayEmission> {
    if (record.subtype === 'ui_telemetry') {
      // Emitted in place, at the telemetry record's own position, rather than
      // attached to the assistant record it describes. A backward page may
      // start exactly at that assistant record, which would strand its
      // `api_response` record on the older page, and backward pages replay
      // with no carried state. Stateless frames survive any page split; the
      // client pairs them across its own contiguous event window.
      if (!this.options.includeTiming) return;
      const payload = record.systemPayload;
      const uiEvent = isObjectRecord(payload) ? payload['uiEvent'] : undefined;
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'hook_lifecycle'
      ) {
        const lifecycle = parseHookLifecycle(uiEvent);
        if (lifecycle)
          yield emit(createTranscriptHookLifecycleUpdate(lifecycle, meta));
        return;
      }
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'request_lifecycle'
      ) {
        const lifecycle = parseExecutionLifecycle(uiEvent);
        if (lifecycle)
          yield emit(createTranscriptExecutionLifecycleUpdate(lifecycle, meta));
        return;
      }
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'tool_lifecycle'
      ) {
        const lifecycle = parseToolLifecycle(uiEvent);
        if (lifecycle) {
          let callId = lifecycle.callId;
          if (!lifecycle.subagentId) {
            const candidates = [...this.pendingToolCalls.values()].filter(
              (pending) =>
                (pending.rawCallId ?? pending.callId) === lifecycle.callId &&
                (pending.toolName === lifecycle.toolName ||
                  pending.resolvedToolName === lifecycle.toolName),
            );
            const pending =
              candidates.find(
                (item) =>
                  item.toolLifecycleExecutionId === lifecycle.executionId,
              ) ??
              candidates.find(
                (item) => item.toolLifecycleExecutionId === undefined,
              );
            if (pending) {
              callId = pending.callId;
              this.pendingToolCalls.set(callId, {
                ...pending,
                toolLifecycleExecutionId: lifecycle.executionId,
              });
            }
          }
          yield emit({
            ...createTranscriptToolLifecycleUpdate(lifecycle, meta),
            toolCallId: callId,
          } as SessionUpdate);
        }
        return;
      }
      const timing = parseTelemetryTiming(record.systemPayload);
      if (!timing) return;
      yield emit(
        createTranscriptTimingUpdate(this.resolveTimingCallId(timing), meta),
      );
      return;
    }
    if (record.subtype === 'turn_result') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      const cancelledAt = finiteNumber(payload?.['cancelledAt']);
      const startedAt = finiteNumber(payload?.['startedAt']);
      const promptId = payload?.['promptId'];
      if (
        payload?.['state'] !== 'cancelled' ||
        cancelledAt === undefined ||
        typeof promptId !== 'string' ||
        !promptId ||
        (payload['startedAt'] !== undefined && startedAt === undefined)
      )
        return;
      const elapsedMs = Math.max(0, cancelledAt - (startedAt ?? cancelledAt));
      if (!Number.isFinite(elapsedMs)) return;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: '',
          ...meta,
          extra: {
            [META_KEYS.discreteMessage]: true,
            promptCancelled: {
              promptId,
              cancelledAt,
              elapsedMs,
              ...(payload['cancelReason'] === 'user' ? { reason: 'user' } : {}),
            },
          },
        }),
      );
      return;
    }
    if (record.subtype === 'background_task_completed') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      if (!payload || typeof payload['displayText'] !== 'string') return;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: payload['displayText'],
          ...meta,
          extra: {
            source: 'background_task_completed',
            [META_KEYS.discreteMessage]: true,
            ...(isObjectRecord(payload['backgroundTask'])
              ? { backgroundTask: payload['backgroundTask'] }
              : {}),
          },
        }),
      );
      return;
    }
    if (record.subtype === 'agent_session_ready') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      if (
        typeof payload?.['callId'] !== 'string' ||
        payload['callId'].length === 0 ||
        typeof payload['subagentSessionReady'] !== 'boolean'
      ) {
        this.report(
          'malformed_agent_session_ready',
          'Skipped a malformed subagent session readiness record.',
          record.uuid,
          'systemPayload',
        );
        return;
      }
      const agents = [...this.pendingToolCalls.values()].filter(
        (pending) =>
          (pending.rawCallId ?? pending.callId) === payload['callId'] &&
          pendingBuiltinName(pending) === ToolNames.AGENT,
      );
      if (agents.length > 1) {
        this.report(
          'ambiguous_tool_call_correlation',
          'Skipped subagent readiness matching multiple pending Agent calls.',
          record.uuid,
          'systemPayload.callId',
        );
        return;
      }
      const [pending] = agents;
      if (!pending) {
        this.report(
          'orphan_agent_session_ready',
          'Skipped subagent readiness without a matching pending tool call.',
          record.uuid,
          'systemPayload.callId',
        );
        return;
      }
      yield emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: pending.callId,
        _meta: buildUpdateMeta({
          ...meta,
          extra: {
            subagentSessionReady: payload['subagentSessionReady'],
          },
        }),
      });
      return;
    }
    if (record.subtype === 'goal_state') {
      const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
      if (!payload) {
        this.report(
          'malformed_goal_state',
          'Skipped a malformed Goal state transcript record.',
          record.uuid,
          'systemPayload',
        );
        return;
      }
      const bookkeepingOnly = isGoalCheckpointBookkeepingRecord({
        cause: payload.cause,
        previousCause: this.goalCause,
        previous: this.goalState,
        next: payload.snapshot,
      });
      const goalStatus = projectGoalCard(payload, this.goalState?.goal ?? null);
      const goalControlCommand = projectGoalControlCommand(
        payload.cause,
        payload.snapshot,
      );
      this.goalState = payload.snapshot;
      this.goalCause = payload.cause;
      if (bookkeepingOnly) return;
      if (goalControlCommand) {
        yield emit(
          createTranscriptMessageUpdate({
            role: 'user',
            text: goalControlCommand,
            ...meta,
            extra: {
              source: 'goal_control',
              [META_KEYS.recordId]: record.uuid,
            },
          }),
        );
      }
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: '',
          ...meta,
          extra: {
            goalState: payload.snapshot,
            goalStatus,
            [META_KEYS.recordId]: record.uuid,
          },
        }),
      );
      return;
    }
    if (record.subtype === 'chat_compression') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      const info = isObjectRecord(payload?.['info'])
        ? payload['info']
        : undefined;
      if (
        !info ||
        info['compressionStatus'] !== CompressionStatus.COMPRESSED ||
        info['triggerReason'] === 'manual'
      ) {
        return;
      }
      const originalTokenCount = info['originalTokenCount'];
      const newTokenCount = info['newTokenCount'];
      if (
        typeof originalTokenCount !== 'number' ||
        !Number.isInteger(originalTokenCount) ||
        originalTokenCount < 0 ||
        typeof newTokenCount !== 'number' ||
        !Number.isInteger(newTokenCount) ||
        newTokenCount < 0
      ) {
        return;
      }
      const originalTokenCountIsEstimated =
        info['originalTokenCountIsEstimated'] === true;
      const newTokenCountIsEstimated =
        info['newTokenCountIsEstimated'] === true;
      const warning =
        typeof info['warning'] === 'string' && info['warning'].length > 0
          ? info['warning']
          : undefined;
      const fromText = `${originalTokenCountIsEstimated ? '~' : ''}${originalTokenCount}`;
      const toText = `${newTokenCountIsEstimated ? '~' : ''}${newTokenCount}`;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text:
            `Context compressed (${fromText} -> ${toText}).` +
            (warning ? `  \n⚠️ ${warning}` : ''),
          ...meta,
          extra: {
            [META_KEYS.discreteMessage]: true,
            source: 'chat_compression',
            contextCompression: {
              phase: 'done',
              originalTokenCount,
              newTokenCount,
              originalTokenCountIsEstimated,
              newTokenCountIsEstimated,
              ...(warning ? { warning } : {}),
            },
          },
        }),
      );
      return;
    }
    if (record.subtype === 'session_model') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      const modelId =
        typeof payload?.['modelId'] === 'string'
          ? payload['modelId'].trim()
          : '';
      if (!modelId) return;
      const readNonEmpty = (value: unknown): string | undefined =>
        typeof value === 'string' && value.trim() ? value.trim() : undefined;
      const explicitPrevModel = readNonEmpty(payload?.['previousModelId']);
      const explicitPrevEffort = readNonEmpty(
        payload?.['previousReasoningEffort'],
      );
      const explicitNextEffort = readNonEmpty(payload?.['nextReasoningEffort']);
      const recordedEffort = readNonEmpty(payload?.['reasoningEffort']);
      const effectivePrevModel =
        explicitPrevModel ??
        (this.hasConversationContent && !isRewindRebind
          ? this.lastModelId
          : undefined);
      if (
        this.hasConversationContent &&
        !isRewindRebind &&
        effectivePrevModel &&
        effectivePrevModel !== modelId
      ) {
        yield emit(
          createTranscriptMessageUpdate({
            role: 'assistant',
            text: `Model switched: ${modelId}`,
            ...meta,
            extra: {
              [META_KEYS.discreteMessage]: true,
              source: 'model_change',
              modelChange: {
                previousModelId: effectivePrevModel,
                modelId,
              },
            },
          }),
        );
      }
      if (
        this.hasConversationContent &&
        !isRewindRebind &&
        explicitNextEffort &&
        explicitNextEffort !== explicitPrevEffort
      ) {
        yield emit(
          createTranscriptMessageUpdate({
            role: 'assistant',
            text: explicitPrevEffort
              ? `Thinking Effort: ${explicitPrevEffort} → ${explicitNextEffort}`
              : `Thinking Effort: ${explicitNextEffort}`,
            ...meta,
            extra: {
              [META_KEYS.discreteMessage]: true,
              source: 'reasoning_effort_change',
              reasoningEffortChange: {
                ...(explicitPrevEffort ? { previous: explicitPrevEffort } : {}),
                next: explicitNextEffort,
              },
            },
          }),
        );
      } else if (
        !explicitPrevModel &&
        !isRewindRebind &&
        this.hasConversationContent &&
        this.lastModelId === modelId &&
        (this.hasRecordedSessionModel || recordedEffort !== undefined) &&
        recordedEffort !== this.lastReasoningEffort
      ) {
        const nextEffort = recordedEffort ?? 'default';
        const prevEffort = this.lastReasoningEffort;
        if (nextEffort !== prevEffort) {
          yield emit(
            createTranscriptMessageUpdate({
              role: 'assistant',
              text: prevEffort
                ? `Thinking Effort: ${prevEffort} → ${nextEffort}`
                : `Thinking Effort: ${nextEffort}`,
              ...meta,
              extra: {
                [META_KEYS.discreteMessage]: true,
                source: 'reasoning_effort_change',
                reasoningEffortChange: {
                  ...(prevEffort ? { previous: prevEffort } : {}),
                  next: nextEffort,
                },
              },
            }),
          );
        }
      }
      this.lastModelId = modelId;
      this.lastReasoningEffort = explicitNextEffort ?? recordedEffort;
      this.hasRecordedSessionModel = true;
      return;
    }
    if (record.subtype !== 'slash_command') return;
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    if (payload?.['phase'] !== 'result') return;
    const items = Array.isArray(payload['outputHistoryItems'])
      ? payload['outputHistoryItems']
      : [];
    for (const item of items) {
      const goalStatus = parseTranscriptGoalStatus(item);
      if (goalStatus) {
        if (goalStatus.condition.length === 0) {
          this.report(
            'malformed_part',
            'Skipped replay of a goal card whose condition is empty.',
            record.uuid,
            'systemPayload.outputHistoryItems.goalStatus.condition',
          );
        } else if (goalStatus.kind !== 'checking') {
          yield emit(
            createTranscriptMessageUpdate({
              role: 'assistant',
              text: '',
              ...meta,
              extra: { goalStatus },
            }),
          );
        }
        continue;
      }
      if (!isObjectRecord(item) || typeof item['text'] !== 'string') continue;
      const contextCompression = isObjectRecord(item['contextCompression'])
        ? item['contextCompression']
        : undefined;
      const contextCompressionNotice = isObjectRecord(
        item['contextCompressionNotice'],
      )
        ? item['contextCompressionNotice']
        : undefined;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: item['text'].replace(/\n/g, '  \n'),
          ...meta,
          extra: {
            source: 'slash_command',
            ...(contextCompression ? { contextCompression } : {}),
            // Replayed on its own key, exactly as it was recorded: the folded
            // block keeps both, so the note survives beside the result.
            ...(contextCompressionNotice ? { contextCompressionNotice } : {}),
            ...(Array.isArray(item['sessionArtifacts'])
              ? { sessionArtifacts: item['sessionArtifacts'] }
              : {}),
          },
        }),
      );
    }
  }

  private addUsage(metadata: Readonly<Record<string, unknown>>): void {
    this.usage.promptTokens += finiteNumber(metadata['promptTokenCount']) ?? 0;
    this.usage.candidateTokens +=
      finiteNumber(metadata['candidatesTokenCount']) ?? 0;
    this.usage.cachedTokens +=
      finiteNumber(metadata['cachedContentTokenCount']) ?? 0;
  }

  private correlateResultCallId(toolName: string, recordId: string): string {
    const candidates = [...this.pendingToolCalls.values()].filter(
      (pending) => pending.toolName === toolName,
    );
    if (candidates.length === 1) return candidates[0]!.callId;
    this.report(
      'ambiguous_tool_call_correlation',
      'A tool result could not be matched to exactly one pending tool call.',
      recordId,
    );
    return this.allocateToolCallId(`qwen-replay-tool:${recordId}:result`);
  }

  private findPendingCall(
    recordedId: string,
    toolName: string | undefined,
    forTiming = false,
  ): PendingTranscriptToolCall | undefined {
    // Prefer exact spellings over legacy aliases when calls share a recorded ID.
    let exact: PendingTranscriptToolCall | undefined;
    let alias: PendingTranscriptToolCall | undefined;
    let ambiguousAlias = false;
    for (const pending of this.pendingToolCalls.values()) {
      if ((pending.rawCallId ?? pending.callId) !== recordedId) continue;
      if (forTiming && pending.timingMatched) continue;
      if (
        !toolName ||
        pending.toolName === toolName ||
        pending.resolvedToolName === toolName
      ) {
        // Timing frames consume allocations in order. For results, a rewritten
        // ID alone cannot distinguish two pending calls with the same name.
        if (forTiming || pending.rawCallId === undefined) return pending;
        if (exact) return undefined;
        exact = pending;
        continue;
      }
      const builtin = resolveBuiltinToolName(toolName);
      if (builtin && pendingBuiltinName(pending) === builtin) {
        if (alias && !forTiming && alias.rawCallId !== undefined)
          ambiguousAlias = true;
        alias ??= pending;
      }
    }
    return exact ?? (ambiguousAlias ? undefined : alias);
  }

  private allocateToolCallId(candidate: string): string {
    if (!this.usedToolCallIds.has(candidate)) {
      this.usedToolCallIds.add(candidate);
      return candidate;
    }
    let occurrence = 2;
    while (this.usedToolCallIds.has(`${candidate}:${occurrence}`)) {
      occurrence += 1;
    }
    const id = `${candidate}:${occurrence}`;
    this.usedToolCallIds.add(id);
    return id;
  }

  /**
   * Re-point a tool timing frame at the call id the tool_call update actually
   * went out with. `allocateToolCallId` rewrites ids that collide within a
   * replay, keeping the recorded one as `rawCallId`; telemetry records the raw
   * one. The owning pending entry is still open here, because a tool's
   * telemetry record is written after its assistant record and before its
   * result. A subagent's tool never has a pending entry in this machine, so
   * its id passes through untouched.
   *
   * When one recorded id was allocated more than once, the candidates are
   * consumed in allocation order — the map preserves insertion order — so the
   * first telemetry record naming it takes the first allocation rather than
   * every record collapsing onto the rewritten one.
   *
   * Two guards keep a subagent's tool from claiming a main-session call.
   * `logToolCall` attaches no subagent identity, so a subagent's tool
   * telemetry is indistinguishable by id alone — only its prompt id says it
   * came from a subagent, and this machine holds no pending entry for a
   * subagent's own calls. A provider that reuses `call_0` on every response
   * would otherwise let the first tool inside an Agent call claim the Agent
   * call itself, permanently, via `timingMatched`. The tool name has to agree
   * for the same reason.
   */
  private resolveTimingCallId(
    timing: TranscriptTimingMeta,
  ): TranscriptTimingMeta {
    if (timing.kind !== 'tool' || timing.callId === undefined) return timing;
    if (timing.subagentId || isSubagentPromptId(timing.promptId)) return timing;
    const pending = this.findPendingCall(timing.callId, timing.toolName, true);
    if (!pending) {
      // After a reused id closes, a late sample cannot safely name the first call.
      if (
        this.ambiguousTimingIds !== true &&
        !this.ambiguousTimingIds.has(timing.callId)
      )
        return timing;
      const { callId: _callId, ...unpaired } = timing;
      return unpaired;
    }
    this.pendingToolCalls.set(pending.callId, {
      ...pending,
      timingMatched: true,
    });
    return { ...timing, callId: pending.callId };
  }

  private resolveToolMetadata(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    recordId: string,
  ): TranscriptReplayToolMetadata {
    try {
      return (
        this.options.presentation?.resolveToolMetadata(toolName, args) ??
        fallbackToolMetadata(toolName, args)
      );
    } catch {
      this.report(
        'presentation_fallback',
        'Tool presentation metadata fell back to deterministic defaults.',
        recordId,
        undefined,
        false,
      );
      return fallbackToolMetadata(toolName, args);
    }
  }

  private formatGap(gap: TranscriptReplayGapInput): string {
    try {
      return (
        this.options.presentation?.formatHistoryGap(gap) ??
        'Some earlier messages are unavailable because the saved history is incomplete.'
      );
    } catch {
      this.report(
        'presentation_fallback',
        'History gap presentation fell back to deterministic defaults.',
        gap.childUuid,
        undefined,
        false,
      );
      return 'Some earlier messages are unavailable because the saved history is incomplete.';
    }
  }

  private buildToolResultContentPrefix(
    resultDisplay: unknown,
    recordId: string,
  ): readonly ToolCallContent[] {
    try {
      return (
        this.options.presentation?.buildToolResultContentPrefix?.(
          resultDisplay,
        ) ?? defaultToolResultContentPrefix(resultDisplay)
      );
    } catch {
      this.report(
        'presentation_fallback',
        'Tool result content presentation fell back to deterministic defaults.',
        recordId,
        undefined,
        false,
      );
      return defaultToolResultContentPrefix(resultDisplay);
    }
  }

  private report(
    code: string,
    message: string,
    recordId?: string,
    path?: string,
    affectsCompleteness = true,
  ): void {
    this.options.onDiagnostic?.({
      code,
      severity: affectsCompleteness ? 'warning' : 'info',
      message,
      affectsCompleteness,
      ...(recordId ? { recordId } : {}),
      ...(path ? { path } : {}),
    });
  }
}

function withTranscriptSegmentId(
  update: SessionUpdate,
  segmentId: string,
): SessionUpdate {
  const record = update as unknown as Record<string, unknown>;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  const transcript = meta?.[META_KEYS.transcript];
  return {
    ...record,
    _meta: {
      ...(meta ?? {}),
      [META_KEYS.transcript]: {
        ...(isObjectRecord(transcript) ? transcript : {}),
        segmentId,
      },
    },
  } as unknown as SessionUpdate;
}

function hasExplicitTranscriptSegmentId(update: SessionUpdate): boolean {
  const meta = (update as unknown as Record<string, unknown>)['_meta'];
  const transcript = isObjectRecord(meta)
    ? meta[META_KEYS.transcript]
    : undefined;
  return (
    isObjectRecord(transcript) &&
    typeof transcript['segmentId'] === 'string' &&
    transcript['segmentId'].length > 0
  );
}

function transcriptSegmentLane(update: SessionUpdate): string | undefined {
  const record = update as unknown as Record<string, unknown>;
  const kind = record['sessionUpdate'];
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  const parentToolCallId =
    typeof meta?.['parentToolCallId'] === 'string'
      ? meta['parentToolCallId']
      : 'root';
  if (
    kind === 'user_message_chunk' ||
    kind === 'agent_message_chunk' ||
    kind === 'agent_thought_chunk'
  ) {
    const content = isObjectRecord(record['content'])
      ? record['content']
      : undefined;
    const contentType =
      typeof content?.['type'] === 'string' ? content['type'] : undefined;
    if (!contentType) return undefined;
    if (
      contentType === 'text' &&
      (typeof content?.['text'] !== 'string' || content['text'].length === 0)
    ) {
      return undefined;
    }
    return `${String(kind)}:${contentType}:${parentToolCallId}`;
  }
  if (kind === 'shell_output' || kind === 'tool_output') {
    const source = typeof meta?.['source'] === 'string' ? meta['source'] : '';
    const stream = typeof record['stream'] === 'string' ? record['stream'] : '';
    return `${String(kind)}:${source}:${stream}`;
  }
  return undefined;
}

function isTranscriptSegmentBoundary(update: SessionUpdate): boolean {
  const record = update as unknown as Record<string, unknown>;
  const kind = record['sessionUpdate'];
  return (
    typeof kind === 'string' &&
    kind !== 'agent_message_chunk' &&
    kind !== 'agent_thought_chunk' &&
    kind !== 'user_message_chunk'
  );
}

function isTranscriptDiscreteMessage(update: SessionUpdate): boolean {
  const record = update as unknown as Record<string, unknown>;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  return meta?.[META_KEYS.discreteMessage] === true;
}

function projectGoalControlCommand(
  cause: GoalStateCause,
  snapshot: GoalSnapshotV2,
): string | undefined {
  switch (cause) {
    case 'create':
    case 'replace':
      return snapshot.goal ? `/goal ${snapshot.goal.objective}` : undefined;
    case 'edit':
      return snapshot.goal
        ? `/goal edit ${snapshot.goal.objective}`
        : undefined;
    case 'pause':
      // Only a pause the user typed replays as the user typing it. The
      // runtime writes `pause` records of its own -- the no-progress bound
      // stops an idle Goal with no one at the keyboard -- and attributing
      // those to the user would assert the opposite of what happened. The
      // paused card that follows carries `lastReason` either way. A record
      // written before pauses carried reasons keeps the historical
      // projection.
      return snapshot.goal?.lastReason === undefined ||
        snapshot.goal.lastReason === GOAL_PAUSE_REASON_COMMAND
        ? `/goal ${cause}`
        : undefined;
    case 'resume':
    case 'clear':
      return `/goal ${cause}`;
    case 'turn_finished':
    case 'checkpoint':
    case 'verifier_accept':
    case 'verifier_reject':
    case 'complete':
    case 'blocked':
    case 'usage_limited':
    case 'migrated':
      return undefined;
    default:
      return assertNever(cause);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported Goal state cause: ${String(value)}`);
}

function parseTranscriptGoalStatus(
  value: unknown,
): TranscriptGoalStatus | undefined {
  if (!isObjectRecord(value) || value['type'] !== 'goal_status') {
    return undefined;
  }
  const kind = value['kind'];
  const condition = value['condition'];
  if (
    typeof kind !== 'string' ||
    !TRANSCRIPT_GOAL_STATUS_KINDS.has(kind) ||
    typeof condition !== 'string'
  ) {
    return undefined;
  }

  const iterations = finiteNumber(value['iterations']);
  const setAt = finiteNumber(value['setAt']);
  const durationMs = finiteNumber(value['durationMs']);
  const lastReason =
    typeof value['lastReason'] === 'string' ? value['lastReason'] : undefined;
  return {
    kind,
    condition,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(setAt !== undefined ? { setAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
}

function defaultToolResultContentPrefix(
  resultDisplay: unknown,
): readonly ToolCallContent[] {
  if (
    !isObjectRecord(resultDisplay) ||
    resultDisplay['type'] !== 'vision_bridge_notice' ||
    typeof resultDisplay['summary'] !== 'string' ||
    typeof resultDisplay['notice'] !== 'string'
  ) {
    return [];
  }
  return [
    {
      type: 'content',
      content: {
        type: 'text',
        text: `${resultDisplay['summary']}\n${resultDisplay['notice']}`,
      },
    },
  ];
}

function parseInitialState(
  value: TranscriptReplayMachineOptions['initialState'],
  onDiagnostic: TranscriptReplayMachineOptions['onDiagnostic'],
): TranscriptReplayStateV1 {
  const empty: TranscriptReplayStateV1 = {
    v: 1,
    pendingToolCalls: [],
    cumulativeUsage: emptyUsage(),
  };
  if (value === undefined) return empty;
  if (!isObjectRecord(value)) {
    throw new TypeError('Invalid transcript replay state.');
  }
  if ('v' in value && value['v'] !== 1) {
    throw new TypeError('Unsupported transcript replay state version.');
  }
  const rawPending = Array.isArray(value['pendingToolCalls'])
    ? value['pendingToolCalls']
    : [];
  const pendingToolCalls = rawPending.flatMap(
    (pending): PendingTranscriptToolCall[] => {
      if (
        !isObjectRecord(pending) ||
        typeof pending['callId'] !== 'string' ||
        typeof pending['toolName'] !== 'string' ||
        typeof pending['sourceRecordId'] !== 'string'
      ) {
        onDiagnostic?.({
          code: 'invalid_replay_state',
          severity: 'warning',
          message: 'Dropped a malformed pending tool call from replay state.',
          affectsCompleteness: true,
        });
        return [];
      }
      return [
        {
          callId: pending['callId'],
          toolName: pending['toolName'],
          ...(typeof pending['resolvedToolName'] === 'string'
            ? { resolvedToolName: pending['resolvedToolName'] }
            : {}),
          sourceRecordId: pending['sourceRecordId'],
          ...(typeof pending['sourceTimestamp'] === 'string'
            ? { sourceTimestamp: pending['sourceTimestamp'] }
            : {}),
          // Dropping these would make a timing frame that arrives on a later
          // page resolve against the recorded id instead of the allocated one.
          ...(typeof pending['rawCallId'] === 'string'
            ? { rawCallId: pending['rawCallId'] }
            : {}),
          ...(typeof pending['toolLifecycleExecutionId'] === 'string' &&
          pending['toolLifecycleExecutionId'].length > 0
            ? { toolLifecycleExecutionId: pending['toolLifecycleExecutionId'] }
            : {}),
          ...(pending['timingMatched'] === true
            ? { timingMatched: true as const }
            : {}),
        },
      ];
    },
  );
  const rawUsage: unknown = value.cumulativeUsage;
  const usage: Record<string, unknown> = isObjectRecord(rawUsage)
    ? rawUsage
    : {};
  const validUsage =
    finiteNumber(usage['promptTokens']) !== undefined &&
    finiteNumber(usage['cachedTokens']) !== undefined &&
    finiteNumber(usage['candidateTokens']) !== undefined &&
    finiteNumber(usage['apiTimeMs']) !== undefined;
  if (!validUsage) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Reset invalid cumulative usage in transcript replay state.',
      affectsCompleteness: true,
    });
  }
  const rawGoalState = value['goalState'];
  const goalState =
    rawGoalState === undefined ? undefined : parseGoalSnapshotV2(rawGoalState);
  if (rawGoalState !== undefined && !goalState) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Dropped a malformed Goal state from replay state.',
      affectsCompleteness: true,
    });
  }
  const rawGoalCause = value['goalCause'];
  const goalCause =
    rawGoalCause === undefined ? undefined : parseGoalStateCause(rawGoalCause);
  if (rawGoalCause !== undefined && !goalCause) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Dropped a malformed Goal cause from replay state.',
      affectsCompleteness: true,
    });
  }
  const ids = value['ambiguousTimingIds'];
  return {
    v: 1,
    ...(ids !== undefined
      ? {
          ambiguousTimingIds:
            Array.isArray(ids) &&
            ids.length <= MAX_AMBIGUOUS_IDS &&
            ids.every(
              (id) =>
                typeof id === 'string' && id.length <= MAX_AMBIGUOUS_ID_LENGTH,
            )
              ? ids
              : (true as const),
        }
      : {}),
    pendingToolCalls,
    cumulativeUsage: validUsage
      ? {
          promptTokens: usage['promptTokens'] as number,
          cachedTokens: usage['cachedTokens'] as number,
          candidateTokens: usage['candidateTokens'] as number,
          apiTimeMs: usage['apiTimeMs'] as number,
        }
      : emptyUsage(),
    ...(goalState ? { goalState } : {}),
    ...(goalCause ? { goalCause } : {}),
    ...(value['hasConversationContent'] === true
      ? { hasConversationContent: true }
      : {}),
    ...(typeof value['lastModelId'] === 'string' && value['lastModelId'].trim()
      ? { lastModelId: value['lastModelId'] }
      : {}),
    ...(typeof value['lastReasoningEffort'] === 'string' &&
    value['lastReasoningEffort'].trim()
      ? { lastReasoningEffort: value['lastReasoningEffort'] }
      : {}),
    ...(value['hasRecordedSessionModel'] === true
      ? { hasRecordedSessionModel: true }
      : {}),
    ...(value['rewindRebindActive'] === true
      ? { rewindRebindActive: true }
      : {}),
  };
}

function emptyUsage(): TranscriptReplayUsageState {
  return {
    promptTokens: 0,
    cachedTokens: 0,
    candidateTokens: 0,
    apiTimeMs: 0,
  };
}

function fallbackToolMetadata(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): TranscriptReplayToolMetadata {
  const description =
    typeof args['description'] === 'string' ? args['description'].trim() : '';
  return {
    title: description ? `${toolName}: ${description}` : toolName,
    locations: [],
    kind: 'other',
  };
}

function resolveToolProvenance(toolName: string): {
  provenance: 'builtin' | 'mcp';
  serverId?: string;
} {
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    if (parts.length >= 3 && parts[1]) {
      return { provenance: 'mcp', serverId: parts[1] };
    }
  }
  return { provenance: 'builtin' };
}

function buildToolResultContent(
  options: TranscriptToolCallResultOptions,
): ToolCallContent[] {
  const prefix = [...(options.contentPrefix ?? [])];
  const diff = extractDiffContent(options.resultDisplay);
  if (diff) return [...prefix, diff];
  if (options.errorMessage) {
    return [
      ...prefix,
      {
        type: 'content',
        content: { type: 'text', text: options.errorMessage },
      },
    ];
  }
  const content: ToolCallContent[] = [...prefix];
  for (const part of options.message ?? []) {
    if (!isObjectRecord(part)) continue;
    if (typeof part['text'] === 'string' && part['text']) {
      content.push({
        type: 'content',
        content: { type: 'text', text: part['text'] },
      });
    }
    const response = isObjectRecord(part['functionResponse'])
      ? part['functionResponse']
      : undefined;
    const payload =
      response && isObjectRecord(response['response'])
        ? response['response']
        : undefined;
    if (!payload) continue;
    try {
      const output = payload['output'];
      const error = payload['error'];
      const text =
        typeof output === 'string'
          ? output
          : typeof error === 'string'
            ? error
            : JSON.stringify(payload);
      content.push({
        type: 'content',
        content: { type: 'text', text },
      });
    } catch {
      // A non-serializable result has no safe text representation.
    }
  }
  return content;
}

function extractDiffContent(resultDisplay: unknown): ToolCallContent | null {
  if (!isObjectRecord(resultDisplay)) return null;
  if (!('fileName' in resultDisplay) || !('newContent' in resultDisplay)) {
    return null;
  }
  if (isTruncatedSessionDiffDisplay(resultDisplay)) {
    return {
      type: 'content',
      content: {
        type: 'text',
        text: buildTruncatedDiffPreviewText(resultDisplay),
      },
    };
  }
  return {
    type: 'diff',
    path:
      typeof resultDisplay['filePath'] === 'string'
        ? resultDisplay['filePath']
        : typeof resultDisplay['fileName'] === 'string'
          ? resultDisplay['fileName']
          : '',
    oldText:
      typeof resultDisplay['originalContent'] === 'string'
        ? resultDisplay['originalContent']
        : '',
    newText:
      typeof resultDisplay['newContent'] === 'string'
        ? resultDisplay['newContent']
        : '',
  };
}

function isTruncatedSessionDiffDisplay(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return (
    isObjectRecord(value) &&
    value['truncatedForSession'] === true &&
    'fileName' in value &&
    'newContent' in value
  );
}

function buildTruncatedDiffPreviewText(
  display: Readonly<Record<string, unknown>>,
): string {
  const fileName =
    typeof display['fileName'] === 'string'
      ? display['fileName']
      : 'the edited file';
  const fileDiffLength =
    typeof display['fileDiffLength'] === 'number'
      ? ` Original fileDiff length: ${display['fileDiffLength']} chars.`
      : '';
  return display['fileDiffTruncated'] === true
    ? `Full diff omitted from saved session history for ${fileName}.${fileDiffLength}`
    : `Saved session preview only for ${fileName}; full original and new file contents are unavailable.`;
}

function extractToolName(record: TranscriptRecordInput): string {
  for (const part of record.message?.parts ?? []) {
    if (!isObjectRecord(part) || !isObjectRecord(part['functionResponse'])) {
      continue;
    }
    const name = part['functionResponse']['name'];
    if (typeof name === 'string') return name;
  }
  return '';
}

function extractToolResultCallId(
  record: TranscriptRecordInput,
  result: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (typeof result?.['callId'] === 'string' && result['callId'].length > 0) {
    return result['callId'];
  }
  for (const part of record.message?.parts ?? []) {
    if (!isObjectRecord(part) || !isObjectRecord(part['functionResponse'])) {
      continue;
    }
    const id = part['functionResponse']['id'];
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

function extractTodoPlanFromDisplay(value: unknown): TranscriptTodoPlan | null {
  if (isObjectRecord(value) && value['type'] === 'todo_list') {
    return Array.isArray(value['todos'])
      ? {
          ...(typeof value['planId'] === 'string'
            ? { planId: value['planId'] }
            : {}),
          ...(value['sessionWorkflow'] === true
            ? { sessionWorkflow: true }
            : {}),
          todos: normalizeTodos(value['todos']),
        }
      : null;
  }
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObjectRecord(parsed) &&
      parsed['type'] === 'todo_list' &&
      Array.isArray(parsed['todos'])
      ? {
          ...(typeof parsed['planId'] === 'string'
            ? { planId: parsed['planId'] }
            : {}),
          ...(parsed['sessionWorkflow'] === true
            ? { sessionWorkflow: true }
            : {}),
          todos: normalizeTodos(parsed['todos']),
        }
      : null;
  } catch {
    return null;
  }
}

function normalizeTodos(values: readonly unknown[]): TranscriptTodoItem[] {
  return values.flatMap((value): TranscriptTodoItem[] => {
    if (!isObjectRecord(value) || typeof value['content'] !== 'string')
      return [];
    const status = value['status'];
    if (
      status !== 'pending' &&
      status !== 'in_progress' &&
      status !== 'completed'
    ) {
      return [];
    }
    return [
      {
        ...(typeof value['id'] === 'string' ? { id: value['id'] } : {}),
        content: value['content'],
        status,
        ...(Array.isArray(value['blockedBy']) &&
        value['blockedBy'].every((dependency) => typeof dependency === 'string')
          ? { blockedBy: value['blockedBy'] as string[] }
          : {}),
      },
    ];
  });
}

function agentIdentityFromTaskExecution(
  display: Record<string, unknown>,
): { agentName: string; depth: number; kind: 'subagent' } | undefined {
  const subagentName = display['subagentName'];
  if (typeof subagentName !== 'string' || subagentName.length === 0) {
    return undefined;
  }
  // `executionMode` separates a validated name from the raw model-supplied
  // `subagent_type` (`buildSpawnBlockedResult` sets neither), but it is written
  // by rejection paths too — worktree-provisioning failure and the foreground
  // model-slot cancel both persist it for a subagent whose session never
  // registered. `subagentSessionReady` is the positive evidence that a session
  // existed, so a mode-shaped display without it stays unattributed rather
  // than minting an identity the live wire never stamped.
  const executionMode = display['executionMode'];
  if (executionMode === 'foreground' || executionMode === 'background') {
    if (display['subagentSessionReady'] !== true) return undefined;
  } else {
    // Positive allowlist. A persisted record may come from a truncated or
    // older writer, so an absent or non-string status is not evidence that
    // anything ran; a negative allowlist would mint on exactly that input.
    const status = display['status'];
    if (
      typeof status !== 'string' ||
      (status !== 'completed' &&
        status !== 'running' &&
        status !== 'background' &&
        status !== 'cancelled')
    ) {
      return undefined;
    }
  }
  if (!SUBAGENT_NAME_PATTERN.test(subagentName)) return undefined;
  // A persisted `task_execution` carries no lineage beyond its own type name,
  // so replay can only ever rebuild the root-parented form; nested identity
  // still requires the live wire.
  return { agentName: `/root/${subagentName}`, depth: 1, kind: 'subagent' };
}
function isTaskExecutionDisplay(
  value: unknown,
): value is Record<string, unknown> {
  return isObjectRecord(value) && value['type'] === 'task_execution';
}

function usageFromTaskExecution(
  display: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const summary = isObjectRecord(display['executionSummary'])
    ? display['executionSummary']
    : undefined;
  if (!summary) return {};
  return {
    ...(finiteNumber(summary['inputTokens']) !== undefined
      ? { promptTokenCount: summary['inputTokens'] }
      : {}),
    ...(finiteNumber(summary['outputTokens']) !== undefined
      ? { candidatesTokenCount: summary['outputTokens'] }
      : {}),
    ...(finiteNumber(summary['thoughtTokens']) !== undefined
      ? { thoughtsTokenCount: summary['thoughtTokens'] }
      : {}),
    ...(finiteNumber(summary['cachedTokens']) !== undefined
      ? { cachedContentTokenCount: summary['cachedTokens'] }
      : {}),
    ...(finiteNumber(summary['totalTokens']) !== undefined
      ? { totalTokenCount: summary['totalTokens'] }
      : {}),
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function extractErrorMessage(value: unknown): string | undefined {
  if (value instanceof Error) return value.message;
  if (!isObjectRecord(value)) return undefined;
  return typeof value['message'] === 'string' ? value['message'] : undefined;
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}
