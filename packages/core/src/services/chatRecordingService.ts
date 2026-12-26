/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';
import {
  applyActiveBranchAppend,
  buildIdleHibernationInfo,
  ChatRecordingIdleTrimState,
  findRestoreToolBranchAnchor,
  type ChatRecordingIdleHibernationInfo,
} from './chat-recording-idle-trim.js';
import { recordSessionRecency, sessionRecencyPath } from './session-recency.js';

import { userPromptTimestamp } from './last-user-prompt-time.js';
import { shellResultText } from '../utils/shell-result.js';
import type { SessionSourcesSnapshot } from './session-sources.js';
import type { GeneratedUiStateRecordPayload } from './generated-ui-state.js';
import * as autoMem from '../memory/automatic-memory-policy.js';

import type { Config } from '../config/config.js';
import type { ToolLifecycleRecord } from '../telemetry/tool-lifecycle.js';
import type { RequestLifecycleRecord } from '../telemetry/request-lifecycle.js';
import type { HookLifecycleRecord } from '../telemetry/hook-lifecycle-contract.js';
import {
  backgroundTurnContext,
  type BackgroundNotificationTurn,
} from '../utils/background-turn-context.js';
import {
  createRootAgentToolOwnerResolver,
  findDeletedLegacyAgentLaunchIds,
  type RootAgentToolOwnerResolver,
} from '../agents/agent-transcript.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { ApprovalMode } from '../config/approval-mode.js';
import path from 'node:path';
import fs from 'node:fs';
import {
  isManagedExecutionTranscriptSync,
  readManagedExecutionEvidenceSync,
} from '../utils/sessionStorageUtils.js';
import {
  collectMicrocompactionEdits,
  type MicrocompactionEdit,
} from './microcompaction/microcompact.js';
import {
  SessionExecutionEngineError,
  type SessionExecutionEngine,
  type SessionExecutionEnginePayload,
} from './session-execution-engine.js';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import type {
  PartListUnion,
  Part,
  Content,
  FunctionDeclaration,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { createModelContent, createUserContent } from '../core/genai-compat.js';
import { canonicalToolName } from '../tools/tool-names.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { getGitBranch } from '../utils/gitUtils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
} from '../tools/tool-result-boundary-diagnostics.js';
import { compactToolResultDisplayForRecording } from '../utils/toolResultDisplayCompaction.js';
import { slimToolResultDisplay } from '../utils/tool-result-display-envelope.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import { modPromptTitleKey, tryGenerateSessionTitle } from './sessionTitle.js';
import {
  firstPromptLabelText,
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
  truncateTitleForList,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';
import { syncSessionCwdMarker } from './chat-recording-cwd-marker.js';
import {
  sessionAttributionSidecarPath,
  writeFencedSessionAttributionSidecar,
} from './session-attribution-sidecar.js';
import {
  appendFencedSessionTelemetrySidecarRecord,
  pruneSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import {
  addPromptUuidToBloom,
  createPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  PROMPT_UUID_BLOOM_MAX_BYTES,
  PROMPT_UUID_BLOOM_MAX_ITEMS,
  readSessionPromptTimeSidecarAsync,
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecarIfFreshAsync,
  type PromptUuidBloomState,
  type SessionPromptTimeChunkDigest,
} from './session-prompt-time-sidecar.js';
import {
  seedVerifiedPromptPrefixStateAsync,
  snapshotPromptPrefixDigests,
  type PromptPrefixDigests,
} from './session-prompt-time-scanner.js';
import { OpenSslPrefixChunkHasher } from './session-transcript-prefix-hash.js';
import type {
  ChatCompressionInfo,
  ToolCallResponseInfo,
} from '../core/turn.js';
import type { Status } from '../core/coreToolScheduler.js';
import type { AgentResultDisplay, FileDiff } from '../tools/tools.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import { buildUiTelemetryPayload } from './chat-recording-telemetry.js';
import type {
  FileHistorySnapshot,
  SerializedFileHistorySnapshot,
} from './fileHistoryService.js';
import { serializeSnapshot } from './fileHistoryService.js';
import type {
  SessionArtifactEventRecordPayload,
  SessionArtifactSnapshotRecordPayload,
} from './session-artifact-persistence.js';
import {
  assertLegacyHistoryCurrent,
  replaceTranscriptAfterDeletion,
  type LegacyArchiveGeneration,
} from './chat-recording-deletion-fence.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  readSessionArchiveGeneration,
  withSessionArchiveWriteLockSync,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import { holdHistoryOwner } from './history-ownership.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
  type SessionWriterCommitProof,
  SessionWriterLease,
} from './session-writer-lease.js';
import {
  GENERATED_UI_STATE_SUBTYPE,
  prepareTranscriptRecords,
} from '../utils/transcript-records.js';
import { ChatSummaryState, getSummaryTurns } from './chat-summary-state.js';
import {
  buildChatCompressionRecordPayload,
  getRecordRewindId,
} from './session-api-history.js';
import * as rejected from './rejected-prompts.js';
import {
  collectSessionTurnState,
  computeInitialTurnFromHistory,
  getLatestSessionPromptTurn,
} from './session-turn-state.js';
import {
  createAgentLaunchCallResolver,
  deleteTranscriptMessageGroups,
  getTranscriptMessageGroups,
  messageGroupsSnapshot,
  MessageGroupDeletionError,
  parseMessageGroupTranscript,
  telemetryRecordIdentity,
  type DeleteMessageGroupsRequest,
  type DeleteMessageGroupsResult,
  type MessageGroupsSnapshot,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type {
  AgentMentionRecordPayload,
  AgentMessageRecordPayload,
} from '../agents/session-agents/contract.js';
import type {
  GoalRecord,
  GoalStateRecordPayloadV2,
  GoalTurnPermit,
  TranscriptCursor,
} from '../goals/goal-protocol.js';
import {
  deleteSessionGoalSidecar,
  projectGoalSidecar,
  writeSessionGoalSidecar,
} from './session-goal-sidecar.js';
import {
  collectPendingBranchToolCalls,
  resolveCompletedTurnBranchCandidateFromRecords,
  type BranchCheckpointRecordPayloadV1,
  type BranchPoint,
  type BranchToolCallIdentity,
} from './branch-points.js';
import type {
  AtCommandRecordPayload,
  MidTurnUserMessageRecordPayload,
  SlashCommandRecordPayload,
  UserPromptAttachmentReference,
  UserPromptRecordPayload,
} from './user-input-record-payloads.js';

export type {
  AtCommandRecordPayload,
  MidTurnUserMessageRecordPayload,
  SlashCommandRecordPayload,
  UserPromptAttachmentReference,
  UserPromptRecordPayload,
} from './user-input-record-payloads.js';

const debugLogger = createDebugLogger('CHAT_RECORDING');

/**
 * Maximum number of auto-title generation attempts per session. See
 * {@link ChatRecordingService.autoTitleAttempts} for the rationale behind
 * retrying across turns.
 */
const AUTO_TITLE_ATTEMPT_CAP = 3;
export const MAX_TITLE_USER_DISPLAY_TEXTS = 20;
const SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT = 100_000;
const SESSION_FILE_DIFF_CHAR_LIMIT = 50_000;
const SESSION_FILE_CONTENT_CHAR_LIMIT = 16_000;

/**
 * Re-append tail-readable metadata to EOF once this many bytes of other JSONL
 * content have been written since its last anchor. Half of the reader's 64KB
 * tail window leaves room for the anchor record itself.
 */
const METADATA_REANCHOR_BYTES = 32 * 1024;

function isFileDiffDisplay(resultDisplay: unknown): resultDisplay is FileDiff {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('fileDiff' in resultDisplay) ||
    !('fileName' in resultDisplay) ||
    !('originalContent' in resultDisplay) ||
    !('newContent' in resultDisplay)
  ) {
    return false;
  }

  const display = resultDisplay as Record<string, unknown>;
  const originalContent = display['originalContent'];
  return (
    typeof display['fileDiff'] === 'string' &&
    typeof display['fileName'] === 'string' &&
    typeof display['newContent'] === 'string' &&
    (originalContent === null || typeof originalContent === 'string')
  );
}

function stringLength(value: string | null | undefined): number {
  return typeof value === 'string' ? value.length : 0;
}

function truncateMiddleForSession(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  const marker = `\n[... truncated for saved session preview; original length: ${value.length} characters ...]\n`;
  const contentBudget = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(contentBudget * 0.6);
  const tailLength = contentBudget - headLength;

  return (
    value.slice(0, headLength) +
    marker +
    (tailLength > 0 ? value.slice(value.length - tailLength) : '')
  );
}

function buildSyntheticDiffPreview(display: FileDiff): string {
  const originalLength = stringLength(display.originalContent);
  return [
    `--- ${display.fileName}`,
    `+++ ${display.fileName}`,
    '@@ -1 +1 @@',
    `-Full diff omitted from saved session history; original fileDiff length: ${display.fileDiff.length} characters.`,
    `+Saved session preview only; originalContent length: ${originalLength} characters, newContent length: ${display.newContent.length} characters.`,
  ].join('\n');
}

function sanitizeFileDiffForRecording(display: FileDiff): FileDiff {
  const fileDiffLength = display.fileDiff.length;
  const originalContentLength = stringLength(display.originalContent);
  const newContentLength = display.newContent.length;
  const aggregateLength =
    fileDiffLength + originalContentLength + newContentLength;

  const fileDiffTruncated = fileDiffLength > SESSION_FILE_DIFF_CHAR_LIMIT;
  const originalContentTruncated =
    originalContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;
  const newContentTruncated =
    newContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;

  if (
    aggregateLength <= SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT &&
    !fileDiffTruncated &&
    !originalContentTruncated &&
    !newContentTruncated
  ) {
    return display;
  }

  return {
    ...display,
    fileDiff: fileDiffTruncated
      ? buildSyntheticDiffPreview(display)
      : display.fileDiff,
    originalContent:
      display.originalContent !== null && originalContentTruncated
        ? truncateMiddleForSession(
            display.originalContent,
            SESSION_FILE_CONTENT_CHAR_LIMIT,
          )
        : display.originalContent,
    newContent: newContentTruncated
      ? truncateMiddleForSession(
          display.newContent,
          SESSION_FILE_CONTENT_CHAR_LIMIT,
        )
      : display.newContent,
    truncatedForSession: true,
    fileDiffLength,
    originalContentLength,
    newContentLength,
    fileDiffTruncated,
    originalContentTruncated,
    newContentTruncated,
  };
}

export function sanitizeToolCallResultForRecording<
  T extends Partial<ToolCallResponseInfo>,
>(toolCallResult: T): T {
  const resultDisplay = toolCallResult.resultDisplay;
  if (isFileDiffDisplay(resultDisplay)) {
    const sanitizedResultDisplay = sanitizeFileDiffForRecording(resultDisplay);
    if (sanitizedResultDisplay === resultDisplay) {
      return toolCallResult;
    }

    return {
      ...toolCallResult,
      resultDisplay: sanitizedResultDisplay,
    } as T;
  }

  const sanitizedResultDisplay =
    compactToolResultDisplayForRecording(resultDisplay);
  if (sanitizedResultDisplay === resultDisplay) {
    return toolCallResult;
  }

  return {
    ...toolCallResult,
    resultDisplay: sanitizedResultDisplay,
  } as T;
}

/**
 * Users who don't want the fast model silently generating titles can opt
 * out at runtime: `QWEN_DISABLE_AUTO_TITLE=1` (or any truthy-ish value)
 * makes {@link ChatRecordingService.maybeTriggerAutoTitle} a no-op without
 * touching the rest of the feature (so `/rename --auto` still works on
 * explicit user request). Read per-call rather than cached so tests can
 * flip the var between cases without reloading the module; the cost of
 * one env lookup per assistant turn is irrelevant next to an LLM call.
 */
function autoTitleDisabledByEnv(): boolean {
  const v = process.env['QWEN_DISABLE_AUTO_TITLE'];
  if (!v) return false;
  // Accept "0", "false", "no", "off" (case-insensitive) as "not disabled".
  const lowered = v.trim().toLowerCase();
  return (
    lowered !== '' &&
    lowered !== '0' &&
    lowered !== 'false' &&
    lowered !== 'no' &&
    lowered !== 'off'
  );
}

/**
 * A single record stored in the JSONL file.
 * Forms a tree structure via uuid/parentUuid for future conversation branching support.
 *
 * Each record is self-contained with full metadata, enabling:
 * - Append-only writes (crash-safe)
 * - Tree reconstruction by following parentUuid chain
 * - Future conversation branching by forking from any historical record
 */
export type ChatRecordProvenance =
  | 'real_user'
  | 'assistant_output'
  | 'tool_result'
  | 'execution_output'
  | 'goal_control'
  | 'goal_runtime'
  | 'system'
  /** Written on behalf of a workspace agent (session multi-agent). */
  | 'external_agent'
  /** A prompt a Mod submitted with `$.prompt.submit`, not the person's. */
  | 'mod_prompt';

export type RecordToolResultOptions = {
  subtype?: 'code_mode_tool_result' | 'tool_loop_end';
} & (
  | {
      goalContext?: GoalTurnPermit;
      provenance?: 'tool_result';
    }
  | {
      goalContext: GoalTurnPermit;
      provenance: 'goal_runtime' | 'execution_output';
    }
);

// A prompt a Mod submitted keeps its turn's place in the title projection but
// offers the title nothing, since the user did not type it. It is `null`, not
// `''`, so it does not switch the title to the projection on its own.
function titleText(record: ChatRecord): string | null | undefined {
  if (record.provenance === 'mod_prompt') return null;
  return (record.systemPayload as UserPromptRecordPayload | undefined)
    ?.displayText;
}

function copyGoalContext(goalContext: GoalTurnPermit): GoalTurnPermit {
  return {
    goalId: goalContext.goalId,
    revision: goalContext.revision,
    turnId: goalContext.turnId,
  };
}

/** An `agent_mention` / `agent_message` record found by its key. */
export interface ExternalAgentRecordRef {
  uuid: string;
  /** The record's own ISO 8601 timestamp. */
  timestamp: string;
}

/**
 * Where a Managed session's records go instead of the transcript: the record
 * sink of its Managed Session authority. Declared structurally so this module
 * does not depend on the managed runtime.
 */
export interface ManagedSessionRecordWriter {
  /**
   * Whether the Managed Session format has a mapping for the record and the
   * record has the shape that mapping takes.
   */
  canCarry(record: ChatRecord): boolean;
  /** Commits the record to the log as a Managed transaction. */
  write(record: ChatRecord): Promise<void>;
  /** The reader-facing records rebuilt from the log, in log order. */
  project(): Promise<ChatRecord[]>;
  /** Records that this session stopped advancing the log. */
  stopAdvancing(): Promise<void>;
  /** The committed position the writer is sealed with. */
  commitProof(): SessionWriterCommitProof;
  /** The log's size in bytes, or `undefined` when it cannot be read. */
  logSize(): number | undefined;
}

/**
 * A record the Managed Session format has no mapping for, or a record in a
 * shape its mapping does not take. It is refused before it is queued, so the
 * session keeps recording.
 */
export class ManagedSessionRecordRefusedError extends Error {
  readonly code = 'managed_session_record_refused';

  constructor(record: Pick<ChatRecord, 'type' | 'subtype'>) {
    super(
      `A Managed session cannot record a ${record.type} record` +
        `${record.subtype ? ` with subtype ${record.subtype}` : ''}.`,
    );
    this.name = 'ManagedSessionRecordRefusedError';
  }
}

interface OmittedArtifactsRecordPayload {
  omittedArtifacts: Array<{
    title: string;
    artifactId: string;
    reason: string;
  }>;
}

export interface ChatRecord extends TelemetryDeletionIds {
  /** Daemon admission identity, distinct from CLI file-history prompt IDs. */
  daemonPromptId?: string;
  /** Unique identifier for this logical message */
  uuid: string;
  /** UUID of the parent message; null for root (first message in session) */
  parentUuid: string | null;
  /** Session identifier - groups records into a logical conversation */
  sessionId: string;
  /** ISO 8601 timestamp of when the record was created */
  timestamp: string;
  /**
   * Message type: user input, assistant response, tool result, or system event.
   * System records are append-only events that can alter how history is reconstructed
   * (e.g., chat compression checkpoints) while keeping the original UI history intact.
   */
  type: 'user' | 'assistant' | 'tool_result' | 'system';
  /** Optional subtype for distinguishing non-standard records */
  subtype?:
    | 'chat_compression'
    | 'microcompaction'
    | 'memory_catalog_snapshot'
    | 'permission_context_snapshot'
    | 'input_rejected'
    | 'slash_command'
    | 'session_clear'
    | 'ui_telemetry'
    | 'at_command'
    | 'attribution_snapshot'
    | 'notification'
    | 'background_task_completed'
    | 'background_notification_delivery'
    | 'cron'
    | 'mid_turn_user_message'
    | 'custom_title'
    | 'parent_session'
    | 'session_source'
    | 'session_execution_engine'
    | 'omni_recall'
    | 'session_model'
    | 'session_approval_mode'
    | 'session_workflow_mode'
    | 'session_automatic_memory'
    | 'rewind'
    | 'agent_bootstrap'
    | 'agent_launch_prompt'
    | 'agent_retry'
    | 'agent_session_ready'
    | 'file_history_snapshot'
    | 'user_text_elements'
    | 'session_artifact_event'
    | 'session_artifact_snapshot'
    | 'session_sources_snapshot'
    | 'generated_ui_state'
    | 'branch_checkpoint'
    | 'goal_state'
    | 'goal_runtime'
    | 'goal_turn_end'
    | 'code_mode_tool_result'
    | 'tool_loop_end'
    | 'realtime_message'
    | 'turn_result'
    | 'turn_attempt'
    | 'managed_session_header_v1'
    | 'managed_session_event_v1'
    | 'managed_session_commit_v1'
    | 'instruction'
    // Session multi-agent records (agents/session-agents/contract.ts). Both
    // are `type: 'user'`: kept in model history, but never a real user
    // prompt, a turn boundary, a title source, or a cold notification.
    | 'agent_mention'
    | 'agent_message';
  /** Explicit source classification used by Goal evidence validation. */
  provenance?: ChatRecordProvenance;
  /** Goal identity and logical turn that owned this model-facing record. */
  goalContext?: GoalTurnPermit;
  backgroundTurn?: BackgroundNotificationTurn;
  /**
   * `true` on a `subtype: 'notification'` record that IS the user entry of a
   * turn the `LlmClient.sendMessageStream` send path admitted and went on to
   * send (`client.ts`), so the stamp exists even where the admission branch
   * runs outside `backgroundTurnContext`. Records persisted BEFORE their turn
   * ran (`recordNotificationStrict`, the pre-send `recordNotification` copies)
   * carry no stamp. This is the only reliable separator between the two — both
   * share `provenance: 'system'` + `subtype: 'notification'`, and
   * `backgroundTurn` vanishes on the `channelTask` admission branch
   * (`backgroundTurnContext.exit`). Session recovery trims only unstamped
   * notification records: a stamped-but-unanswered entry is treated as an
   * `interrupted_prompt`, not as a cold notification nobody owes a response.
   *
   * The stamp means "admitted and sent", NOT "the model accepted a request".
   * Every pre-send refusal gate on that path — `MaxSessionTurns`,
   * `!boundedTurns`, the session token limit, the arena control signal —
   * returns after the record is appended, and an abort before the first token
   * does too, so a refused or aborted turn is stamped as well and then
   * recovers as `interrupted_prompt`. That false positive is accepted: the
   * record cannot move below the gates without losing the resumed info item it
   * exists to restore, and an appended JSONL record cannot be mutated
   * afterwards. Only the abort arm needs no setup — the gates are off or
   * unreachable by default (`maxSessionTurns` is `-1`, the arena client is
   * unset, `boundedTurns` reaches 0 only once the turn recursion is
   * exhausted) — and the only observable symptom today is one recovery banner
   * line, because no consumer of a record-derived plan reads `continuation`.
   * Pinned by the cap-refusal case in `client.test.ts`.
   */
  deliveredTurn?: boolean;
  /** A daemon ACP notification saved before it joins a model turn. */
  notificationAwaitingDelivery?: true;
  /**
   * Marks a `subtype: 'notification'` record that is really a Teammate turn
   * (the leader receiving a teammate message). Teammate envelopes record like
   * notifications for UI restoration, but the live Prompts statistic counts
   * them (UserQuery/Cron/Teammate), so the resume seed must count them while
   * excluding cold background notifications (R17-1).
   */
  teammateTurn?: boolean;
  /** Working directory at time of message */
  cwd: string;
  /** CLI version for compatibility tracking */
  version: string;
  /** Current git branch, if available */
  gitBranch?: string;
  /** Stable identity shared with the visible user turn and API history. */
  promptId?: string;

  // Content field - raw API format for history reconstruction

  /**
   * The actual Content object (role + parts) sent to/from LLM.
   * This is stored in the exact format needed for API calls, enabling
   * direct aggregation into Content[] for session resumption.
   * Contains: text, functionCall, functionResponse, thought parts, etc.
   */
  message?: Content;

  // Metadata fields (not part of API Content)

  /** Token usage statistics */
  usageMetadata?: GenerateContentResponseUsageMetadata;
  /** Model used for this response */
  model?: string;
  /** Hosted assistant batch synthesized from explicit user Skill invocations. */
  clientInitiatedSkills?: true;
  /** Hosted model round that produced this tool-call batch. */
  hostedModelRound?: number;
  /** Effective session settings when user input reaches the recorder. */
  executionContext?: {
    modelId: string;
    authType?: string;
    approvalMode: ApprovalMode;
  };
  /** Context window size of the model used for this response */
  contextWindowSize?: number;
  /**
   * Tool call metadata for UI recovery.
   * Contains enriched info (displayName, status, result, etc.) not in API format.
   */
  toolCallResult?: Partial<ToolCallResponseInfo> & { status?: Status };

  /**
   * Payload for records that need non-API metadata. For chat compression, this
   * stores all data needed to reconstruct the compressed history without
   * mutating the original UI list.
   */
  systemPayload?:
    | ChatCompressionRecordPayload
    | MicrocompactionRecordPayload
    | SlashCommandRecordPayload
    | UiTelemetryRecordPayload
    | AtCommandRecordPayload
    | AttributionSnapshotPayload
    | CustomTitleRecordPayload
    | ParentSessionRecordPayload
    | SessionSourceRecordPayload
    | SessionModelRecordPayload
    | SessionExecutionEnginePayload
    | SessionApprovalModeRecordPayload
    | SessionWorkflowModeRecordPayload
    | autoMem.SessionAutomaticMemoryRecordPayload
    | NotificationRecordPayload
    | BackgroundNotificationDeliveryRecordPayload
    | UserPromptRecordPayload
    | OmittedArtifactsRecordPayload
    | MidTurnUserMessageRecordPayload
    | RewindRecordPayload
    | AgentBootstrapRecordPayload
    | AgentRetryRecordPayload
    | AgentSessionReadyRecordPayload
    | FileHistorySnapshotRecordPayload
    | UserTextElementsRecordPayload
    | SystemInstructionRecordPayload
    | SessionArtifactEventRecordPayload
    | SessionArtifactSnapshotRecordPayload
    | SessionSourcesSnapshot
    | GeneratedUiStateRecordPayload
    | BranchCheckpointRecordPayloadV1
    | GoalStateRecordPayloadV2
    | GoalTurnEndRecordPayload
    | TurnResultRecordPayload
    | AgentMessageRecordPayload
    | AgentMentionRecordPayload;

  /** Background subagent that produced this record (e.g. "explore-7f3c"). */
  agentId?: string;
  /** Display name for the subagent (e.g. "Explore"). */
  agentName?: string;
  /** UI hint for tools rendering subagent transcripts. */
  agentColor?: string;
  /** True for records produced by a subagent (a sidechain off the parent session). */
  isSidechain?: boolean;
  /** Writer execution that produced this subagent round. */
  agentRunId?: string;
  /** Round number within agentRunId. */
  agentRound?: number;
  /** Source kind for injected external input records. */
  externalInputKind?: 'message' | 'notification';
  /**
   * Idempotency key of an `agent_mention` / `agent_message` record the daemon
   * asked for (`recordExternalAgentRecordStrict`). Persisted so a re-sent
   * request after a restart finds the record instead of writing a second one.
   */
  externalRecordKey?: string;

  /**
   * Set on every record of a forked session to record its lineage.
   * `sessionId` is the parent (source) session id; `messageUuid` is the
   * uuid of the equivalent message in the parent — the same value as
   * this record's `uuid`, since /branch copies each message verbatim
   * except for rewriting `sessionId` and rebuilding `parentUuid` by
   * write order.
   *
   * Written by /branch on every copied record; never consumed by any
   * feature at read time — it exists purely as per-message audit trail
   * so that when a record is inspected in isolation its origin is
   * self-contained (mirrors Claude Code's /branch behavior).
   */
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
}

export interface NotificationRecordPayload {
  displayText: string;
  attachmentReferences?: UserPromptAttachmentReference[];
  backgroundTask?: {
    taskId: string;
    status: string;
    /** `peer`: a message from another session; `taskId` is the message id. */
    kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer' | 'video';
    toolUseId?: string;
    sourceTurnId?: string;
    /** Structured fields for i18n rendering (persisted for page refresh). */
    description?: string;
    commandLabel?: string;
    eventCount?: number;
    droppedLines?: number;
    fromSession?: { sessionId: string; workspaceCwd: string };
  };
}

export interface BackgroundNotificationDeliveryRecordPayload {
  taskId: string;
  /**
   * `true` when this delivery record marks a notification whose automatic turn
   * committed to sending to the model (as opposed to clearing the
   * pending-compression set on restore or on a pre-send cancellation).
   */
  deliveredTurn?: true;
}

/**
 * Payload for the system instruction record that captures the model-facing
 * system prompt in the chat transcript.
 */
export interface SystemInstructionRecordPayload {
  /** The rendered system prompt text. */
  prompt: string;
}

export interface AgentBootstrapRecordPayload {
  /** Bootstrap kind for future-proof decoding. */
  kind: 'fork';
  /**
   * Exact model-facing history prefix seeded before the agent emitted any
   * runtime events. For forks, this includes the inherited parent context and
   * the original first task prompt/user turn.
   */
  history: Content[];
  /**
   * Legacy launch-time system instruction. Current writers omit this field and
   * resume reconstructs the instruction from the current parent runtime.
   */
  systemInstruction?: string | Content;
  /**
   * Legacy launch-time tool declarations / allowlist. Current writers omit
   * this field and resume resolves tool names through the current registry.
   */
  tools?: Array<string | FunctionDeclaration>;
}

export interface AgentSessionReadyRecordPayload {
  callId: string;
  subagentSessionReady: boolean;
}

export interface AgentRetryRecordPayload {
  /** 1-based attempt number this attach resumes with (2+ on a retry). */
  attempt: number;
}

/**
 * Stored payload for chat compression checkpoints. This allows us to rebuild the
 * effective chat history on resume while keeping the original UI-visible history.
 *
 * NOTE: the payload carries `ChatCompressionInfo`, which has no
 * `compressionKind` — the 'summarize' vs 'fast' distinction (see
 * `CompressionProps.compressionKind` in cli's ui/types.ts) exists only on
 * ephemeral UI items today. If resume ever reconstructs compression markers
 * from this record, it must re-derive the kind; rebuilding every marker
 * kind-less and falling back to 'summarize' would misclassify fast markers
 * as truncation boundaries and re-introduce the silent pre-marker history
 * drop of #9320 on any session that ran /compress-fast before being resumed.
 */
export interface ChatCompressionRecordPayload {
  /** Compression metrics/status returned by the compression service */
  info: ChatCompressionInfo;
  /** Turn boundaries of full summaries, including ones before the retained tail. */
  summaryTurns?: number[];
  /**
   * Snapshot of the new history contents that the model should see after
   * compression (summary turns + retained tail). Stored as Content[] for
   * resume reconstruction.
   */
  compressedHistory: Content[];
  contextPrefixLength?: number;
  /** Generated summary and restore entries preceding any retained raw input. */
  summaryPrefixLength?: number;
  /**
   * Prompt identities parallel to compressedHistory. The first retained model
   * response may carry its owning prompt's identity when that prompt was summarized.
   */
  promptIds?: Array<string | null>;
  /** Internal directory context, without changing the model-facing snapshot. */
  directoryContextIndices?: number[];
  completedToolCallIds?: string[];
}

export interface MicrocompactionRecordPayload {
  edits: MicrocompactionEdit[];
}

export interface GoalTurnEndRecordPayload {
  toolCallId: string;
}

/**
 * Source of a custom session title.
 * - `manual`: set by the user via `/rename` (or pre-2026 records without
 *   a source field — treated as manual for safety so auto can't overwrite
 *   a title a user deliberately chose).
 * - `auto`: generated by the session-title service from conversation text;
 *   safe to re-generate or be replaced by a manual rename.
 */
export type TitleSource = 'manual' | 'auto';

/**
 * Stored payload for custom title set via /rename or auto-generation.
 */
export interface CustomTitleRecordPayload {
  /** The custom title for the session */
  customTitle: string;
  /**
   * How this title was produced. Absent on legacy records — readers should
   * treat `undefined` as `'manual'` so existing user-set titles are never
   * replaced by auto-generation after an upgrade.
   */
  titleSource?: TitleSource;
}

/**
 * Stored payload recording the session that spawned this one (a
 * `create_sub_session` caller). Immutable — written once, near the start of the
 * transcript. Lets a management UI link a sub-session back to its parent, and
 * survives a daemon restart via the session-list transcript scan.
 */
export interface ParentSessionRecordPayload {
  /** Id of the session that spawned this one. */
  parentSessionId: string;
}

/** Immutable attribution describing which integration created the session. */
export interface SessionSourceRecordPayload {
  sourceType: string;
  sourceId?: string;
}

/** Last-wins binding of the model a daemon session should restore. */
export interface SessionModelRecordPayload {
  modelId: string;
  authType: string;
  baseUrl?: string;
  isRuntime?: boolean;
}

export interface SessionWorkflowModeRecordPayload {
  enabled: boolean;
}

export function isValidSessionWorkflowModePayload(
  payload: unknown,
): payload is SessionWorkflowModeRecordPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    typeof (payload as SessionWorkflowModeRecordPayload).enabled === 'boolean'
  );
}

