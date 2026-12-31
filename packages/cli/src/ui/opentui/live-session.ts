/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-client wiring (P1d): builds a real agent-loop event source from a
 * qwen-code `Config` and maps it onto the neutral `StreamEvent` so the OpenTUI
 * backend renders a LIVE conversation (requires valid API credentials at run
 * time). Without credentials this throws and callers fall back to
 * resume/scripted modes.
 *
 * The optional `AbortSignal` is forwarded to `client.sendMessageStream` so the
 * UI can interrupt the live stream (Esc); the generator then rejects with the
 * abort error and the caller settles the UI state.
 *
 * Experimental: part of PR #8677; the legacy ink TUI remains the default until
 * feature parity + regression are complete.
 */

import { publishCliArtifacts } from '../hooks/video-task-host.js';
import {
  completeRestoreToolResponse,
  type RestoreToolResponseBinding,
} from '../utils/restore-tool-response.js';
import { observeInteractiveModTool } from '../../services/interactive-mod-tool-observer.js';
import { SessionReferenceScope } from '../../runtime/session-references.js';
import { t } from '../../i18n/index.js';
import { goalToolResultProvenance } from '@qwen-code/qwen-code-core/goals/goal-tool-result-provenance.js';
import {
  InteractiveModToolScheduler,
  type InteractiveCompletedToolCall,
  type InteractiveToolCall,
} from '../../services/interactive-mod-tool-scheduler.js';
import {
  createNotStartedToolErrorResponse,
  LlmEventType,
  TOOL_LOOP_SKIPPED_MESSAGE,
  TOOL_LOOP_SKIPPED_METADATA,
} from '@qwen-code/qwen-code-core/core/turn.js';
import {
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForFailure,
  type GoalTurnPermit,
} from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import {
  LoopReason,
  LoopType,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  endInteractionSpan,
  getActiveInteractionSpan,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import {
  finishTurnTiming,
  getActiveTurnTiming,
} from '@qwen-code/qwen-code-core/core/turn-timing-tracker.js';
import { canonicalToolName } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { clearLoadedSkillTracking } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { FILE_PATH_TOOLS } from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mapToDisplay } from '../hooks/useReactToolScheduler.js';
import { writeToolCheckpoint } from './tool-checkpoint.js';
import {
  sharedModelRound,
  type SharedModelRoundResult,
} from './shared-model-round.js';
import { allocateCanonicalHistoryId } from './live-session-model.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  type AgentLoopDuplicateState,
  type AgentLoopSettledCall,
  type ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import {
  runUserPromptSubmit,
  type UserPromptSubmitDecision,
} from '@qwen-code/qwen-code-core/hooks/user-prompt-submit.js';
import { createUserPromptSubmitContextPart } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit-context.js';
import type { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import { buildPermissionSuggestions } from '../../nonInteractive/permission-suggestions.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import type {
  AgentResultDisplay,
  Config,
  LlmClient,
  ServerLlmStreamEvent,
  SteerInput,
  ToolCallConfirmationDetails,
  ToolCallRequestInfo,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import {
  APPROVAL_MODES,
  ApprovalMode,
  clampInlineMediaPart,
  compactToolResultDisplayForHistory,
  computeInitialTurnFromHistory,
  didWriteProjectContextFile,
  finalizeToolResponses,
  formatFullTurnVisionNotice,
  formatVisionBridgeNotice,
  getErrorMessage,
  getFullTurnVisionModelSelector,
  getUnsupportedImageFormatWarning,
  hasImageParts,
  isShellProgressData,
  isSupportedImageMimeType,
  normalizeParts,
  parseAndFormatApiError,
  refreshMemoryInstruction,
  runVisionBridge,
  SendMessageType,
  shouldRunVisionBridge,
  splitImageParts,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import { toolSkillActivation } from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import type { Part, PartListUnion } from '@google/genai';
import {
  createEventMapper,
  extractStructuredResult,
  renderResultDisplay,
  formatToolArgs,
  toolResultEvent,
  type OpenTuiStreamEvent,
} from './event-adapter.js';
import { isAtCommand } from '../utils/commandUtils.js';
import { handleAtCommand } from '../hooks/atCommandProcessor.js';
import {
  ToolCallStatus,
  type HistoryItem,
  type IndividualToolCallDisplay,
} from '../types.js';
import { collectText } from '@qwen-code/qwen-code-core/services/visionBridge/image-part-utils.js';
import type { OpenTuiInputSubmission } from './input-submission.js';

const checkpointLogger = createDebugLogger('OPENTUI_CHECKPOINT');
const liveLogger = createDebugLogger('OPENTUI_LIVE');

export interface OpenTuiSteeringSubmission extends OpenTuiInputSubmission {
  content: PartListUnion;
  promptHook?: UserPromptSubmitDecision;
}

export interface PreparedLiveRequest {
  sessionReferenceIds?: readonly string[];
  content: PartListUnion;
  modelOverride?: string;
  inlineModelOverride: boolean;
}

/** Options the backend passes through to the live turn. */
export interface LivePromptOptions {
  checkpointHistory?: {
    snapshot: () => HistoryItem[];
    allocateId: () => number;
  };
  dualOutput?: DualOutputBridge | null;
  isCurrentTurn?: () => boolean;
  /** Per-turn model override (submit_prompt's modelOverride parity). */
  modelOverride?: string;
  toolCall?: {
    name: string;
    args: Record<string, unknown>;
    restoreResponseBinding?: RestoreToolResponseBinding;
  };
  retry?: PreparedLiveRequest;
  onAcceptedSteering?: (messages: readonly string[]) => void;
  onPreparedRequest?: (request: PreparedLiveRequest | undefined) => void;
  /**
   * "Enter to steer" parity: called at each tool boundary (after tools ran,
   * before their results go back to the model). Returned texts are resolved
   * the way ink resolves a steered message — `@path` expansion, then the
   * prompt-side vision bridge — and appended after the functionResponse parts
   * as genuine user content (the original's drainSteerAtBoundary sampling-
   * boundary drain). Skipped when the turn is aborted (messages then stay
   * queued).
   */
  drainSteering?: () => OpenTuiSteeringSubmission[];
  /**
   * Puts drained steering texts back at the front of the queue (ink's
   * `midTurnRestoreRef`). Resolution is all-or-nothing — an abort anywhere in
   * it sends nothing to the model, so every text that left `drainSteering`
   * comes back here rather than vanishing with the turn.
   *
   * `settleDriven` marks a restore core's steer-carrier settle decided on
   * (delivery failed); the CLI-side restore cap counts only those, so
   * ordinary failures the CLI itself decides on — abort, an empty response
   * batch, a failed memory refresh, the round's finally safety net for a
   * carrier core never settled — do not spend the loop's budget.
   */
  restoreSteering?: (
    submissions: readonly OpenTuiSteeringSubmission[],
    settleDriven?: boolean,
  ) => void;
  /**
   * Scheduler-level confirmation requests the permission flow did not
   * auto-approve (ask_user_question in every mode; edit/exec in DEFAULT).
   * The backend renders the matching dialog and resolves the call through
   * `confirmationDetails.onConfirm` — without this the waiting call would
   * never settle and the turn would silently die ("skipped").
   */
  onWaitingCall?: (call: {
    callId: string;
    name: string;
    confirmationDetails: ToolCallConfirmationDetails;
  }) => void;
  /**
   * ink parity (useGeminiStream refreshContextFilesOnWriteRef): when the
   * submitting slash command marked the turn (e.g. a skill that edits
   * GEMINI.md), check each completed tool batch for a context-file write and
   * refresh the memory instruction so the model sees the new content.
   */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Raw composer text for `UserPromptSubmit` provenance (`submitted_prompt`).
   * Core only honours it on a UserQuery, so it rides the first turn and the
   * tool-result continuations below omit it by construction — matching the
   * documented rule that continuations carry no provenance.
   */
  submittedPrompt?: string;
  skillInvocation?: import('@qwen-code/qwen-code-core/services/user-input-record-payloads.js').SkillInvocation;
  promptHook?: UserPromptSubmitDecision;
  humanInput?: HumanPromptInput;
  workflowModeEligible?: boolean;
  /** Context the Mods' `prompt.submit` hooks added; rides the first send. */
  promptContext?: readonly string[];
  /**
   * The prompt a Mod submitted with `$.prompt.submit` that this turn runs.
   * No `@path` in it is read, the transcript records it as the Mod's, and
   * the sidecar sees its text rather than the frame the model reads.
   */
  modPrompt?: ModQueuedPrompt;
  recordedVideoTaskId?: string;
  /**
   * PromptId minted by the backend (`nextLivePromptId`) at submit time so
   * the user item and this request share the checkpoint key. Omitted → one
   * is minted here (first turn of a session, …).
   */
  promptId?: string;
  /** Called once UserPromptSubmit admits the prompt, before its request. */
  onPromptAdmitted?: () => void;
  /** Sees every event of the turn's model streams, as the client sent it. */
  onStreamEvent?: (event: ServerLlmStreamEvent) => void;
  /** Called when every tool of a round was cancelled, which ends the turn. */
  onToolsCancelled?: () => void;
  onExecutingShells?: (calls: readonly ExecutingShellCall[]) => void;
}

/**
 * Next mode in the Shift+Tab cycle (unset mode cycles from DEFAULT). Cycles
 * core's own `APPROVAL_MODES`, so the order cannot drift from the enum ink
 * walks; an unknown mode indexes to -1 and wraps to entry 0, as ink does.
 */
export function nextApprovalMode(
  current: ApprovalMode | undefined,
): ApprovalMode {
  const idx = APPROVAL_MODES.indexOf(current ?? ApprovalMode.DEFAULT);
  return APPROVAL_MODES[(idx + 1) % APPROVAL_MODES.length];
}

/** A scheduler call parked in `awaiting_approval`, tracked by the backend. */
export interface WaitingCallInfo {
  callId: string;
  name: string;
  confirmationDetails: ToolCallConfirmationDetails;
  /** The agent that made the call, when it was not the main conversation. */
  requestedBy?: string;
}

export interface ExecutingShellCall {
  callId: string;
  pid?: number;
  promoteAbortController?: AbortController;
}

// ink useGeminiStream EDIT_TOOL_NAMES parity (AUTO_EDIT auto-approves edits only).
const EDIT_TOOL_NAMES = new Set([
  ToolNames.EDIT,
  'replace', // legacy alias, may still arrive from older providers
  ToolNames.WRITE_FILE,
  ToolNames.NOTEBOOK_EDIT,
]);

/**
 * Waiting calls an approval-mode switch auto-confirms with ProceedOnce (ink
 * useGeminiStream handleApprovalModeChange parity): YOLO approves every
 * waiting call, AUTO_EDIT only edit tools; calls flagged hideAlwaysAllow
 * (explicit-interaction / PM ask rules) are never auto-approved. Other mode
 * switches auto-approve nothing.
 */
export function selectAutoApprovals(
  newMode: ApprovalMode,
  waiting: readonly WaitingCallInfo[],
): WaitingCallInfo[] {
  if (newMode !== ApprovalMode.YOLO && newMode !== ApprovalMode.AUTO_EDIT) {
    return [];
  }
  let calls = waiting.filter((call) => {
    const details = call.confirmationDetails;
    return !('hideAlwaysAllow' in details && details.hideAlwaysAllow === true);
  });
  if (newMode === ApprovalMode.AUTO_EDIT) {
    calls = calls.filter((call) => EDIT_TOOL_NAMES.has(call.name));
  }
  return calls;
}

// Cross-turn prompt counter for the ink-parity promptId
// (`sessionId########promptCount`, useGeminiStream.ts:3287).
let promptCount = 0;

/** Test/demo seam: reset the module prompt counter. */
export function resetPromptCountForTesting(): void {
  promptCount = 0;
}

/**
 * Ink-parity promptId (`sessionId########promptCount`): minted once per turn
 * at submit time so the echoed user item and the model request share the key
 * file checkpoints are recorded under.
 */
export function nextLivePromptId(config: Config): string {
  const sessionId = config.getSessionId();
  const resumedRecords =
    config.getResumedSessionData?.()?.conversation.messages;
  if (resumedRecords?.length) {
    promptCount = Math.max(
      promptCount,
      computeInitialTurnFromHistory(resumedRecords, sessionId) + 1,
    );
  }
  const id = `${sessionId}########${promptCount}`;
  promptCount += 1;
  return id;
}

/**
 * Single-consumer async queue: lets the scheduler's output callbacks enqueue
 * neutral events while the generator is awaiting tool completion, so live
 * tool output streams instead of arriving in one lump at the end.
 */
function createEventQueue<T>() {
  const buffer: T[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  return {
    push(item: T) {
      if (closed) return;
      buffer.push(item);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async next(): Promise<T | undefined> {
      for (;;) {
        if (buffer.length > 0) return buffer.shift();
        if (closed) return undefined;
        // Registration happens synchronously before the await yields, so a
        // push can never land between the empty check and the waiter.
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

/**
 * One `@path` read as the tool card ink renders through `handleAtCommand`'s
 * `addItem` (a `tool_group` history item): start → result → end, so the card
 * is already settled when it lands and a failed read explains itself.
 */
function atMentionCardEvents(
  display: IndividualToolCallDisplay,
): OpenTuiStreamEvent[] {
  const events: OpenTuiStreamEvent[] = [
    {
      type: 'tool-start',
      id: display.callId,
      tool: display.name,
      title: display.description,
    },
  ];
  const result = toolResultEvent(display.callId, display.resultDisplay);
  if (result) events.push(result);
  const failed = display.status === ToolCallStatus.Error;
  events.push({
    type: 'tool-end',
    id: display.callId,
    success: !failed,
    summary: failed ? 'error' : 'ok',
  });
  return events;
}

/**
 * ink parity (use-llm-stream `processQuery` for a fresh turn): `@path`
 * mentions are expanded where the prompt enters the stream, never at the
 * composer, so the transcript keeps what the user typed and queued text that
 * survives to become the next turn is expanded by the time it reaches the
 * model. Text drained mid-turn goes through the same expansion —
 * {@link resolveSteeredPromptParts} adds the read deadline ink puts on that
 * hop ({@link expandAtMentions}'s caller waits indefinitely).
 *
 * `events` carries the read cards even when the expansion declines — the one
 * decline is a failed read, and ink reports it instead of sending the
 * unexpanded text.
 */
async function expandAtMentions(
  config: Config,
  query: string,
  signal: AbortSignal,
): Promise<{
  parts: PartListUnion;
  events: OpenTuiStreamEvent[];
  declined: boolean;
}> {
  const result = await handleAtCommand({
    query,
    config,
    onDebugMessage: (message) => config.getDebugLogger().debug(message),
    messageId: Date.now(),
    signal,
  });
  const events = (result.toolDisplays ?? []).flatMap(atMentionCardEvents);
  if (result.toolDisplays?.length) {
    const source: HistoryItem = {
      id: allocateCanonicalHistoryId(),
      type: 'tool_group',
      tools: result.toolDisplays,
    };
    for (const event of events) {
      event.historyId = source.id;
      event.canonicalHistoryItem = source;
    }
  }
  if (!result.shouldProceed || result.processedQuery === null) {
    return { parts: query, events, declined: true };
  }
  return { parts: result.processedQuery, events, declined: false };
}

function retainAttachments(
  expanded: PartListUnion,
  original: PartListUnion,
): PartListUnion {
  if (typeof original === 'string') return expanded;
  return [
    ...normalizeParts(expanded),
    ...normalizeParts(original).filter((part) => part.text === undefined),
  ];
}

/**
 * The per-turn model override as the vision bridge sees it — ink's two coupled
 * refs. A trailing NUL on `current` marks the bridge's own full-turn pick;
 * `inline` means the override came from `submit_prompt` and wins over the
 * bridge for the whole turn.
 */
interface TurnModelOverride {
  current: string | undefined;
  inline: boolean;
}

/**
 * ink parity (use-llm-stream checkImageFormatsSupport, U-27): true when a part
 * carries an image MIME outside the acceptance list. The check uses the wide
 * acceptance set while the warning text lists the narrower pipeline set —
 * core's own quirk, ported as-is. ink's helper also returns `hasImages` and the
 * offending mime list, but no caller reads either there or here, so the port
 * keeps only the verdict both hops use.
 */
function hasUnsupportedImageFormat(parts: PartListUnion): boolean {
  if (typeof parts === 'string') return false;

  for (const part of Array.isArray(parts) ? parts : [parts]) {
    if (typeof part === 'string') continue;

    let mimeType: string | undefined;

    if (
      'inlineData' in part &&
      part.inlineData?.mimeType?.startsWith('image/')
    ) {
      mimeType = part.inlineData.mimeType;
    }

    if ('fileData' in part && part.fileData?.mimeType?.startsWith('image/')) {
      mimeType = part.fileData.mimeType;
    }

    if (mimeType && !isSupportedImageMimeType(mimeType)) return true;
  }

  return false;
}

/** ink's INFO row: the warning names the formats the pipeline supports. */
function imageFormatWarningEvent(): OpenTuiStreamEvent {
  return { type: 'info', text: getUnsupportedImageFormatWarning() };
}

/**
 * ink parity (`applyVisionBridgeIfNeeded`): with a vision bridge configured and
 * a primary model that cannot read images, an image must be converted before it
 * reaches the model — never forwarded as raw `inlineData`. The shape follows the
 * other non-ink port of this hop (acp-integration
 * `Session.#applyBridgeConversionsIfNeeded`) rather than ink's React hook.
 *
 * `null` parts mean "do not send this": the turn stops (fresh hop) or the
 * message is dropped (steering hop), exactly as ink declines.
 */
async function applyPromptVisionBridge(
  config: Config,
  parts: PartListUnion,
  signal: AbortSignal,
  turnModel: TurnModelOverride,
): Promise<{ parts: PartListUnion | null; events: OpenTuiStreamEvent[] }> {
  const events: OpenTuiStreamEvent[] = [];
  // Every skip path hands back the caller's own parts, untouched and
  // unnormalized — ink does, so a plain text prompt keeps its shape.
  if (!hasImageParts(parts)) return { parts, events };
  if (turnModel.current?.endsWith('\0') || turnModel.inline) {
    return { parts, events };
  }
  if (!shouldRunVisionBridge(config)) return { parts, events };
  if (signal.aborted) return { parts: null, events };

  const fullTurnModel = config.getDefaultVisionBridgeModel();
  if (fullTurnModel?.agentCapable) {
    // The whole turn moves to the image-capable model, so the images stay.
    const fullTurnParts = normalizeParts(parts).map((part) =>
      clampInlineMediaPart(part),
    );
    if (!hasImageParts(fullTurnParts)) return { parts: fullTurnParts, events };
    turnModel.current = getFullTurnVisionModelSelector(fullTurnModel);
    // ink shows this as a `vision_notice` row; OpenTUI has no separate notice
    // kind, so it rides the info row the bridge's own text already fills.
    events.push({
      type: 'info',
      text: formatFullTurnVisionNotice(fullTurnModel),
    });
    return { parts: fullTurnParts, events };
  }

  const bridgeResult = await runVisionBridge({ config, parts, signal });
  // One notice either way: the egress disclosure on success, the reason when
  // the attempt failed or cancelled after images had already been sent.
  if (bridgeResult.status !== 'skipped' || bridgeResult.egressOccurred) {
    events.push({
      type: bridgeResult.status === 'failed' ? 'error' : 'info',
      text: formatVisionBridgeNotice(bridgeResult),
    });
  }
  if (signal.aborted) return { parts: null, events };
  if (bridgeResult.applied && bridgeResult.parts != null) {
    return { parts: normalizeParts(bridgeResult.parts), events };
  }
  // No usable replacement: drop the images and proceed on the remaining text.
  const textOnly = splitImageParts(parts).nonImageParts;
  return { parts: textOnly.length > 0 ? textOnly : null, events };
}

/**
 * A retried continuation can pair a tool result the pre-send snapshot did not
 * yet see. Only its real results and their aliases join `handled`.
 */
function admitRetriedResults(
  client: LlmClient,
  { handled }: AgentLoopDuplicateState,
  prompt: PartListUnion,
): void {
  const retryIds = normalizeParts(prompt).flatMap(({ functionResponse }) => {
    const id = functionResponse?.id;
    return id && !handled.has(id) ? [id] : [];
  });
  if (retryIds.length === 0) return;
  const repaired = client.getSynthesizedRepairCallIds();
  const fingerprints = client.getHistoryToolCallFingerprints(
    new Set(retryIds.filter((id) => !repaired.has(id))),
  );
  for (const [id, fingerprint] of fingerprints) {
    if (!handled.has(id)) handled.set(id, fingerprint);
  }
}

/** Rejects as soon as `signal` fires, so a read that ignores it cannot park the boundary. */
function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const rejectWithAbort = () =>
      reject(
        signal.reason ?? new Error('Mid-turn @ command resolution aborted'),
      );
    if (signal.aborted) rejectWithAbort();
    else signal.addEventListener('abort', rejectWithAbort, { once: true });
  });
}

// ink's MID_TURN_AT_COMMAND_RESOLVE_TIMEOUT_MS: a hung read must not hold the
// sampling boundary open indefinitely.
const MID_TURN_STEER_READ_TIMEOUT_MS = 10_000;

interface SteeredPromptResolution {
  declinedEvents: OpenTuiStreamEvent[];
  /** User content for the model, segments joined by a blank line as ink joins them. */
  parts: Part[];
  /**
   * Per message, in order: its read cards and bridge notices, then its USER
   * echo (U-12). One flat list so a multi-message steer renders the way ink's
   * `accept()` does — cards₁ row₁ cards₂ row₂ — not all cards then all rows.
   * Discarded when the hop is restored.
   */
  events: OpenTuiStreamEvent[];
  /**
   * Per surviving message: its own parts and display text, for the chat
   * recorder (U-32) — ink's accept() records each message this way so a
   * steer survives /resume. Empty when the hop is restored.
   */
  recordings: SteeredMessageRecording[];
  /** Submissions to put back at the front of the queue on an aborted hop. */
  restore?: OpenTuiSteeringSubmission[];
  accepted: OpenTuiSteeringSubmission[];
}

interface SteeredMessageRecording {
  message: string;
  parts: Part[];
}

/**
 * ink parity (`resolveSteeredMessages`): what the composer queued mid-turn is
 * resolved the same way an idle submission is — `@path` expansion, then the
 * prompt-side vision bridge — before it rides to the model as steering.
 *
 * Slash interception and goal-permit recording stay with their command owner.
 * Successful read cards and echoes commit with core's history acceptance.
 * Explicit declines publish their notices when resolution consumes them.
 */
async function resolveSteeredPromptParts(
  config: Config,
  submissions: readonly OpenTuiSteeringSubmission[],
  signal: AbortSignal,
  turnModel: TurnModelOverride,
): Promise<SteeredPromptResolution> {
  const blocked = new Set<OpenTuiSteeringSubmission>();
  const declinedEvents: OpenTuiStreamEvent[] = [];
  const restore = (): SteeredPromptResolution => ({
    parts: [],
    events: [],
    declinedEvents,
    recordings: [],
    restore: submissions.filter((submission) => !blocked.has(submission)),
    accepted: [],
  });
  const events: OpenTuiStreamEvent[] = [];
  const segments: Part[][] = [];
  const recordings: SteeredMessageRecording[] = [];
  const accepted: OpenTuiSteeringSubmission[] = [];

  for (const submission of submissions) {
    const message = submission.text;
    const messageEvents: OpenTuiStreamEvent[] = [];
    if (signal.aborted) return restore();
    let resolved: PartListUnion = submission.content;
    if (isAtCommand(message)) {
      const deadline = new AbortController();
      const readSignal = AbortSignal.any([signal, deadline.signal]);
      const timer = setTimeout(() => {
        deadline.abort(new Error('Mid-turn @ command resolution timed out'));
      }, MID_TURN_STEER_READ_TIMEOUT_MS);
      let expanded: Awaited<ReturnType<typeof expandAtMentions>>;
      try {
        expanded = await Promise.race([
          expandAtMentions(config, message, readSignal),
          abortRejection(readSignal),
        ]);
      } catch (error) {
        const reason = getErrorMessage(error);
        config.getDebugLogger().debug(`Mid-turn @ command failed: ${reason}`);
        if (signal.aborted) return restore();
        declinedEvents.push({
          type: 'warning',
          text: `Could not attach file: ${reason}`,
        });
        continue;
      } finally {
        clearTimeout(timer);
      }
      messageEvents.push(...expanded.events);
      if (expanded.declined) {
        if (signal.aborted) return restore();
        declinedEvents.push(...messageEvents);
        continue;
      }
      resolved = retainAttachments(expanded.parts, submission.content);
    }

    const bridged = await applyPromptVisionBridge(
      config,
      resolved,
      signal,
      turnModel,
    );
    messageEvents.push(...bridged.events);
    if (bridged.parts === null) {
      if (signal.aborted) return restore();
      declinedEvents.push(...messageEvents);
      continue;
    }
    let decision = submission.promptHook;
    try {
      decision ??= await runUserPromptSubmit(
        config,
        message,
        submission.submittedPrompt,
        signal,
      );
    } catch (error) {
      decision = signal.aborted
        ? undefined
        : { blockReason: getErrorMessage(error) };
    }
    if (decision && !signal.aborted) submission.promptHook = decision;
    if (decision?.blockReason !== undefined) {
      blocked.add(submission);
      declinedEvents.push({
        type: 'warning',
        text: `UserPromptSubmit blocked: ${decision.blockReason}`,
      });
      continue;
    }
    if (signal.aborted) return restore();
    events.push(...messageEvents);
    const messageParts = normalizeParts(bridged.parts);
    if (decision?.additionalContext) {
      messageParts.push(
        createUserPromptSubmitContextPart(decision.additionalContext),
      );
    }
    // U-27 (ink :3313-3327): the steering hop checks the resolved parts too.
    if (hasUnsupportedImageFormat(messageParts)) {
      events.push(imageFormatWarningEvent());
    }
    if (messageParts.length > 0) segments.push(messageParts);
    accepted.push(submission);
    recordings.push({ message, parts: messageParts });
    // U-12 (ink accept() :3359-3367): `sentToModel: false` — the steer rides
    // the tool boundary, not a standalone user turn. Not coupled to this
    // message's own parts: accept() echoes every message it recorded. The one
    // residual divergence (ink drops a hop whose joined parts came out empty,
    // :3394) is documented in the batch-9 design doc.
    events.push({ type: 'user', text: message, sentToModel: false });
  }

  const parts: Part[] = [];
  for (const segment of segments) {
    if (parts.length > 0) parts.push({ text: '\n\n' });
    parts.push(...segment);
  }
  return { parts, events, declinedEvents, recordings, accepted };
}

/**
 * Single shared `config.initialize()` flight for the OpenTUI app. Core joins
 * in-flight callers and reports a settled success as "Config was already
 * initialized"; failures retain their original rejection. The guard gives
 * startup, command loading and every turn the same flight and preserves its
 * result, including Mod readiness, for later awaiters.
 */
const initializationPromises = new WeakMap<Config, Promise<void>>();

export function ensureConfigInitialized(config: Config): Promise<void> {
  const pending = initializationPromises.get(config);
  if (pending) return pending;
  const started = config
    .initialize()
    .catch((err) => {
      // A caller that initialized elsewhere already won: its settled success
      // reports as core's re-entry error. A settled failure retains its
      // original rejection — the real error must surface, and core has
      // no retry either way, so the rejected promise stays cached for awaiters.
      if (
        err instanceof Error &&
        err.message === 'Config was already initialized'
      ) {
        return;
      }
      getInteractiveModSession(config)?.failStartup(err);
      throw err;
    })
    .then(async () => {
      // Every OpenTUI transcript row is drawn again on change, so reply and
      // thinking rows are offered in both screen modes.
      await getInteractiveModSession(config)?.initialize(
        ['AbovePrompt', 'AssistantMessage', 'Thinking'],
        {
          prompts: true,
          runsPrompts: true,
        },
      );
    });
  // Fire-and-forget callers (the entry) must not trip unhandled-rejection
  // handling; awaiters still receive the rejection.
  started.catch(() => {});
  initializationPromises.set(config, started);
  return started;
}

// How long a turn waits for a startup initialization that is already in
// flight to create the chat. Bounded so a config that never finishes
// initializing still reports its own error instead of hanging the prompt.
export const STARTUP_CHAT_WAIT_MS = 15_000;
const STARTUP_CHAT_POLL_MS = 100;

async function finishToolGoalTurn(
  config: Config,
  promptId: string,
  permit: GoalTurnPermit,
  signal: AbortSignal,
  isCurrentSession: () => boolean,
): Promise<ServerLlmStreamEvent[]> {
  if (!isCurrentSession()) return [];
  const runtime = config.getGoalRuntime();
  const ownsPermit = () => {
    if (!isCurrentSession()) return false;
    const admitted = runtime.permitForTurn(promptId);
    return (
      admitted?.turnId === permit.turnId &&
      admitted.goalId === permit.goalId &&
      admitted.revision === permit.revision
    );
  };
  if (!ownsPermit()) return [];

  const events: ServerLlmStreamEvent[] = [];
  const unsubscribe = runtime.subscribe((value, cause) => {
    if (
      value.goal?.goalId === permit.goalId &&
      value.goal.revision === permit.revision
    )
      events.push({ type: LlmEventType.GoalState, value, cause });
  });
  let finishing = false;
  const pauseGoal = async (reason: string) => {
    try {
      if (!isCurrentSession()) return;
      if (!ownsPermit()) {
        // The runtime releases the permit before awaiting its verifier.
        if (!finishing) return;
        const { goal, activity } = runtime.getSnapshot();
        if (
          activity !== 'verifying' ||
          goal?.goalId !== permit.goalId ||
          goal.revision !== permit.revision
        )
          return;
      }
      await runtime.dispatch({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
        reason,
      });
    } catch (error) {
      liveLogger.warn('Failed to pause the interrupted Goal', error);
    }
  };
  let pauseOnAbort: Promise<void> | undefined;
  const onAbort = () => {
    pauseOnAbort ??= pauseGoal(GOAL_PAUSE_REASON_USER_INTERRUPT);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    else {
      // The verifier reads the recorded tool results from this turn.
      await config.getChatRecordingService()?.flush();
      if (!signal.aborted && ownsPermit()) {
        finishing = true;
        await runtime.finishTurn(permit);
      }
    }
  } catch (error) {
    if (!signal.aborted && isCurrentSession()) {
      await pauseGoal(goalPauseReasonForFailure(getErrorMessage(error)));
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await pauseOnAbort;
    unsubscribe();
  }
  return events;
}

/**
 * Sends one user prompt through the real client and yields neutral events.
 * The caller (backend) drains this into the streaming model.
 *
 * The prompt is forwarded as a full `PartListUnion` (string or part list,
 * multimodal parts included) — exactly what `submit_prompt` outcomes carry —
 * and an optional per-turn `modelOverride` travels through
 * `SendMessageOptions` the way useGeminiStream feeds it.
 */
export async function* livePromptEvents(
  config: Config,
  prompt: PartListUnion,
  signal?: AbortSignal,
  options?: LivePromptOptions,
): AsyncGenerator<OpenTuiStreamEvent> {
  const abort = signal ?? new AbortController().signal;
  const promptId = options?.promptId ?? nextLivePromptId(config);
  const references = new SessionReferenceScope(
    config,
    promptId,
    () => options?.isCurrentTurn?.() !== false && !abort.aborted,
  );
  try {
    yield* runLivePromptEvents(
      config,
      prompt,
      abort,
      promptId,
      references,
      options,
    );
  } finally {
    config.getGeminiClient().clearToolCallCap?.(promptId);
    await references.close();
  }
}

async function* runLivePromptEvents(
  config: Config,
  prompt: PartListUnion,
  abort: AbortSignal,
  promptId: string,
  references: SessionReferenceScope,
  options?: LivePromptOptions,
): AsyncGenerator<OpenTuiStreamEvent> {
  await ensureConfigInitialized(config);
  const client = config.getGeminiClient();
  // `Config.initialize()` flips its own guard before the work runs, so the
  // boot-time command-registry load owning that flight makes the call above
  // throw while `startChat()` has not run yet. Sending then dies in
  // `getChat()` and the prompt is dropped as "Chat not initialized". The
  // registry self-heal in commands-dispatch bounds the same window; this
  // waits it out so the turn starts against a real chat.
  //
  // Chat existence alone is not readiness: `startChat()` assigns the chat and
  // only then awaits the SessionStart hook, its context and `setTools()`, so
  // releasing on existence sends the session's first prompt with no tool
  // declarations. `setTools()` is the flight's last stage and always writes
  // `tools`, which makes its presence the marker that the chat is complete.
  const chatDeadline = Date.now() + STARTUP_CHAT_WAIT_MS;
  const chatReady = () =>
    client.isInitialized() &&
    client.getChat().getGenerationConfig().tools !== undefined;
  while (!chatReady() && Date.now() < chatDeadline && !abort.aborted) {
    await new Promise((resolve) => setTimeout(resolve, STARTUP_CHAT_POLL_MS));
  }
  // An abort before the send must reach runTurn's catch, not the send path:
  // nothing between here and `sendMessageStream` re-checks the signal for
  // text-only input, so a cancelled prompt would still fire its
  // UserPromptSubmit hooks and leave an entry in the session history.
  abort.throwIfAborted();
  // Expiry with a chat assigned but not ready — the flight is still inside,
  // or died inside, the hook or `setTools()` stage — must not fall through:
  // the send would answer the whole turn with zero tool declarations and no
  // error. Gated so the no-chat branch still surfaces the client's own error.
  if (client.isInitialized() && !chatReady()) {
    throw new Error(
      `Timed out after ${STARTUP_CHAT_WAIT_MS}ms waiting for the startup chat to become ready`,
    );
  }
  const sessionId = config.getSessionId();
  const current = () => options?.isCurrentTurn?.() !== false;
  const isCurrentSession = () =>
    current() && config.getSessionId() === sessionId;
  const dualOutput = options?.dualOutput;
  // Read per boundary rather than once: the vision bridge can pick a full-turn
  // model mid-turn, and the rest of the turn then stays on it (ink parity).
  const turnModel: TurnModelOverride = {
    current: options?.retry
      ? options.retry.modelOverride
      : options?.modelOverride,
    inline: options?.retry
      ? options.retry.inlineModelOverride
      : options?.modelOverride !== undefined,
  };
  const map = createEventMapper({
    // ink handleErrorEvent parity: auth-aware formatting. The Ctrl+Y retry
    // hint travels on the error event's `hint` field (ErrorMessage renders
    // it inline in secondary color).
    formatError: (error) => {
      try {
        return parseAndFormatApiError(
          error,
          config.getContentGeneratorConfig()?.authType,
          t,
        );
      } catch {
        return error instanceof Error ? error.message : String(error);
      }
    },
    getModelName: () => turnModel.current ?? config.getModel(),
    getMaxSessionTurns: () => config.getMaxSessionTurns(),
  });
  const dbg = process.env['QWEN_OPENTUI_DEBUG'];

  // The ink app drives tool EXECUTION via useReactToolScheduler: the client
  // only yields `tool_call_request` and ends the turn, then the UI schedules
  // the tool and submits the functionResponses to continue. Replicate that
  // loop here so tools actually run under OpenTUI (drain -> schedule ->
  // submit results -> drain again).
  let nextPrompt: PartListUnion = options?.retry?.content ?? prompt;
  // Composer submissions (fresh or recalled) expand `@path` mentions, while a
  // slash command's generated `submit_prompt` payload does not, matching ink's
  // `processQuery` order.
  const typedText =
    typeof prompt === 'string' ? prompt : collectText(normalizeParts(prompt));
  if (
    !options?.toolCall &&
    !options?.retry &&
    !options?.modPrompt &&
    (options?.submittedPrompt !== undefined ||
      options?.workflowModeEligible === true) &&
    isAtCommand(typedText)
  ) {
    const expanded = await expandAtMentions(config, typedText, abort);
    for (const ev of expanded.events) yield ev;
    // A failed read reports itself on the card above; ink drops the
    // submission rather than sending the unexpanded text to the model.
    if (expanded.declined) return;
    nextPrompt = retainAttachments(expanded.parts, prompt);
  }
  // ink runs the bridge on every query it hands the model
  // (`prepareQueryForLlm`), so an image attached at the composer converts here.
  if (!options?.toolCall && !options?.retry) {
    const bridged = await applyPromptVisionBridge(
      config,
      nextPrompt,
      abort,
      turnModel,
    );
    for (const ev of bridged.events) yield ev;
    if (bridged.parts === null) return;
    nextPrompt = bridged.parts;
    abort.throwIfAborted();
    // U-27 (ink :3834-3850): the fresh hop checks the user-query parts once,
    // before the send loop — tool-result continuations are never checked.
    if (hasUnsupportedImageFormat(nextPrompt)) {
      yield imageFormatWarningEvent();
    }
  }
  const firstReferences = await references.prepare(
    nextPrompt,
    options?.retry?.sessionReferenceIds,
  );
  nextPrompt = firstReferences?.parts ?? nextPrompt;
  if (!current() || abort.aborted) return;
  const videoTaskId = options?.recordedVideoTaskId;
  if (options?.modPrompt) {
    // As in a headless run: the Mod's text, then which Mod submitted it; a
    // retry of it (Ctrl+Y) reads the same, not as the frame the person typed.
    dualOutput?.emitUserMessage([{ text: options.modPrompt.text }]);
    dualOutput?.emitSystemMessage('mod_prompt', {
      mod: options.modPrompt.plugin,
    });
  } else if (!videoTaskId && (!options?.toolCall || options.retry))
    dualOutput?.emitUserMessage(normalizeParts(nextPrompt));
  // Core settles this carrier on delivery: the first model-input stream
  // event proves the steered parts reached the model and outranks the push
  // snapshot, which remains the fallback for a send that exits before
  // streaming; a non-model-input first event (Retry) leaves the carrier
  // open for the retried attempt. `restore` carries a settle-driven marker
  // so the CLI-side restore cap counts core's settle loop but not the
  // CLI's own restores (abort, empty response batch, failed memory
  // refresh, the round's finally safety net for a carrier core never
  // settled).
  type PendingSteer = Omit<SteerInput, 'restore'> & {
    restore: (settleDriven?: boolean) => void;
  };
  let pendingSteer: PendingSteer | undefined;
  const acceptedSteerEvents: OpenTuiStreamEvent[] = [];
  let first = true;
  const waitingSeen = new Set<string>();
  // The calls history and this turn already answered, for the shared tool
  // batch, which answers a replay of one in place.
  let duplicates: AgentLoopDuplicateState | undefined;
  for (;;) {
    if (!current() || abort.aborted) {
      pendingSteer?.restore();
      return;
    }
    const steerInput = pendingSteer;
    pendingSteer = undefined;
    const prepared: PreparedLiveRequest = {
      content: nextPrompt,
      modelOverride: turnModel.current,
      inlineModelOverride: turnModel.inline,
      sessionReferenceIds: references.getAuthorizedIds(),
    };
    let steerAccepted = false;
    const carrier: PendingSteer | undefined = steerInput && {
      parts: steerInput.parts,
      onAdmitted: steerInput.onAdmitted,
      accept: () => {
        steerAccepted = true;
        steerInput.accept();
        prepared.sessionReferenceIds = references.getAuthorizedIds();
      },
      // Core's settle calls this with no arguments: settle-driven by
      // default. The CLI's own finally safety net below passes false —
      // it only fires for a carrier core never settled, and the same user
      // action (e.g. an abort) is exempt at the batch-level restore, so
      // it must not spend the restore cap's budget here either.
      restore: (settleDriven = true) => {
        steerInput.restore(settleDriven);
        if (!steerAccepted && steerInput.parts.length > 0) {
          prepared.content = normalizeParts(nextPrompt).slice(
            0,
            -steerInput.parts.length,
          );
        }
      },
    };
    const promptContext = options?.promptHook?.additionalContext
      ? [...(options.promptContext ?? []), options.promptHook.additionalContext]
      : options?.promptContext;
    const sendOptions = first
      ? {
          type: options?.retry
            ? SendMessageType.Retry
            : videoTaskId
              ? SendMessageType.Notification
              : SendMessageType.UserQuery,
          ...(videoTaskId ? { userTurn: { promptId } } : {}),
          ...(!options?.retry &&
            options?.skillInvocation && {
              skillInvocation: options.skillInvocation,
            }),
          ...(!options?.retry && options?.workflowModeEligible === true
            ? { workflowModeEligible: true }
            : {}),
          ...(options?.onPromptAdmitted || firstReferences || videoTaskId
            ? {
                onPromptAdmitted: () => {
                  firstReferences?.accept();
                  prepared.sessionReferenceIds = references.getAuthorizedIds();
                  if (videoTaskId)
                    config
                      .getChatRecordingService()
                      ?.recordBackgroundNotificationDelivery(videoTaskId, true);
                  options?.onPromptAdmitted?.();
                },
              }
            : {}),
          ...(!options?.retry && options?.humanInput
            ? { humanInput: options.humanInput }
            : {}),
          ...(turnModel.current ? { modelOverride: turnModel.current } : {}),
          ...(!options?.retry && options?.submittedPrompt
            ? { submittedPrompt: options.submittedPrompt }
            : {}),
          ...(!options?.retry && options?.promptHook
            ? { skipUserPromptSubmit: true as const }
            : {}),
          ...(!options?.retry && promptContext?.length
            ? { promptContext }
            : {}),
          ...(!options?.retry && options?.modPrompt
            ? {
                submittedByMod: options.modPrompt.plugin,
                ...(options.modPrompt.asUser && {
                  submittedAsUser: true as const,
                }),
                // Recall looks for what the Mod asked, not the frame.
                memoryRecallQuery: options.modPrompt.text,
              }
            : {}),
        }
      : {
          type: SendMessageType.ToolResult,
          ...(turnModel.current ? { modelOverride: turnModel.current } : {}),
          ...(carrier ? { steerInput: carrier } : {}),
        };
    const initialTool =
      first && !options?.retry ? options?.toolCall : undefined;
    first = false;
    const pending: ToolCallRequestInfo[] = initialTool
      ? [
          {
            callId: `${initialTool.name}-${randomUUID()}`,
            name: initialTool.name,
            args: initialTool.args,
            isClientInitiated: true,
            prompt_id: promptId,
            executionOrigin: { kind: 'client' },
          },
        ]
      : [];
    const initialToolCallId = pending[0]?.callId;
    if (initialTool?.restoreResponseBinding) {
      initialTool.restoreResponseBinding.executionCallId = initialToolCallId;
    }
    if (initialTool) {
      const request = pending[0];
      yield {
        type: 'tool-start',
        id: request.callId,
        tool: request.name,
        title: request.name,
      };
      const args = formatToolArgs(request.args);
      if (args) yield { type: 'tool-args', id: request.callId, args };
    }
    let streamFailed = false;
    let sharedRound: ReturnType<typeof sharedModelRound> | undefined;
    if (!initialTool) {
      let round: SharedModelRoundResult | undefined;
      options?.onPreparedRequest?.(prepared);
      dualOutput?.startAssistantMessage();
      // Set once the turn read the round to its end; a turn that leaves
      // before then closes the shared round.
      let roundRead = false;
      try {
        // Seeded before the turn's first round is sent, so the calls it
        // makes are not taken for replays.
        const roundDuplicates = (duplicates ??= {
          handled: new Map(client.getHistoryToolCallFingerprints()),
          responded: new Set<string>(),
        });
        // The round and its batch run in one `runAgentLoop` call on the
        // shared agent loop.
        sharedRound = sharedModelRound(
          client,
          { parts: nextPrompt, promptId, options: sendOptions },
          abort,
          {
            config,
            duplicates: roundDuplicates,
            streamingToolDispatch:
              !getInteractiveModSession(config)?.hasToolHooks,
            beforeBatch: () => {
              if (sendOptions.type === SendMessageType.Retry)
                admitRetriedResults(client, roundDuplicates, nextPrompt);
            },
          },
        );
        liveLogger.debug(
          `model round on the shared agent loop (prompt ${promptId})`,
        );
        for await (const ev of sharedRound.events) {
          options?.onStreamEvent?.(ev);
          if (!current() || abort.aborted) return;
          dualOutput?.processEvent(ev);
          for (const event of acceptedSteerEvents.splice(0)) yield event;
          if (dbg) {
            try {
              appendFileSync(
                '/tmp/opentui-events.log',
                `${(ev as { type?: string }).type}\n`,
              );
            } catch {
              /* ignore */
            }
          }
          for (const neutral of map(ev)) {
            if (neutral.type === 'error') streamFailed = true;
            yield neutral;
          }
        }
        round = sharedRound.result();
        roundRead = true;
      } catch (error) {
        for (const event of acceptedSteerEvents.splice(0)) yield event;
        throw error;
      } finally {
        if (!roundRead) void sharedRound?.close();
        // Covers a synchronous call failure or an unsettled early exit. A
        // carrier already accepted/restored by core makes this a no-op.
        // The CLI's own safety net, not core's settle: uncounted.
        carrier?.restore(false);
        if (current()) {
          dualOutput?.finalizeAssistantMessage();
          if (round?.stop && round.calls.length > 0) {
            liveLogger.debug('model round stopped before running tools', {
              promptId,
              reason: round.stop,
              callIds: round.calls.map(({ callId }) => callId),
            });
            // Close this attempt's tool uses before yielding the cancelled cards.
            const message = `Tool skipped because the model round stopped (${round.stop}).`;
            for (const call of round.calls) {
              dualOutput?.emitToolResult(
                call,
                createNotStartedToolErrorResponse(call, message),
              );
            }
          }
        }
      }
      let flushed = false;
      try {
        for (const event of acceptedSteerEvents.splice(0)) yield event;
        flushed = true;
      } finally {
        if (!flushed) void sharedRound?.close();
      }
      if (!streamFailed) options?.onPreparedRequest?.(undefined);
      if (round?.stop) {
        // These calls already have visible cards, but will never be scheduled.
        for (const { callId } of round.calls) {
          yield {
            type: 'tool-end',
            id: callId,
            success: false,
            summary: 'cancelled',
          };
        }
        return;
      }
      if (round) pending.push(...round.calls);
    }
    if (
      pending.length === 0 ||
      abort.aborted ||
      (sharedRound && !isCurrentSession())
    ) {
      void sharedRound?.close();
      return;
    }

    const interactionOwner = sharedRound
      ? getActiveInteractionSpan(promptId)
      : undefined;
    const turnTimingOwner = sharedRound
      ? getActiveTurnTiming(promptId)
      : undefined;
    const endBatchInteraction = (
      status: 'ok' | 'cancelled' | 'error',
      failure?: { errorMessage: string; errorType: string },
    ) => {
      const resolvedStatus =
        abort.aborted || !isCurrentSession() ? 'cancelled' : status;
      if (turnTimingOwner) {
        finishTurnTiming(promptId, resolvedStatus, {
          expectedOwner: turnTimingOwner,
        });
      }
      if (
        !interactionOwner ||
        getActiveInteractionSpan(promptId) !== interactionOwner
      )
        return;
      if (abort.aborted || !isCurrentSession()) {
        endInteractionSpan('cancelled', { promptId });
      } else {
        endInteractionSpan(status, { promptId, ...failure });
      }
    };

    // Live output bridge (ink outputUpdateHandler parity): scheduler output
    // chunks are mapped to neutral events and yielded WHILE the tools run.
    const live = createEventQueue<OpenTuiStreamEvent>();
    const taskStarted = new Set<string>();
    const runningTurnTasks = new Set<string>();
    const taskToolsSeen = new Map<string, Set<string>>();
    const mapOutputChunk = (
      callId: string,
      chunk: ToolResultDisplay,
    ): OpenTuiStreamEvent[] => {
      // Shell liveness heartbeats are for headless consumers; the TUI
      // already shows a spinner (ink useReactToolScheduler parity).
      if (isShellProgressData(chunk)) return [];
      const agent = chunk as AgentResultDisplay | null;
      if (
        agent &&
        typeof agent === 'object' &&
        agent.type === 'task_execution'
      ) {
        // Subagent progress → task card events (stream-script.ts shape).
        const out: OpenTuiStreamEvent[] = [];
        if (!taskStarted.has(callId)) {
          taskStarted.add(callId);
          taskToolsSeen.set(callId, new Set());
          out.push({
            type: 'task-start',
            id: callId,
            name: agent.subagentName,
            description: agent.taskDescription,
          });
        }
        const seen = taskToolsSeen.get(callId);
        for (const tc of agent.toolCalls ?? []) {
          if (seen?.has(tc.callId)) continue;
          seen?.add(tc.callId);
          out.push({
            type: 'task-progress',
            id: callId,
            line: `↳ ${tc.description || tc.name}`,
          });
        }
        // A background agent is still owned by this turn until it detaches.
        if (agent.status === 'running') {
          runningTurnTasks.add(callId);
        } else {
          runningTurnTasks.delete(callId);
        }
        if (agent.status !== 'running' && agent.status !== 'background') {
          out.push({ type: 'task-end', id: callId });
        }
        return out;
      }
      const compacted = compactToolResultDisplayForHistory(chunk);
      const structured = extractStructuredResult(compacted);
      if (structured)
        return [
          { type: 'tool-result', id: callId, display: '', ...structured },
        ];
      const display = renderResultDisplay(compacted);
      return display
        ? [{ type: 'tool-output', id: callId, output: display }]
        : [];
    };

    let completed: Array<
      InteractiveCompletedToolCall & {
        nativeAttemptsObserved?: boolean;
      }
    > = [];
    // callIds whose real invocation description already went out (one per
    // call, ink mapToDisplay parity).
    const descriptionSeen = new Set<string>();
    // Calls last seen in the scheduler's queued state, so a status only goes
    // out when it changes.
    const queuedSeen = new Set<string>();
    const permissionRequests = new Map<string, string>();
    const emitPermissionTransitions = (
      calls: readonly InteractiveToolCall[],
    ) => {
      if (!current() || !dualOutput?.isConnected) return;
      for (const call of calls) {
        const { callId } = call.request;
        const requestId = permissionRequests.get(callId);
        // MOD hides a completed native attempt behind this placeholder until
        // middleware settles. It carries no permission decision.
        if (
          call.status === 'scheduled' &&
          call.nativeAttemptsObserved &&
          !call.invocation
        )
          continue;
        if (call.status === 'awaiting_approval') {
          if (requestId) continue;
          const id = randomUUID();
          permissionRequests.set(callId, id);
          dualOutput.emitPermissionRequest(
            id,
            call.request.name,
            callId,
            call.request.args,
            null,
            buildPermissionSuggestions(call.confirmationDetails),
          );
        } else if (
          requestId &&
          (!abort.aborted ||
            call.status === 'success' ||
            call.status === 'error' ||
            call.status === 'cancelled')
        ) {
          dualOutput.emitControlResponse(
            requestId,
            call.status !== 'cancelled' && call.status !== 'error',
          );
          permissionRequests.delete(callId);
        }
      }
    };
    // Approval may finish during the write; a new entrance replaces its snapshot owner.
    const checkpointRequests = new Map<
      string,
      { request: ToolCallRequestInfo }
    >();
    const groupId = options?.checkpointHistory?.allocateId();
    const batchId = `tool-batch-${randomUUID()}`;
    const toolHistoryEvent = (
      calls: InteractiveToolCall[],
    ): OpenTuiStreamEvent | undefined => {
      if (groupId === undefined || calls.length === 0) return;
      return {
        type: 'tool-history',
        item: {
          ...mapToDisplay(
            calls,
            config.getProjectRoot(),
            config.getProjectMemoryOwner?.(),
          ),
          id: groupId,
          batchId,
        },
        pending: calls.some(
          (call) =>
            call.status !== 'success' &&
            call.status !== 'error' &&
            call.status !== 'cancelled',
        ),
      };
    };
    const publishToolHistory = (calls: InteractiveToolCall[]) => {
      const event = toolHistoryEvent(calls);
      if (event) live.push(event);
    };
    const skippedCalls = (status: 'cancelled' | 'error', message: string) =>
      pending.map((request) => ({
        request,
        status,
        response: createNotStartedToolErrorResponse(request, message),
      }));
    let shellOwnerOpen = true;
    const closeShellOwner = () => {
      if (!shellOwnerOpen) return;
      shellOwnerOpen = false;
      options?.onExecutingShells?.([]);
    };
    let isBatchFinished: (() => boolean) | undefined;
    let schedulerCompleted = false;
    let displayedCancelledBatch = false;
    const lastToolCalls = new Map<string, InteractiveToolCall>();
    // Settles the shared batch once the scheduler completed it.
    let settleBatch: (() => void) | undefined;
    const scheduler = new InteractiveModToolScheduler({
      config,
      isFinished: () => isBatchFinished?.() === true,
      onNativeAttempt: async (call) => {
        if (isBatchFinished?.()) return;
        return observeInteractiveModTool(
          config,
          call,
          options?.refreshContextFilesOnWrite === true,
        );
      },
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
      outputUpdateHandler: (callId, chunk) => {
        if (isBatchFinished?.()) return;
        for (const ev of mapOutputChunk(callId, chunk)) live.push(ev);
      },
      onToolCallsUpdate: (calls) => {
        if (isBatchFinished?.()) return;
        if (sharedRound) {
          for (const call of calls)
            lastToolCalls.set(call.request.callId, call);
        }
        if (shellOwnerOpen)
          options?.onExecutingShells?.(
            current() && !abort.aborted
              ? calls.flatMap((call) =>
                  call.status === 'executing' &&
                  call.request.name === ToolNames.SHELL
                    ? [
                        {
                          callId: call.request.callId,
                          pid: call.pid,
                          promoteAbortController: call.promoteAbortController,
                        },
                      ]
                    : [],
                )
              : [],
          );
        emitPermissionTransitions(calls);
        // Real invocation descriptions (ink mapToDisplay): the card title is
        // the tool's own getDescription() off the tracked call's invocation,
        // not a hand-rolled args guess. Pushed once per callId, as soon as
        // the scheduler builds the invocation (validating onward).
        for (const c of calls) {
          const callId = c.request.callId;
          if (descriptionSeen.has(callId)) continue;
          const invocation = 'invocation' in c ? c.invocation : undefined;
          if (!invocation) continue;
          descriptionSeen.add(callId);
          if (
            'modelFacingName' in c.request &&
            c.request.modelFacingName === ToolNames.TOOL_CALL &&
            'tool' in c &&
            c.tool
          ) {
            live.push({
              type: 'tool-start',
              id: callId,
              tool: c.tool.name,
              ...toolSkillActivation(c.tool.name, c.request.args),
              title: c.tool.displayName,
            });
          }
          live.push({
            type: 'tool-description',
            id: callId,
            description: invocation.getDescription(),
          });
        }
        publishToolHistory(calls);
        // Mirror the calls still awaiting approval: one that left the state
        // (resolved, or bounced back by a PreToolUse 'ask' hook under the
        // same callId) must be able to surface its dialog again. Each
        // entrance also marks the transcript card pending (event-adapter
        // 'confirm' parity): the awaiting marker shows while the card keeps
        // its description under the viewport- and payload-aware pending
        // budget — an MCP dialog carries no args, so the card is the only
        // surface that has them (R5-9).
        const awaiting = new Set(
          calls
            .filter((c) => c.status === 'awaiting_approval')
            .map((c) => c.request.callId),
        );
        for (const id of waitingSeen) {
          if (!awaiting.has(id)) {
            waitingSeen.delete(id);
            // Release the transcript card's pending marker — without this it
            // would keep claiming "awaiting approval" while the call runs.
            // The card must also record HOW it left: the scheduler cancels
            // the call on No/Esc, so a blanket 'approved' would mislabel a
            // declined tool as user-approved in the transcript.
            const departed = calls.find((c) => c.request.callId === id);
            live.push({
              type: 'confirm-resolved',
              id,
              outcome:
                departed?.status === 'cancelled' ? 'rejected' : 'approved',
            });
          }
        }
        for (const c of calls) {
          if (c.status !== 'awaiting_approval') continue;
          const callId = c.request.callId;
          if (waitingSeen.has(callId)) continue;
          waitingSeen.add(callId);
          if (
            EDIT_TOOL_NAMES.has(c.request.name) &&
            !c.request.isClientInitiated
          )
            checkpointRequests.set(callId, { request: c.request });
          live.push({
            type: 'confirm',
            id: callId,
            tool: c.request.name,
            title: c.confirmationDetails.title,
            ...(c.confirmationDetails.type !== undefined
              ? { confirmType: c.confirmationDetails.type }
              : {}),
          });
          options?.onWaitingCall?.({
            callId,
            name: c.request.name,
            confirmationDetails: c.confirmationDetails,
          });
        }
        // A call approved while the batch still holds another approval goes
        // back to 'scheduled' rather than straight to 'executing'; ink's card
        // reads that status and holds its pending glyph until the call runs.
        for (const c of calls) {
          const callId = c.request.callId;
          const queued = c.status === 'scheduled';
          if (queuedSeen.has(callId) === queued) continue;
          if (queued) queuedSeen.add(callId);
          else queuedSeen.delete(callId);
          live.push({ type: 'tool-queued', id: callId, queued });
        }
      },
      onAllToolCallsComplete: async (calls) => {
        if (isBatchFinished?.()) {
          settleBatch?.();
          return;
        }
        schedulerCompleted = true;
        closeShellOwner();
        publishToolHistory(calls);
        emitPermissionTransitions(calls);
        completed = calls.filter(
          (call): call is InteractiveCompletedToolCall =>
            call.status === 'success' ||
            call.status === 'error' ||
            call.status === 'cancelled',
        );
        settleBatch?.();
        live.close();
      },
    });
    const onScheduleFailed = (error: unknown) => {
      if (isBatchFinished?.()) return;
      closeShellOwner();
      const cancelled =
        abort.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      const summary = cancelled ? 'cancelled' : 'error';
      if (sharedRound)
        publishToolHistory(skippedCalls(summary, getErrorMessage(error)));
      const ids = new Set([
        ...pending.map((call) => call.callId),
        ...waitingSeen,
        ...queuedSeen,
        ...descriptionSeen,
      ]);
      for (const id of ids) {
        live.push({ type: 'tool-queued', id, queued: false });
        live.push({ type: 'confirm-resolved', id, outcome: 'rejected' });
        live.push({ type: 'tool-end', id, success: false, summary });
      }
      live.close();
    };
    // A model round's calls run as one batch of the shared agent loop on this
    // scheduler: the batch answers a replay in place, and finalizes, counts
    // and records the results. A client-initiated tool runs on the scheduler
    // alone.
    let scheduled: Promise<unknown>;
    let batch: Promise<ToolBatchResult> | undefined;
    const scheduleTools = (calls: ToolCallRequestInfo[], signal: AbortSignal) =>
      promptIdContext.run(promptId, () => scheduler.schedule(calls, signal));
    // The results the batch answered without running a call.
    const answered = sharedRound?.answered ?? [];
    if (sharedRound) {
      liveLogger.debug(
        `tool batch on the shared agent loop (prompt ${promptId}, ${pending.length} call(s))`,
      );
      batch = sharedRound.runBatch({
        run: (requests, signal, hooks) => {
          isBatchFinished = hooks.isFinished;
          const launched = requests.filter((request) =>
            hooks.beforeLaunch(request, []),
          );
          if (launched.length === 0) return Promise.resolve([]);
          publishToolHistory(
            launched.map((request) => ({ status: 'scheduled', request })),
          );
          // The batch settles when the scheduler completes it: `schedule`
          // returns as soon as a call waits for approval.
          return new Promise<AgentLoopSettledCall[]>((resolve, reject) => {
            settleBatch = () =>
              resolve(
                completed.map(
                  (call): AgentLoopSettledCall => ({
                    status: call.status,
                    request: call.request,
                    response: call.response,
                    // Check ownership when the shared loop reads the count
                    // flag, since the session can change after settlement.
                    get recorded() {
                      return (
                        !isCurrentSession() ||
                        call.nativeAttemptsObserved === true ||
                        call.status === 'cancelled'
                      );
                    },
                  }),
                ),
              );
            void scheduleTools(launched, signal).catch(reject);
          }).catch((error: unknown) => {
            onScheduleFailed(error);
            throw error;
          });
        },
      });
      // A batch that runs no call never completes the scheduler.
      const closeBatch = (result?: ToolBatchResult) => {
        try {
          if (isBatchFinished?.()) {
            closeShellOwner();
            if (current() && dualOutput?.isConnected) {
              for (const requestId of permissionRequests.values()) {
                dualOutput.emitControlResponse(requestId, false);
              }
            }
            permissionRequests.clear();
          }
          if (
            result?.stop === 'cancelled' &&
            !schedulerCompleted &&
            isCurrentSession()
          ) {
            displayedCancelledBatch = true;
            const replayed = new Map(
              answered.map(({ request, response }) => [
                request.callId,
                response,
              ]),
            );
            const settled = skippedCalls(
              'cancelled',
              'Tool call cancelled.',
            ).map((skipped): InteractiveCompletedToolCall => {
              const id = skipped.request.callId;
              const response = replayed.get(id);
              if (response)
                return response.error
                  ? { ...skipped, response, status: 'error' }
                  : { ...skipped, response, status: 'success' };
              const last = lastToolCalls.get(id);
              return last?.status === 'success' ||
                last?.status === 'error' ||
                last?.status === 'cancelled'
                ? last
                : skipped;
            });
            publishToolHistory(settled);
            for (const { request, response, status } of settled) {
              const id = request.callId;
              if (queuedSeen.delete(id))
                live.push({ type: 'tool-queued', id, queued: false });
              if (waitingSeen.delete(id))
                live.push({
                  type: 'confirm-resolved',
                  id,
                  outcome: 'rejected',
                });
              const display = toolResultEvent(id, response.resultDisplay);
              if (status !== 'cancelled' && display) live.push(display);
              live.push({
                type: 'tool-end',
                id,
                success: status === 'success',
                summary: status === 'success' ? 'ok' : status,
              });
            }
          }
        } finally {
          live.close();
        }
      };
      scheduled = batch.then(closeBatch, (error: unknown) => {
        closeBatch();
        throw error;
      });
      void scheduled.catch(() => {});
    } else {
      publishToolHistory(
        pending.map((request) => ({ status: 'scheduled', request })),
      );
      scheduled = scheduleTools(pending, abort);
      void scheduled.catch(onScheduleFailed);
    }
    for (;;) {
      const ev = await live.next();
      if (ev === undefined) break;
      yield ev;
      // The consumer has now folded the preceding assistant and tool events.
      // Capturing inside onToolCallsUpdate would read an undrained live queue.
      if (ev.type === 'confirm') {
        const checkpoint = checkpointRequests.get(ev.id);
        const port = options?.checkpointHistory;
        const directory =
          checkpoint && port && config.getFileCheckpointingEnabled()
            ? config.storage.getProjectTempCheckpointsDir()
            : undefined;
        if (checkpoint && port && directory) {
          try {
            await writeToolCheckpoint({
              directory,
              request: checkpoint.request,
              isCurrent: () =>
                current() &&
                config.getSessionId() === sessionId &&
                !abort.aborted &&
                checkpointRequests.get(ev.id) === checkpoint,
              snapshot: () => {
                const history = port.snapshot();
                const clientHistory = client.getHistoryShallow();
                const promptIds = clientHistory.map(
                  (content) => getApiHistoryPromptId(content) ?? null,
                );
                return {
                  history,
                  clientHistory,
                  ...(promptIds.some(Boolean) ? { promptIds } : {}),
                };
              },
            });
          } catch (error) {
            checkpointLogger.debug(
              'Could not save complete tool checkpoint',
              error,
            );
          }
        }
      }
    }
    await scheduled;
    const shared = batch ? await batch : undefined;
    if (shared?.stop === 'cancelled' && isCurrentSession()) {
      for (const id of runningTurnTasks) yield { type: 'task-end', id };
    }
    if (shared?.stop === 'duplicate_provider_call') {
      // The batch ran nothing: the model repeated a call id it was already
      // answered for, which stops the turn as a loop, as Ink does.
      endBatchInteraction('error', {
        errorMessage: 'loop detected',
        errorType: 'loop_detected',
      });
      if (!isCurrentSession()) return;

      const skipped = skippedCalls('cancelled', TOOL_LOOP_SKIPPED_MESSAGE);
      for (const { response } of skipped) {
        for (const part of response.responseParts) {
          part.partMetadata = {
            ...part.partMetadata,
            [TOOL_LOOP_SKIPPED_METADATA]: true,
          };
        }
      }
      const last = skipped.at(-1)!;
      const chat = client.getChat();
      chat.addHistory({
        role: 'user',
        parts: skipped.flatMap(({ response }) => response.responseParts),
      });
      chat.setCompletedToolCallIds([
        ...chat.getCompletedToolCallIds(),
        last.request.callId,
      ]);
      const recorder = config.getChatRecordingService();
      for (const call of skipped) {
        const { request, response, status } = call;
        recorder?.recordToolResult(
          response.responseParts,
          {
            callId: request.callId,
            status,
            resultDisplay: response.resultDisplay,
            error: response.error,
            errorType: response.errorType,
            executionStatus: response.executionStatus,
          },
          call === last ? { subtype: 'tool_loop_end' } : undefined,
        );
      }
      const loopEvent = {
        type: LlmEventType.LoopDetected,
        value: {
          loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
          loopReason: LoopReason.PROVIDER_DUPLICATE_ID,
        },
      } satisfies ServerLlmStreamEvent;
      options?.onStreamEvent?.(loopEvent);

      const history = toolHistoryEvent(skipped);
      if (history) yield history;
      for (const { request, response } of skipped) {
        if (isCurrentSession()) dualOutput?.emitToolResult(request, response);
        yield {
          type: 'tool-end',
          id: request.callId,
          success: false,
          summary: 'cancelled',
        };
      }
      if (isCurrentSession()) dualOutput?.processEvent(loopEvent);
      yield* map(loopEvent);
      return;
    }
    const sharedParts = new Map(
      (shared?.responses ?? []).map(({ callId, parts }) => [callId, parts]),
    );
    if (shared && isCurrentSession()) {
      const clippedTools = new Set<string>();
      for (const { request, response, tool } of completed) {
        // The finalizer only replaces parts whose text it shortens, including
        // error payloads a Mod may have used to return a native result.
        if (
          sharedParts
            .get(request.callId)
            ?.some((part, index) => part !== response.responseParts[index])
        ) {
          clippedTools.add(canonicalToolName(tool?.name ?? request.name));
        }
      }
      if ([...clippedTools].some((name) => FILE_PATH_TOOLS.has(name))) {
        // Keep prior-read rights while letting the model get the full body.
        config.getFileReadCache().markAllReadsEvictedFromHistory();
      }
      if (
        clippedTools.has(ToolNames.SKILL) ||
        clippedTools.has(ToolNames.EXEC)
      ) {
        clearLoadedSkillTracking(
          config.getToolRegistry(),
          'OpenTUI shared tool-output shrink',
        );
      }
    }

    const usesMods = completed.some((call) => call.nativeAttemptsObserved);
    const finalResponses = shared
      ? completed.map((call) => ({
          responseParts:
            sharedParts.get(call.request.callId) ?? call.response.responseParts,
          persistedOutputFiles: call.response.persistedOutputFiles,
          artifacts: call.response.artifacts,
        }))
      : usesMods
        ? await finalizeToolResponses(
            config,
            completed.map((call) => ({
              callId: call.request.callId,
              toolName: call.request.name,
              responseParts: call.response?.responseParts ?? [],
              persistedOutputFiles: call.response?.persistedOutputFiles,
              artifacts: call.response?.artifacts,
            })),
          )
        : completed.map((call) => ({
            responseParts: call.response.responseParts,
            persistedOutputFiles: call.response.persistedOutputFiles,
            artifacts: call.response.artifacts,
          }));
    const responseParts: Part[] = [];
    for (const [index, call] of completed.entries()) {
      const resp = call.response;
      const result = toolResultEvent(call.request.callId, resp?.resultDisplay);
      if (result) yield result;
      const failed = call.status === 'error' || call.status === 'cancelled';
      yield {
        type: 'tool-end',
        id: call.request.callId,
        success: !failed,
        summary:
          call.status === 'cancelled'
            ? 'cancelled'
            : call.status === 'error'
              ? 'error'
              : 'ok',
      };
      if (resp) responseParts.push(...finalResponses[index].responseParts);
    }
    // The batch's results: in request order and finalized, with the answers
    // to the calls it did not run, which close their cards here.
    const displayed = new Map(
      completed.map((call) => [call.request.callId, call]),
    );
    const answeredOnly = displayedCancelledBatch
      ? []
      : answered.filter(({ request }) => !displayed.has(request.callId));
    if (shared) {
      if (answeredOnly.length > 0) {
        for (const { request, response } of answeredOnly) {
          displayed.set(
            request.callId,
            response.error
              ? { request, response, status: 'error' }
              : { request, response, status: 'success' },
          );
        }
        const ordered = new Set(
          pending.map(({ callId }) => displayed.get(callId)),
        );
        const history = toolHistoryEvent(
          [...ordered].filter((call) => call !== undefined),
        );
        if (history) yield history;
      }
      for (const { request, response } of answeredOnly) {
        const result = toolResultEvent(request.callId, response.resultDisplay);
        if (result) yield result;
        yield {
          type: 'tool-end',
          id: request.callId,
          success: !response.error,
          summary: response.error ? 'error' : 'ok',
        };
      }
      responseParts.splice(0, responseParts.length, ...shared.parts);
      if (isCurrentSession()) {
        for (const response of shared.responses ?? []) response.record?.();
      }
    }
    if (isCurrentSession()) await publishCliArtifacts(config, completed);
    // Client-initiated slash tools finish locally in Ink. Leave queued user
    // input for its own turn rather than attaching it to tool responses.
    if (initialTool) {
      if (initialTool.restoreResponseBinding) {
        const index = completed.findIndex(
          (call) => call.request.callId === initialToolCallId,
        );
        if (index !== -1) {
          await completeRestoreToolResponse(
            initialTool.restoreResponseBinding,
            completed[index].request,
            finalResponses[index].responseParts,
            () => !abort.aborted && current(),
            {
              toolCallResult: {
                callId: completed[index].request.callId,
                status: completed[index].status,
                resultDisplay: completed[index].response.resultDisplay,
                error: completed[index].response.error,
                errorType: completed[index].response.errorType,
                executionStatus: completed[index].response.executionStatus,
                persistedOutputFiles:
                  finalResponses[index].persistedOutputFiles,
                artifacts: finalResponses[index].artifacts,
              },
              options: goalToolResultProvenance(
                completed[index].request,
                finalResponses[index].responseParts,
              ),
            },
          );
        }
      }
      if (!abort.aborted && current()) {
        for (const [index, call] of completed.entries()) {
          dualOutput?.emitToolResult(call.request, {
            ...call.response,
            ...finalResponses[index],
          });
        }
      }
      return;
    }
    if (!isCurrentSession()) {
      endBatchInteraction('cancelled');
      return;
    }
    // Replay answers keep a declined batch going. Esc stops the whole batch
    // and pairs its retained results without sending another request.
    const cancelled =
      abort.aborted ||
      (answeredOnly.length === 0 &&
        completed.every((call) => call.status === 'cancelled'));
    if (!cancelled && !turnModel.inline && !turnModel.current?.endsWith('\0')) {
      for (const call of completed) {
        if ('modelOverride' in call.response)
          turnModel.current = call.response.modelOverride;
      }
    }

    if (!cancelled && !abort.aborted && current()) {
      for (const [index, call] of completed.entries()) {
        dualOutput?.emitToolResult(call.request, {
          ...call.response,
          ...finalResponses[index],
        });
      }
      for (const { request, response } of answeredOnly)
        dualOutput?.emitToolResult(request, response);
    }
    const hookStopReason =
      shared?.stop === 'hook_stopped' ? shared.hookStopReason : undefined;
    if (
      cancelled ||
      shared?.stop === 'tool_ended_turn' ||
      hookStopReason !== undefined
    ) {
      // A Goal turn that a tool or a tool hook ended finishes its Goal turn.
      const permit = completed.find(
        (call) =>
          call.response.terminateTurn ||
          (hookStopReason !== undefined &&
            call.response.hookStopReason !== undefined),
      )?.request.goalContext;
      let events: ServerLlmStreamEvent[] = [];
      try {
        if (responseParts.length > 0) {
          await client.addHistory({ role: 'user', parts: responseParts });
        }
        if (cancelled && isCurrentSession()) options?.onToolsCancelled?.();
        if (permit) {
          events = await finishToolGoalTurn(
            config,
            promptId,
            permit,
            abort,
            isCurrentSession,
          );
        }
      } catch (error) {
        endBatchInteraction(
          'error',
          permit
            ? {
                errorMessage: 'Goal tool continuation could not finish',
                errorType: 'continuation_goal_finish_failed',
              }
            : undefined,
        );
        throw error;
      }
      endBatchInteraction(cancelled ? 'cancelled' : 'ok');
      if (!cancelled && hookStopReason !== undefined && isCurrentSession()) {
        yield {
          type: 'info',
          text: t('A hook stopped the turn: {{reason}}', {
            reason: hookStopReason,
          }),
        };
      }
      for (const event of events) {
        if (!isCurrentSession()) return;
        dualOutput?.processEvent(event);
        yield* map(event);
      }
      return;
    }
    // Sampling boundary: drained steering rides after the tool responses as
    // genuine user content (original useGeminiStream mid-turn drain).
    if (!abort.aborted) {
      const texts = options?.drainSteering?.() ?? [];
      if (texts.length > 0) {
        const steered = await resolveSteeredPromptParts(
          config,
          texts,
          abort,
          turnModel,
        );
        const preparedSteer = await references.prepare(steered.parts);
        const steerParts = preparedSteer
          ? normalizeParts(preparedSteer.parts)
          : steered.parts;
        // Abort check hoisted above the restore branch (R6-5):
        // resolveSteeredPromptParts returns restore() only on an aborted
        // signal, so this covers both windows — an abort inside the @-read
        // hop and one after a clean hop. Both write the completed batch's
        // responses to history (R5-4) and return: the loop must never send a
        // continuation on the dead signal (a functionCall without its
        // response), nor commit a mid-turn user message the model never saw
        // (ink use-llm-stream :3386-3392 re-checks the signal after accept()).
        if (abort.aborted) {
          options?.restoreSteering?.(steered.restore ?? steered.accepted);
          if (responseParts.length > 0) {
            await client.addHistory({ role: 'user', parts: responseParts });
          }
          yield* steered.declinedEvents;
          return;
        }
        yield* steered.declinedEvents;
        let settled = false;
        pendingSteer = {
          parts: steerParts,
          onAdmitted: preparedSteer?.accept,
          accept: () => {
            if (settled) return;
            settled = true;
            if (options?.isCurrentTurn?.() === false) return;
            acceptedSteerEvents.push(...steered.events);
            options?.onAcceptedSteering?.(
              steered.recordings.map((recording) => recording.message),
            );
            const recorder = config.getChatRecordingService?.();
            for (const recording of steered.recordings) {
              dualOutput?.emitUserMessage(recording.parts);
              recorder?.recordMidTurnUserMessage(
                recording.parts,
                recording.message,
              );
            }
          },
          restore: (settleDriven?: boolean) => {
            if (settled) return;
            settled = true;
            if (steered.accepted.length > 0) {
              options?.restoreSteering?.(steered.accepted, settleDriven);
            }
          },
        };
        // An attached carrier settles content already in the request; core
        // does not append its parts a second time.
        responseParts.push(...steerParts);
      }
    }
    // Context-file write check (ink useGeminiStream parity): a slash command
    // flagged the turn with refreshContextFilesOnWrite; if this batch wrote a
    // context file (GEMINI.md/…), refresh the memory instruction before the
    // next model pass so the updated context is already in the system prompt.
    if (options?.refreshContextFilesOnWrite && completed.length > 0) {
      const candidates = completed
        .filter(
          (call) =>
            !('nativeAttemptsObserved' in call && call.nativeAttemptsObserved),
        )
        .map((call) => ({
          toolName: call.request.name ?? '',
          args: call.request.args as Record<string, unknown> | undefined,
          status: call.status,
        }));
      if (didWriteProjectContextFile(candidates, config.getProjectRoot())) {
        await refreshMemoryInstruction(config, {
          logContext: 'opentui context-file memory tool batch',
        }).catch((error: unknown) => {
          pendingSteer?.restore();
          throw error;
        });
      }
    }
    if (responseParts.length === 0) {
      pendingSteer?.restore();
      return;
    }
    nextPrompt = responseParts;
  }
}