/** Last-wins approval state a daemon session should restore. */
export interface SessionApprovalModeRecordPayload {
  mode: ApprovalMode;
  prePlanMode?: ApprovalMode;
  planExecutionMode?: ApprovalMode;
}

interface SessionApprovalModeRecordCandidate {
  mode: ApprovalMode;
  prePlanMode?: unknown;
  planExecutionMode?: unknown;
}

const APPROVAL_MODE_VALUES = new Set<string>(Object.values(ApprovalMode));

function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && APPROVAL_MODE_VALUES.has(value);
}

export function isValidSessionApprovalModePayload(
  payload: unknown,
): payload is SessionApprovalModeRecordCandidate {
  const candidate = payload as
    | SessionApprovalModeRecordCandidate
    | null
    | undefined;
  if (!isApprovalMode(candidate?.mode)) return false;
  if (candidate.mode !== ApprovalMode.PLAN) return true;
  return (
    (candidate.prePlanMode === undefined ||
      (isApprovalMode(candidate.prePlanMode) &&
        candidate.prePlanMode !== ApprovalMode.PLAN)) &&
    (candidate.planExecutionMode === undefined ||
      (isApprovalMode(candidate.planExecutionMode) &&
        candidate.planExecutionMode !== ApprovalMode.PLAN))
  );
}

export function normalizeSessionApprovalModePayload(
  payload: SessionApprovalModeRecordCandidate,
): SessionApprovalModeRecordPayload {
  if (payload.mode !== ApprovalMode.PLAN) {
    return { mode: payload.mode };
  }
  return {
    mode: ApprovalMode.PLAN,
    prePlanMode:
      isApprovalMode(payload.prePlanMode) &&
      payload.prePlanMode !== ApprovalMode.PLAN
        ? payload.prePlanMode
        : ApprovalMode.DEFAULT,
    ...(isApprovalMode(payload.planExecutionMode) &&
    payload.planExecutionMode !== ApprovalMode.PLAN
      ? { planExecutionMode: payload.planExecutionMode }
      : {}),
  };
}

export function sessionApprovalModePayloadsEqual(
  a: SessionApprovalModeRecordPayload,
  b: SessionApprovalModeRecordPayload,
): boolean {
  return (
    a.mode === b.mode &&
    a.prePlanMode === b.prePlanMode &&
    a.planExecutionMode === b.planExecutionMode
  );
}

export function isValidSessionModelPayload(
  payload: unknown,
): payload is SessionModelRecordPayload {
  const candidate = payload as SessionModelRecordPayload | null | undefined;
  return (
    typeof candidate?.modelId === 'string' &&
    Boolean(candidate.modelId.trim()) &&
    typeof candidate.authType === 'string' &&
    Boolean(candidate.authType.trim())
  );
}

export function normalizeSessionModelPayload(
  payload: SessionModelRecordPayload,
): SessionModelRecordPayload {
  const normalized: SessionModelRecordPayload = {
    modelId: stripRuntimeSnapshotPrefix(payload.modelId.trim()),
    authType: payload.authType.trim(),
  };
  if (payload.baseUrl !== undefined) {
    normalized.baseUrl = payload.baseUrl;
  }
  if (payload.isRuntime) {
    normalized.isRuntime = true;
  }
  return normalized;
}

export function sessionModelPayloadsEqual(
  a: SessionModelRecordPayload,
  b: SessionModelRecordPayload,
): boolean {
  return (
    a.modelId === b.modelId &&
    a.authType === b.authType &&
    (a.baseUrl ?? '') === (b.baseUrl ?? '') &&
    Boolean(a.isRuntime) === Boolean(b.isRuntime)
  );
}

/**
 * Stored payload for UI telemetry replay.
 */
export interface UiTelemetryRecordPayload {
  uiEvent:
    | UiEvent
    | RequestLifecycleRecord
    | ToolLifecycleRecord
    | HookLifecycleRecord;
  rootAgentToolUseId?: string;
  rootAgentPromptId?: string;
  rootAgentLegacyLaunchId?: string;
}

/**
 * Stored payload for attribution state snapshots.
 * Enables session persistence of AI contribution tracking.
 */
export interface AttributionSnapshotPayload {
  snapshot: AttributionSnapshot;
}

/**
 * Stored payload for conversation rewind events.
 */
export interface RewindRecordPayload {
  /** Number of UI history items truncated. */
  truncatedCount: number;
}

/**
 * Stored payload for file history snapshot persistence.
 * Each entry records one or more snapshots for session resume.
 */
export interface FileHistorySnapshotRecordPayload {
  snapshots: SerializedFileHistorySnapshot[];
}

export interface UserTextElementsRecordPayload {
  content: string;
  textElements: unknown[];
}

/**
 * Cap (in UTF-16 code units) on the prompt / result text stored in a
 * `turn_result` record. Writers truncate and set the paired flag.
 */
export const TURN_RESULT_TEXT_MAX_CHARS = 32_768;
export const TURN_RESULT_ERROR_MESSAGE_MAX_CHARS = 4_096;
export const TURN_RESULT_ERROR_CODE_MAX_CHARS = 256;
export const TURN_RESULT_IDENTIFIER_MAX_CHARS = 256;

export const TURN_RESULT_CODE_TEXT_TRUNCATED = 'RESULT_TEXT_TRUNCATED' as const;
export type TurnResultCode = typeof TURN_RESULT_CODE_TEXT_TRUNCATED;

export interface TurnResultErrorPayload {
  message: string;
  code?: string;
  messageTruncated?: boolean;
  codeTruncated?: boolean;
}

function readTurnResultErrorField(
  error: unknown,
  field: 'message' | 'code' | 'rpcCode',
): unknown {
  if (
    (typeof error !== 'object' || error === null) &&
    typeof error !== 'function'
  ) {
    return undefined;
  }
  try {
    return Reflect.get(error, field);
  } catch {
    return undefined;
  }
}

function truncateTurnResultErrorField(
  value: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  return value.length > maxChars
    ? { value: value.slice(0, maxChars), truncated: true }
    : { value, truncated: false };
}

export function normalizeTurnResultError(
  error: unknown,
): TurnResultErrorPayload {
  const rawMessage = readTurnResultErrorField(error, 'message');
  let message =
    typeof rawMessage === 'string' && rawMessage.length > 0
      ? rawMessage
      : undefined;
  if (message === undefined) {
    try {
      const converted = String(error);
      if (converted.length > 0) message = converted;
    } catch {
      // Use the stable fallback below.
    }
  }
  const boundedMessage = truncateTurnResultErrorField(
    message ?? 'Unknown error',
    TURN_RESULT_ERROR_MESSAGE_MAX_CHARS,
  );

  const rawCode =
    readTurnResultErrorField(error, 'code') ??
    readTurnResultErrorField(error, 'rpcCode');
  const code =
    typeof rawCode === 'string' && rawCode.length > 0
      ? rawCode
      : typeof rawCode === 'number'
        ? String(rawCode)
        : undefined;
  const boundedCode =
    code === undefined
      ? undefined
      : truncateTurnResultErrorField(code, TURN_RESULT_ERROR_CODE_MAX_CHARS);

  return {
    message: boundedMessage.value,
    ...(boundedMessage.truncated ? { messageTruncated: true } : {}),
    ...(boundedCode ? { code: boundedCode.value } : {}),
    ...(boundedCode?.truncated ? { codeTruncated: true } : {}),
  };
}

/**
 * Settled outcome of one admitted prompt, appended at turn settle so
 * pollable turn-status queries survive daemon restarts. `state`
 * distinguishes normal completion (`completed`, with `stopReason`),
 * user/abort cancellation (`cancelled`), and failure (`error`).
 */
export interface TurnResultRecordPayload {
  promptId: string;
  state: 'completed' | 'cancelled' | 'error';
  stopReason?: string;
  error?: TurnResultErrorPayload;
  /** Epoch ms the turn started executing (agent clock). */
  startedAt?: number;
  /** Epoch ms the cancellation signal was received (agent clock). */
  cancelledAt?: number;
  /** Explicit user intent; legacy timestamps alone do not establish it. */
  cancelReason?: 'user';
  /** Epoch ms the turn settled (agent clock). */
  endedAt: number;
  promptText?: string;
  promptTextTruncated?: boolean;
  resultText?: string;
  resultTruncated?: boolean;
  resultCode?: TurnResultCode;
  originatorClientId?: string;
}

export function isTurnResultRecordPayload(
  value: unknown,
): value is TurnResultRecordPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Record<string, unknown>;
  if (
    typeof payload['promptId'] !== 'string' ||
    payload['promptId'].length === 0 ||
    payload['promptId'].length > TURN_RESULT_IDENTIFIER_MAX_CHARS ||
    !['completed', 'cancelled', 'error'].includes(payload['state'] as string) ||
    typeof payload['endedAt'] !== 'number' ||
    !Number.isFinite(payload['endedAt'])
  ) {
    return false;
  }
  const optionalString = (field: string, maxChars?: number) => {
    const fieldValue = payload[field];
    return (
      fieldValue === undefined ||
      (typeof fieldValue === 'string' &&
        (maxChars === undefined || fieldValue.length <= maxChars))
    );
  };
  const optionalBoolean = (field: string) =>
    payload[field] === undefined || typeof payload[field] === 'boolean';
  const optionalTimestamp = (field: string) =>
    payload[field] === undefined ||
    (typeof payload[field] === 'number' && Number.isFinite(payload[field]));
  if (
    !optionalString('stopReason', TURN_RESULT_IDENTIFIER_MAX_CHARS) ||
    !optionalTimestamp('startedAt') ||
    !optionalTimestamp('cancelledAt') ||
    (payload['cancelReason'] !== undefined &&
      (payload['cancelReason'] !== 'user' ||
        payload['state'] !== 'cancelled' ||
        payload['cancelledAt'] === undefined)) ||
    !optionalString('promptText', TURN_RESULT_TEXT_MAX_CHARS) ||
    !optionalBoolean('promptTextTruncated') ||
    !optionalString('resultText', TURN_RESULT_TEXT_MAX_CHARS) ||
    !optionalBoolean('resultTruncated') ||
    !optionalString('originatorClientId', TURN_RESULT_IDENTIFIER_MAX_CHARS) ||
    (payload['resultCode'] !== undefined &&
      (payload['resultCode'] !== TURN_RESULT_CODE_TEXT_TRUNCATED ||
        payload['resultTruncated'] !== true))
  ) {
    return false;
  }
  const error = payload['error'];
  if (error === undefined) return payload['state'] !== 'error';
  if (
    payload['state'] !== 'error' ||
    typeof error !== 'object' ||
    error === null
  ) {
    return false;
  }
  const fields = error as Record<string, unknown>;
  return (
    typeof fields['message'] === 'string' &&
    fields['message'].length > 0 &&
    fields['message'].length <= TURN_RESULT_ERROR_MESSAGE_MAX_CHARS &&
    (fields['code'] === undefined ||
      (typeof fields['code'] === 'string' &&
        fields['code'].length > 0 &&
        fields['code'].length <= TURN_RESULT_ERROR_CODE_MAX_CHARS)) &&
    (fields['messageTruncated'] === undefined ||
      typeof fields['messageTruncated'] === 'boolean') &&
    (fields['codeTruncated'] === undefined ||
      typeof fields['codeTruncated'] === 'boolean')
  );
}

export interface ChatRecordingFailureEvent {
  sessionId: string;
  error: Error;
}

export type ChatRecordingFailureListener = (
  event: ChatRecordingFailureEvent,
) => void | Promise<void>;

interface StrictRecordAppendOptions {
  updateActiveTail?: boolean;
  expectedBranchGeneration?: number;
  afterWrite?: (legacyConversationFile?: string) => void;
  projectPromptTitle?: boolean;
  telemetrySidecar?: boolean;
}

interface BufferedRecordAppend {
  record: ChatRecord;
  options: StrictRecordAppendOptions | undefined;
  resolve?: () => void;
  reject?: (error: unknown) => void;
}

interface TranscriptTopologyFence {
  buffered: BufferedRecordAppend[];
}

export interface BranchCheckpointCursor {
  recordId: string | null;
  activeRecordCount: number;
  pendingToolCalls: readonly BranchToolCallIdentity[];
}

export interface ChatRecordingRestoreState extends TelemetryDeletionIds {
  summaryTurns?: number[];
  lastCompletedUuid: string;
  turnParentUuids: Array<string | null>;
  turnPromptIds?: Array<string | undefined>;
  rejectedPromptIds?: string[];
  turnDaemonPromptIds?: Array<string | undefined>;
  customTitle?: string;
  titleSource?: TitleSource;
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  sessionModel?: SessionModelRecordPayload;
  sessionApprovalMode?: SessionApprovalModeRecordPayload;
  sessionWorkflowMode?: SessionWorkflowModeRecordPayload;
  sessionAutomaticMemory?: autoMem.SessionAutomaticMemoryRecordPayload;
}

/**
 * Service for recording the current chat session to disk.
 *
 * This service provides comprehensive conversation recording that captures:
 * - All user and assistant messages
 * - Tool calls and their execution results
 * - Token usage statistics
 * - Assistant thoughts and reasoning
 *
 * **API Design:**
 * - `recordUserMessage()` - Queues a user message for recording
 * - `recordAssistantTurn()` - Queues an assistant turn with all data
 * - `recordToolResult()` - Queues tool results for recording
 *
 * **Storage Format:** JSONL files with tree-structured records.
 * Each record has uuid/parentUuid fields enabling:
 * - Append-only writes (never rewrite the file)
 * - Linear history reconstruction
 * - Future conversation branching (fork from any historical point)
 *
 * File location: ~/.qwen/tmp/<project_id>/chats/
 *
 * For session management (list, load, remove), use SessionService.
 */
export class ChatRecordingService {
  /** Tracks whether instruction has already been recorded this session. */
  private systemInstructionRecorded = false;

  /** UUID of the active logical tail, including records queued for writing. */
  private lastRecordUuid: string | null = null;
  /** Bumped whenever the active branch is replaced (rewind, reset). */
  private branchGeneration = 0;
  private branchCancellation?: AbortController;
  /** UUID of the last active-tail record confirmed written to disk. */
  private lastPersistedRecordUuid: string | null = null;
  /** Active chain mirrored in memory so end-of-turn validation is incremental. */
  private activeBranchRecords: ChatRecord[] = [];
  /** Parent of the first mirrored record, or the restored tail before appends. */
  private activeBranchBaseUuid: string | null = null;
  /** Unclosed tool calls at the current active tail. */
  private pendingBranchToolCalls: BranchToolCallIdentity[] = [];
  private readonly idleTrimState = new ChatRecordingIdleTrimState();
  private readonly summaries = new ChatSummaryState();
  private readonly config: Config;
  /**
   * Tracks the `lastRecordUuid` value just before each user turn was recorded.
   * Used by {@link rewindRecording} to re-root the parentUuid chain so that
   * rewound messages end up on a dead branch in the tree, making
   * `reconstructHistory()` skip them automatically on resume.
   *
   * Index `i` holds the active tail UUID observed before the (i+1)th user
   * message was queued. For example, `turnParentUuids[0]` is the UUID right
   * before the very first user message (often `null` or the startup context
   * record).
   */
  private turnParentUuids: Array<string | null> = [];
  private turnPromptIds: Array<string | undefined> = [];
  private rejectedIds = new Set<string>();
  private turnDaemonPromptIds: Array<string | undefined> = [];
  private chatsDirEnsured = false;
  private cwdSidecarKey: string | undefined;
  private cachedConversationFile: string | undefined;
  private prefixUuidBloom: PromptUuidBloomState | undefined;
  private prefixUuidBloomPath: string | undefined;
  private prefixHash: Hash | undefined;
  private prefixChunkHasher: OpenSslPrefixChunkHasher | undefined;
  private prefixHashOffset = 0;
  private prefixExpectedSize = 0;
  private prefixFileIdentity: { dev: number; ino: number } | undefined;
  private prefixExpectedMtimeMs: number | undefined;
  private prefixBloomNeedsResize = false;
  private rejectedSidecarSignature: string | undefined;
  private legacyArchiveGeneration?: LegacyArchiveGeneration;
  private releaseHistoryOwner?: () => void;
  private pendingPromptTitleProjections = 0;
  /** Session identity pinned by `pinSessionIdentity` at rotation time. */
  private pinnedSessionId: string | undefined;
  private state:
    | 'inactive'
    | 'active'
    | 'closing'
    | 'closed'
    | 'integrity_failed' = 'inactive';
  private binding:
    | {
        readonly sessionId: string;
        readonly lease: SessionWriterLease;
      }
    | undefined;
  /** Serializes appends and authoritative read barriers. Always settles. */
  private operationTail: Promise<void> = Promise.resolve();
  private acceptingWrites = false;
  private closePromise: Promise<void> | undefined;
  private handoffRequested = false;
  /** Prevents asynchronous metadata writers from becoming checkpoint siblings. */
  private topologyFence: TranscriptTopologyFence | undefined;
  private deletedTelemetryPromptIds = new Set<string>();
  private deletedTelemetryAgentLaunchIds = new Set<string>();
  private readonly deletedTelemetryCallIds = new Set<string>();
  private readonly invalidatedHookExecutions = new Set<string>();
  private readonly pendingHookTurnParents = new Map<string, string | null>();
  /** First async JSONL write failure; permanently degrades this recorder. */
  private writeFailure: Error | undefined;
  private integrityFailure: Error | undefined;
  private readonly writerLeaseRequired: boolean;
  /**
   * `externalRecordKey` -> record of the active chain, built from the
   * transcript on first use and extended by every external record written.
   */
  private externalRecordIndex: Map<string, ExternalAgentRecordRef> | undefined;
  private externalRecordIndexLoad:
    | Promise<Map<string, ExternalAgentRecordRef>>
    | undefined;
  /** Bumped whenever recorder state is rebuilt; a stale index load is dropped. */
  private externalRecordIndexGeneration = 0;
  /** In-memory cache of the current session's custom title (for re-append on exit) */
  private currentCustomTitle: string | undefined;
  /**
   * Source of {@link currentCustomTitle}. `undefined` on legacy records that
   * pre-date the `titleSource` field — that's treated as manual everywhere
   * (safe default) without rewriting the persisted record.
   */
  private currentTitleSource: TitleSource | undefined;
  /** Parent session id once recorded, so {@link recordParentSession} is
   * idempotent — a bridge retry (after a failed response) must not append a
   * second `parent_session` record for the same immutable lineage. */
  private currentParentSessionId: string | undefined;
  /** Immutable creator attribution once recorded. */
  private currentSourceType: string | undefined;
  private currentSourceId: string | undefined;
  /** Last-wins daemon session model binding, used to skip duplicate writes. */
  private currentSessionModel: SessionModelRecordPayload | undefined;
  private currentSessionWorkflowMode: boolean | undefined;
  private currentSessionAutomaticMemory: 'off' | undefined;
  /** Last-wins daemon session approval state, used to skip duplicate writes. */
  private currentSessionApprovalMode:
    | SessionApprovalModeRecordPayload
    | undefined;
  private readonly userDisplayTextsForTitle: Array<string | null | undefined> =
    [];
  /**
   * Set when the recorder attached through the projected restore, which
   * carries no record stream. The session's first prompt (if any) is unknown
   * there, so a later prompt must not become its label.
   */
  private firstPromptUnknown = false;
  // The Mods' prompts as the model read them, which a title drawn from the
  // conversation leaves out, as the projection does.
  private readonly modPromptKeysForTitle = new Set<string>();
  /**
   * How many auto-title attempts have been made this process.
   *
   * We don't commit to "one attempt per session" because the first assistant
   * turn may be a pure tool-call with no user-visible text (e.g., the model
   * opens with a search) — the title service returns null, and we'd waste
   * the whole session's chance on a turn that never had a shot. Instead we
   * retry for a handful of turns until either the title lands or we hit the
   * cap, which protects against a persistently failing fast-model looping
   * on every turn. {@link AUTO_TITLE_ATTEMPT_CAP} sets the ceiling.
   */
  private autoTitleAttempts = 0;
  /**
   * AbortController for the in-flight auto-title LLM call, or `undefined`
   * when no generation is pending. Doubles as the in-flight guard — a
   * defined controller means "one is running; don't launch another".
   * Stored on the instance so {@link finalize} (called on session switch
   * and shutdown) can cancel a pending call cleanly rather than letting
   * it burn tokens after the session has already moved on.
   */
  private autoTitleController: AbortController | undefined;
  /** Explicit title writes waiting to settle; background auto-title defers. */
  private pendingExplicitTitleWrites = 0;
  /** Title writes whose durable result and final cached value are unresolved. */
  private pendingTitleWrites = 0;
  /** Source writes whose durable result and cached value are unresolved. */
  private pendingSourceWrites = 0;

  /** JSON form of the last attribution snapshot accepted, for turn dedup. */
  private lastAttributionSnapshotJson: string | undefined;
  private cachedGitBranch:
    | { cwd: string; branch: string | undefined }
    | undefined;

  /**
   * Approximate bytes of JSONL content accepted after the last
   * `custom_title` record in the ordered writer queue. Used by the title
   * re-anchor invariant: once enough non-title content accumulates
   * past the last anchor, {@link appendRecord} re-appends a fresh
   * `custom_title` to EOF so the picker's tail-window scan
   * ({@link readSessionTitleFromFile}) keeps finding it.
   *
   * Without this, a long agentic turn that streams >64KB of tool
   * output could push the only `custom_title` record past the 64KB
   * tail window, forcing the picker into a head-window fallback (or
   * returning undefined if the title is beyond both windows).
   */
  private bytesSinceTitleAnchor = 0;
  private hasNonTitleContentSinceTitleAnchor = false;
  private bytesSinceSourceAnchor = 0;

  constructor(
    config: Config,
    private readonly onWriteFailure?: ChatRecordingFailureListener,
    writerLeaseRequired = config.isSessionWriterLeaseEnabled?.() ??
      config.getExperimentalZedIntegration?.() ??
      true,
    restoreState?: ChatRecordingRestoreState,
  ) {
    this.config = config;
    this.writerLeaseRequired = writerLeaseRequired;
    const resumed = config.getResumedSessionData();
    if (!restoreState && !resumed) {
      this.prefixUuidBloom = createPromptUuidBloom(1024);
      this.prefixUuidBloomPath = undefined;
    }
    if (writerLeaseRequired) {
      this.lastRecordUuid =
        restoreState?.lastCompletedUuid ?? resumed?.lastCompletedUuid ?? null;
      this.lastPersistedRecordUuid = this.lastRecordUuid;
    } else {
      this.state = 'active';
      this.acceptingWrites = true;
      if (restoreState || resumed) {
        this.captureLegacyArchiveGeneration(
          restoreState ? undefined : resumed?.archiveReadIdentity,
        );
        // During resume the last reply can look idle until the next prompt
        // is persisted. These recorders have no lifetime writer lease.
        this.releaseHistoryOwner = holdHistoryOwner(
          config.storage.getRuntimeBaseDir(),
          config.storage.getProjectRoot?.() ?? config.getProjectRoot(),
        );
      }
      if (restoreState) {
        this.restoreProjectedState(restoreState);
      } else {
        this.restoreSessionState(
          resumed
            ? {
                conversation: resumed.conversation ?? { messages: [] },
                lastCompletedUuid: resumed.lastCompletedUuid,
                deletedTelemetryPromptIds: resumed.deletedTelemetryPromptIds,
                deletedTelemetryAgentLaunchIds:
                  resumed.deletedTelemetryAgentLaunchIds,
              }
            : undefined,
          resumed ? this.readPersistedTitleInfo() : undefined,
        );
      }
    }
  }

  private readPersistedTitleInfo():
    | { title?: string; source?: TitleSource }
    | undefined {
    try {
      return this.config
        .getSessionService()
        .getSessionTitleInfo(this.config.getSessionId());
    } catch {
      return undefined;
    }
  }

  /**
   * Returns the current custom title, if any. Read-only accessor for
   * callers (e.g. auto-title trigger) that need to know whether a title is
   * already set before attempting generation.
   */
  getCurrentCustomTitle(): string | undefined {
    return this.currentCustomTitle;
  }

  /**
   * Returns the source of the current custom title, or `undefined` when no
   * title is set.
   */
  getCurrentTitleSource(): TitleSource | undefined {
    return this.currentTitleSource;
  }

  /**
   * Returns the session ID.
   * @returns The session ID.
   */
  private getSessionId(): string {
    return (
      this.binding?.sessionId ??
      this.pinnedSessionId ??
      this.config.getSessionId()
    );
  }

  private ensureChatsDir(): string {
    const chatsDir = path.join(this.config.storage.getProjectDir(), 'chats');
    if (this.chatsDirEnsured && fs.existsSync(chatsDir)) return chatsDir;
    try {
      fs.mkdirSync(chatsDir, { recursive: true });
      this.chatsDirEnsured = true;
    } catch {
      this.chatsDirEnsured = false;
    }
    return chatsDir;
  }

  private syncCwdSidecar(cwd: string): void {
    this.cwdSidecarKey = syncSessionCwdMarker({
      storage: this.config.storage,
      sessionId: this.getSessionId(),
      cwd,
      cachedKey: this.cwdSidecarKey,
      managed: this.managedSink !== undefined,
    });
  }

  /** Refreshes the durable cwd marker right after a relocation. */
  writeWorkingDirectoryMarker(cwd: string): void {
    this.syncCwdSidecar(cwd);
  }

  /** Resolve the existing local transcript without initializing a writer. */
  async getExistingTranscriptPath(): Promise<string | undefined> {
    try {
      const sessionId = this.getSessionId();
      const lease = this.binding?.lease;
      if (
        this.managedSink ||
        this.config.getExecutionEnvironment?.() ||
        this.config.getFileSystemService?.()?.textFileIo ||
        this.state !== 'active' ||
        !this.acceptingWrites ||
        this.writeFailure ||
        sessionId !== this.config.getSessionId() ||
        (this.writerLeaseRequired && !lease) ||
        lease?.isReleased
      )
        return undefined;
      const filename = `${sessionId}.jsonl`;
      // An exact grep glob must remain a literal basename, even if an SDK
      // caller bypassed CLI session ID validation.
      if (
        !/^[a-zA-Z0-9._-]+$/.test(sessionId) ||
        path.basename(filename) !== filename
      ) {
        return undefined;
      }
      const transcriptPath = path.join(
        this.config.storage.getProjectDir(),
        'chats',
        filename,
      );
      if (
        !path.isAbsolute(transcriptPath) ||
        (lease && lease.transcriptPath !== transcriptPath) ||
        (this.cachedConversationFile &&
          this.cachedConversationFile !== transcriptPath)
      )
        return undefined;
      const stat = fs.lstatSync(transcriptPath);
      if (!stat.isFile() || stat.size === 0) return undefined;
      await lease?.assertOwnedAndUnchanged();
      if (sessionId !== this.config.getSessionId() || this.state !== 'active') {
        return undefined;
      }
      return readManagedExecutionEvidenceSync(transcriptPath) === false
        ? transcriptPath
        : undefined;
    } catch {
      // The hint is optional; a missing or unreadable transcript is no error.
      return undefined;
    }
  }

  private captureLegacyArchiveGeneration(
    readIdentity?: SessionArchiveReadIdentity,
  ) {
    const filePath = path.join(
      this.config.storage.getProjectDir(),
      'chats',
      `${this.getSessionId()}.jsonl`,
    );
    if (this.legacyArchiveGeneration?.filePath !== filePath) {
      this.legacyArchiveGeneration = {
        filePath,
        value: readIdentity
          ? readIdentity.generation
          : readSessionArchiveGeneration(filePath),
        readIdentity,
      };
    }
    return this.legacyArchiveGeneration;
  }

  private ensureConversationFile(): string {
    if (this.cachedConversationFile) return this.cachedConversationFile;
    this.ensureChatsDir();
    const { filePath, value, readIdentity } =
      this.captureLegacyArchiveGeneration();
    // The async writer validates the archive epoch before writing. Only
    // creation needs the lock here; an existing file needs no mutation.
    if (!fs.existsSync(filePath)) {
      try {
        withSessionArchiveWriteLockSync(filePath, () => {
          assertSessionArchiveGeneration(filePath, value, readIdentity);
          this.createConversationFile(filePath);
        });
      } catch (error) {
        if (error instanceof SessionTranscriptChangedError) {
          throw this.enterWriteFailure(error, this.getSessionId());
        }
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        // Another writer is initializing, or maintenance is in progress.
        // Defer the create to the queued write's async lock instead of
        // dropping the first record on otherwise healthy contention.
        return filePath;
      }
    }
    this.cacheConversationFile(filePath);
    return filePath;
  }

  private createConversationFile(filePath: string, retried = false): void {
    try {
      fs.writeFileSync(filePath, '', { flag: 'wx', encoding: 'utf8' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      if (code === 'ENOENT' && !retried && this.chatsDirEnsured) {
        this.chatsDirEnsured = false;
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        return this.createConversationFile(filePath, true);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to create conversation file at ${filePath}: ${message}`,
      );
    }
  }

  private cacheConversationFile(filePath: string): void {
    if (isManagedExecutionTranscriptSync(filePath)) {
      throw new SessionExecutionEngineError(
        this.getSessionId(),
        'belongs to managed, cannot record with legacy',
      );
    }
    // A Config storage rotation may have happened while this write queued.
    if (this.legacyArchiveGeneration?.filePath === filePath) {
      this.cachedConversationFile = filePath;
    }
  }

  private titleSidecarPath(legacyConversationFile?: string): string {
    return sessionTitleSidecarPath(
      legacyConversationFile
        ? path.dirname(legacyConversationFile)
        : this.ensureChatsDir(),
      legacyConversationFile
        ? path.basename(legacyConversationFile, '.jsonl')
        : this.getSessionId(),
    );
  }

  private artifactSummarySidecarPath(): string {
    return sessionArtifactSummarySidecarPath(
      this.ensureChatsDir(),
      this.getSessionId(),
    );
  }

  private resolvePromptTimeTranscriptPath(
    legacyConversationFile?: string,
  ): string | undefined {
    if (legacyConversationFile) return legacyConversationFile;
    if (this.binding?.lease.transcriptPath) {
      return this.binding.lease.transcriptPath;
    }
    if (!this.config?.storage) return undefined;
    return path.join(this.ensureChatsDir(), `${this.getSessionId()}.jsonl`);
  }

  private promptTimeSidecarPath(
    legacyConversationFile?: string,
  ): string | undefined {
    const transcriptPath = this.resolvePromptTimeTranscriptPath(
      legacyConversationFile,
    );
    if (!transcriptPath) return undefined;
    return sessionPromptTimeSidecarPath(
      path.dirname(transcriptPath),
      path.basename(transcriptPath, '.jsonl'),
    );
  }

  private clearPrefixUuidBloom(): void {
    this.prefixUuidBloom = undefined;
    this.prefixUuidBloomPath = undefined;
    this.prefixHash = undefined;
    this.prefixChunkHasher = undefined;
    this.prefixHashOffset = 0;
    this.prefixExpectedSize = 0;
    this.prefixFileIdentity = undefined;
    this.prefixExpectedMtimeMs = undefined;
    this.prefixBloomNeedsResize = false;
    this.rejectedSidecarSignature = undefined;
  }

  private matchesExpectedPrefixFile(stats: fs.Stats | undefined): boolean {
    if (
      this.prefixExpectedSize === 0 &&
      this.prefixFileIdentity === undefined
    ) {
      return !stats || stats.size === 0;
    }
    return (
      stats !== undefined &&
      typeof stats.size === 'number' &&
      this.prefixFileIdentity !== undefined &&
      stats.size === this.prefixExpectedSize &&
      stats.dev === this.prefixFileIdentity.dev &&
      stats.ino === this.prefixFileIdentity.ino &&
      stats.mtimeMs === this.prefixExpectedMtimeMs
    );
  }

  private async catchUpPrefixStateFromSidecarAsync(
    transcriptPath: string,
    existing: {
      snapshotSize: number;
      prefixSha256?: string;
      prefixChunkDigest?: SessionPromptTimeChunkDigest;
      prefixUuidBloom: { bits: string; hashes: number; count: number };
    },
    targetStats: fs.Stats,
  ): Promise<
    'caught_up' | 'bloom_ceiling' | 'verified_prefix_only' | 'unverified'
  > {
    const targetSize = targetStats.size;
    const seeded = await seedVerifiedPromptPrefixStateAsync({
      filePath: transcriptPath,
      prefixSize: existing.snapshotSize,
      expectedSha256: existing.prefixSha256,
      expectedChunkDigest: existing.prefixChunkDigest,
      requireTrailingNewline: true,
    });
    if (!seeded) return 'unverified';
    const bloom = decodePromptUuidBloom(existing.prefixUuidBloom);
    if (!bloom) return 'unverified';

    const expectedTailBytes = targetSize - existing.snapshotSize;
    if (expectedTailBytes <= 0) return 'unverified';

    let tailBytes = 0;
    let remainder = '';
    let parseComplete = true;
    const decoder = new StringDecoder('utf8');
    const stream = fs.createReadStream(transcriptPath, {
      start: existing.snapshotSize,
      end: targetSize - 1,
      highWaterMark: 256 * 1024,
    });
    const processLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;
      const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
        trimmed,
        transcriptPath,
      );
      if (!parsed.complete) {
        parseComplete = false;
        return;
      }
      for (const value of parsed.records) {
        if (
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { uuid?: unknown }).uuid === 'string' &&
          (value as { uuid: string }).uuid.length > 0
        ) {
          addPromptUuidToBloom(bloom, (value as { uuid: string }).uuid);
        }
      }
    };
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length > 0) {
          seeded.linearHash?.update(buffer);
          seeded.chunkHasher.update(buffer);
          tailBytes += buffer.length;
          const text = remainder + decoder.write(buffer);
          const lines = text.split('\n');
          remainder = lines.pop() ?? '';
          for (const rawLine of lines) {
            processLine(rawLine);
            if (!parseComplete) {
              stream.destroy();
              break;
            }
          }
          if (!parseComplete) break;
        }
      }
      if (parseComplete) {
        const flushed = remainder + decoder.end();
        if (flushed.trim().length > 0) {
          processLine(flushed);
        }
      }
    } catch {
      return 'verified_prefix_only';
    } finally {
      stream.destroy();
    }
    if (!parseComplete || tailBytes !== expectedTailBytes) {
      return 'verified_prefix_only';
    }

    if (
      bloom.count > PROMPT_UUID_BLOOM_MAX_ITEMS ||
      (bloom.count > bloom.buffer.length &&
        bloom.buffer.length >= PROMPT_UUID_BLOOM_MAX_BYTES)
    ) {
      this.clearPrefixUuidBloom();
      return 'bloom_ceiling';
    }

    this.prefixUuidBloom = bloom;
    this.prefixUuidBloomPath = transcriptPath;
    this.prefixHash = seeded.linearHash;
    this.prefixChunkHasher = seeded.chunkHasher;
    this.prefixHashOffset = targetSize;
    this.prefixExpectedSize = targetStats.size;
    this.prefixFileIdentity = { dev: targetStats.dev, ino: targetStats.ino };
    this.prefixExpectedMtimeMs = targetStats.mtimeMs;
    this.rejectedSidecarSignature = undefined;
    if (bloom.count > bloom.buffer.length) {
      await this.resizePrefixUuidBloomFromFileAsync(transcriptPath, targetSize);
      if (!this.prefixUuidBloom) {
        this.clearPrefixUuidBloom();
        return 'bloom_ceiling';
      }
    }
    return 'caught_up';
  }

  private async resizePrefixUuidBloomFromFileAsync(
    transcriptPath: string,
    targetSize: number,
  ): Promise<void> {
    this.prefixBloomNeedsResize = false;
    if (
      !this.prefixUuidBloom ||
      this.prefixUuidBloomPath !== transcriptPath ||
      targetSize <= 0
    ) {
      return;
    }
    if (this.prefixUuidBloom.buffer.length >= PROMPT_UUID_BLOOM_MAX_BYTES) {
      this.prefixUuidBloom = undefined;
      return;
    }
    const uuids = new Set<string>();
    const stream = fs.createReadStream(transcriptPath, {
      start: 0,
      end: targetSize - 1,
      highWaterMark: 64 * 1024,
      encoding: 'utf8',
    });
    let remainder = '';
    try {
      for await (const chunk of stream) {
        const text = remainder + String(chunk);
        const lines = text.split('\n');
        remainder = lines.pop() ?? '';
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) continue;
          const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
            trimmed,
            transcriptPath,
          );
          for (const value of parsed.records) {
            if (
              typeof value === 'object' &&
              value !== null &&
              typeof (value as { uuid?: unknown }).uuid === 'string' &&
              (value as { uuid: string }).uuid.length > 0
            ) {
              uuids.add((value as { uuid: string }).uuid);
              if (uuids.size > PROMPT_UUID_BLOOM_MAX_ITEMS) {
                this.prefixUuidBloom = undefined;
                return;
              }
            }
          }
        }
      }
      const trailing = remainder.trim();
      if (trailing.length > 0) {
        const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
          trailing,
          transcriptPath,
        );
        for (const value of parsed.records) {
          if (
            typeof value === 'object' &&
            value !== null &&
            typeof (value as { uuid?: unknown }).uuid === 'string' &&
            (value as { uuid: string }).uuid.length > 0
          ) {
            uuids.add((value as { uuid: string }).uuid);
            if (uuids.size > PROMPT_UUID_BLOOM_MAX_ITEMS) {
              this.prefixUuidBloom = undefined;
              return;
            }
          }
        }
      }
    } catch {
      this.prefixUuidBloom = undefined;
      return;
    } finally {
      stream.destroy();
    }
    const nextExpected = Math.max(
      uuids.size,
      this.prefixUuidBloom.buffer.length * 2,
    );
    const resized = createPromptUuidBloom(
      Math.min(nextExpected, PROMPT_UUID_BLOOM_MAX_ITEMS),
    );
    if (!resized) {
      this.prefixUuidBloom = undefined;
      return;
    }
    for (const uuid of uuids) {
      addPromptUuidToBloom(resized, uuid);
    }
    this.prefixUuidBloom = resized;
  }

  private preparePrefixStateBeforeWrite(
    record: ChatRecord,
    legacyConversationFile: string | undefined,
  ): Promise<void> | undefined {
    const transcriptPath = this.resolvePromptTimeTranscriptPath(
      legacyConversationFile,
    );
    if (!transcriptPath) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    let stats: fs.Stats | undefined;
    try {
      stats = fs.existsSync(transcriptPath)
        ? fs.statSync(transcriptPath)
        : undefined;
    } catch {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    if (this.prefixUuidBloomPath !== undefined) {
      if (
        this.prefixUuidBloomPath !== transcriptPath ||
        !this.matchesExpectedPrefixFile(stats)
      ) {
        this.clearPrefixUuidBloom();
      } else if (
        this.prefixUuidBloom &&
        (this.prefixHash || this.prefixChunkHasher)
      ) {
        return undefined;
      }
    }
    const currentSize = stats?.size ?? 0;
    if (currentSize === 0) {
      if (record.parentUuid === null && this.lastPersistedRecordUuid === null) {
        this.prefixUuidBloom = createPromptUuidBloom(1024);
        this.prefixUuidBloomPath = transcriptPath;
        this.prefixHash = createHash('sha256');
        this.prefixChunkHasher = OpenSslPrefixChunkHasher.create();
        this.prefixHashOffset = 0;
        this.prefixExpectedSize = 0;
        this.prefixFileIdentity = stats
          ? { dev: stats.dev, ino: stats.ino }
          : undefined;
        this.prefixExpectedMtimeMs = stats?.mtimeMs;
        this.prefixBloomNeedsResize = false;
      } else {
        this.clearPrefixUuidBloom();
      }
      return undefined;
    }
    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(transcriptPath),
      path.basename(transcriptPath, '.jsonl'),
    );
    let sidecarStats: fs.Stats | undefined;
    try {
      sidecarStats = fs.existsSync(sidecarPath)
        ? fs.statSync(sidecarPath)
        : undefined;
    } catch {
      sidecarStats = undefined;
    }
    if (!stats || !sidecarStats) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    const sidecarSignature = `${sidecarPath}:${sidecarStats.dev}:${sidecarStats.ino}:${sidecarStats.size}:${sidecarStats.mtimeMs}`;
    if (this.rejectedSidecarSignature === sidecarSignature) {
      return undefined;
    }
    // Existing non-empty transcript with a persisted sidecar (e.g. resumed
    // session or after reader self-healing): carry forward the sidecar's bloom
    // and verified prefix hash only when it matches the exact pre-append file.
    return this.adoptSidecarPrefixStateAsync(
      transcriptPath,
      sidecarPath,
      stats,
      sidecarSignature,
    );
  }

  private async adoptSidecarPrefixStateAsync(
    transcriptPath: string,
    sidecarPath: string,
    stats: fs.Stats,
    sidecarSignature: string,
  ): Promise<void> {
    try {
      const sidecar = await readSessionPromptTimeSidecarAsync(sidecarPath);
      if (
        !sidecar ||
        sidecar.managed ||
        (!sidecar.prefixSha256 && !sidecar.prefixChunkDigest) ||
        !sidecar.prefixUuidBloom ||
        sidecar.fileIdentity.dev !== stats.dev ||
        sidecar.fileIdentity.ino !== stats.ino ||
        sidecar.snapshotSize !== stats.size ||
        sidecar.lastUpdated !== new Date(stats.mtimeMs).toISOString()
      ) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      const decodedBloom = decodePromptUuidBloom(sidecar.prefixUuidBloom);
      if (!decodedBloom) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      const seeded = await seedVerifiedPromptPrefixStateAsync({
        filePath: transcriptPath,
        prefixSize: stats.size,
        expectedSha256: sidecar.prefixSha256,
        expectedChunkDigest: sidecar.prefixChunkDigest,
        requireTrailingNewline: false,
      });
      if (!seeded) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      this.prefixUuidBloom = decodedBloom;
      this.prefixUuidBloomPath = transcriptPath;
      this.prefixHash = seeded.linearHash;
      this.prefixChunkHasher = seeded.chunkHasher;
      this.prefixHashOffset = stats.size;
      this.prefixExpectedSize = stats.size;
      this.prefixFileIdentity = { dev: stats.dev, ino: stats.ino };
      this.prefixExpectedMtimeMs = stats.mtimeMs;
      this.rejectedSidecarSignature = undefined;
      this.prefixBloomNeedsResize =
        decodedBloom.count >= decodedBloom.buffer.length;
    } catch {
      this.clearPrefixUuidBloom();
      this.rejectedSidecarSignature = sidecarSignature;
    }
  }

  private async advancePrefixHashToAsync(
    transcriptPath: string,
    targetSize: number,
  ): Promise<PromptPrefixDigests | undefined> {
    if (
      (!this.prefixHash && !this.prefixChunkHasher) ||
      this.prefixUuidBloomPath !== transcriptPath ||
      targetSize < this.prefixHashOffset
    ) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    if (targetSize > this.prefixHashOffset) {
      const expectedLength = targetSize - this.prefixHashOffset;
      let bytesHashed = 0;
      const stream = fs.createReadStream(transcriptPath, {
        start: this.prefixHashOffset,
        end: targetSize - 1,
        highWaterMark: 256 * 1024,
      });
      try {
        for await (const chunk of stream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buffer.length > 0) {
            this.prefixHash?.update(buffer);
            this.prefixChunkHasher?.update(buffer);
            bytesHashed += buffer.length;
          }
        }
      } catch {
        this.clearPrefixUuidBloom();
        return undefined;
      } finally {
        stream.destroy();
      }
      if (bytesHashed !== expectedLength) {
        this.clearPrefixUuidBloom();
        return undefined;
      }
      this.prefixHashOffset = targetSize;
    }
    const digests = snapshotPromptPrefixDigests({
      linearHash: this.prefixHash,
      chunkHasher: this.prefixChunkHasher,
      targetSize,
    });
    return digests.prefixSha256 !== undefined ||
      digests.prefixChunkDigest !== undefined
      ? digests
      : undefined;
  }

  private recordUuidForPrefixBloom(record: ChatRecord): void {
    // Rewind records are append-only: every earlier physical record remains in
    // the file and in the filter, so keep the bloom + hash across rewind and
    // record the rewind record's own UUID as well.
    if (!this.prefixUuidBloom || this.prefixUuidBloomPath === undefined) return;
    let postStats: fs.Stats;
    try {
      postStats = fs.statSync(this.prefixUuidBloomPath);
    } catch {
      this.clearPrefixUuidBloom();
      return;
    }
    if (
      typeof postStats?.size !== 'number' ||
      postStats.size <= this.prefixExpectedSize ||
      (this.prefixFileIdentity !== undefined &&
        (postStats.dev !== this.prefixFileIdentity.dev ||
          postStats.ino !== this.prefixFileIdentity.ino))
    ) {
      this.clearPrefixUuidBloom();
      return;
    }
    this.prefixExpectedSize = postStats.size;
    this.prefixFileIdentity = { dev: postStats.dev, ino: postStats.ino };
    this.prefixExpectedMtimeMs = postStats.mtimeMs;
    addPromptUuidToBloom(this.prefixUuidBloom, record.uuid);
    if (this.prefixUuidBloom.count > this.prefixUuidBloom.buffer.length) {
      this.prefixBloomNeedsResize = true;
    }
  }

  private async updatePromptTimeSidecar(
    record: ChatRecord,
    promptTime: string | undefined,
    legacyConversationFile: string | undefined,
    updateActiveTail: boolean,
  ): Promise<void> {
    try {
      const transcriptPath = this.resolvePromptTimeTranscriptPath(
        legacyConversationFile,
      );
      if (!transcriptPath) return;
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(transcriptPath),
        path.basename(transcriptPath, '.jsonl'),
      );
      if (record.subtype === 'rewind') {
        removeSessionPromptTimeSidecar(sidecarPath);
        return;
      }
      if (
        promptTime === undefined ||
        !updateActiveTail ||
        this.managedSink ||
        typeof record.cwd !== 'string' ||
        record.cwd.length === 0
      ) {
        return;
      }
      const stats = fs.statSync(transcriptPath);
      if (
        this.prefixUuidBloomPath === transcriptPath &&
        !this.matchesExpectedPrefixFile(stats)
      ) {
        this.clearPrefixUuidBloom();
      }
      if (
        this.prefixBloomNeedsResize &&
        this.prefixUuidBloom &&
        this.prefixUuidBloomPath === transcriptPath
      ) {
        await this.resizePrefixUuidBloomFromFileAsync(
          transcriptPath,
          stats.size,
        );
      }
      const advanced =
        stats.size > 0 &&
        (this.prefixHash || this.prefixChunkHasher) &&
        this.prefixUuidBloomPath === transcriptPath
          ? await this.advancePrefixHashToAsync(transcriptPath, stats.size)
          : undefined;
      let prefixSha256 = advanced?.prefixSha256;
      let prefixChunkDigest = advanced?.prefixChunkDigest;
      let prefixUuidBloom =
        (prefixSha256 !== undefined || prefixChunkDigest !== undefined) &&
        this.prefixUuidBloom &&
        this.prefixUuidBloomPath === transcriptPath
          ? encodePromptUuidBloom(this.prefixUuidBloom)
          : undefined;
      let firstRecordOwner = {
        sessionId: record.sessionId,
        cwd: record.cwd,
      };
      // Catch up from (or preserve) a verified reader-healed sidecar carrying
      // valid prefix state when this writer does not hold prefix state (e.g. a
      // mid-turn list read healed at S0 and assistant output grew the file
      // before this prompt), avoiding repeated full-prefix re-hashing or
      // clobbering tail-extension state with a prefix-less checkpoint.
      if (prefixSha256 === undefined && prefixChunkDigest === undefined) {
        const existing = await readSessionPromptTimeSidecarAsync(sidecarPath);
        if (
          existing &&
          !existing.managed &&
          (existing.prefixSha256 || existing.prefixChunkDigest) &&
          existing.prefixUuidBloom &&
          stats.ino !== 0 &&
          existing.fileIdentity.dev === stats.dev &&
          existing.fileIdentity.ino === stats.ino &&
          existing.firstRecordOwner.sessionId === record.sessionId &&
          existing.snapshotSize < stats.size
        ) {
          const catchUp = await this.catchUpPrefixStateFromSidecarAsync(
            transcriptPath,
            {
              snapshotSize: existing.snapshotSize,
              prefixSha256: existing.prefixSha256,
              prefixChunkDigest: existing.prefixChunkDigest,
              prefixUuidBloom: existing.prefixUuidBloom,
            },
            stats,
          );
          if (
            catchUp === 'caught_up' &&
            (this.prefixHash || this.prefixChunkHasher) &&
            this.prefixUuidBloom
          ) {
            const caughtUpDigests = snapshotPromptPrefixDigests({
              linearHash: this.prefixHash,
              chunkHasher: this.prefixChunkHasher,
              targetSize: stats.size,
            });
            prefixSha256 = caughtUpDigests.prefixSha256;
            prefixChunkDigest = caughtUpDigests.prefixChunkDigest;
            prefixUuidBloom = encodePromptUuidBloom(this.prefixUuidBloom);
            firstRecordOwner = existing.firstRecordOwner;
          } else if (catchUp === 'verified_prefix_only') {
            return;
          }
        }
      }
      const outcome = await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        {
          fileIdentity: { dev: stats.dev, ino: stats.ino },
          snapshotSize: stats.size,
          lastUpdated: new Date(stats.mtimeMs).toISOString(),
          lastUserPromptAt: promptTime,
          leafUuid: record.uuid,
          firstRecordOwner,
          ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
          ...(prefixChunkDigest !== undefined ? { prefixChunkDigest } : {}),
          ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
        },
      );
      if (outcome !== 'written') {
        debugLogger.debug(
          `prompt-time sidecar write skipped session=${record.sessionId} path=${sidecarPath}`,
        );
      }
    } catch {
      // Best-effort: a missing sidecar must never fail transcript recording.
    }
  }

  /**
   * Keeps the session list label independent of the transcript's head. A
   * transcript can be rebuilt without its first records (the writer recreates
   * a missing file on the next append), and the list otherwise degrades to a
   * bare session id. Managed logs own their metadata and are skipped.
   */
  private persistListTitle(
    displayName: string,
    source: 'manual' | 'auto' | 'prompt',
    legacyConversationFile?: string,
  ): void {
    if (this.managedSink) return;
    try {
      writeSessionTitleSidecar(
        this.titleSidecarPath(legacyConversationFile),
        displayName,
        source,
      );
    } catch {
      // Best-effort: a missing sidecar must never fail a rename.
    }
  }

  private preparePromptTitleProjection(
    record: ChatRecord,
    legacyConversationFile?: string,
  ): StrictRecordAppendOptions['afterWrite'] {
    // The projected restore carries no record stream, so a later prompt
    // cannot stand in for the original prompt when the transcript loses its head.
    if (this.managedSink || this.firstPromptUnknown) return undefined;
    const text = firstPromptLabelText(record).trim();
    if (!text) return undefined;
    const project = (filePath?: string) => {
      const sidecarPath = this.titleSidecarPath(filePath);
      // An earlier prompt or an explicit title always wins.
      if (readSessionTitleSidecar(sidecarPath)) return;
      writeSessionTitleSidecar(
        sidecarPath,
        truncateTitleForList(text),
        'prompt',
      );
    };
    try {
      // An already published title requires no lock or write.
      if (
        readSessionTitleSidecar(this.titleSidecarPath(legacyConversationFile))
      ) {
        return undefined;
      }
      if (this.pendingPromptTitleProjections === 0) {
        if (!legacyConversationFile) {
          project(); // The active writer already owns the long-lived lease.
          return undefined;
        }
        const generation = this.legacyArchiveGeneration;
        const published = withSessionArchiveWriteLockSync(
          legacyConversationFile,
          () => {
            assertSessionArchiveGeneration(
              legacyConversationFile,
              generation?.value,
              generation?.readIdentity,
            );
            if (!fs.existsSync(legacyConversationFile)) return false;
            project(legacyConversationFile);
            return true;
          },
        );
        if (published) return undefined;
      }
    } catch {
      // A busy or unwritable sidecar must never drop a transcript record.
    }
    // The queued append retries under the same lock. A later prompt cannot
    // bypass a deferred one and take the label first.
    this.pendingPromptTitleProjections++;
    return (filePath) => {
      try {
        project(filePath);
      } catch {
        // Best effort: the transcript is still authoritative.
      } finally {
        this.pendingPromptTitleProjections--;
      }
    };
  }

  /**
   * Restores the list label from a resolved transcript on resume. Without
   * this, sessions created before the sidecar existed (or before the current
   * writer attached) would only gain one on their next prompt, which a resumed
   * session never gets because the first prompt is already in its history.
   */
  private seedTitleSidecar(promptDisplayText?: string): void {
    if (this.managedSink || (!this.currentCustomTitle && !promptDisplayText)) {
      return;
    }
    try {
      if (this.writerLeaseRequired) {
        this.seedTitleSidecarWhileOwned(promptDisplayText);
        return;
      }
      const { filePath, value, readIdentity } =
        this.captureLegacyArchiveGeneration();
      if (!fs.existsSync(filePath)) return;
      const seed = () => {
        assertSessionArchiveGeneration(filePath, value, readIdentity);
        if (fs.existsSync(filePath)) {
          this.seedTitleSidecarWhileOwned(promptDisplayText, filePath);
        }
      };
      try {
        withSessionArchiveWriteLockSync(filePath, seed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        // Do not let the next prompt take the label before this resume seed.
        this.pendingPromptTitleProjections++;
        this.operationTail = this.operationTail.then(async () => {
          try {
            const lock = await acquireSessionArchiveWriteLock(filePath, {
              retryContention: true,
            });
            try {
              lock.assertHeld();
              seed();
            } finally {
              await lock.release();
            }
          } catch {
            // A failed seed does not break the resumed recorder.
          } finally {
            this.pendingPromptTitleProjections--;
          }
        });
      }
    } catch {
      // Best-effort: a missing sidecar is a label gap, not a resume failure.
    }
  }

  private seedTitleSidecarWhileOwned(
    promptDisplayText?: string,
    legacyConversationFile?: string,
  ): void {
    const sidecarPath = this.titleSidecarPath(legacyConversationFile);
    const existing = readSessionTitleSidecar(sidecarPath);
    const customTitle = this.currentCustomTitle?.trim();
    if (customTitle) {
      const source = this.currentTitleSource ?? 'manual';
      if (existing?.source === source && existing.displayName === customTitle) {
        return;
      }
      writeSessionTitleSidecar(sidecarPath, customTitle, source);
      return;
    }
    // An explicit name already on disk outranks a prompt-derived guess.
    if (existing && existing.source !== 'prompt') return;
    const prompt = promptDisplayText?.trim();
    if (!prompt) return;
    const label = truncateTitleForList(prompt);
    if (existing?.source === 'prompt' && existing.displayName === label) {
      return;
    }
    writeSessionTitleSidecar(sidecarPath, label, 'prompt');
  }

  private restoreSessionState(
    sessionData?: TelemetryDeletionIds & {
      conversation: { messages: ChatRecord[] };
      lastCompletedUuid: string | null;
    },
    persistedTitleInfo?: { title?: string; source?: TitleSource },
  ): void {
    this.lastRecordUuid = sessionData?.lastCompletedUuid ?? null;
    this.lastPersistedRecordUuid = this.lastRecordUuid;
    this.deletedTelemetryPromptIds = new Set(
      sessionData?.deletedTelemetryPromptIds,
    );
    this.deletedTelemetryAgentLaunchIds = new Set(
      sessionData?.deletedTelemetryAgentLaunchIds,
    );
    this.resetExternalRecordIndex();
    this.currentCustomTitle = undefined;
    this.currentTitleSource = undefined;
    this.currentParentSessionId = undefined;
    this.currentSourceType = undefined;
    this.currentSourceId = undefined;
    this.currentSessionModel = undefined;
    this.currentSessionApprovalMode = undefined;
    this.currentSessionWorkflowMode = undefined;
    this.activeBranchRecords = [];
    this.summaries.restore();
    this.activeBranchBaseUuid = null;
    this.idleTrimState.clear();
    this.advanceBranch();
    this.pendingBranchToolCalls = [];
    this.userDisplayTextsForTitle.length = 0;
    this.modPromptKeysForTitle.clear();
    this.firstPromptUnknown = false;
    if (!sessionData) {
      this.prefixUuidBloom = createPromptUuidBloom(1024);
      this.prefixUuidBloomPath = undefined;
      return;
    }
    this.clearPrefixUuidBloom();
    this.rebuildTurnBoundaries(
      sessionData.conversation.messages,
      sessionData.lastCompletedUuid,
    );
    // Tracked separately from `userDisplayTextsForTitle`: that buffer keeps
    // only the newest 20 prompts, so its head is not the session's first turn.
    let firstPromptText: string | undefined;
    for (const record of sessionData.conversation.messages) {
      if (record.type === 'user' && record.subtype === undefined) {
        this.trackTitleText(record);
        if (firstPromptText === undefined) {
          firstPromptText = firstPromptLabelText(record).trim() || undefined;
        }
      }
      if (record.type !== 'system') continue;
      if (record.subtype === 'custom_title') {
        const payload = record.systemPayload as
          | CustomTitleRecordPayload
          | undefined;
        this.currentCustomTitle = payload?.customTitle;
        this.currentTitleSource = payload?.titleSource;
      } else if (record.subtype === 'parent_session') {
        this.currentParentSessionId = (
          record.systemPayload as ParentSessionRecordPayload | undefined
        )?.parentSessionId;
      } else if (record.subtype === 'session_source') {
        const payload = record.systemPayload as
          | SessionSourceRecordPayload
          | undefined;
        this.currentSourceType = payload?.sourceType;
        this.currentSourceId = payload?.sourceId;
      } else if (record.subtype === 'session_model') {
        if (isValidSessionModelPayload(record.systemPayload)) {
          this.currentSessionModel = normalizeSessionModelPayload(
            record.systemPayload,
          );
        }
      } else if (record.subtype === 'session_workflow_mode') {
        if (isValidSessionWorkflowModePayload(record.systemPayload)) {
          this.currentSessionWorkflowMode = record.systemPayload.enabled;
        }
      } else if (record.subtype === 'session_automatic_memory') {
        const p = autoMem.readSessionAutomaticMemoryPolicy(
          record.systemPayload,
        );
        if (p) this.currentSessionAutomaticMemory = p;
      } else if (record.subtype === 'session_approval_mode') {
        if (isValidSessionApprovalModePayload(record.systemPayload)) {
          this.currentSessionApprovalMode = normalizeSessionApprovalModePayload(
            record.systemPayload,
          );
        }
      }
    }
    if (persistedTitleInfo !== undefined) {
      this.currentCustomTitle = persistedTitleInfo.title;
      this.currentTitleSource = persistedTitleInfo.source;
    }
    if (this.currentCustomTitle) {
      this.bytesSinceTitleAnchor = METADATA_REANCHOR_BYTES;
    }
    if (this.currentSourceType) {
      this.bytesSinceSourceAnchor = METADATA_REANCHOR_BYTES;
    }
    this.seedTitleSidecar(firstPromptText);
  }

  private trackTitleText(record: ChatRecord): void {
    this.userDisplayTextsForTitle.push(titleText(record));
    if (this.userDisplayTextsForTitle.length > MAX_TITLE_USER_DISPLAY_TEXTS) {
      this.userDisplayTextsForTitle.shift();
    }
    // A prompt sent as the person's words reads as theirs to the model too,
    // and its bare text would also match a prompt the person typed alike.
    const key =
      record.provenance === 'mod_prompt' &&
      !(record.systemPayload as UserPromptRecordPayload | undefined)?.asUser
        ? modPromptTitleKey(record.message?.parts ?? [])
        : undefined;
    if (key?.trim()) {
      // A key submitted again is the newest, so it is evicted last.
      this.modPromptKeysForTitle.delete(key);
      this.modPromptKeysForTitle.add(key);
      // Only recent messages reach a title.
      if (this.modPromptKeysForTitle.size > MAX_TITLE_USER_DISPLAY_TEXTS) {
        const [oldest] = this.modPromptKeysForTitle;
        this.modPromptKeysForTitle.delete(oldest!);
      }
    }
  }

  private restoreProjectedState(state: ChatRecordingRestoreState): void {
    // A projection only exists for a transcript that is already on disk, so
    // the first prompt (if any) predates this recorder. No record stream is
    // carried here, so the seed cannot recover it.
    this.firstPromptUnknown = true;
    this.clearPrefixUuidBloom();
    this.lastRecordUuid = state.lastCompletedUuid;
    this.lastPersistedRecordUuid = state.lastCompletedUuid;
    this.deletedTelemetryPromptIds = new Set(state.deletedTelemetryPromptIds);
    this.deletedTelemetryAgentLaunchIds = new Set(
      state.deletedTelemetryAgentLaunchIds,
    );
    this.resetExternalRecordIndex();
    this.activeBranchBaseUuid = state.lastCompletedUuid;
    this.idleTrimState.clear();
    this.summaries.restore(state.summaryTurns);
    this.turnParentUuids = [...state.turnParentUuids];
    this.rejectedIds = new Set(state.rejectedPromptIds);
    this.turnPromptIds = state.turnPromptIds
      ? [...state.turnPromptIds]
      : Array.from(state.turnParentUuids, () => undefined);
    this.turnDaemonPromptIds = state.turnDaemonPromptIds
      ? [...state.turnDaemonPromptIds]
      : Array.from(state.turnParentUuids, () => undefined);
    this.currentCustomTitle = state.customTitle;
    this.currentTitleSource = state.titleSource;
    this.currentParentSessionId = state.parentSessionId;
    this.currentSourceType = state.sourceType;
    this.currentSourceId = state.sourceId;
    this.currentSessionModel = state.sessionModel
      ? normalizeSessionModelPayload(state.sessionModel)
      : undefined;
    this.currentSessionWorkflowMode = isValidSessionWorkflowModePayload(
      state.sessionWorkflowMode,
    )
      ? state.sessionWorkflowMode.enabled
      : undefined;
    this.currentSessionAutomaticMemory =
      autoMem.readSessionAutomaticMemoryPolicy(state.sessionAutomaticMemory);
    this.currentSessionApprovalMode = state.sessionApprovalMode
      ? normalizeSessionApprovalModePayload(state.sessionApprovalMode)
      : undefined;
    if (this.currentCustomTitle) {
      this.bytesSinceTitleAnchor = METADATA_REANCHOR_BYTES;
    }
    if (this.currentSourceType) {
      this.bytesSinceSourceAnchor = METADATA_REANCHOR_BYTES;
    }
    this.seedTitleSidecar();
  }

  activate(
    lease: SessionWriterLease,
    sessionData?: TelemetryDeletionIds & {
      conversation: { messages: ChatRecord[] };
      lastCompletedUuid: string | null;
    },
    persistedTitleInfo?: { title?: string; source?: TitleSource },
    restoreState?: ChatRecordingRestoreState,
  ): void {
    if (
      !this.writerLeaseRequired ||
      this.state !== 'inactive' ||
      lease.sessionId !== this.config.getSessionId()
    ) {
      throw new SessionWriterUnavailableError();
    }
    this.binding = { sessionId: lease.sessionId, lease };
    if (restoreState) {
      this.restoreProjectedState(restoreState);
    } else {
      this.restoreSessionState(sessionData, persistedTitleInfo);
    }
    this.state = 'active';
    this.acceptingWrites = true;
  }

  /**
   * Creates base fields for a ChatRecord.
   */
  private createBaseRecord(
    type: ChatRecord['type'],
  ): Omit<ChatRecord, 'message' | 'tokens' | 'model' | 'toolCallsMetadata'> {
    const cwd = this.config.getProjectRoot();
    const background = backgroundTurnContext.getStore();
    const backgroundTurn =
      background?.active &&
      background.sessionId === this.getSessionId() &&
      !getCurrentAgentId()
        ? background.turn
        : undefined;
    return {
      ...(backgroundTurn ? { backgroundTurn } : {}),
      uuid: randomUUID(),
      parentUuid: this.lastRecordUuid,
      sessionId: this.getSessionId(),
      timestamp: new Date().toISOString(),
      type,
      provenance:
        type === 'user'
          ? 'real_user'
          : type === 'assistant'
            ? 'assistant_output'
            : type === 'tool_result'
              ? 'tool_result'
              : 'system',
      cwd,
      version: this.config.getCliVersion() || 'unknown',
      gitBranch: this.getCachedGitBranch(cwd),
    };
  }

  private getCachedGitBranch(cwd: string): string | undefined {
    if (!this.cachedGitBranch || this.cachedGitBranch.cwd !== cwd) {
      this.cachedGitBranch = { cwd, branch: getGitBranch(cwd) };
    }
    return this.cachedGitBranch.branch;
  }

  private enterWriteFailure(
    cause: unknown,
    sessionId: string,
    operation = 'append',
  ): Error {
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    this.acceptingWrites = false;
    if (
      !this.integrityFailure &&
      (failure instanceof SessionWriterLostError ||
        failure instanceof SessionTranscriptChangedError ||
        failure instanceof SessionWriterUnavailableError)
    ) {
      this.integrityFailure = failure;
      this.state = 'integrity_failed';
      debugLogger.error(
        `Session writer failure sessionId=${sessionId} operation=${operation} errorKind=${failure.errorKind}`,
      );
    }
    if (!this.writeFailure) {
      this.writeFailure = failure;
      this.lastRecordUuid = this.lastPersistedRecordUuid;
      debugLogger.error('Chat recording failure:', this.writeFailure);
      try {
        const notification = this.onWriteFailure?.({
          sessionId,
          error: this.writeFailure,
        });
        if (notification) {
          void notification.catch((error) => {
            debugLogger.debug(
              'Chat recording failure listener rejected:',
              error,
            );
          });
        }
      } catch (error) {
        debugLogger.debug('Chat recording failure listener threw:', error);
      }
    }
    return this.integrityFailure ?? this.writeFailure;
  }

  private updateActiveBranch(record: ChatRecord): void {
    const next = applyActiveBranchAppend(
      this.activeBranchRecords,
      this.activeBranchBaseUuid,
      this.pendingBranchToolCalls,
      this.idleTrimState,
      record,
      this.turnParentUuids.length,
    );
    this.activeBranchRecords = next.records;
    this.activeBranchBaseUuid = next.baseUuid;
    this.pendingBranchToolCalls = next.pendingToolCalls;
    this.summaries.append(record, this.turnParentUuids.length);
  }

  /**
   * Set for a Managed session: its records go to the authority's record sink
   * instead of straight into the transcript.
   */
  private managedSink?: ManagedSessionRecordWriter;

  /** The Managed log's size when the recorder last measured its growth. */
  private managedLogSizeSeen = 0;

  /**
   * Routes every record of a Managed session through its authority. Bound
   * before activation, so no record of the session reaches the transcript
   * directly.
   */
  bindManagedSink(sink: ManagedSessionRecordWriter): void {
    if (
      !this.writerLeaseRequired ||
      this.state !== 'inactive' ||
      this.managedSink !== undefined
    ) {
      throw new SessionWriterUnavailableError();
    }
    this.managedSink = sink;
    this.managedLogSizeSeen = sink.logSize() ?? 0;
  }

  /**
   * Whether a Managed session must refuse the record. The refusal happens
   * before the record is queued: a failed write would stop the recorder for
   * the rest of the session.
   */
  private refusesManagedRecord(record: ChatRecord): boolean {
    return this.managedSink !== undefined && !this.managedSink.canCarry(record);
  }

  private enqueueRecordWrite(
    record: ChatRecord,
    legacyConversationFile?: string,
    updateActiveTail = true,
    afterWrite?: StrictRecordAppendOptions['afterWrite'],
  ): Promise<void> {
    const generation = this.legacyArchiveGeneration;
    const promptTime = userPromptTimestamp(record);
    const changesPromptTime =
      promptTime !== undefined || record.subtype === 'rewind';
    const pendingWrite = this.operationTail.then(async () => {
      if (this.writeFailure) throw this.writeFailure;
      const managedSink = this.managedSink;
      if (!managedSink) this.syncCwdSidecar(this.config.getProjectRoot());
      try {
        const lease = this.binding?.lease;
        if (managedSink) {
          // The authority appends through the same lease; writing the record
          // here as well would leave a raw line in the Managed Session log.
          this.clearPrefixUuidBloom();
          await managedSink.write(record);
        } else if (lease) {
          const prep = this.preparePrefixStateBeforeWrite(record, undefined);
          if (prep) await prep;
          await lease.appendJsonLine(record);
          this.recordUuidForPrefixBloom(record);
        } else if (!this.writerLeaseRequired && legacyConversationFile) {
          const lock = await acquireSessionArchiveWriteLock(
            legacyConversationFile,
            { retryContention: true },
          );
          try {
            lock.assertHeld();
            // A different recorder may have promoted since we opened. The
            // promotion validates its transcript under this same archive lock.
            await assertLegacyHistoryCurrent(
              this.config.storage.getRuntimeBaseDir(),
              record.sessionId,
              legacyConversationFile,
              generation,
            );
            const prep = this.preparePrefixStateBeforeWrite(
              record,
              legacyConversationFile,
            );
            if (prep) await prep;
            if (this.cachedConversationFile !== legacyConversationFile) {
              this.createConversationFile(legacyConversationFile);
              this.cacheConversationFile(legacyConversationFile);
            }
            await jsonl.writeLine(legacyConversationFile, record);
            lock.assertHeld();
            // This recorder has now joined the transcript under the archive
            // lock. Subsequent writes only need the captured generation.
            if (generation) generation.readIdentity = undefined;
            this.recordUuidForPrefixBloom(record);
            if (changesPromptTime) {
              await this.updatePromptTimeSidecar(
                record,
                promptTime,
                legacyConversationFile,
                updateActiveTail,
              );
              lock.assertHeld();
            }
            afterWrite?.(legacyConversationFile);
          } finally {
            await lock.release();
          }
        } else {
          throw new SessionWriterUnavailableError();
        }
        if (managedSink || lease) {
          if (changesPromptTime) {
            await this.updatePromptTimeSidecar(
              record,
              promptTime,
              undefined,
              updateActiveTail,
            );
          }
          afterWrite?.();
        }
        if (updateActiveTail) {
          this.lastPersistedRecordUuid = record.uuid;
        }
      } catch (error) {
        throw this.enterWriteFailure(error, record.sessionId);
      }
      if (changesPromptTime) {
        this.notifyLastUserPromptRecorded(promptTime, record.sessionId);
      }
      if (managedSink) await this.anchorManagedMetadata(managedSink);
    });
    this.operationTail = pendingWrite.then(
      () => undefined,
      () => undefined,
    );
    return pendingWrite;
  }

  /**
   * Fire-and-forget: queues a JSONL write on the internal operation tail.
   * A failed write permanently degrades this recorder; already-queued
   * descendants are skipped and later fire-and-forget calls become no-ops.
   */
  private appendRecord(
    record: ChatRecord,
    options?: StrictRecordAppendOptions,
  ): void {
    if (this.writeFailure || !this.acceptingWrites || this.state !== 'active')
      return;
    if (this.refusesManagedRecord(record)) {
      debugLogger.warn(
        `Managed session ${record.sessionId} dropped a ${record.type} record${
          record.subtype ? ` with subtype ${record.subtype}` : ''
        } that its log cannot carry`,
      );
      return;
    }
    if (this.topologyFence) {
      this.topologyFence.buffered.push({ record, options });
      return;
    }
    if (options?.telemetrySidecar) {
      this.enqueueUiTelemetrySidecar(record);
      return;
    }
    const legacyConversationFile = this.writerLeaseRequired
      ? undefined
      : this.ensureConversationFile();
    const updateActiveTail = options?.updateActiveTail !== false;
    if (updateActiveTail) {
      this.lastRecordUuid = record.uuid;
      this.updateActiveBranch(record);
    }
    this.enqueueRecordWrite(
      record,
      legacyConversationFile,
      updateActiveTail,
      options?.projectPromptTitle
        ? this.preparePromptTitleProjection(record, legacyConversationFile)
        : options?.afterWrite,
    );
    this.updateMetadataAnchorTracking(record);
  }

  private async appendRecordStrict(
    record: ChatRecord,
    options?: StrictRecordAppendOptions,
  ): Promise<void> {
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    if (
      options?.expectedBranchGeneration !== undefined &&
      this.branchGeneration !== options.expectedBranchGeneration
    )
      throw new Error(
        'Cannot save view state during a transcript branch change',
      );
    if (this.refusesManagedRecord(record)) {
      throw new ManagedSessionRecordRefusedError(record);
    }
    if (this.topologyFence) {
      await new Promise<void>((resolve, reject) => {
        this.topologyFence!.buffered.push({
          record,
          options,
          resolve,
          reject,
        });
      });
      return;
    }

    const updateActiveTail = options?.updateActiveTail !== false;
    const legacyConversationFile = this.writerLeaseRequired
      ? undefined
      : this.ensureConversationFile();
    if (updateActiveTail) {
      this.lastRecordUuid = record.uuid;
      this.updateActiveBranch(record);
    }
    const pendingWrite = this.enqueueRecordWrite(
      record,
      legacyConversationFile,
      updateActiveTail,
      options?.projectPromptTitle
        ? this.preparePromptTitleProjection(record, legacyConversationFile)
        : options?.afterWrite,
    );
    // Keep anchor accounting in logical queue order, matching appendRecord.
    // Once accepted, a failed write permanently stops this recorder, so no
    // rollback of this bookkeeping is needed on rejection.
    this.updateMetadataAnchorTracking(record);

    await pendingWrite;
  }

  private releaseTopologyFence(fence: TranscriptTopologyFence): void {
    if (this.topologyFence !== fence) return;
    this.topologyFence = undefined;
    for (const intent of fence.buffered) {
      if (this.isDeletedTelemetry(intent.record)) {
        intent.resolve?.();
        continue;
      }
      // Side artifacts keep updateActiveTail=false, but still move behind the
      // reserved checkpoint so they cannot become siblings of the completed
      // turn and invalidate the active transcript topology.
      intent.record.parentUuid = this.lastRecordUuid;
      if (intent.resolve && intent.reject) {
        void this.appendRecordStrict(intent.record, intent.options).then(
          intent.resolve,
          intent.reject,
        );
      } else {
        this.appendRecord(intent.record, intent.options);
      }
    }
  }

  /**
   * Keep title and source metadata inside the reader's tail window by
   * counting bytes accepted since each metadata record and re-anchoring
   * independently before either can drift beyond that window.
   *
   * Each metadata subtype resets only its own counter. Otherwise, active or
   * pending metadata accumulates the serialized record size and is re-appended
   * to EOF once its threshold is reached.
   *
   * Size estimate uses `JSON.stringify` for parity with the actual
   * write path (`jsonl.writeLine` serializes the same way). It's an
   * extra serialize per record, but appendRecord is already gated by
   * an async I/O write whose cost dominates by orders of magnitude.
   *
   * Byte count uses `Buffer.byteLength(..., 'utf8')`, not `String.length`:
   * `String.length` counts UTF-16 code units, but `jsonl.writeLine`
   * emits UTF-8 — multi-byte characters (CJK, emoji) are 2–3× larger
   * on disk than `.length` reports, and undercounting would let the
   * actual on-disk distance from the last anchor blow past the 64KB
   * tail window before the threshold fires.
   *
   * A Managed session only resets its anchor counters here;
   * {@link anchorManagedMetadata} measures its log once each record lands.
   */
  private updateMetadataAnchorTracking(record: ChatRecord): void {
    const isTitleAnchor =
      record.type === 'system' && record.subtype === 'custom_title';
    const isSourceAnchor =
      record.type === 'system' && record.subtype === 'session_source';
    if (isTitleAnchor) {
      this.bytesSinceTitleAnchor = 0;
      this.hasNonTitleContentSinceTitleAnchor = false;
    }
    if (isSourceAnchor) {
      this.bytesSinceSourceAnchor = 0;
    }
    const trackTitle =
      !isTitleAnchor &&
      (this.currentCustomTitle !== undefined || this.pendingTitleWrites > 0);
    const trackSource =
      !isSourceAnchor &&
      (this.currentSourceType !== undefined || this.pendingSourceWrites > 0);
    if (!trackTitle && !trackSource) return;
    if (this.managedSink) return;
    let serializedRecord: string;
    try {
      serializedRecord = JSON.stringify(record);
    } catch {
      // Anchor bookkeeping must not change the writer's success contract.
      // The real serializer will surface the failure through writeChain.
      return;
    }
    const bytes = Buffer.byteLength(serializedRecord, 'utf8') + 1;
    if (trackTitle) {
      this.hasNonTitleContentSinceTitleAnchor = true;
      this.bytesSinceTitleAnchor += bytes;
    }
    if (trackSource) {
      this.bytesSinceSourceAnchor += bytes;
    }
    if (
      this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingTitleWrites === 0
    ) {
      this.reanchorTitle();
    }
    if (
      this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingSourceWrites === 0
    ) {
      this.reanchorSessionSource();
    }
  }

  /**
   * Keeps a Managed session's title and source inside the readers' windows.
   * The readers scan the same windows as on a Legacy transcript, but a
   * record's own size does not tell how far the log moved: the record is
   * committed inside transaction records, its content goes to a resource, and
   * activation renewals append between records. So once a record lands, the
   * growth of the log is counted, and a due anchor is written right behind
   * that record, inside the same queued write: it lands before anything
   * queued later, and a flush waits for it. Growth of records that were queued
   * before an anchor still counts against that anchor, so a re-anchor comes
   * early rather than late.
   */
  private async anchorManagedMetadata(
    sink: ManagedSessionRecordWriter,
  ): Promise<void> {
    this.countManagedLogGrowth(sink);
    const anchors: ChatRecord[] = [];
    if (
      this.currentCustomTitle &&
      this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingTitleWrites === 0
    ) {
      anchors.push(
        this.titleAnchorRecord(
          this.currentCustomTitle,
          this.currentTitleSource,
        ),
      );
    }
    if (
      this.currentSourceType &&
      this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingSourceWrites === 0
    ) {
      anchors.push(
        this.sourceAnchorRecord(this.currentSourceType, this.currentSourceId),
      );
    }
    for (const anchor of anchors) {
      // Its parent is the last record in the log, not the last one queued.
      anchor.parentUuid = this.lastPersistedRecordUuid;
      try {
        await sink.write(anchor);
      } catch (error) {
        // The record before it was committed; only later writes fail.
        this.enterWriteFailure(error, anchor.sessionId);
        return;
      }
      this.countManagedLogGrowth(sink);
      if (anchor.subtype === 'custom_title') {
        this.bytesSinceTitleAnchor = 0;
      } else {
        this.bytesSinceSourceAnchor = 0;
      }
    }
  }

  private countManagedLogGrowth(sink: ManagedSessionRecordWriter): void {
    const size = sink.logSize();
    if (size === undefined) return;
    const growth = Math.max(0, size - this.managedLogSizeSeen);
    this.managedLogSizeSeen = size;
    if (this.currentCustomTitle !== undefined || this.pendingTitleWrites > 0) {
      this.bytesSinceTitleAnchor += growth;
    }
    if (this.currentSourceType !== undefined || this.pendingSourceWrites > 0) {
      this.bytesSinceSourceAnchor += growth;
    }
  }

  /**
   * Append a fresh `custom_title` record to EOF using the in-memory
   * cached title. Mirrors {@link finalize}'s record shape — invoked
   * mid-session (every 32KB of other writes) so the picker's
   * tail-window scan never has to fall back to
   * scanning the middle of the file.
   */
  private reanchorTitle(): void {
    if (
      !this.currentCustomTitle ||
      this.bytesSinceTitleAnchor < METADATA_REANCHOR_BYTES
    ) {
      return;
    }
    this.bytesSinceTitleAnchor = 0;
    try {
      const record = this.titleAnchorRecord(
        this.currentCustomTitle,
        this.currentTitleSource,
      );
      this.appendRecord(record, { updateActiveTail: false });
    } catch (error) {
      // Reset the counter even on failure: otherwise every subsequent
      // appendRecord re-fires reanchorTitle (counter still ≥ threshold)
      // and turns a transient I/O issue into an unbounded retry storm.
      // Skipping a single anchor write is the right tradeoff — finalize()
      // will re-emit one on the next lifecycle event.
      this.bytesSinceTitleAnchor = 0;
      debugLogger.error('Error re-anchoring custom title:', error);
    }
  }

  private reanchorSessionSource(): void {
    if (
      !this.currentSourceType ||
      this.bytesSinceSourceAnchor < METADATA_REANCHOR_BYTES
    ) {
      return;
    }
    this.bytesSinceSourceAnchor = 0;
    try {
      const record = this.sourceAnchorRecord(
        this.currentSourceType,
        this.currentSourceId,
      );
      this.appendRecord(record, { updateActiveTail: false });
    } catch (error) {
      debugLogger.error('Error re-anchoring session source:', error);
    }
  }

  private titleAnchorRecord(
    title: string,
    source: TitleSource | undefined,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'custom_title',
      systemPayload: {
        customTitle: title,
        ...(source ? { titleSource: source } : {}),
      },
    };
  }

  private sourceAnchorRecord(
    sourceType: string,
    sourceId: string | undefined,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType,
        ...(sourceId !== undefined ? { sourceId } : {}),
      },
    };
  }

  /**
   * Awaits all queued async writes. Call before process exit / session
   * teardown to ensure no records are dropped.
   */
  async flush(): Promise<void> {
    await this.operationTail;
    if (this.writeFailure) throw this.writeFailure;
  }

  supportsMessageGroupDeletion(): boolean {
    return (
      this.state === 'active' &&
      (this.binding !== undefined || !this.writerLeaseRequired) &&
      this.managedSink === undefined &&
      this.writeFailure === undefined
    );
  }

  private async ensureMessageGroupDeletionLease(): Promise<SessionWriterLease> {
    if (this.binding) return this.binding.lease;
    if (!this.supportsMessageGroupDeletion())
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    const sessionId = this.getSessionId();
    const transcriptPath = this.ensureConversationFile();
    const generation = this.legacyArchiveGeneration;
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: this.config.storage.getRuntimeBaseDir(),
      processKind: 'acp',
      sessionId,
      transcriptPath,
      qwenVersion: this.config.getCliVersion(),
    });
    try {
      // Same order as daemon archive: lifetime ownership before the short
      // pathname guard. A stale legacy recorder cannot regain authority by
      // taking a lease for a restored transcript.
      const lock = await acquireSessionArchiveWriteLock(transcriptPath);
      try {
        lock.assertHeld();
        assertSessionArchiveGeneration(
          transcriptPath,
          generation?.value,
          generation?.readIdentity,
        );
        await lease.assertOwnedAndUnchanged();
      } finally {
        await lock.release();
      }
    } catch (error) {
      await lease.release();
      if (error instanceof SessionTranscriptChangedError) {
        throw this.enterWriteFailure(error, sessionId, 'lease_promotion');
      }
      throw error;
    }
    this.binding = { sessionId, lease };
    return lease;
  }

  async getMessageGroups(): Promise<MessageGroupsSnapshot> {
    if (!this.supportsMessageGroupDeletion()) {
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    }
    return this.runWithWriteBarrier(async () => {
      const text = this.binding
        ? await this.binding.lease.readTranscript()
        : await fs.promises
            .readFile(this.ensureConversationFile(), 'utf8')
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return '';
              throw error;
            });
      const records = parseMessageGroupTranscript(text);
      return {
        snapshot: messageGroupsSnapshot(records),
        groups: getTranscriptMessageGroups(records, this.rootAgentToolOwners()),
      };
    });
  }

  async deleteMessageGroups(
    request: DeleteMessageGroupsRequest,
  ): Promise<DeleteMessageGroupsResult> {
    if (!this.supportsMessageGroupDeletion()) {
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    }
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    try {
      return await this.runWithWriteBarrier(async () => {
        const lease = await this.ensureMessageGroupDeletionLease();
        const text = await lease.readTranscript();
        const original = parseMessageGroupTranscript(text);
        if (messageGroupsSnapshot(original) !== request.snapshot) {
          throw new MessageGroupDeletionError(
            'conflict',
            'The session history changed; refresh before deleting',
          );
        }
        const { records, result, deletionAnchor } =
          deleteTranscriptMessageGroups(
            original,
            request.groupIds,
            {
              ...this.createBaseRecord('system'),
              promptId: `${this.getSessionId()}########${computeInitialTurnFromHistory(original, this.getSessionId())}`,
            },
            this.rootAgentToolOwners(),
          );
        const retained = new Set(records.map((record) => record.uuid));
        const removedCallIds = new Set<string>();
        for (const record of original) {
          if (retained.has(record.uuid)) continue;
          for (const { functionCall } of record.message?.parts ?? []) {
            if (functionCall?.id) removedCallIds.add(functionCall.id);
          }
        }
        // Bind a deleted call to the legacy sidecar generation that saw it,
        // since another agent can use the same provider call ID.
        if (removedCallIds.size) {
          const resolveAgentLaunchCall =
            createAgentLaunchCallResolver(original);
          const legacyIds = findDeletedLegacyAgentLaunchIds(
            this.config.storage.getProjectDir(),
            this.getSessionId(),
            (callId, createdAt) => {
              if (!removedCallIds.has(callId)) return false;
              const uuid = resolveAgentLaunchCall(callId, createdAt);
              return uuid !== undefined && !retained.has(uuid);
            },
          );
          if (legacyIds.length)
            deletionAnchor.deletedTelemetryAgentLaunchIds = legacyIds;
        }
        const updated = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
        await replaceTranscriptAfterDeletion(lease, text, updated);
        for (const id of [
          ...result.removedApiPromptIds,
          ...result.deletedPromptIds,
        ]) {
          this.deletedTelemetryPromptIds.add(id);
        }
        for (const id of removedCallIds) this.deletedTelemetryCallIds.add(id);
        for (const id of deletionAnchor.deletedTelemetryAgentLaunchIds ?? []) {
          this.deletedTelemetryAgentLaunchIds.add(id);
        }
        await pruneSessionTelemetrySidecar(
          sessionTelemetrySidecarPath(
            path.dirname(lease.transcriptPath),
            this.getSessionId(),
          ),
          (record) => this.isDeletedTelemetry(record),
        );
        const active = prepareTranscriptRecords(records)
          .records as ChatRecord[];
        this.rebuildTurnBoundaries(active);
        this.clearPrefixUuidBloom();
        const sidecarPath = this.promptTimeSidecarPath();
        if (sidecarPath) removeSessionPromptTimeSidecar(sidecarPath);
        this.notifyLastUserPromptRecorded(undefined, this.getSessionId());
        this.userDisplayTextsForTitle.length = 0;
        this.modPromptKeysForTitle.clear();
        for (const record of active) {
          if (record.type === 'user' && record.subtype === undefined) {
            this.trackTitleText(record);
          }
        }
        return result;
      });
    } finally {
      this.releaseTopologyFence(fence);
    }
  }

  async readActiveTranscriptChain(): Promise<readonly ChatRecord[]> {
    await this.flush();
    if (this.managedSink) {
      // A Managed log holds wrapper records; the records a reader sees come
      // from its projection, and the active chain is rebuilt from them the
      // same way as from a transcript.
      return prepareTranscriptRecords(await this.managedSink.project())
        .records as ChatRecord[];
    }
    const sessionId = this.getSessionId();
    const session = await this.config
      .getSessionService()
      .loadSession(sessionId);
    if (!session) {
      throw new Error(
        `Unable to load active transcript for session ${sessionId}`,
      );
    }
    return session.conversation.messages;
  }

  async runWithWriteBarrier<T>(operation: () => Promise<T>): Promise<T> {
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active') {
      throw new SessionWriterUnavailableError();
    }
    const pending = this.operationTail.then(async () => {
      if (this.writeFailure) throw this.writeFailure;
      const lease = this.binding?.lease;
      try {
        if (lease) {
          await lease.assertOwnedAndUnchanged();
        } else if (this.writerLeaseRequired) {
          throw new SessionWriterUnavailableError();
        }
        const result = await operation();
        await lease?.assertOwnedAndUnchanged();
        return result;
      } catch (error) {
        if (
          (this.binding !== undefined || this.writerLeaseRequired) &&
          (error instanceof SessionWriterLostError ||
            error instanceof SessionTranscriptChangedError ||
            error instanceof SessionWriterUnavailableError)
        ) {
          throw this.enterWriteFailure(
            error,
            this.getSessionId(),
            'read_barrier',
          );
        }
        throw error;
      }
    });
    this.operationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  // Reject a known stale turn before model or tool execution. A concurrent
  // mutation after admission is still checked under the append lock.
  async assertLegacyTurnCurrent(): Promise<void> {
    const generation = this.legacyArchiveGeneration;
    if (this.writerLeaseRequired || this.binding || !generation) return;
    await assertLegacyHistoryCurrent(
      this.config.storage.getRuntimeBaseDir(),
      this.getSessionId(),
      generation.filePath,
      generation,
    );
  }

  async assertCanStartTurn(): Promise<void> {
    try {
      await this.runWithWriteBarrier(async () => undefined);
    } catch (error) {
      if (this.integrityFailure) throw this.integrityFailure;
      if (this.writeFailure) {
        throw new SessionWriterUnavailableError({ cause: this.writeFailure });
      }
      throw error;
    }
  }

  close(options?: { handoff?: boolean }): Promise<void> {
    if (options?.handoff) {
      this.handoffRequested = true;
    }
    if (this.closePromise) return this.closePromise;
    if (this.state === 'closed') return Promise.resolve();
    this.beginClose(options);
    const pending = this.closeOnce();
    this.closePromise = pending;
    void pending.catch(() => {
      if (
        this.closePromise === pending &&
        this.binding !== undefined &&
        this.state === 'integrity_failed'
      ) {
        this.closePromise = undefined;
      }
    });
    return pending;
  }

  beginClose(options?: { handoff?: boolean }): void {
    if (options?.handoff) {
      this.handoffRequested = true;
    }
    this.autoTitleController?.abort();
    this.acceptingWrites = false;
    if (this.state === 'active') {
      this.state = 'closing';
    }
  }

  private async closeOnce(): Promise<void> {
    let flushFailure: unknown;
    try {
      await this.flush();
    } catch (error) {
      flushFailure = error;
    }
    const managedSink = this.managedSink;
    if (this.handoffRequested && flushFailure !== undefined && !managedSink) {
      // Fail closed: a handoff whose final flush did not durably land must
      // neither seal (the proof would be incomplete) nor release (a successor
      // could take over records that were never persisted). Unlike the
      // release-then-throw normal-close path below, it retains the active lock
      // so write ownership stays unambiguous until an external writer fence
      // recovers it.
      this.state = 'integrity_failed';
      throw flushFailure;
    }
    const lease = this.binding?.lease;
    let stopFailure: unknown;
    try {
      if (managedSink) {
        // A Managed log is only ever sealed: releasing would delete the lock
        // and leave the log open to any writer. The seal pins the authority's
        // committed position, which stays exact even after a failed write,
        // because a record without its commit marker is not part of it.
        //
        // Due anchors land first: a close without finalize(), such as a
        // handoff, still leaves the title and source where the session list
        // reads them, however far renewals moved the log since the last one.
        // A failed write does not skip them: an anchor the authority cannot
        // take fails on its own, and the seal below still follows.
        await this.anchorManagedMetadata(managedSink);
        try {
          // After the last record and before the seal: the authority refuses
          // a record that names a stopped activation.
          await managedSink.stopAdvancing();
        } catch (error) {
          stopFailure = error;
        }
        await lease?.sealForHandoff(managedSink.commitProof());
      } else if (this.handoffRequested && this.writerLeaseRequired) {
        await lease?.sealForHandoff();
      } else {
        // A legacy recorder borrows ownership for deletion. Its default
        // successor starts without a lease, so finish with an ordinary release.
        await lease?.release();
      }
      this.binding = undefined;
      this.state = 'closed';
      this.releaseHistoryOwner?.();
      this.releaseHistoryOwner = undefined;
    } catch (error) {
      if (
        error instanceof SessionWriterLostError ||
        (lease?.isReleased && !lease.isReleaseDurabilityPending)
      ) {
        this.binding = undefined;
        this.state = 'closed';
        this.releaseHistoryOwner?.();
        this.releaseHistoryOwner = undefined;
      } else {
        this.state = 'integrity_failed';
      }
      throw error;
    }
    if (flushFailure !== undefined) throw flushFailure;
    if (stopFailure !== undefined) throw stopFailure;
  }

  hasWriteOwnership(): boolean {
    return this.binding !== undefined && !this.binding.lease.isReleased;
  }

  /**
   * Pins this recorder to the given session identity so late writes keep
   * targeting that session's transcript even after `Config.startNewSession()`
   * rotates the shared Config to a new session id. Called on the outgoing
   * recorder at rotation time; a lease binding already owns the identity and
   * is never overridden.
   */
  pinSessionIdentity(sessionId: string): void {
    if (this.binding === undefined) {
      if (this.pinnedSessionId !== sessionId) {
        this.clearPrefixUuidBloom();
      }
      this.pinnedSessionId = sessionId;
    }
  }

  getTranscriptCursor(): TranscriptCursor {
    return { recordId: this.lastRecordUuid };
  }

  getBranchCheckpointCursor(): BranchCheckpointCursor {
    return {
      recordId: this.lastRecordUuid,
      activeRecordCount: this.activeBranchRecords.length,
      pendingToolCalls: this.pendingBranchToolCalls.map((call) => ({
        ...call,
      })),
    };
  }

  async recordBranchCheckpointTransaction(input: {
    cursor: BranchCheckpointCursor;
    stopReason: string;
  }): Promise<BranchPoint | undefined> {
    if (input.stopReason !== 'end_turn') return undefined;
    if (this.writeFailure) throw this.writeFailure;
    if (this.state !== 'active') throw new SessionWriterUnavailableError();
    if (this.topologyFence) {
      throw new Error('Transcript topology transaction already active');
    }

    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    try {
      await this.flush();
      const endInclusiveRecordUuid = this.lastRecordUuid;
      if (endInclusiveRecordUuid === null) return undefined;
      const cursorRecordId =
        input.cursor.activeRecordCount === 0
          ? this.activeBranchBaseUuid
          : this.activeBranchRecords[input.cursor.activeRecordCount - 1]?.uuid;
      if (
        cursorRecordId !== input.cursor.recordId ||
        this.activeBranchRecords.at(-1)?.uuid !== endInclusiveRecordUuid
      ) {
        throw new Error('Transcript changed while recording branch checkpoint');
      }
      const candidate = resolveCompletedTurnBranchCandidateFromRecords({
        records: this.activeBranchRecords.slice(input.cursor.activeRecordCount),
        startExclusiveRecordUuid: input.cursor.recordId,
        pendingCallsAtStart: input.cursor.pendingToolCalls,
      });
      if (!candidate) return undefined;

      const checkpointUuid = randomUUID();
      const checkpoint: ChatRecord = {
        ...this.createBaseRecord('system'),
        uuid: checkpointUuid,
        parentUuid: endInclusiveRecordUuid,
        type: 'system',
        subtype: 'branch_checkpoint',
        systemPayload: {
          v: 1,
          startExclusiveRecordUuid: input.cursor.recordId,
          assistantRecordUuid: candidate.assistantRecordUuid,
        },
      };

      this.topologyFence = undefined;
      const checkpointWrite = this.appendRecordStrict(checkpoint);
      this.topologyFence = fence;
      await checkpointWrite;
      return { ...candidate, checkpointUuid };
    } finally {
      this.releaseTopologyFence(fence);
    }
  }

  async recordGoalState(
    recordUuid: string,
    payload: GoalStateRecordPayloadV2,
  ): Promise<ChatRecord> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      uuid: recordUuid,
      type: 'system',
      subtype: 'goal_state',
      provenance: 'goal_control',
      systemPayload: {
        ...payload,
        snapshot: { ...payload.snapshot, activity: 'idle' },
      },
    };
    await this.appendRecordStrict(record);
    this.refreshGoalProjection(payload.snapshot.goal);
    return record;
  }

  /**
   * Keeps the sidebar goal marker independent of the live-only Goals
   * listing: the session catalog reads this sidecar from disk, so unloaded
   * and archived sessions show their marker too. Best-effort by contract —
   * the transcript stays canonical, and a sidecar failure only delays the
   * marker until the next transition or load (the same lag the PR badge
   * accepts). Called by the journal hook on every transition and once by
   * Config after goal restore, so sessions journaled before the sidecar
   * existed gain a marker on their next load. Managed logs own their
   * metadata and are skipped.
   */
  refreshGoalProjection(goal: GoalRecord | null): void {
    if (this.managedSink) return;
    const sessionId = this.getSessionId();
    const sidecarPath = path.join(
      this.ensureChatsDir(),
      `${sessionId}.goal.json`,
    );
    const mutation = goal
      ? writeSessionGoalSidecar(sidecarPath, projectGoalSidecar(goal))
      : deleteSessionGoalSidecar(sidecarPath);
    void mutation
      .then(() => {
        this.config.getSessionService().emitSessionGoalChanged(sessionId);
      })
      .catch((error) => {
        debugLogger.warn(
          `Goal sidecar write failed for ${sessionId}; the sidebar marker may lag until the next transition: ${error}`,
        );
      });
  }

  /**
   * Clears cached filesystem paths after Config swaps to a new working
   * directory. The recorder keeps session state, but future appends must
   * resolve the JSONL path through the updated Config.storage.
   */
  resetStoragePaths(): void {
    if (this.writerLeaseRequired && this.state === 'active') {
      throw new SessionWriterUnavailableError();
    }
    this.chatsDirEnsured = false;
    this.cwdSidecarKey = undefined;
    if (this.releaseHistoryOwner) {
      const next = holdHistoryOwner(
        this.config.storage.getRuntimeBaseDir(),
        this.config.storage.getProjectRoot?.() ?? this.config.getProjectRoot(),
      );
      this.releaseHistoryOwner();
      this.releaseHistoryOwner = next;
    }
    this.cachedConversationFile = undefined;
    this.clearPrefixUuidBloom();
    this.resetExternalRecordIndex();
  }

  private getExecutionContext(): NonNullable<ChatRecord['executionContext']> {
    return {
      modelId: this.config.getModel(),
      authType: this.config.getAuthType(),
      approvalMode: this.config.getApprovalMode(),
    };
  }

  /**
   * Records a user message.
   * Queues the write immediately on the serialized async writer.
   *
   * @param message The raw PartListUnion object as used with the API
   * @param goalContext Goal identity and turn that own this message
   * @param promptPayload User-authored display text and hook-context provenance
   * @param promptId Identity shared with this turn's API-history entry
   * @param daemonPromptId Transport identity replayed to the daemon
   */
  recordUserMessage(
    message: PartListUnion,
    goalContext?: GoalTurnPermit,
    promptPayload?: UserPromptRecordPayload,
    promptId?: string,
    daemonPromptId?: string,
  ): void {
    // Record the system instruction before the first user message so it
    // appears in the chat transcript. Gated by the opt-in
    // `general.systemInstructionRecording` setting (default off).
    // Best-effort: a failure here must never break the user record below.
    if (
      this.config.isSystemInstructionRecordingEnabled?.() === true &&
      !this.systemInstructionRecorded &&
      this.turnParentUuids.length === 0
    ) {
      try {
        // Get the built system prompt from the LlmClient's chat, not the
        // override prompt from getSystemPrompt() which is empty when
        // auto-memory is disabled.
        const llmClient = this.config.getLlmClient?.();
        const chat = llmClient?.getChat();
        const generationConfig = chat?.getGenerationConfig();
        const systemPrompt =
          typeof generationConfig?.systemInstruction === 'string'
            ? generationConfig.systemInstruction
            : undefined;
        if (systemPrompt) {
          // recordSystemInstruction() sets the dedup flag itself.
          this.recordSystemInstruction(systemPrompt);
        }
      } catch (error) {
        debugLogger.error('Error reading system instruction:', error);
      }
    }
    try {
      this.cachedGitBranch = undefined; // a distinct user prompt bounds reuse
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        ...(promptPayload?.mod !== undefined && {
          provenance: 'mod_prompt' as const,
        }),
        executionContext: this.getExecutionContext(),
        ...(daemonPromptId ? { daemonPromptId } : {}),
        ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
        message: createUserContent(message),
        ...(promptPayload ? { systemPayload: promptPayload } : {}),
        ...(promptId ? { promptId } : {}),
      };
      // Advance rewind associations only after the record is built, so a
      // rejected message cannot skew the projection.
      this.trackTitleText(record);
      const turnId = getRecordRewindId(record);
      this.turnParentUuids.push(
        turnId && this.pendingHookTurnParents.has(turnId)
          ? this.pendingHookTurnParents.get(turnId)!
          : (record.parentUuid ?? null),
      );
      if (turnId) this.pendingHookTurnParents.delete(turnId);
      this.turnPromptIds.push(turnId);
      this.turnDaemonPromptIds.push(record.daemonPromptId);
      this.appendRecord(record, { projectPromptTitle: true });
    } catch (error) {
      debugLogger.error('Error saving user message:', error);
    }
  }

  recordInputRejection(promptId: string): void {
    try {
      this.rejectedIds.add(promptId);
      this.appendRecord({
        ...this.createBaseRecord('system'),
        subtype: 'input_rejected',
        promptId,
      });
    } catch (error) {
      debugLogger.error('Error saving input rejection:', error);
    }
  }

  getUserDisplayTextsForTitle(): ReadonlyArray<string | null | undefined> {
    return this.userDisplayTextsForTitle;
  }

  /** The keys of the messages the Mods submitted, which a title leaves out. */
  getModPromptKeysForTitle(): ReadonlySet<string> {
    return this.modPromptKeysForTitle;
  }

  /** User turns in the active transcript: the boundaries `/rewind` uses. */
  getUserTurnCount(): number {
    return this.turnParentUuids.length;
  }

  /**
   * Records the system instruction before the first user message so it
   * appears in the chat transcript. Gated by the opt-in
   * `general.systemInstructionRecording` setting (default off).
   */
  recordSystemInstruction(prompt: string): void {
    // Opt-in setting; when off, record nothing and leave the dedup flag unset.
    if (this.config.isSystemInstructionRecordingEnabled?.() !== true) return;
    // Prevent duplicate recording if already done (e.g., both recordUserMessage
    // and recordUserTurn(goal) try to record it).
    if (this.systemInstructionRecorded) return;
    this.systemInstructionRecorded = true;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        subtype: 'instruction',
        systemPayload: { prompt },
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving system instruction:', error);
    }
  }

  recordGoalRuntimeMessage(
    message: PartListUnion,
    goalContext: GoalTurnPermit,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        subtype: 'goal_runtime',
        provenance: 'goal_runtime',
        goalContext: copyGoalContext(goalContext),
        message: createUserContent(message),
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving Goal runtime message:', error);
    }
  }

  async recordGoalTurnEnd(
    toolCallId: string,
    goalContext: GoalTurnPermit,
  ): Promise<void> {
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      subtype: 'goal_turn_end',
      goalContext: copyGoalContext(goalContext),
      systemPayload: { toolCallId },
    });
  }

  /**
   * Records a user message drained while tool results are being submitted.
   *
   * The model sees these as extra user-role parts in the same API Content as
   * tool results. Keeping a distinct subtype lets resume reconstruct that shape
   * instead of replaying consecutive user-role entries.
   */
  recordMidTurnUserMessage(
    message: PartListUnion,
    displayText: string,
    goalContext?: GoalTurnPermit,
    attachmentReferences?: UserPromptAttachmentReference[],
    attachmentExpansion?: Pick<
      MidTurnUserMessageRecordPayload,
      'hasInlineTextAttachment' | 'hasReferencedFileExpansion'
    >,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        executionContext: this.getExecutionContext(),
        subtype: 'mid_turn_user_message',
        ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
        message: createUserContent(message),
        systemPayload: {
          displayText,
          ...(attachmentReferences ? { attachmentReferences } : {}),
          ...attachmentExpansion,
        },
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving mid-turn user message:', error);
    }
  }

  /**
   * Records a cron-fired prompt.
   * Stored as a user-role message with subtype 'cron' so the UI
   * restores it as a notification item instead of a user turn.
   */
  recordCronPrompt(
    message: PartListUnion,
    displayText?: string,
    goalContext?: GoalTurnPermit,
  ): void {
    this.recordNotificationLike(
      message,
      'cron',
      displayText,
      undefined,
      goalContext,
    );
  }

  recordBackgroundTaskCompleted(payload: NotificationRecordPayload): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        subtype: 'background_task_completed',
        systemPayload: payload,
      };
      delete record.backgroundTurn;
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving background task completion:', error);
    }
  }

  /**
   * Records a background agent notification.
   * Stored as a user-role message with subtype 'notification' so the
   * UI restores it as an info item, not a user turn.
   *
   * `deliveredTurn` must be `true` exactly when the record IS the user entry
   * of a notification turn the `client.ts` send path admitted and went on to
   * send; copies persisted before the turn runs leave it unset so session
   * recovery can still trim them. See `ChatRecord.deliveredTurn` for what the
   * stamp does and does not guarantee.
   */
  recordNotification(
    message: PartListUnion,
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): void {
    this.recordNotificationLike(
      message,
      'notification',
      displayText,
      backgroundTask,
      goalContext,
      deliveredTurn,
      teammateTurn,
    );
  }

  /**
   * Durably records a daemon-delivered notification before its sender is
   * acknowledged. Unlike the ordinary in-process notification path, this
   * rejects when the writer is unavailable or the append fails.
   */
  async recordNotificationStrict(
    message: PartListUnion,
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
  ): Promise<void> {
    const record = this.createNotificationRecord(
      message,
      'notification',
      displayText,
      backgroundTask,
    );
    if (displayText && backgroundTask)
      record.notificationAwaitingDelivery = true;
    await this.appendRecordStrict(record);
  }

  recordBackgroundNotificationDelivery(
    taskId: string,
    deliveredTurn?: boolean,
  ): void {
    this.appendRecord({
      ...this.createBaseRecord('system'),
      subtype: 'background_notification_delivery',
      systemPayload: {
        taskId,
        ...(deliveredTurn ? { deliveredTurn: true } : {}),
      },
    });
  }

  /**
   * Durably records a session multi-agent record (`agent_mention` or
   * `agent_message`) the daemon asked the ACP child to write, and returns
   * its uuid (the agents' read-cursor anchor) and its own timestamp, so a live
   * update can carry exactly what replay will.
   *
   * Written as `type: 'user'` so the main model reads it as input on its next
   * turn (resume rebuilds it through `appendApiHistoryRecord`). It never
   * starts a turn, never feeds the auto title (only subtype-less user records
   * do), and is never trimmed as a cold notification.
   *
   * Idempotent per `recordKey`, durably: the key is persisted on the record
   * (`externalRecordKey`) and a repeat returns the existing record with
   * `created: false`, also after a restart (see
   * {@link findExternalAgentRecord}).
   *
   * Managed sessions: `ManagedSessionRecordSink.canCarry` has no mapping for
   * these subtypes, so `appendRecordStrict` throws
   * `ManagedSessionRecordRefusedError` before queueing. That refusal is left
   * in place on purpose and propagates to the caller, which reports the
   * feature as not supported in managed sessions.
   * TODO(multi-agent): add a managed mapping if managed sessions need agents.
   */
  async recordExternalAgentRecordStrict(
    input:
      | {
          kind: 'agent_mention';
          modelText: string;
          payload: AgentMentionRecordPayload;
          recordKey: string;
        }
      | {
          kind: 'agent_message';
          modelText: string;
          payload: AgentMessageRecordPayload;
          recordKey: string;
        },
  ): Promise<ExternalAgentRecordRef & { created: boolean }> {
    const existing = await this.findExternalAgentRecord(input.recordKey);
    if (existing) return { ...existing, created: false };
    const generation = this.externalRecordIndexGeneration;
    const record: ChatRecord = {
      ...this.createBaseRecord('user'),
      subtype: input.kind,
      provenance:
        input.kind === 'agent_mention' && input.payload.author === undefined
          ? 'real_user'
          : 'external_agent',
      message: createUserContent([{ text: input.modelText }]),
      systemPayload: input.payload,
      externalRecordKey: input.recordKey,
      ...(input.kind === 'agent_message'
        ? {
            agentId: input.payload.author.agentId,
            agentName: input.payload.author.name,
            ...(input.payload.author.color
              ? { agentColor: input.payload.author.color }
              : {}),
          }
        : {}),
    };
    // Not part of any background notification turn.
    delete record.backgroundTurn;
    await this.appendRecordStrict(record, {
      projectPromptTitle:
        input.kind === 'agent_mention' && input.payload.author === undefined,
    });
    const ref = { uuid: record.uuid, timestamp: record.timestamp };
    // A rebuilt index (generation moved) reads this record from disk instead.
    if (generation === this.externalRecordIndexGeneration) {
      this.externalRecordIndex?.set(input.recordKey, ref);
    }
    return { ...ref, created: true };
  }

  /**
   * The external record written for `recordKey` on the active chain, if any.
   * The first call reads the transcript once (`readActiveTranscriptChain`);
   * later calls are answered from memory. Throws when that read fails, so a
   * caller never mistakes an unreadable transcript for a missing record.
   */
  async findExternalAgentRecord(
    recordKey: string,
  ): Promise<ExternalAgentRecordRef | undefined> {
    return (await this.loadExternalRecordIndex()).get(recordKey);
  }

  private loadExternalRecordIndex(): Promise<
    Map<string, ExternalAgentRecordRef>
  > {
    if (this.externalRecordIndex) {
      return Promise.resolve(this.externalRecordIndex);
    }
    if (this.externalRecordIndexLoad) return this.externalRecordIndexLoad;
    const generation = this.externalRecordIndexGeneration;
    const load = (async () => {
      const index = new Map<string, ExternalAgentRecordRef>();
      // Nothing persisted yet (a fresh session, whose transcript cannot be
      // loaded at all), or a Managed log, which refuses these records anyway.
      if (this.lastPersistedRecordUuid !== null && !this.managedSink) {
        for (const record of await this.readActiveTranscriptChain()) {
          if (
            typeof record.externalRecordKey === 'string' &&
            (record.subtype === 'agent_mention' ||
              record.subtype === 'agent_message')
          ) {
            index.set(record.externalRecordKey, {
              uuid: record.uuid,
              timestamp: record.timestamp,
            });
          }
        }
      }
      return index;
    })();
    this.externalRecordIndexLoad = load;
    void load.then(
      (index) => {
        if (this.externalRecordIndexLoad !== load) return;
        this.externalRecordIndexLoad = undefined;
        if (generation === this.externalRecordIndexGeneration) {
          this.externalRecordIndex = index;
        }
      },
      () => {
        // Retried on the next call.
        if (this.externalRecordIndexLoad === load) {
          this.externalRecordIndexLoad = undefined;
        }
      },
    );
    return load;
  }

  private resetExternalRecordIndex(): void {
    this.externalRecordIndexGeneration += 1;
    this.externalRecordIndex = undefined;
    this.externalRecordIndexLoad = undefined;
  }

  private recordNotificationLike(
    message: PartListUnion,
    subtype: 'notification' | 'cron',
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): void {
    try {
      const record = this.createNotificationRecord(
        message,
        subtype,
        displayText,
        backgroundTask,
        goalContext,
        deliveredTurn,
        teammateTurn,
      );
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error(`Error saving ${subtype} record:`, error);
    }
  }

  private createNotificationRecord(
    message: PartListUnion,
    subtype: 'notification' | 'cron',
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('user'),
      subtype,
      provenance: 'system',
      ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
      ...(deliveredTurn ? { deliveredTurn: true } : {}),
      ...(teammateTurn ? { teammateTurn: true } : {}),
      message: createUserContent(message),
      systemPayload: displayText
        ? {
            displayText,
            ...(backgroundTask ? { backgroundTask } : {}),
          }
        : undefined,
    };
  }

  /**
   * Tokens billed to the Goal turn that is currently open.
   *
   * One entry, not a map: the Goal runtime holds a single permit at a time, so
   * a record stamped with a different turn id means the previous turn is over
   * and its total was either already taken or is no longer wanted.
   */
  private goalTurnSpend?: { turnId: string; tokens: number };

  private accumulateGoalTurnTokens(
    turnId: string,
    usage: GenerateContentResponseUsageMetadata,
  ): void {
    this.billGoalTurnTokens(turnId, usage.totalTokenCount ?? 0);
  }

  billGoalTurnTokens(turnId: string, total: number): void {
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
      return;
    }
    if (this.goalTurnSpend?.turnId !== turnId) {
      this.goalTurnSpend = { turnId, tokens: 0 };
    }
    this.goalTurnSpend.tokens += total;
  }

  /**
   * The tokens billed to `turnId`, consuming them so a turn is counted once.
   *
   * Answers zero for a turn that spent nothing, that was never opened, or
   * whose total has already been taken — a Goal with no model calls in a turn
   * bills nothing rather than guessing.
   */
  takeGoalTurnTokens(turnId: string): number {
    if (this.goalTurnSpend?.turnId !== turnId) return 0;
    const { tokens } = this.goalTurnSpend;
    this.goalTurnSpend = undefined;
    return tokens;
  }

  /**
   * Evidence-bearing tool results recorded in the Goal turn that is currently
   * open. Single entry for the same reason the spend is.
   */
  private goalTurnToolResults?: { turnId: string; count: number };

  private accumulateGoalTurnToolResult(turnId: string): void {
    if (this.goalTurnToolResults?.turnId !== turnId) {
      this.goalTurnToolResults = { turnId, count: 0 };
    }
    this.goalTurnToolResults.count += 1;
  }

  /**
   * The evidence-bearing tool results `turnId` recorded, consuming them so a
   * turn is counted once.
   *
   * `get_goal` and `update_goal` results are excluded: they are the Goal
   * runtime talking to itself, and a turn that only reads its own state is
   * exactly the idling this count exists to notice.
   */
  takeGoalTurnToolResults(turnId: string): number {
    if (this.goalTurnToolResults?.turnId !== turnId) return 0;
    const { count } = this.goalTurnToolResults;
    this.goalTurnToolResults = undefined;
    return count;
  }

  /**
   * Records an assistant turn with all available data.
   * Queues the write immediately on the serialized async writer.
   *
   * @param data.message The raw PartListUnion object from the model response
   * @param data.model The model name
   * @param data.tokens Token usage statistics
   * @param data.contextWindowSize Context window size of the model
   * @param data.toolCallsMetadata Enriched tool call info for UI recovery
   */
  recordAssistantTurn(data: {
    model: string;
    message?: PartListUnion;
    tokens?: GenerateContentResponseUsageMetadata;
    contextWindowSize?: number;
    goalContext?: GoalTurnPermit;
  }): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('assistant'),
        model: data.model,
        ...(data.goalContext
          ? { goalContext: copyGoalContext(data.goalContext) }
          : {}),
      };

      if (data.message !== undefined) {
        record.message = createModelContent(data.message);
      }

      if (data.tokens) {
        record.usageMetadata = data.tokens;
        if (data.goalContext) {
          this.accumulateGoalTurnTokens(data.goalContext.turnId, data.tokens);
        }
      }

      if (data.contextWindowSize !== undefined) {
        record.contextWindowSize = data.contextWindowSize;
      }

      this.appendRecord(record);
      this.maybeTriggerAutoTitle();
    } catch (error) {
      debugLogger.error('Error saving assistant turn:', error);
    }
  }

  async recordRealtimeConversation(
    entries: ReadonlyArray<{
      role: 'user' | 'assistant';
      text: string;
    }>,
    model: string,
  ): Promise<void> {
    for (const entry of entries) {
      const record: ChatRecord = {
        ...this.createBaseRecord(entry.role),
        subtype: 'realtime_message',
        message:
          entry.role === 'user'
            ? createUserContent([{ text: entry.text }])
            : createModelContent([{ text: entry.text }]),
        ...(entry.role === 'assistant' ? { model } : {}),
      };
      await this.appendRecordStrict(record);
    }
  }

  /**
   * Fire-and-forget: after an assistant turn is recorded, attempt to generate
   * a short session title from the conversation so far. Runs at most once per
   * process lifetime per session and only when:
   *
   * - No title is already set (auto must never overwrite a manual rename,
   *   and we don't need to regenerate an existing auto title mid-session).
   * - A fast model is configured — the service itself also guards this,
   *   but checking here avoids paying for the import/history load when
   *   there's no point.
   *
   * Errors are swallowed. The title is best-effort and must never surface
   * as a user-visible error or interrupt recording.
   */
  private maybeTriggerAutoTitle(): void {
    if (this.currentCustomTitle) return;
    if (this.writeFailure) return;
    if (this.pendingExplicitTitleWrites > 0) return;
    if (this.autoTitleController) return;
    if (this.autoTitleAttempts >= AUTO_TITLE_ATTEMPT_CAP) return;
    // Opt-out env var — lets users silence auto-titling without having to
    // unset their fast model (which would break `/rename --auto`, recap,
    // compression, and other fast-model features).
    if (autoTitleDisabledByEnv()) return;
    // Headless/one-shot CLI flows (`qwen -p "…"`, cron, CI scripts) run a
    // single prompt and throw the session away. Spending fast-model tokens
    // on a title no one will ever resume is pure waste; skip entirely.
    // Daemon (ACP) sessions are long-lived and user-resumable, so they
    // DO need auto-titles even though `isInteractive()` returns false
    // (the ACP child is spawned with pipe stdio, not a TTY).
    if (
      !this.config.isInteractive() &&
      !this.config.getExperimentalZedIntegration()
    ) {
      return;
    }
    if (!this.config.getFastModel()) return;

    this.autoTitleAttempts++;
    const controller = new AbortController();
    this.autoTitleController = controller;

    void (async () => {
      try {
        const outcome = await tryGenerateSessionTitle(
          this.config,
          controller.signal,
          this.userDisplayTextsForTitle,
          this.modPromptKeysForTitle,
          { preferOpening: true },
        );
        if (!outcome.ok) return;
        if (controller.signal.aborted) return;
        // Any explicit title, including `/rename --auto`, wins over this
        // background attempt even while its durable write is still pending.
        if (this.currentCustomTitle) return;
        if (this.pendingExplicitTitleWrites > 0) return;
        if (this.writeFailure) return;
        // Cross-process guard: another CLI tab writing to the same JSONL
        // could have renamed (manually) since we started. Re-read the file's
        // latest title record before we append so we don't clobber it.
        // Cost is one 64KB tail read; happens once per successful generation.
        try {
          const sessionService = this.config.getSessionService();
          const onDisk = sessionService.getSessionTitleInfo(
            this.config.getSessionId(),
          );
          if (onDisk.source === 'manual') {
            // Sync in-memory state with what landed on disk so subsequent
            // turns don't retry against a stale cache.
            this.currentCustomTitle = onDisk.title;
            this.currentTitleSource = 'manual';
            return;
          }
        } catch {
          // Best-effort — if the re-read fails for any reason, fall through
          // to the in-process check (which already passed) and proceed.
        }
        if (controller.signal.aborted) return;
        if (this.currentCustomTitle) return;
        if (this.pendingExplicitTitleWrites > 0) return;
        if (this.writeFailure) return;
        await this.persistCustomTitle(outcome.title, 'auto');
      } catch (err) {
        // Don't permanently disable: transient failures (network blips, rate
        // limits, bad UTF-16 in one turn's history) should still allow a
        // later turn to retry. The attempt cap bounds total waste.
        debugLogger.warn(
          `Auto-title generation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        // Clear only if we're still the active controller — `finalize()`
        // may have swapped to a new one during a subsequent session, and
        // we shouldn't overwrite that.
        if (this.autoTitleController === controller) {
          this.autoTitleController = undefined;
        }
      }
    })();
  }

  /**
   * Records tool results (function responses) sent back to the model.
   * Queues the write immediately on the serialized async writer.
   *
   * @param message The raw PartListUnion object with functionResponse parts
   * @param toolCallResult Optional tool call result info for UI recovery
   */
  recordToolResult(
    message: PartListUnion,
    toolCallResult?: Partial<ToolCallResponseInfo> & { status: Status },
    options?: RecordToolResultOptions,
  ): void {
    try {
      const record = this.createToolResultRecord(
        message,
        toolCallResult,
        options,
      );
      if (options?.goalContext && options.provenance !== 'goal_runtime')
        this.accumulateGoalTurnToolResult(options.goalContext.turnId);
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving tool result:', error);
    }
  }

  private createToolResultRecord(
    message: PartListUnion,
    toolCallResult?: Partial<ToolCallResponseInfo> & { status: Status },
    options?: RecordToolResultOptions,
  ): ChatRecord {
    const persistedOutputFiles = toolCallResult?.persistedOutputFiles;
    const artifacts = [
      toolResultBoundaryArtifact(
        persistedOutputFiles,
        toolCallResult?.artifacts,
      ),
    ];
    const inputDisplay = toolCallResult?.resultDisplay;
    const inputValues = () => [
      ...toolResultPartDiagnosticValues(message),
      ...(shellResultText(inputDisplay) !== undefined
        ? [
            {
              representation: 'display' as const,
              value: shellResultText(inputDisplay)!,
            },
          ]
        : []),
    ];
    let recordingToolCallResult:
      | (Partial<ToolCallResponseInfo> & { status: Status })
      | undefined;
    if (toolCallResult) {
      const recordableToolCallResult = { ...toolCallResult };
      delete recordableToolCallResult.persistedOutputFiles;
      delete recordableToolCallResult.boundaryArtifact;
      recordingToolCallResult = sanitizeToolCallResultForRecording(
        recordableToolCallResult,
      );
      if (
        typeof recordingToolCallResult.resultDisplay === 'object' &&
        recordingToolCallResult.resultDisplay !== null &&
        'type' in recordingToolCallResult.resultDisplay &&
        recordingToolCallResult.resultDisplay.type === 'task_execution'
      ) {
        const taskResult =
          recordingToolCallResult.resultDisplay as AgentResultDisplay;
        recordingToolCallResult = {
          ...recordingToolCallResult,
          resultDisplay: { ...taskResult, toolCalls: [] },
        };
      }
    }
    const outputDisplay = recordingToolCallResult?.resultDisplay;
    let displayMutated: boolean | undefined;
    const mutated = () =>
      (displayMutated ??= !isDeepStrictEqual(inputDisplay, outputDisplay));
    observeToolResultBoundary({
      stage: 'recorder_input',
      sessionId: this.getSessionId(),
      toolCallId: toolCallResult?.callId,
      artifacts,
      mutated,
      values: inputValues,
    });
    observeToolResultBoundary({
      stage: 'recorder_output',
      sessionId: this.getSessionId(),
      toolCallId: toolCallResult?.callId,
      artifacts,
      mutated,
      values: () => [
        ...toolResultPartDiagnosticValues(message),
        ...(shellResultText(outputDisplay) !== undefined
          ? [
              {
                representation: 'display' as const,
                value: shellResultText(outputDisplay)!,
              },
            ]
          : []),
      ],
    });

    const record: ChatRecord = {
      ...this.createBaseRecord('tool_result'),
      ...(options?.subtype ? { subtype: options.subtype } : {}),
      ...(options?.goalContext
        ? { goalContext: copyGoalContext(options.goalContext) }
        : {}),
      ...(options?.provenance ? { provenance: options.provenance } : {}),
      message: createUserContent(message),
    };

    if (recordingToolCallResult) {
      // Managed logs publish the raw record body; their Java tool-details
      // reader requires the verbatim shell_result shape, so skip the envelope.
      record.toolCallResult = this.managedSink
        ? recordingToolCallResult
        : slimToolResultDisplay(recordingToolCallResult);
    }

    return record;
  }

  assertRestoreToolBranchAnchor(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
  }): void {
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    this.resolveRestoreToolBranchAnchor(input);
  }

  private resolveRestoreToolBranchAnchor(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
  }) {
    if (input.sessionId !== this.getSessionId() || this.managedSink)
      throw new Error('Restore branch does not own this session recorder');
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    return findRestoreToolBranchAnchor(this.activeBranchRecords, input);
  }

  async restoreToolBranch(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
    execution: { callId: string; name: string; args: Record<string, unknown> };
    responseParts: readonly Part[];
    toolCallResult: Partial<ToolCallResponseInfo> & { status: Status };
    options?: RecordToolResultOptions;
    truncatedCount: number;
    survivingFileHistorySnapshots: readonly FileHistorySnapshot[];
    isCurrent: () => boolean;
  }): Promise<boolean> {
    if (!input.isCurrent()) return false;
    if (input.sessionId !== this.getSessionId() || this.managedSink)
      throw new Error('Restore branch does not own this session recorder');
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    if (
      canonicalToolName(input.execution.name) !== canonicalToolName(input.name)
    )
      throw new Error('Restore completion does not match the checkpoint tool');
    const responseParts = structuredClone([...input.responseParts]);
    const responses = responseParts.filter((part) => part.functionResponse);
    if (
      responses.length !== 1 ||
      responses[0].functionResponse?.id !== input.execution.callId ||
      typeof responses[0].functionResponse.name !== 'string' ||
      canonicalToolName(responses[0].functionResponse.name) !==
        canonicalToolName(input.name) ||
      input.toolCallResult.callId !== input.execution.callId ||
      !['success', 'error', 'cancelled'].includes(input.toolCallResult.status)
    )
      throw new Error(
        'Restore completion has no unique real terminal response',
      );
    const snapshots =
      input.survivingFileHistorySnapshots.map(serializeSnapshot);
    const tail = this.lastRecordUuid;
    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    const strict = (record: ChatRecord) => {
      this.topologyFence = undefined;
      const pending = this.appendRecordStrict(record);
      this.topologyFence = fence;
      return pending;
    };
    const projectTurns = (records: readonly ChatRecord[]) => {
      const turns = collectSessionTurnState(records, this.getSessionId());
      this.turnParentUuids = turns.turnParentUuids;
      this.turnPromptIds = turns.turnPromptIds;
      this.rejectedIds = rejected.fromRecords(records);
      this.turnDaemonPromptIds = turns.turnDaemonPromptIds;
      this.pendingHookTurnParents.clear();
      this.userDisplayTextsForTitle.length = 0;
      this.modPromptKeysForTitle.clear();
      for (const record of records) {
        if (record.type === 'user' && record.subtype === undefined)
          this.trackTitleText(record);
      }
    };
    let committed = false;
    try {
      await this.flush();
      if (!input.isCurrent() || input.sessionId !== this.getSessionId())
        return false;
      if (
        fence.buffered.some(
          ({ record }) =>
            record.type === 'user' ||
            record.type === 'assistant' ||
            record.type === 'tool_result' ||
            record.subtype === 'rewind' ||
            record.subtype === 'chat_compression' ||
            record.subtype === 'microcompaction',
        )
      )
        throw new Error(
          'Restore branch received a concurrent conversation write',
        );
      if (this.lastRecordUuid !== tail || this.lastPersistedRecordUuid !== tail)
        throw new Error('Restore branch changed while flushing');
      const {
        record: anchor,
        index,
        call,
      } = this.resolveRestoreToolBranchAnchor(input);
      const retained = this.activeBranchRecords.slice(0, index + 1);
      const metadataKinds = new Set([
        'custom_title',
        'parent_session',
        'session_source',
        'session_model',
        'session_approval_mode',
        'session_workflow_mode',
        'session_automatic_memory',
      ]);
      const metadata = new Map<string, ChatRecord>();
      for (const record of this.activeBranchRecords.slice(index + 1)) {
        if (
          record.type === 'system' &&
          record.subtype &&
          metadataKinds.has(record.subtype)
        )
          metadata.set(record.subtype, record);
      }
      responses[0].functionResponse!.id = input.originalCallId;
      responses[0].functionResponse!.name = call.name;
      const resultRecord = this.createToolResultRecord(
        responseParts,
        {
          ...input.toolCallResult,
          callId: input.originalCallId,
        },
        input.options,
      );
      const rewind: ChatRecord = {
        ...this.createBaseRecord('system'),
        parentUuid: anchor.uuid,
        type: 'system',
        subtype: 'rewind',
        systemPayload: { truncatedCount: input.truncatedCount },
      };
      // The trusted caller owns chat/revision/turn admission; commit has no await gap.
      if (!input.isCurrent()) return false;
      const rewindWrite = strict(rewind);
      committed = true;
      this.advanceBranch();
      projectTurns(retained);
      this.resetExternalRecordIndex();
      this.lastAttributionSnapshotJson = undefined;
      this.queueAttributionSidecar(undefined);
      await rewindWrite;
      // The anchor can cut through a turn, so use the surviving checkpoint.
      this.summaries.restore(
        getSummaryTurns(
          retained.findLast((record) => record.subtype === 'chat_compression'),
        ),
      );
      resultRecord.parentUuid = this.lastRecordUuid;
      if (
        input.options?.goalContext &&
        input.options.provenance !== 'goal_runtime'
      )
        this.accumulateGoalTurnToolResult(input.options.goalContext.turnId);
      await strict(resultRecord);
      for (const record of metadata.values()) {
        await strict({
          ...record,
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: record.subtype,
        });
      }
      if (snapshots.length) {
        await strict({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'file_history_snapshot',
          systemPayload: { snapshots },
        });
      }
      return true;
    } finally {
      this.releaseTopologyFence(fence);
      if (committed && !this.writeFailure)
        projectTurns(this.activeBranchRecords);
    }
  }

  /**
   * Records a slash command invocation as a system record. This keeps the model
   * history clean while allowing resume to replay UI output for commands like
   * /about.
   */
  recordSlashCommand(
    payload: SlashCommandRecordPayload,
    promptId?: string,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'slash_command',
        systemPayload: payload,
        ...(promptId !== undefined && { promptId }),
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving slash command record:', error);
    }
  }

  /** Links a completed clear to its input in the outgoing session. */
  recordSessionClear(promptId: string): void {
    try {
      this.appendRecord({
        ...this.createBaseRecord('system'),
        subtype: 'session_clear',
        promptId,
      });
    } catch (error) {
      debugLogger.error('Error saving session clear record:', error);
    }
  }

  /**
   * Records the omni passive media-memory recall payload injected into the
   * model-bound request (memory design M §9.3, D10 sideQuery mode). The
   * reminder is assembled AFTER the user record is persisted, so without
   * this record the transcript would never show what memory the model was
   * given — the trajectory exporter reads it back as `turn.recall`.
   */
  recordOmniRecallReminder(payload: unknown): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'omni_recall',
        systemPayload: payload as ChatRecord['systemPayload'],
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving omni recall record:', error);
    }
  }

  recordMemoryCatalogSnapshot(snapshot: Part): void {
    try {
      this.appendRecord({
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'memory_catalog_snapshot',
        message: { role: 'user', parts: [snapshot] },
      });
    } catch (error) {
      debugLogger.error('Error saving memory catalog snapshot:', error);
    }
  }

  recordPermissionContextSnapshot(snapshot: Part): void {
    try {
      this.appendRecord({
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'permission_context_snapshot',
        message: { role: 'user', parts: [snapshot] },
      });
    } catch (error) {
      debugLogger.error('Error saving permission context snapshot:', error);
    }
  }

  recordMicrocompaction(
    before: readonly Content[],
    after: readonly Content[],
  ): void {
    try {
      const edits = collectMicrocompactionEdits(before, after);
      if (!edits.length) return;
      this.appendRecord({
        ...this.createBaseRecord('system'),
        subtype: 'microcompaction',
        systemPayload: { edits },
      });
    } catch (error) {
      debugLogger.error('Error saving microcompaction record:', error);
    }
  }

  getContextSummaryCount(): number {
    return this.summaries.count;
  }

  setSummaryCountChangedCallback(callback?: (count: number) => void): void {
    this.summaries.onChange = callback;
  }

  /**
   * Records a chat compression checkpoint as a system record. This keeps the UI
   * history immutable while allowing resume/continue flows to reconstruct the
   * compressed model-facing history from the stored snapshot.
   */
  recordChatCompression(payload: ChatCompressionRecordPayload): void {
    try {
      this.rejectedIds?.clear();
      // The in-memory branch stays authoritative: callers borrow this method on
      // recorder-shaped objects that carry no idle-trim state. The tracked
      // chain only bridges a branch whose records were released while idle.
      const previous =
        (this.activeBranchRecords.findLast(
          (record) => record.subtype === 'chat_compression',
        )?.systemPayload as ChatCompressionRecordPayload | undefined) ??
        this.idleTrimState?.lastChatCompressionChain;
      const systemPayload = buildChatCompressionRecordPayload(
        payload,
        previous,
      );
      this.appendRecord({
        ...this.createBaseRecord('system'),
        subtype: 'chat_compression',
        systemPayload,
      });
    } catch (error) {
      debugLogger.error('Error saving chat compression record:', error);
    }
  }

  /**
   * Records a UI telemetry event for replaying metrics on resume.
   */
  recordUiTelemetryEvent(uiEvent: UiTelemetryRecordPayload['uiEvent']): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: buildUiTelemetryPayload(
          uiEvent,
          this.getSessionId(),
          (agentId) => this.rootAgentToolOwners()(agentId),
        ),
      };
      if (
        uiEvent['event.name'] === 'hook_lifecycle' &&
        uiEvent.sessionId !== record.sessionId
      )
        return;
      if (this.isDeletedTelemetry(record)) return;
      if (uiEvent['event.name'] === 'hook_lifecycle') {
        if (this.invalidatedHookExecutions.has(uiEvent.executionId)) return;
        if (
          !this.turnPromptIds.includes(uiEvent.promptId) &&
          !this.pendingHookTurnParents.has(uiEvent.promptId)
        ) {
          this.pendingHookTurnParents.set(
            uiEvent.promptId,
            record.parentUuid ?? null,
          );
        }
      }
      this.appendRecord(record, { telemetrySidecar: !this.managedSink });
    } catch (error) {
      debugLogger.error('Error saving ui telemetry record:', error);
    }
  }

  private enqueueUiTelemetrySidecar(record: ChatRecord): void {
    const lease = this.binding?.lease;
    if (this.writerLeaseRequired && !lease) {
      this.enterWriteFailure(
        new SessionWriterUnavailableError(),
        record.sessionId,
      );
      return;
    }
    const base = lease?.transcriptPath;
    const dir = base ? path.dirname(base) : this.ensureChatsDir();
    const file = sessionTelemetrySidecarPath(dir, this.getSessionId());
    const gen = lease ? undefined : this.captureLegacyArchiveGeneration();
    this.idleTrimState.recordAppended(record, this.turnParentUuids.length);
    this.operationTail = this.operationTail.then(async () => {
      if (this.writeFailure) return;
      try {
        await appendFencedSessionTelemetrySidecarRecord(
          file,
          record,
          lease,
          gen,
        );
      } catch (error) {
        this.enterWriteFailure(error, record.sessionId);
        debugLogger.error('Error saving ui telemetry sidecar:', error);
      }
    });
  }

  getRewindTurnIndex(promptId: string): number {
    return rejected.uniqueTurnIndex(this.turnPromptIds, promptId);
  }

  getRejectedPromptSuccessor(promptId: string): string | null | undefined {
    return rejected.successor(promptId, this.turnPromptIds, this.rejectedIds);
  }

  getRewindDaemonPromptId(promptId: string): string | undefined {
    const index = this.getRewindTurnIndex(promptId);
    const id = index < 0 ? undefined : this.turnDaemonPromptIds[index];
    return typeof id === 'string' && id.trim() ? id : undefined;
  }

  private rootAgentToolOwners(): RootAgentToolOwnerResolver {
    // The recorder shares its transcript with native children. Their
    // classifier events carry a child round ID rather than a root turn ID.
    let resolve: RootAgentToolOwnerResolver | undefined;
    return (agentId) =>
      (resolve ??= createRootAgentToolOwnerResolver(
        this.config.storage.getProjectDir(),
        this.getSessionId(),
      ))(agentId);
  }

  private isDeletedTelemetry(record: ChatRecord): boolean {
    if (
      !this.deletedTelemetryPromptIds.size &&
      !this.deletedTelemetryAgentLaunchIds.size &&
      !this.deletedTelemetryCallIds.size
    )
      return false;
    const { promptId, callId, legacyLaunchId } = telemetryRecordIdentity(
      record,
      (agentId) => this.rootAgentToolOwners()(agentId),
    );
    if (promptId !== undefined)
      return this.deletedTelemetryPromptIds.has(promptId);
    if (legacyLaunchId !== undefined)
      return this.deletedTelemetryAgentLaunchIds.has(legacyLaunchId);
    return callId !== undefined && this.deletedTelemetryCallIds.has(callId);
  }

  /**
   * Records a conversation rewind and re-roots the parentUuid chain.
   *
   * Sets `lastRecordUuid` back to the UUID that was current just before the
   * target user turn was recorded, then appends a rewind system record.
   * This makes all messages after that point sit on a dead branch in the
   * UUID tree, so `reconstructHistory()` will skip them on resume.
   *
   * @param targetTurnIndex 0-based recorder turn index to rewind to, resolved
   *   independently of visible UI turns and retained file checkpoint positions.
   *   For example, 0 keeps no preceding recorded user turns, 1 keeps one, etc.
   * @param payload Additional metadata to persist with the rewind record.
   * @param survivingFileHistorySnapshots Complete identified checkpoint batch
   *   surviving the rewind, including the target turn's checkpoint when present.
   */
  rewindRecording(
    targetTurnIndex: number,
    payload: RewindRecordPayload,
    survivingFileHistorySnapshots?: FileHistorySnapshot[],
    sessionApprovalMode?: SessionApprovalModeRecordPayload,
  ): void {
    try {
      if (
        sessionApprovalMode &&
        isValidSessionApprovalModePayload(sessionApprovalMode)
      ) {
        this.currentSessionApprovalMode =
          normalizeSessionApprovalModePayload(sessionApprovalMode);
      }
      const removedPromptIds = new Set(
        this.turnPromptIds.slice(targetTurnIndex),
      );
      for (const id of removedPromptIds) {
        if (id) this.rejectedIds.delete(id);
      }
      for (const id of this.idleTrimState.collectAndPruneRewoundHooks(
        targetTurnIndex,
        removedPromptIds,
      )) {
        this.invalidatedHookExecutions.add(id);
      }
      this.pendingHookTurnParents.clear();
      // Re-root: point back to the record just before the target user turn.
      this.lastRecordUuid = this.turnParentUuids[targetTurnIndex] ?? null;
      this.advanceBranch();
      const projectionStart = Math.max(
        0,
        this.turnParentUuids.length - this.userDisplayTextsForTitle.length,
      );
      this.userDisplayTextsForTitle.splice(
        Math.max(0, targetTurnIndex - projectionStart),
      );
      // Trim future boundaries — they no longer exist in the active branch.
      this.turnParentUuids = this.turnParentUuids.slice(0, targetTurnIndex);
      this.turnPromptIds = this.turnPromptIds.slice(0, targetTurnIndex);
      this.turnDaemonPromptIds = this.turnDaemonPromptIds.slice(
        0,
        targetTurnIndex,
      );
      this.lastAttributionSnapshotJson = undefined;
      // A rewind can leave a deletion anchor off the active branch. A later
      // resume must still allocate new prompt IDs above the deleted turns.
      const sessionId = this.getSessionId();
      const deletedTurn = getLatestSessionPromptTurn(
        this.deletedTelemetryPromptIds,
        sessionId,
      );
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'rewind',
        systemPayload: payload,
        ...(deletedTurn !== undefined
          ? { promptId: `${sessionId}########${deletedTurn}` }
          : {}),
      };

      this.appendRecord(record);
      // Drop the sidecar so resume cannot restore the pre-rewind state.
      this.queueAttributionSidecar(undefined);

      // Last-wins session_model may now sit on the abandoned branch. Re-append
      // the live binding so cold restore still sees the model Config is on.
      if (this.currentSessionModel) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_model',
          systemPayload: this.currentSessionModel,
        });
      }

      if (this.currentSessionApprovalMode) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_approval_mode',
          systemPayload: this.currentSessionApprovalMode,
        });
      }

      if (this.currentSessionWorkflowMode !== undefined) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_workflow_mode',
          systemPayload: { enabled: this.currentSessionWorkflowMode },
        });
      }

      if (this.currentSessionAutomaticMemory === 'off') {
        const base = this.createBaseRecord('system');
        this.appendRecord(autoMem.buildAutomaticMemoryRecord(base));
      }
      // Re-record surviving file history snapshots on the active branch so
      // they are visible to reconstructHistory on resume.
      if (survivingFileHistorySnapshots?.length) {
        this.recordFileHistorySnapshotBatch(survivingFileHistorySnapshots);
      }
    } catch (error) {
      debugLogger.error('Error saving rewind record:', error);
    }
  }

  /**
   * Rebuilds `turnParentUuids` from a reconstructed message list.
   *
   * Call this after resuming a session so that subsequent rewinds within
   * the resumed session have correct boundary data. Also updates
   * `lastRecordUuid` to the last record in the chain.
   */
  rebuildTurnBoundaries(
    messages: ChatRecord[],
    lastRecordUuidOverride?: string | null,
  ): void {
    this.resetExternalRecordIndex();
    this.clearPrefixUuidBloom();
    const turns = collectSessionTurnState(messages, this.getSessionId());
    this.turnParentUuids = turns.turnParentUuids;
    this.turnPromptIds = turns.turnPromptIds;
    this.rejectedIds = rejected.fromRecords(messages);
    this.turnDaemonPromptIds = turns.turnDaemonPromptIds;
    this.pendingHookTurnParents.clear();
    this.activeBranchRecords = [...messages];
    const checkpoint = messages.findLast(
      (record) => record.subtype === 'chat_compression',
    );
    this.summaries.restore(getSummaryTurns(checkpoint));
    this.activeBranchBaseUuid = messages[0]?.parentUuid ?? null;
    this.idleTrimState.resetFromRestoredRecords(
      messages,
      this.turnParentUuids.length,
      this.getSessionId(),
    );
    this.advanceBranch();
    this.pendingBranchToolCalls = collectPendingBranchToolCalls(messages);

    // Merged sidecar events can follow the persisted main-transcript leaf.
    if (lastRecordUuidOverride || messages.length > 0) {
      this.lastRecordUuid = lastRecordUuidOverride || messages.at(-1)!.uuid;
      this.lastPersistedRecordUuid = this.lastRecordUuid;
    }
  }

  getActiveTranscriptPath(): string | undefined {
    return (
      this.binding?.lease.transcriptPath ??
      this.cachedConversationFile ??
      (this.config?.storage
        ? path.join(this.ensureChatsDir(), `${this.getSessionId()}.jsonl`)
        : undefined)
    );
  }

  getIdleHibernationInfo(): ChatRecordingIdleHibernationInfo {
    return buildIdleHibernationInfo({
      state: this.state,
      hasWriteFailure: Boolean(this.writeFailure),
      hasTopologyFence: Boolean(this.topologyFence),
      hasManagedSink: Boolean(this.managedSink),
      pendingBranchToolCallCount: this.pendingBranchToolCalls.length,
      lastRecordUuid: this.lastRecordUuid,
      conversationFilePath:
        this.binding?.lease.transcriptPath ?? this.cachedConversationFile,
      activeBranchRecordCount: this.activeBranchRecords.length,
    });
  }

  releaseIdleBranchRecords(): number {
    if (!this.getIdleHibernationInfo().canHibernate) return 0;
    const count = this.activeBranchRecords.length;
    this.activeBranchRecords = [];
    this.activeBranchBaseUuid = this.lastRecordUuid;
    this.idleTrimState.markBranchTrimmed();
    this.resetExternalRecordIndex();
    return count;
  }

  private recencyRecordedCallback?: (
    timestamp: string,
    sessionId: string,
  ) => void;

  setRecencyRecordedCallback(
    callback: ((timestamp: string, sessionId: string) => void) | undefined,
  ): void {
    this.recencyRecordedCallback = callback;
  }

  recordTurnStarted(turnId: string): void {
    const sessionId = this.getSessionId();
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return;
    if (
      this.state !== 'active' ||
      !this.acceptingWrites ||
      this.writeFailure ||
      this.managedSink
    )
      return;
    const startedAt = Date.now();
    const lease = this.binding?.lease;
    if (this.writerLeaseRequired && !lease) return;
    const generation = lease
      ? undefined
      : this.captureLegacyArchiveGeneration();
    const sidecarPath = sessionRecencyPath(this.ensureChatsDir(), sessionId);
    // Share the transcript writer's ordering and ownership. A stale recorder
    // must not recreate an active sidecar after archive/delete or handoff.
    this.operationTail = this.operationTail.then(async () => {
      if (this.writeFailure) return;
      try {
        let timestamp: string | undefined;
        if (lease) {
          await lease.assertOwnedAndUnchanged();
          timestamp = recordSessionRecency(sidecarPath, turnId, startedAt);
        } else if (generation) {
          const lock = await acquireSessionArchiveWriteLock(
            generation.filePath,
            {
              retryContention: true,
            },
          );
          try {
            lock.assertHeld();
            assertSessionArchiveGeneration(
              generation.filePath,
              generation.value,
              generation.readIdentity,
            );
            timestamp = recordSessionRecency(sidecarPath, turnId, startedAt);
          } finally {
            await lock.release();
          }
        }
        if (timestamp !== undefined) {
          this.recencyRecordedCallback?.(timestamp, sessionId);
        }
      } catch (error) {
        // Recency is optional metadata; never fail the accepted turn for it.
        debugLogger.debug('Session recency write or listener failed:', error);
      }
    });
  }

  private lastUserPromptRecordedCallback?: (
    timestamp: string | undefined,
    sessionId: string,
  ) => void;

  setLastUserPromptRecordedCallback(
    callback:
      | ((timestamp: string | undefined, sessionId: string) => void)
      | undefined,
  ): void {
    this.lastUserPromptRecordedCallback = callback;
  }

  private notifyLastUserPromptRecorded(
    timestamp: string | undefined,
    sessionId: string,
  ): void {
    try {
      this.lastUserPromptRecordedCallback?.(timestamp, sessionId);
    } catch (error) {
      debugLogger.debug('Last user prompt listener failed:', error);
    }
  }

  /**
   * Observer invoked after a custom title record lands (manual or auto).
   * The ACP session layer registers here to push a live title notification
   * to connected daemon clients — without it, auto-generated titles are
   * only discoverable via the next session-list poll (generation runs in
   * this child process; the daemon bridge never sees it happen).
   */
  private titleRecordedCallback?: (
    customTitle: string,
    titleSource: TitleSource,
    sessionId: string,
    explicitRename?: boolean,
  ) => void;

  setTitleRecordedCallback(
    callback:
      | ((
          customTitle: string,
          titleSource: TitleSource,
          sessionId: string,
          explicitRename?: boolean,
        ) => void)
      | undefined,
  ): void {
    this.titleRecordedCallback = callback;
  }

  /**
   * Returns the currently registered title-recorded callback.
   * Used to chain callbacks (e.g., when a UI component needs to observe
   * title changes without replacing an existing ACP notification callback).
   */
  getTitleRecordedCallback():
    | ((
        customTitle: string,
        titleSource: TitleSource,
        sessionId: string,
        explicitRename?: boolean,
      ) => void)
    | undefined {
    return this.titleRecordedCallback;
  }

  /**
   * Durably records an explicit custom title for the session. Explicit title
   * requests take priority over the best-effort background auto-title task.
   *
   * @param customTitle The title text.
   * @param titleSource Where the title came from — defaults to `'manual'`
   *   so existing `/rename` call sites keep their behavior unchanged.
   * @param options.explicitRename Whether a user action drove this write (so an
   *   `'auto'` source still outranks a manual name on the wire). Defaults to
   *   true; background agent titles pass false.
   * @returns true once the record is written, false on any I/O failure.
   */
  async recordCustomTitle(
    customTitle: string,
    titleSource: TitleSource = 'manual',
    options?: { explicitRename?: boolean },
  ): Promise<boolean> {
    return this.persistExplicitTitle(
      customTitle,
      titleSource,
      true,
      options?.explicitRename ?? true,
    );
  }

  async recordInitialTitle(customTitle: string): Promise<boolean> {
    if (this.currentCustomTitle || this.pendingTitleWrites > 0) return false;
    const onDisk = this.config
      .getSessionService()
      .getSessionTitleInfo(this.getSessionId());
    if (onDisk.title) return false;
    // The daemon publishes after checking for a concurrent manual rename.
    return this.persistExplicitTitle(customTitle, 'auto', false, false);
  }

  private async persistExplicitTitle(
    customTitle: string,
    titleSource: TitleSource,
    notify = true,
    explicitRename = true,
  ): Promise<boolean> {
    this.pendingExplicitTitleWrites++;
    this.autoTitleController?.abort();
    try {
      return await this.persistCustomTitle(
        customTitle,
        titleSource,
        notify,
        explicitRename,
      );
    } finally {
      this.pendingExplicitTitleWrites--;
    }
  }

  private async persistCustomTitle(
    customTitle: string,
    titleSource: TitleSource,
    notify = true,
    explicitRename = false,
  ): Promise<boolean> {
    this.pendingTitleWrites++;
    let persisted = false;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle, titleSource },
      };

      // A Managed log keeps a title as metadata that its projection does not
      // replay, so the title must not become the parent of the next record.
      await this.appendRecordStrict(record, {
        updateActiveTail: !this.managedSink,
        afterWrite: (filePath) =>
          this.persistListTitle(customTitle, titleSource, filePath),
      });
      this.currentCustomTitle = customTitle;
      this.currentTitleSource = titleSource;
      if (notify) {
        try {
          if (explicitRename && titleSource === 'auto') {
            this.titleRecordedCallback?.(
              customTitle,
              titleSource,
              record.sessionId,
              true,
            );
          } else {
            this.titleRecordedCallback?.(
              customTitle,
              titleSource,
              record.sessionId,
            );
          }
        } catch {
          // Observer errors must never break title recording.
        }
      }
      persisted = true;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving custom title record:', error);
      }
      return false;
    } finally {
      this.pendingTitleWrites--;
      if (
        persisted &&
        this.pendingTitleWrites === 0 &&
        this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
        !this.writeFailure
      ) {
        this.reanchorTitle();
      }
    }
  }

  /**
   * Records the session that spawned this one (a `create_sub_session` caller).
   * Appended as a system record near the start of the transcript so the parent
   * lineage persists with the session and survives a daemon restart (the
   * session list rehydrates it by scanning the transcript). Immutable — written
   * once when the sub-session is created.
   *
   * @param parentSessionId Id of the spawning session.
   * @returns true once the record is durably written, false on I/O error.
   *   AWAITS the write (via the strict append path) rather than the
   *   fire-and-forget `appendRecord`, whose failure is only observable through
   *   a later `flush()` and cannot determine this call's return value.
   */
  async recordParentSession(parentSessionId: string): Promise<boolean> {
    // Idempotent: the lineage is immutable and written once. A bridge retry
    // (the write succeeded but its response was lost) must not append a second
    // record — the session would then carry two `parent_session` entries.
    if (this.currentParentSessionId === parentSessionId) return true;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId },
      };
      await this.appendRecordStrict(record);
      this.currentParentSessionId = parentSessionId;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving parent session record:', error);
      }
      return false;
    }
  }

  /**
   * Persist the execution engine that owns this session. A failed write
   * rejects, so creation fails instead of continuing without a durable owner.
   * A session without chat recording has no recorder, so nothing is written.
   */
  async recordExecutionEngine(engine: SessionExecutionEngine): Promise<void> {
    const systemPayload: SessionExecutionEnginePayload = { version: 1, engine };
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_execution_engine',
      systemPayload,
    });
  }

  /** Persist immutable creator attribution near the start of the transcript. */
  async recordSessionSource(
    sourceType: string,
    sourceId?: string,
  ): Promise<boolean> {
    if (this.currentSourceType !== undefined) {
      return (
        this.currentSourceType === sourceType &&
        this.currentSourceId === sourceId
      );
    }
    this.pendingSourceWrites++;
    let persisted = false;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
        },
      };
      await this.appendRecordStrict(record);
      this.currentSourceType = sourceType;
      this.currentSourceId = sourceId;
      persisted = true;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session source:', error);
      }
      return false;
    } finally {
      this.pendingSourceWrites--;
      if (
        persisted &&
        this.pendingSourceWrites === 0 &&
        this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
        !this.writeFailure
      ) {
        this.reanchorSessionSource();
      }
    }
  }

  /** Persist the daemon session's current model so load/resume can restore it. */
  async recordSessionModel(
    payload: SessionModelRecordPayload,
  ): Promise<boolean> {
    if (!isValidSessionModelPayload(payload)) {
      return false;
    }
    const normalized = normalizeSessionModelPayload(payload);
    if (
      this.currentSessionModel &&
      sessionModelPayloadsEqual(this.currentSessionModel, normalized)
    ) {
      return true;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_model',
        systemPayload: normalized,
      };
      // Assign before the awaited write so a rewind landing in the
      // pending-write window re-appends the new binding rather than the
      // stale one. Roll back on failure: ensureConversationFile can throw
      // before writeFailure latches, and a later identical call would
      // otherwise skip the write.
      const previous = this.currentSessionModel;
      this.currentSessionModel = normalized;
      try {
        await this.appendRecordStrict(record);
      } catch (error) {
        this.currentSessionModel = previous;
        throw error;
      }
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session model record:', error);
      }
      return false;
    }
  }

  restoreSessionWorkflowMode(enabled: boolean | undefined): void {
    this.currentSessionWorkflowMode = enabled;
  }

  getSessionWorkflowMode(): boolean | undefined {
    return this.currentSessionWorkflowMode;
  }

  getSessionAutomaticMemory(): 'off' | undefined {
    return this.currentSessionAutomaticMemory;
  }
  async recordSessionAutomaticMemory(policy: 'off'): Promise<void> {
    if (this.currentSessionAutomaticMemory === policy) return;
    if (!this.writerLeaseRequired) this.ensureConversationFile();
    const base = this.createBaseRecord('system');
    const rec = autoMem.buildAutomaticMemoryRecord(base, policy);
    await this.appendRecordStrict(rec);
    this.currentSessionAutomaticMemory = policy;
  }

  async recordSessionWorkflowMode(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') {
      throw new Error('Workflow mode must be a boolean');
    }
    // Even a no-op must validate that the recorder still owns a live writer.
    await this.assertCanStartTurn();
    if (this.currentSessionWorkflowMode === enabled) return;
    if (!this.writerLeaseRequired) this.ensureConversationFile();
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_workflow_mode',
      systemPayload: { enabled },
    };
    const previous = this.currentSessionWorkflowMode;
    // A rewind queued during this append must re-anchor the same choice.
    this.currentSessionWorkflowMode = enabled;
    try {
      await this.appendRecordStrict(record);
    } catch (error) {
      this.currentSessionWorkflowMode = previous;
      throw error;
    }
  }

  /** Persist the daemon session's approval state so load/resume can restore it. */
  async recordSessionApprovalMode(
    payload: SessionApprovalModeRecordPayload,
  ): Promise<boolean> {
    if (!isValidSessionApprovalModePayload(payload)) {
      return false;
    }
    const normalized = normalizeSessionApprovalModePayload(payload);
    if (
      this.currentSessionApprovalMode &&
      sessionApprovalModePayloadsEqual(
        this.currentSessionApprovalMode,
        normalized,
      )
    ) {
      return true;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_approval_mode',
        systemPayload: normalized,
      };
      this.currentSessionApprovalMode = normalized;
      try {
        await this.appendRecordStrict(record);
      } catch (error) {
        // A newer mode may already be queued, so only invalidate deduplication.
        this.currentSessionApprovalMode = undefined;
        throw error;
      }
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session approval mode record:', error);
      }
      return false;
    }
  }

  /**
   * Finalizes the current session by re-appending cached metadata to EOF, but
   * only after this recorder has appended non-title content since the last
   * title anchor. Pure load/resume must remain read-only so session lists do
   * not treat restored sessions as newly active. A Managed session re-appends
   * it only once its log grew past the re-anchor threshold since the last
   * anchor, as after each record and on close; its activation writes to the
   * log on any resume, so there is no read-only resume to keep.
   *
   * Best-effort: errors are logged but never thrown.
   */
  finalize(): void {
    // Cancel any pending auto-title LLM call — the session is transitioning
    // (switch / shutdown) and the result is no longer useful. Without this,
    // a slow fast-model call could keep a socket open past the logical end
    // of the session.
    if (this.autoTitleController) {
      try {
        this.autoTitleController.abort();
      } catch {
        // best-effort
      }
    }
    // A pending explicit rename owns the next title anchor. Re-appending the
    // previous cached title behind it would make the JSONL tail revert after
    // the rename succeeds.
    if (this.pendingExplicitTitleWrites > 0) {
      return;
    }
    if (!this.currentCustomTitle) {
      return;
    }
    if (this.managedSink) {
      // Re-anchored by the log's growth alone, which renewals add to while the
      // session is idle.
      this.countManagedLogGrowth(this.managedSink);
      if (this.bytesSinceTitleAnchor < METADATA_REANCHOR_BYTES) return;
    } else if (!this.hasNonTitleContentSinceTitleAnchor) {
      return;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'custom_title',
        systemPayload: {
          customTitle: this.currentCustomTitle,
          ...(this.currentTitleSource
            ? { titleSource: this.currentTitleSource }
            : {}),
        },
      };
      // A Managed title is metadata the projection does not replay.
      this.appendRecord(
        record,
        this.managedSink ? { updateActiveTail: false } : undefined,
      );
    } catch (error) {
      debugLogger.error('Error finalizing session metadata:', error);
    }
  }

  /**
   * Records @-command metadata as a system record for UI reconstruction.
   */
  recordAtCommand(payload: AtCommandRecordPayload): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'at_command',
        systemPayload: payload,
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving @-command record:', error);
    }
  }

  /** Persists the latest attribution snapshot to its sidecar (or managed sink). */
  recordAttributionSnapshot(snapshot: AttributionSnapshot): void {
    try {
      if (this.writeFailure || !this.acceptingWrites || this.state !== 'active')
        return;
      const json = JSON.stringify(snapshot);
      if (json === this.lastAttributionSnapshotJson) return;
      this.cachedGitBranch = undefined;
      if (this.managedSink) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot },
        });
        this.lastAttributionSnapshotJson = json;
        return;
      }
      // Dedup after queueing: a sync setup failure must allow a retry.
      this.queueAttributionSidecar(snapshot, json);
      this.lastAttributionSnapshotJson = json;
    } catch (error) {
      debugLogger.error('Error saving attribution snapshot:', error);
    }
  }

  private queueAttributionSidecar(
    snapshot: AttributionSnapshot | undefined,
    dedupJson?: string,
  ): void {
    if (this.managedSink || !this.acceptingWrites || this.state !== 'active')
      return;
    const lease = this.binding?.lease;
    if (this.writerLeaseRequired && !lease) return;
    const base = lease?.transcriptPath;
    const dir = base ? path.dirname(base) : this.ensureChatsDir();
    const file = sessionAttributionSidecarPath(dir, this.getSessionId());
    const gen = lease ? undefined : this.captureLegacyArchiveGeneration();
    this.operationTail = this.operationTail.then(async () => {
      if (this.writeFailure) return;
      try {
        await writeFencedSessionAttributionSidecar(file, snapshot, lease, gen);
      } catch (error) {
        if (this.lastAttributionSnapshotJson === dedupJson)
          this.lastAttributionSnapshotJson = undefined;
        debugLogger.error('Error saving attribution snapshot:', error);
      }
    });
  }

  recordFileHistorySnapshot(snapshot: FileHistorySnapshot): void {
    try {
      this.appendSerializedFileHistorySnapshotBatch([
        serializeSnapshot(snapshot),
      ]);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot:', error);
    }
  }

  recordFileHistorySnapshotBatch(snapshots: FileHistorySnapshot[]): void {
    if (snapshots.length === 0) return;
    try {
      const serialized = snapshots.map(serializeSnapshot);
      this.appendSerializedFileHistorySnapshotBatch(serialized);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot batch:', error);
    }
  }

  async recordUserTextElements(
    payload: UserTextElementsRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'user_text_elements',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record);
  }

  /** A resumed attempt must supersede an old cancellation before model execution. */
  async recordTurnAttempt(
    promptId: string | undefined,
    daemonPromptId: string,
  ): Promise<void> {
    if (
      (promptId !== undefined &&
        (typeof promptId !== 'string' ||
          promptId.length === 0 ||
          promptId.length > TURN_RESULT_IDENTIFIER_MAX_CHARS)) ||
      typeof daemonPromptId !== 'string' ||
      daemonPromptId.length === 0 ||
      daemonPromptId.length > TURN_RESULT_IDENTIFIER_MAX_CHARS
    ) {
      throw new TypeError('Invalid turn attempt identity');
    }
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      subtype: 'turn_attempt',
      promptId,
      daemonPromptId,
    });
  }

  /**
   * Append the settled outcome of a turn. Best-effort by design: a
   * recording failure must never break turn settlement, so this uses the
   * non-strict append path (inactive/failed writers skip silently).
   */
  recordTurnResult(payload: TurnResultRecordPayload, promptId?: string): void {
    if (!isTurnResultRecordPayload(payload)) {
      debugLogger.error(
        'Skipping turn result record that violates the bounded contract:',
        payload,
      );
      return;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'turn_result',
        ...(typeof promptId === 'string' &&
        promptId.length > 0 &&
        promptId.length <= TURN_RESULT_IDENTIFIER_MAX_CHARS
          ? { promptId }
          : {}),
        systemPayload: payload,
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error recording turn result:', error);
    }
  }

  private appendSerializedFileHistorySnapshotBatch(
    snapshots: SerializedFileHistorySnapshot[],
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: { snapshots },
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot batch:', error);
    }
  }

  async recordSessionArtifactEvent(
    payload: SessionArtifactEventRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
    // Derived list cache, refreshed after the authoritative append. Older
    // records carry no count; the load-time seed covers those sessions.
    if (payload.artifactCount !== undefined) {
      writeSessionArtifactSummarySidecar(
        this.artifactSummarySidecarPath(),
        payload.artifactCount,
      );
    }
  }

  async recordSessionArtifactSnapshot(
    payload: SessionArtifactSnapshotRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_artifact_snapshot',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
    writeSessionArtifactSummarySidecar(
      this.artifactSummarySidecarPath(),
      payload.artifacts.length,
    );
  }
  /** Identifies the current active branch; changes when it is replaced. */
  getBranchGeneration(): number {
    return this.branchGeneration;
  }

  /** Cancels work tied to the current branch when that branch is replaced. */
  getBranchAbortSignal(): AbortSignal {
    return (this.branchCancellation ??= new AbortController()).signal;
  }

  private advanceBranch(): void {
    this.branchGeneration += 1;
    const previous = this.branchCancellation;
    this.branchCancellation = undefined;
    previous?.abort();
  }

  /**
   * One card's saved view state, beside the active tail. A save needs a
   * conversation record to hang from; without one it could not be read back.
   */
  async recordGeneratedUiState(
    payload: GeneratedUiStateRecordPayload,
    generation: number,
  ): Promise<void> {
    if (this.lastRecordUuid === null)
      throw new Error('There is no conversation to attach view state to');
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: GENERATED_UI_STATE_SUBTYPE,
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, {
      updateActiveTail: false,
      expectedBranchGeneration: generation,
    });
  }

  async recordSessionSourcesSnapshot(
    payload: SessionSourcesSnapshot,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_sources_snapshot',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
  }
}
