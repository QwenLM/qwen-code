/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDaemonClient } from '../availability.js';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../availability-context.js';
import {
  restoreLocalDeletionBlocks,
  removeDeletedMessageBlocks,
} from '../../utils/message-deletion.js';
import {
  createContext,
  type Dispatch,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type SetStateAction,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import {
  DaemonClient,
  DaemonCapabilityMissingError,
  DaemonHttpError,
  DaemonSessionClient,
  DaemonStandaloneCreationOutcomeUnknownError,
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
  createDaemonTranscriptStore,
  estimateDaemonTranscriptBlockBytes,
  extractServerTimestamp,
  isDaemonEventType,
  isTaskExecutionMode,
  isTrimmedPermissionBlockId,
  isTrimmedToolBlockId,
  isUnrecognizedDiagnosticReason,
  matchTurnEvent,
  normalizeDaemonEvent,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  rebuildDaemonTranscriptBlockIndex,
  type CreateSessionRequest,
  type CreateStandaloneSessionOptions,
  type DaemonEvent,
  type DaemonSessionContextStatus,
  type DaemonSseConnectReason,
  type DaemonStandaloneSessionOptions,
  type DaemonTranscriptBlock,
  type DaemonTranscriptState,
  type DaemonTranscriptStore,
  type DaemonTranscriptTruncationDetail,
  type DaemonTurnCompleteData,
  type DaemonUiEvent,
  type DaemonUnrecognizedDiagnostic,
} from '@qwen-code/sdk/daemon';
import { createAcceptedPermissionTracker } from './accepted-permissions.js';
import { createReplayToolTiming } from './replay-tool-timing.js';
import { parseSwarmUpdatedEvent } from './actions-swarm.js';
import {
  prefetchHistoryPage,
  readHistoryPage,
  type TranscriptHistory,
} from './transcript-history.js';
import {
  AdapterSessionMismatch,
  loadDetachedSession,
  requireWorkspaceSession,
} from './session-adapter.js';
import {
  buildDetachedSessionCreateRequest,
  type DetachedCreateSessionOverrides,
} from './session-create-requests.js';
import {
  bindSessionEventStream,
  clearSessionEventStream,
  createInFlightSessionGuard,
  createSessionEventStreamControls,
  DaemonSessionEventStreamSuspensionProvider,
  detachDaemonSessionBestEffort,
  isReconnectSuperseded,
  useSessionEventStreamSuspension,
  useSessionPageHideTeardown,
  waitForSessionEventStreamReconnect,
  type SessionEventStreamHandle,
  type SessionEventStreamSuspension,
} from './session-event-stream.js';
import {
  advanceSessionRecoveryGeneration,
  createDaemonSessionActions,
  detachPendingRestoredSession,
  getConnectionAfterSessionClear,
  getPromptSettledKey,
  getWorkspaceModelsAfterSessionClear,
  hasLocallySubmittedPrompt,
  resolveSessionRestoreTimeouts,
  takePendingRestoredSession,
  withPersistedReasoningPreview,
} from './actions.js';
import { retainStandaloneDraftCatalog } from './actions-standalone-options.js';
import {
  beginSessionConfigRead,
  getSessionConfigSync,
  observeSessionConfig,
  queueSessionConfigRefresh,
  resetSessionConfigSync,
  type SessionConfigSync,
} from './session-config-sync.js';
import {
  eventPromptId,
  findLiveJournalRepairPlan,
  findLiveJournalRepairSuffix,
  type LiveJournalRepairSuffix,
  type LiveJournalRepairTarget,
} from './live-journal-repair.js';
import { getStableClientId, persistStableClientId } from './clientLifecycle.js';
import {
  extractHttpStatus,
  getRestoreInProgressRetryDelayMs,
  getWorktreeRestoreIntegrityError,
  isAcpChildCapacityError,
  isClosingSessionLoadError,
  isRecord,
  isRestoreInProgressLoadError,
  isRetryablePayloadTooLargeHttpError,
  isSessionArchivedHttpError,
  isWorkspaceChangedHttpError,
} from './httpErrors.js';
import * as retainedState from './retained-worktree-state.js';
import { isQueuedOnlyTerminalEvent } from './queued-terminal.js';
import {
  parseTranscriptTooLargeError,
  retainTranscriptTooLarge,
} from './transcript-too-large.js';
import {
  McpAppToolsContext,
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiInvalidation,
  type McpAppGeneratedUiOwner,
  type McpAppGeneratedUiOwnerSource,
} from '../../mcpAppHostContext.js';
import { createTrajectoryLiveStore } from '../../trajectory/trajectory-live-store.js';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context.js';
import {
  HookStatisticsContext,
  type HookStatisticsSource,
} from '../../components/messages/hook-statistics-context.js';
import {
  ModRowAsker,
  ModRowAskerContext,
} from '../../components/messages/mod-rows.js';
import { getTranslator } from '../../i18n.js';
import { LocalOnlyApprovalClientContext } from '../../utils/local-only-approvals.js';
import {
  daemonClientSessionContext,
  getDaemonErrorCode,
  getStandaloneConnectionState,
  isDaemonErrorExplicitlyNonRetryable,
  isSessionWriterBlockedCode,
  isStandaloneDaemonSession,
  resolveLiveSessionWorkspaceCwd,
  resolveProviderSessionContext,
  restoreSessionContextMatches,
  sessionContextKey,
} from './session-context.js';
import { useOptionalDaemonWorkspace } from '../workspace/DaemonWorkspaceProvider.js';
import { loadReadyWorkspaceSkills } from '../workspace/load-ready-skills.js';
import {
  applyConfigOptions,
  applySessionConfigContext,
  getConfigOptionsUpdate,
  mapWorkflowMode,
  getCurrentMode,
  getPlanExecutionMode,
  getReplayUsageSummary,
  getActiveSessionDisplayName,
  getConnectedDisplayNameFields,
  extractStandaloneOptionsError,
  mapProviderStatus,
  mapSessionContextModels,
  mapSessionContextReasoning,
  mapSupportedCommands,
  mapWorkspaceSkills,
  mergeModelMetadata,
  updateConnectionFromDaemonEvent,
} from './mappers.js';
import {
  selectDaemonActiveTodoList,
  selectDaemonPendingPermissions,
  selectDaemonStreamingState,
} from './selectors.js';
import {
  clearPassiveAssistantDoneTimer,
  delay,
  getReconnectDelayMs,
  schedulePassiveAssistantDone,
  withActionTimeout,
  type TimerRef,
} from '../timing.js';
import {
  clearSidechannelFollowupSuggestion,
  followupGroup,
  followupOwner,
  getRestoredFollowupSuggestion,
  invalidateFollowupOnPrompt,
  parseSidechannelFollowupSuggestion,
  publishRestoredFollowupSuggestion,
  publishSidechannelFollowupSuggestion,
} from '../followupSidechannel.js';
import {
  parseSidechannelMidTurnInjected,
  publishSidechannelMidTurnInjected,
} from '../midTurnInjectedSidechannel.js';
import { publishSidechannelRemotePrompt } from '../remotePromptSidechannel.js';
import {
  isPendingPromptEvent,
  publishPendingPromptEvent,
} from '../pendingPromptVersion.js';
import {
  MISSING_SESSION_HTTP_STATUSES,
  isMissingSessionHttpStatus,
  resolveConnectionErrorStatus,
} from './status.js';
import * as freshState from './fresh-session-state.js';
import type {
  ActivePrompt,
  AddDaemonSessionNotice,
  DaemonActivePromptState,
  DaemonConnectionState,
  DaemonPromptStatus,
  DaemonSessionActions,
  DaemonSessionContextValue,
  DaemonSessionNotice,
  DaemonSessionOwnerGuard,
  DaemonSessionProviderProps,
  DaemonProductSessionContext,
  DaemonPromptSettledEvent,
  DaemonPromptSettledListener,
  DaemonPromptSettlementSubscribe,
  DaemonWorkspaceEventSignals,
  PendingSessionLoad,
  SettledPrompt,
} from './types.js';
import {
  getTurnNotificationContent,
  useTurnNotificationBinding,
} from './turn-notification-context.js';
import { SESSION_TURN_NAVIGATION_FEATURE } from '../../constants/sessions.js';
import {
  isGeneratedUiCurrent,
  isGeneratedUiPolicyEvent,
} from './generated-ui-policy.js';
import { resolveStandaloneApprovalMode } from './standalone-approval-mode.js';
import {
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationSnapshot,
  type DaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
} from './turn-navigation-store.js';
import { createTurnNavigationClient } from './turn-navigation-client.js';
import * as openScheduler from './session-open-scheduler.js';

export type {
  DaemonCommandInfo,
  DaemonConnectionState,
  DaemonConnectionStatus,
  DaemonModelInfo,
  DaemonProductSessionContext,
  DaemonStandaloneConnectionState,
  DaemonNoticeCategory,
  DaemonNoticeOperation,
  DaemonNoticeSeverity,
  DaemonPromptImage,
  DaemonPromptSettledEvent,
  DaemonPromptSettledListener,
  DaemonPromptSettlementOutcome,
  DaemonPromptStatus,
  DaemonSessionActions,
  DaemonSessionContextValue,
  DaemonSessionNotice,
  DaemonSessionProviderProps,
  DaemonTodoItem,
  DaemonTodoList,
  DaemonTodoPriority,
  DaemonTodoStatus,
  DaemonWorkspaceEventSignals,
  SendPromptOptions,
} from './types.js';
export type { DaemonTurnNavigationSnapshot } from './turn-navigation-store.js';

export interface DaemonTranscriptHistory {
  hasMore: boolean;
  boundary?: string;
  loading: boolean;
  capacityReached: boolean;
  paginationError: boolean;
  loadMore(options?: {
    force?: boolean;
    restorePosition?: boolean;
  }): Promise<void>;
}

interface LiveJournalRepairEpisode {
  sessionId: string;
  target: LiveJournalRepairTarget;
  checkpoint: DaemonTranscriptState;
  markerBlockId?: string;
  observedSnapshotEventIds: ReadonlySet<number>;
  snapshotLastEventId: number;
  lastObservedEventId: number;
  terminalSeen: boolean;
  attempted: boolean;
  controller?: AbortController;
}

interface TranscriptHistoryMaterialization {
  blocks: readonly DaemonTranscriptBlock[];
  droppedModLogIds: ReadonlySet<string>;
  nextOrdinal: number;
  toolBlockByCallId: Record<string, string>;
  permissionBlockByRequestId: Record<string, string>;
  unrecognizedDiagnostics: readonly DaemonUnrecognizedDiagnostic[];
}

type TranscriptHistoryAdmission =
  | { admitted: true; materialization: TranscriptHistoryMaterialization }
  | {
      admitted: false;
      reason: 'count' | 'bytes';
      pageBlocks: number;
      pageBytes: number;
      /** True when the page can never be admitted, even into an empty window. */
      impossible: boolean;
    };

const SESSION_TRANSCRIPT_PAGINATION_FEATURE = 'session_transcript_pagination';
const CLIENT_IDENTITY_FEATURE = 'client_identity';
const GENERATED_UI_STATE_FEATURE = 'generated_ui_state';
const WORKSPACE_ACP_PREHEAT_FEATURE = 'workspace_acp_preheat';
const WORKSPACE_ACP_STATUS_FEATURE = 'workspace_acp_status';
const WORKSPACE_SKILLS_CONFIG_RUNTIME_FEATURE =
  'workspace_skills_config_runtime';

const RECORD_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assistantDoneFromTurnEvent(
  event: DaemonEvent,
  reason: string,
): DaemonUiEvent {
  const serverTimestamp = extractServerTimestamp(event);
  const promptId = eventPromptId(event);
  const data = isRecord(event.data) ? event.data : undefined;
  const rawBranchPoint =
    event.type === 'turn_complete' &&
    reason === 'end_turn' &&
    isRecord(data?.['branchPoint'])
      ? data['branchPoint']
      : undefined;
  const assistantRecordUuid =
    typeof rawBranchPoint?.['assistantRecordUuid'] === 'string'
      ? rawBranchPoint['assistantRecordUuid']
      : undefined;
  const checkpointUuid =
    typeof rawBranchPoint?.['checkpointUuid'] === 'string'
      ? rawBranchPoint['checkpointUuid']
      : undefined;
  const branchPointValid =
    assistantRecordUuid !== undefined &&
    RECORD_UUID_PATTERN.test(assistantRecordUuid) &&
    checkpointUuid !== undefined &&
    RECORD_UUID_PATTERN.test(checkpointUuid);
  return {
    type: 'assistant.done',
    reason,
    eventId: event.id,
    ...(promptId ? { promptId } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(branchPointValid
      ? {
          sourceRecordIds: [assistantRecordUuid],
          branchRecordId: checkpointUuid,
        }
      : {}),
  };
}

function getPersistedReplayRecordId(event: DaemonEvent): string | undefined {
  // A `history_truncated` marker may carry a `recordId` anchor stamped by
  // the daemon's compaction engine — the last recordId it saw before the
  // truncation point. This is the fallback used when the retained window
  // lost every turn-boundary `session_update` (e.g. live-journal cap hit
  // during a single long in-flight turn) and the client would otherwise
  // have no `beforeRecordId` for transcript pagination.
  if (event.type === 'history_truncated') {
    try {
      if (!isRecord(event.data)) return undefined;
      return getString(event.data, 'recordId');
    } catch {
      return undefined;
    }
  }
  if (event.type !== 'session_update') {
    return undefined;
  }
  try {
    if (!isRecord(event.data)) return undefined;
    const update = event.data['update'];
    const meta = isRecord(update) ? update['_meta'] : event.data['_meta'];
    return isRecord(meta)
      ? getString(meta, 'qwen.session.recordId')
      : undefined;
  } catch {
    return undefined;
  }
}

function hasFullTranscriptBeforeReplay(event: DaemonEvent): boolean {
  return (
    event.type === 'history_truncated' &&
    isRecord(event.data) &&
    event.data['fullTranscriptAvailable'] === true
  );
}

function isHistoricalReplayMarker(event: DaemonEvent): boolean {
  return (
    hasFullTranscriptBeforeReplay(event) &&
    isRecord(event.data) &&
    event.data['scope'] === undefined
  );
}

function isEvictableModLog(block: DaemonTranscriptBlock): boolean {
  return (
    block.kind === 'status' &&
    block.source === 'mod_log' &&
    !block.sourceRecordIds?.length
  );
}

function reclaimModLogCapacity(
  current: DaemonTranscriptState,
  remainingBlocks: number,
  remainingBytes: number,
  maxBlocks: number,
) {
  // Reclaim ephemeral Mod rows before rejecting any persisted history, just
  // as the transcript store does when trimming live updates.
  const droppedModLogIds = new Set<string>();
  for (const block of current.blocks) {
    if (
      remainingBlocks <= maxBlocks &&
      remainingBytes <= current.maxRetainedBytes
    ) {
      break;
    }
    if (!isEvictableModLog(block)) continue;
    droppedModLogIds.add(block.id);
    remainingBlocks -= 1;
    remainingBytes -= estimateDaemonTranscriptBlockBytes(block);
  }
  return { droppedModLogIds, remainingBlocks, remainingBytes };
}

function materializeTranscriptHistory(
  current: DaemonTranscriptState,
  events: DaemonUiEvent[],
  maxBlocks: number,
): TranscriptHistoryAdmission {
  // Drop fetched events whose source records are already displayed.
  // `beforeRecordId` pagination is exclusive of the anchor but the anchor
  // can sit inside the retained window (e.g. the daemon's transcript
  // backfill for a live-journal overflow returns the latest recordId), so
  // a page may include records the client already shows. Prepend has no
  // other dedup, so without this filter those records would render twice.
  const displayedRecordIds = new Set<string>();
  for (const block of current.blocks) {
    for (const recordId of block.sourceRecordIds ?? []) {
      displayedRecordIds.add(recordId);
    }
  }
  for (const diagnostic of current.unrecognizedDiagnostics) {
    for (const recordId of diagnostic.sourceRecordIds ?? []) {
      displayedRecordIds.add(recordId);
    }
  }
  // Secondary content-aware dedup for blocks that carry no recordId — the
  // locally echoed user prompt, which `suppressOwnUserEcho` keeps from ever
  // unioning the daemon's recordId-stamped echo. RecordId dedup is blind to
  // it, so once a trim leaves it as the oldest retained block, a load-older
  // page returning that same prompt's persisted record would materialize a
  // second user block and double-count it. The collision is strictly a
  // boundary pair — the window's oldest block (the echo) against the page's
  // newest user block (that same prompt's persisted record, adjacent to the
  // window) — so only that pair is compared below. Keying on text window-wide
  // would instead drop DISTINCT older prompts the user happened to send twice
  // ("yes", a retry), permanently orphaning their assistant replies.
  // The key must key on echo PRESENCE, not non-empty text: image/file-only
  // prompts submit with empty text, so a `text !== ''` gate would skip their
  // dedup and double-render the prompt. Fold media into the key (image/file
  // counts) so two distinct media-only prompts at the boundary don't collapse.
  const userBlockBoundaryKey = (
    block: DaemonTranscriptBlock | undefined,
  ): string | undefined => {
    if (block?.kind !== 'user') return undefined;
    const text = (block as { text?: string }).text ?? '';
    const images = (block as { images?: unknown[] }).images?.length ?? 0;
    const files = (block as { files?: unknown[] }).files?.length ?? 0;
    return `${text}\u0000img:${images}\u0000file:${files}`;
  };
  const oldestRetainedBlock = current.blocks[0];
  const boundaryEchoKey =
    (oldestRetainedBlock?.sourceRecordIds?.length ?? 0) === 0
      ? userBlockBoundaryKey(oldestRetainedBlock)
      : undefined;
  const freshEvents =
    displayedRecordIds.size === 0
      ? events
      : events.filter(
          (event) =>
            !event.sourceRecordIds?.some((recordId) =>
              displayedRecordIds.has(recordId),
            ),
        );
  const historyStore = createDaemonTranscriptStore({
    maxBlocks: Number.MAX_SAFE_INTEGER,
    // Trim-free by intent: a media-heavy page would otherwise cross the
    // default byte budget mid-build and evict the page's oldest records,
    // which the exclusive pagination anchor can never re-fetch.
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    nextOrdinal: current.nextOrdinal,
    retainSubagentBlocks: current.retainSubagentBlocks,
  });
  historyStore.dispatch(freshEvents);
  const history = historyStore.getSnapshot();
  // Drop the page's newest user block only when it duplicates the window's
  // oldest recordId-less echo (the boundary pair). A same-text user block
  // deeper in older history is a distinct prompt and must survive.
  let pageBlockList = history.blocks;
  if (boundaryEchoKey !== undefined) {
    for (let i = history.blocks.length - 1; i >= 0; i -= 1) {
      const block = history.blocks[i];
      if (block?.kind !== 'user') continue;
      if (userBlockBoundaryKey(block) === boundaryEchoKey) {
        pageBlockList = [
          ...history.blocks.slice(0, i),
          ...history.blocks.slice(i + 1),
        ];
      }
      break;
    }
  }
  const mergedBlocks = mergeTranscriptHistoryBlocks(
    current.blocks,
    pageBlockList,
  );
  const mergedBytes = mergedBlocks.reduce(
    (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
    0,
  );
  const pageBytes = mergedBytes - current.retainedBytes;
  const pageBlocks = mergedBlocks.length - current.blocks.length;
  const { droppedModLogIds, remainingBlocks, remainingBytes } =
    reclaimModLogCapacity(current, mergedBlocks.length, mergedBytes, maxBlocks);
  // `impossible` must be evaluated across BOTH dimensions, regardless of
  // which branch rejects: a page that alone fills the whole block window can
  // never be admitted (an anchored window always retains at least one block),
  // and likewise for the byte budget. Equality is already impossible, hence
  // `>=`. A page rejected by one dimension but impossible in the other would
  // route to the re-openable latch whose re-open gate is then unsatisfiable —
  // terminal either way.
  const impossible =
    pageBlocks >= maxBlocks || pageBytes >= current.maxRetainedBytes;
  // Count admission: an over-count merge stays untrimmed while the session
  // is idle, and the next live trim evicts the freshly prepended oldest
  // records, which the exclusive pagination anchor can never re-fetch — a
  // permanent silent gap. Reject atomically.
  if (remainingBlocks > maxBlocks) {
    return {
      admitted: false,
      reason: 'count',
      pageBlocks,
      pageBytes,
      impossible,
    };
  }
  // Byte-budget admission: same silent-gap hazard as the count cap — an
  // over-budget merge is evicted oldest-first by the next live trim.
  if (remainingBytes > current.maxRetainedBytes) {
    return {
      admitted: false,
      reason: 'bytes',
      pageBlocks,
      pageBytes,
      impossible,
    };
  }
  return {
    admitted: true,
    materialization: {
      blocks: pageBlockList,
      droppedModLogIds,
      nextOrdinal: history.nextOrdinal,
      toolBlockByCallId: history.toolBlockByCallId,
      permissionBlockByRequestId: history.permissionBlockByRequestId,
      // History pages can carry frames recorded by newer daemon versions, exactly
      // forward-compat case the sidechannel exists for (#8823); keep them
      // instead of dropping the throwaway store's diagnostics.
      unrecognizedDiagnostics: history.unrecognizedDiagnostics,
    },
  };
}

function mergeTranscriptHistoryBlocks(
  current: readonly DaemonTranscriptBlock[],
  history: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock[] {
  const cancellations = new Map(
    history
      .filter((block) => block.kind === 'prompt_cancelled' && block.promptId)
      .map((block) => [block.promptId, block]),
  );
  const displayedCancelledPromptIds = new Set<string>();
  const updated = current.map((block) => {
    if (block.kind !== 'prompt_cancelled' || !block.promptId) return block;
    displayedCancelledPromptIds.add(block.promptId);
    const persisted = cancellations.get(block.promptId);
    if (persisted?.kind !== 'prompt_cancelled') {
      return block;
    }
    const nextElapsedMs = persisted.elapsedMs ?? block.elapsedMs;
    const nextReason = persisted.reason ?? block.reason;
    if (
      nextElapsedMs === block.elapsedMs &&
      nextReason === block.reason &&
      persisted.elapsedMs === undefined
    ) {
      return block;
    }
    return {
      ...block,
      ...(nextElapsedMs !== undefined ? { elapsedMs: nextElapsedMs } : {}),
      ...(nextReason ? { reason: nextReason } : {}),
      ...(persisted.serverTimestamp !== undefined
        ? { serverTimestamp: persisted.serverTimestamp }
        : {}),
      ...(persisted.sourceRecordIds
        ? { sourceRecordIds: persisted.sourceRecordIds }
        : {}),
    };
  });
  return [
    ...history.filter(
      (block) =>
        block.kind !== 'prompt_cancelled' ||
        !block.promptId ||
        !displayedCancelledPromptIds.has(block.promptId),
    ),
    ...updated,
  ];
}

function applyTranscriptHistory(
  current: DaemonTranscriptState,
  history: TranscriptHistoryMaterialization,
): DaemonTranscriptState {
  // A page-resurrected real block mapping must win over the current window's
  // TRIMMED sentinel for the same callId — otherwise the resurrected block is
  // orphaned and every later live update for that tool hits the sentinel
  // branch (a false "output trimmed" error block plus dropped updates).
  // Real-vs-real collisions cannot occur (the recordId dedup filter drops
  // already-displayed records before materialization).
  const toolBlockByCallId: Record<string, string> = {
    ...history.toolBlockByCallId,
  };
  for (const [callId, blockId] of Object.entries(current.toolBlockByCallId)) {
    if (
      isTrimmedToolBlockId(blockId) &&
      toolBlockByCallId[callId] !== undefined
    ) {
      continue;
    }
    toolBlockByCallId[callId] = blockId;
  }
  // A resurrected tool is live content again; clear its trimmed-notification
  // flag so a future re-trim reports it once instead of staying silent.
  const trimmedToolNotificationByCallId: Record<string, true> = {
    ...current.trimmedToolNotificationByCallId,
  };
  for (const callId of Object.keys(history.toolBlockByCallId)) {
    delete trimmedToolNotificationByCallId[callId];
  }
  // Same sentinel-aware merge for permission blocks: a page-resurrected real
  // mapping must win over the current window's TRIMMED_PERMISSION sentinel, or
  // a resurrected pending permission never flips to resolved (the permission
  // upsert/resolve paths early-return on the sentinel).
  const permissionBlockByRequestId: Record<string, string> = {
    ...history.permissionBlockByRequestId,
  };
  for (const [requestId, blockId] of Object.entries(
    current.permissionBlockByRequestId,
  )) {
    if (
      isTrimmedPermissionBlockId(blockId) &&
      permissionBlockByRequestId[requestId] !== undefined
    ) {
      continue;
    }
    permissionBlockByRequestId[requestId] = blockId;
  }
  const retainedBlocks =
    history.droppedModLogIds.size > 0
      ? current.blocks.filter(
          (block) => !history.droppedModLogIds.has(block.id),
        )
      : current.blocks;
  const blocks = mergeTranscriptHistoryBlocks(retainedBlocks, history.blocks);
  return {
    ...current,
    blocks,
    blockIndexById: rebuildDaemonTranscriptBlockIndex(blocks),
    retainedBytes: blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    ),
    nextOrdinal: history.nextOrdinal,
    toolBlockByCallId,
    trimmedToolNotificationByCallId,
    permissionBlockByRequestId,
    // History entries are older than anything received live, so they go
    // first; the slice keeps the newest entries within the sidechannel cap.
    unrecognizedDiagnostics: [
      ...history.unrecognizedDiagnostics,
      ...current.unrecognizedDiagnostics,
    ].slice(-UNRECOGNIZED_DIAGNOSTICS_LIMIT),
  };
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

function projectSubagentToolUpdate(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): DaemonUiEvent {
  if (event.nameOnly) return event;
  const rawInput = isRecord(event.rawInput) ? event.rawInput : undefined;
  const rawOutput = isRecord(event.rawOutput) ? event.rawOutput : undefined;
  const name = event.toolName?.toLowerCase();
  const isSubagent =
    name === 'agent' ||
    name === 'task' ||
    typeof rawInput?.['subagent_type'] === 'string' ||
    rawOutput?.['type'] === 'task_execution';
  if (!isSubagent) return event;

  const executionSummary = isRecord(rawOutput?.['executionSummary'])
    ? rawOutput['executionSummary']
    : undefined;
  const subagentType = boundedString(rawInput?.['subagent_type'], 120);
  const prompt = boundedString(rawInput?.['prompt'], 240);
  const description = boundedString(rawInput?.['description'], 240);
  const workingDir = boundedString(rawInput?.['working_dir'], 240);
  const agentName = boundedString(rawInput?.['name'], 120);
  const todoId =
    typeof rawInput?.['todo_id'] === 'string' ? rawInput['todo_id'] : undefined;
  const subagentName = boundedString(rawOutput?.['subagentName'], 120);
  const subagentColor = boundedString(rawOutput?.['subagentColor'], 80);
  const taskDescription = boundedString(rawOutput?.['taskDescription'], 240);
  const status = boundedString(rawOutput?.['status'], 80);
  const taskStatus = status ?? event.status;
  const settled =
    taskStatus === 'completed' ||
    taskStatus === 'failed' ||
    taskStatus === 'cancelled';
  const executionMode = rawOutput?.['executionMode'];
  const terminateReason = boundedString(rawOutput?.['terminateReason'], 240);
  const skills = Array.isArray(rawOutput?.['skills'])
    ? rawOutput['skills']
        .slice(0, 32)
        .flatMap((skill) =>
          boundedString(skill, 120) ? [boundedString(skill, 120)!] : [],
        )
    : [];
  const projectedInput = rawInput
    ? {
        ...(subagentType ? { subagent_type: subagentType } : {}),
        ...(prompt ? { prompt } : {}),
        ...(description ? { description } : {}),
        ...(todoId ? { todo_id: todoId } : {}),
        ...(typeof rawInput['run_in_background'] === 'boolean'
          ? { run_in_background: rawInput['run_in_background'] }
          : {}),
        ...(workingDir ? { working_dir: workingDir } : {}),
        ...(agentName ? { name: agentName } : {}),
      }
    : undefined;
  const projectedOutput = rawOutput
    ? {
        ...(rawOutput['type'] === 'task_execution'
          ? { type: 'task_execution' }
          : {}),
        ...(subagentName ? { subagentName } : {}),
        ...(subagentColor ? { subagentColor } : {}),
        ...(taskDescription ? { taskDescription } : {}),
        ...(status ? { status } : {}),
        ...(isTaskExecutionMode(executionMode) ? { executionMode } : {}),
        ...(rawOutput['executor'] === 'acp' ||
        rawOutput['executor'] === 'codex' ||
        rawOutput['executor'] === 'in-process'
          ? { executor: rawOutput['executor'] }
          : {}),
        ...(typeof rawOutput['subagentSessionReady'] === 'boolean'
          ? { subagentSessionReady: rawOutput['subagentSessionReady'] }
          : {}),
        ...(terminateReason ? { terminateReason } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(settled && typeof rawOutput['tokenCount'] === 'number'
          ? { tokenCount: rawOutput['tokenCount'] }
          : {}),
        ...(executionSummary
          ? {
              executionSummary: {
                ...(settled
                  ? Object.fromEntries(
                      [
                        'inputTokens',
                        'outputTokens',
                        'thoughtTokens',
                        'cachedTokens',
                        'totalTokens',
                      ]
                        .filter(
                          (key) => typeof executionSummary[key] === 'number',
                        )
                        .map((key) => [key, executionSummary[key]]),
                    )
                  : {}),
                ...(typeof executionSummary['totalToolCalls'] === 'number'
                  ? { totalToolCalls: executionSummary['totalToolCalls'] }
                  : {}),
                ...(typeof executionSummary['totalDurationMs'] === 'number'
                  ? { totalDurationMs: executionSummary['totalDurationMs'] }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;

  return {
    ...event,
    ...(projectedInput && Object.keys(projectedInput).length > 0
      ? { rawInput: projectedInput }
      : { rawInput: undefined }),
    ...(projectedOutput && Object.keys(projectedOutput).length > 0
      ? { rawOutput: projectedOutput }
      : { rawOutput: undefined }),
    content: undefined,
    details: undefined,
  };
}

function projectMainTranscriptEvents(events: DaemonUiEvent[]): DaemonUiEvent[] {
  const projected: DaemonUiEvent[] = [];
  for (const event of events) {
    if ('parentToolCallId' in event && event.parentToolCallId) {
      continue;
    }
    if (event.type === 'tool.update' && event.nameOnly && event.subagentId) {
      continue;
    }
    projected.push(
      event.type === 'tool.update' ? projectSubagentToolUpdate(event) : event,
    );
  }
  return projected;
}

export const projectMainTranscriptEventsForTesting =
  projectMainTranscriptEvents;

const DaemonStoreContext = createContext<DaemonTranscriptStore | undefined>(
  undefined,
);
const DaemonConnectionContext = createContext<
  DaemonConnectionState | undefined
>(undefined);
const DaemonActionsContext = createContext<DaemonSessionActions | undefined>(
  undefined,
);
const DaemonTranscriptHistoryContext = createContext<
  DaemonTranscriptHistory | undefined
>(undefined);
const DaemonTurnNavigationContext = createContext<
  DaemonHistoryNavigationStore | undefined
>(undefined);
const DaemonPromptStatusContext = createContext<DaemonPromptStatus | undefined>(
  undefined,
);
const DaemonPromptSettlementContext = createContext<
  DaemonPromptSettlementSubscribe | undefined
>(undefined);
interface SessionNoticesValue {
  notices: readonly DaemonSessionNotice[];
  dismissNotice(id: string): void;
  clearNotices(): void;
}

type SessionNoticeInput = Parameters<AddDaemonSessionNotice>[0];

const DaemonSessionNoticesContext = createContext<
  SessionNoticesValue | undefined
>(undefined);
const DaemonWorkspaceEventSignalsContext = createContext<
  DaemonWorkspaceEventSignals | undefined
>(undefined);
const DaemonSessionOwnerGuardContext = createContext<
  DaemonSessionOwnerGuard | undefined
>(undefined);

type GeneratedUiLifecycle = Pick<
  McpAppGeneratedUiOwner,
  'subscribeInvalidation' | 'invalidate'
> & {
  registerScope(scope: GeneratedUiScope): () => void;
  captureSessionDeletion(
    owner: GeneratedUiScope,
    workspaceCwd: string | undefined,
  ): (sessionIds: readonly string[]) => void;
};

interface GeneratedUiScope {
  id: string;
  baseUrl?: string;
  token?: string;
  workspaceCwd?: string;
}

function findGeneratedUiScope(
  candidates: Array<GeneratedUiScope | undefined>,
  baseUrl: string | undefined,
  token: string | undefined,
  workspaceCwd: string | undefined,
) {
  return candidates.find(
    (scope) =>
      scope &&
      scope.baseUrl === baseUrl &&
      scope.token === token &&
      scope.workspaceCwd === workspaceCwd,
  );
}

let nextGeneratedUiScopeId = 0;

const GeneratedUiScopeContext = createContext<
  { scope: GeneratedUiScope; lifecycle: GeneratedUiLifecycle } | undefined
>(undefined);

/**
 * Subset of TERMINAL_SESSION_HTTP_STATUSES that represent **credential
 * failures** (vs session-not-found 404/410). Auth failures should NOT enter
 * the reconnect loop even when `autoReconnect: true` — retrying with the
 * same bad token loops forever, hammering the server with bad credentials
 * and risking transcript wipes if reconnect later attaches a different
 * session and hits the sessionId-change `store.reset()` branch.
 *
 * 404/410 (session-not-found) leave the requested session disconnected instead
 * of silently creating a replacement empty session.
 *
 * Most 413 responses will not resolve on their own; blindly retrying loops
 * forever, clears the visible error, and repeatedly cold-spawn ACP
 * workers. An explicitly retryable memory-pressure error is the exception:
 * reopening after the daemon has headroom is safe, while the deterministic
 * oversized-input cases remain terminal.
 */
const AUTH_FAILURE_HTTP_STATUSES = new Set([401, 403]);
const TERMINAL_SESSION_HTTP_STATUSES = new Set([
  ...AUTH_FAILURE_HTTP_STATUSES,
  ...MISSING_SESSION_HTTP_STATUSES,
  413,
]);
// Cap automatic retries for retryable HTTP 413 responses so a persistent
// memory-pressure failure cannot loop forever rebuilding a large index.
const MAX_RETRYABLE_PAYLOAD_TOO_LARGE_ATTEMPTS = 3;

interface HeartbeatFailureState {
  session?: DaemonSessionClient;
  consecutiveFailures: number;
  lastHttpError?: { status: number; message: string };
}

// Keep enough transcript history for large daemon replay streams so event order
// and subagent grouping survive replay. Rendering is virtualized, but message
// normalization still rebuilds from retained blocks today, so this default is a
// history-preservation tradeoff rather than a claim that large transcripts are
// CPU-free. This is a block-COUNT ceiling; the memory ceiling is enforced
// separately by the transcript store's retention byte budget, because blocks
// can carry large raw tool payloads (an implicit 200k window let a single busy
// session exhaust renderer memory). Callers can pass a smaller maxBlocks in
// constrained contexts.
export const DEFAULT_MAX_BLOCKS = 50_000;
const TRANSCRIPT_DISPATCH_BATCH_MS = 16;

const INITIAL_WORKSPACE_EVENT_SIGNALS: DaemonWorkspaceEventSignals = {
  memoryVersion: 0,
  agentsVersion: 0,
  toolsVersion: 0,
  settingsVersion: 0,
  voiceSettingsVersion: 0,
  modelPreferencesVersion: 0,
  skillsVersion: 0,
  mcpVersion: 0,
  extensionsVersion: 0,
  artifactsVersion: 0,
  sourcesVersion: 0,
  initVersion: 0,
  authVersion: 0,
};

const UNHANDLED_SESSION = Symbol('unhandled session');

function applyConnectionUpdate(
  current: DaemonConnectionState,
  update: SetStateAction<DaemonConnectionState>,
): DaemonConnectionState {
  const next = typeof update === 'function' ? update(current) : update;
  if (next.contextSummaryCount === undefined) return next;
  const sameSession =
    next.sessionId === current.sessionId &&
    (next.sessionContext === current.sessionContext ||
      sessionContextKey(next.sessionContext) ===
        sessionContextKey(current.sessionContext));
  return sameSession ? next : { ...next, contextSummaryCount: undefined };
}

function clearNonWorkspaceSessionState(
  current: DaemonConnectionState,
): DaemonConnectionState {
  if (
    current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
  ) {
    return {
      ...getConnectionAfterSessionClear(current, current.sessionId),
      newSessionPolicy: undefined,
    };
  }
  return current;
}

function useStableProductSessionContext(
  context: DaemonProductSessionContext | undefined,
): DaemonProductSessionContext | undefined {
  const identity = sessionContextKey(context);
  const stableRef = useRef({ identity, context });
  if (stableRef.current.identity !== identity) {
    stableRef.current = { identity, context };
  }
  return stableRef.current.context;
}

type LocallyBoundPromptIds = Map<string, Set<string>>;

function bindPrompt(
  bound: LocallyBoundPromptIds,
  sessionId: string,
  promptId: string,
): void {
  const promptIds = bound.get(sessionId) ?? new Set<string>();
  promptIds.add(promptId);
  bound.set(sessionId, promptIds);
}

function unbindPrompt(
  bound: LocallyBoundPromptIds,
  sessionId: string,
  promptId: string,
): void {
  const promptIds = bound.get(sessionId);
  promptIds?.delete(promptId);
  if (promptIds?.size === 0) bound.delete(sessionId);
}

export function DaemonSessionProvider(props: DaemonSessionProviderProps) {
  const {
    baseUrl,
    token,
    workspaceCwd,
    sessionContext,
    sessionAdapter,
    sessionId,
    clientId,
    sessionSourceType,
    createSessionRequest,
    maxQueued = 1024,
    maxBlocks = DEFAULT_MAX_BLOCKS,
    maxRetainedBytes,
    historyPageSize,
    subagentTranscriptMode = 'full',
    suppressOwnUserEcho = true,
    includeRawEvent = false,
    prefetchGitBranch = true,
    prefetchSkills = true,
    autoConnect = true,
    autoReconnect = true,
    restartEventStreamOnPrompt = false,
    reconnectDelayMs = 1_000,
    maxReconnectDelayMs = 10_000,
    heartbeatIntervalMs = 30_000,
    heartbeatFailureThreshold = 3,
    loadWarnings,
    children,
  } = props;
  const workspace = useOptionalDaemonWorkspace();
  const availability = useDaemonAvailability();
  const availabilityController = useDaemonAvailabilityController();
  const hasSessionAdapter = sessionAdapter !== undefined;
  const sessionAdapterRef = useRef(sessionAdapter);
  sessionAdapterRef.current = sessionAdapter;
  const adapterOwnedSessionsRef = useRef(new WeakSet<DaemonSessionClient>());
  const availabilityRef = useRef(availabilityController);
  availabilityRef.current = availabilityController;
  const resolvedBaseUrl = baseUrl ?? workspace?.baseUrl;
  const resolvedToken = token ?? workspace?.token;
  const resolveSessionClient = useCallback(() => {
    if (workspaceClientRef.current) return workspaceClientRef.current;
    const adapter = sessionAdapterRef.current;
    const options = {
      baseUrl: resolvedBaseUrl!,
      token: resolvedToken,
      clientType: 'unknown' as const,
    };
    return adapter
      ? adapter.createClient(options, DaemonClient)
      : createDaemonClient(options);
  }, [resolvedBaseUrl, resolvedToken]);
  const createWorkspaceSession = useCallback(
    async (
      client: DaemonClient,
      request: CreateSessionRequest,
      requestClientId?: string,
    ) => {
      const adapter = sessionAdapterRef.current;
      if (!adapter?.supportsWorkspace) {
        return DaemonSessionClient.createOrAttach(
          client,
          request,
          requestClientId,
        );
      }
      const { workspaceCwd } = request;
      if (!workspaceCwd) {
        throw new AdapterSessionMismatch('Missing adapter workspace');
      }
      const owner = await adapter.create(
        client,
        { ...request, workspaceCwd },
        DaemonSessionClient,
        requestClientId,
      );
      requireWorkspaceSession(owner, workspaceCwd, request.sessionId);
      adapterOwnedSessionsRef.current.add(owner);
      return owner;
    },
    [],
  );
  const sessionContextResolution = useMemo(() => {
    try {
      return {
        value: resolveProviderSessionContext(
          sessionContext,
          workspaceCwd,
          workspace?.workspaceCwd,
        ),
      };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [sessionContext, workspace?.workspaceCwd, workspaceCwd]);
  const resolvedSessionContext = useStableProductSessionContext(
    sessionContextResolution.value,
  );
  const sessionContextResolutionError = sessionContextResolution.error;
  const resolvedWorkspaceCwd =
    resolvedSessionContext?.kind === 'workspace'
      ? resolvedSessionContext.cwd
      : undefined;
  const sessionCapabilitiesRef = useRef<DaemonConnectionState['capabilities']>(
    workspace?.capabilities,
  );
  const workspaceClientRef = useRef(workspace?.client);
  workspaceClientRef.current = workspace?.client;
  const activeDaemonClientRef = useRef<DaemonClient | undefined>(undefined);
  const refreshCapabilitiesRef = useRef(workspace?.refreshCapabilities);
  refreshCapabilitiesRef.current = workspace?.refreshCapabilities;
  const workspaceCapabilitiesRef = useRef(workspace?.capabilities);
  workspaceCapabilitiesRef.current = workspace?.capabilities;
  const workspaceGetCapabilitiesRef = useRef(workspace?.getCapabilities);
  workspaceGetCapabilitiesRef.current = workspace?.getCapabilities;
  const workspaceAcpPreheatInFlightRef = useRef(false);
  const initialRestoreSessionIdRef = useRef(sessionId);
  const initialRestoreSessionId = initialRestoreSessionIdRef.current;
  // Captured once at mount: if the host did not provide an initial session,
  // keep the provider empty until the first prompt creates one. Later
  // sessionId prop changes are handled by the controlled-session effect below.
  const shouldDeferInitialSessionCreation =
    initialRestoreSessionId === undefined;
  const resolvedWorkspaceCwdRef = useRef(resolvedWorkspaceCwd);
  resolvedWorkspaceCwdRef.current = resolvedWorkspaceCwd;
  // Restore-time attribution is read inside the reconnect/restore effect;
  // mirror it so a host prop change never re-triggers a session load.
  const sessionSourceTypeRef = useRef(sessionSourceType);
  sessionSourceTypeRef.current = sessionSourceType;
  const resolvedSessionContextRef = useRef(resolvedSessionContext);
  resolvedSessionContextRef.current = resolvedSessionContext;
  const sessionContextResolutionErrorRef = useRef(
    sessionContextResolutionError,
  );
  sessionContextResolutionErrorRef.current = sessionContextResolutionError;
  const activeSessionContextRef = useRef(resolvedSessionContext);
  const activeWorkspaceCwdRef = useRef(resolvedWorkspaceCwd);
  if (resolvedWorkspaceCwd) {
    activeWorkspaceCwdRef.current = resolvedWorkspaceCwd;
  }

  const sessionRef = useRef<DaemonSessionClient | undefined>(undefined);
  const sessionConfigGenerationRef = useRef(
    new WeakMap<DaemonSessionClient, SessionConfigSync>(),
  );
  const workflowModeSessionRef = useRef<DaemonSessionClient | undefined>(
    undefined,
  );
  const sessionRecoveryGenerationRef = useRef(
    new WeakMap<DaemonSessionClient, number>(),
  );
  const transcriptHistoryRef = useRef<TranscriptHistory>({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
  });
  const [transcriptHistoryState, setTranscriptHistoryState] = useState({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
  });
  // Monotonic counter bumped whenever a block trim invalidates the
  // pagination position (the anchor record may have been evicted). A
  // load-older fetch captures it before the await and drops the page if it
  // moved mid-fetch, so a stale page can never advance the anchor below the
  // evicted band.
  const trajectoryLiveStore = useMemo(() => createTrajectoryLiveStore(), []);
  const paginationGenerationRef = useRef(0);
  const store = useMemo(
    () =>
      createDaemonTranscriptStore({
        maxBlocks,
        ...(maxRetainedBytes !== undefined ? { maxRetainedBytes } : {}),
        retainSubagentBlocks: subagentTranscriptMode === 'full',
        onTruncation: (detail) => {
          if (detail.kind !== 'blocks') return;
          const history = transcriptHistoryRef.current;
          const activeSession = sessionRef.current;
          if (!activeSession || history.sessionId !== activeSession.sessionId) {
            return;
          }
          // Trimming evicts oldest-first, so it can remove the very record
          // the exclusive `beforeRecordId` anchor points at; the daemon
          // never returns the anchor itself, so the evicted stretch would
          // become unreachable. Re-anchor to the oldest retained record and
          // atomically drop a stale cursor (loadMore prefers cursor over
          // beforeRecordId, and a cursor-addressed position can never be
          // re-based after the blocks it points past are evicted). A rewind
          // (`evictedOldest === false`) drops the newest blocks and leaves
          // the oldest anchor intact, so it must not trigger re-anchoring.
          if (detail.evictedOldest !== false) {
            history.initialPage = undefined;
            history.persistedReachable = true;
            if (detail.oldestRetainedRecordId !== undefined) {
              history.beforeRecordId = detail.oldestRetainedRecordId;
              history.cursor = undefined;
              // A re-anchoring trim invalidates a latched rejectedPage
              // footprint: the daemon (exclusive-before, served from disk)
              // re-serves the evicted band on the next fetch, so the page will
              // be larger than latched. Grow the latched footprint by the
              // evicted band so the re-open gate measures the page the
              // re-anchored fetch actually gets — a stale (too-small) footprint
              // would churn fetch/reject, or misclassify a now-larger page as
              // terminal. `store.getSnapshot()` is still pre-trim here: the
              // store swaps its state only after the reduce completes.
              if (history.rejectedPage) {
                const preTrim = store.getSnapshot();
                const postTrimBlockCount =
                  detail.blockCount ?? preTrim.blocks.length;
                const postTrimRetainedBytes =
                  detail.retainedBytes ?? preTrim.retainedBytes;
                const oldestRecordId = detail.oldestRetainedRecordId;
                const restoredOlderAnchor =
                  detail.replacedReplay === true &&
                  oldestRecordId !== undefined &&
                  !preTrim.blocks.some((block) =>
                    block.sourceRecordIds?.includes(oldestRecordId),
                  );
                history.rejectedPage = restoredOlderAnchor
                  ? undefined
                  : {
                      blocks:
                        history.rejectedPage.blocks +
                        Math.max(0, preTrim.blocks.length - postTrimBlockCount),
                      bytes:
                        history.rejectedPage.bytes +
                        Math.max(
                          0,
                          preTrim.retainedBytes - postTrimRetainedBytes,
                        ),
                    };
              }
              // A live trim evicts oldest blocks that stay persisted
              // daemon-side, so there is now fetchable content older than the
              // re-set anchor. A session that loaded unlatched (hasMore=false,
              // capacityReached=false) must surface that affordance, or the
              // evicted band is unreachable until a reload. Mirror the replay
              // path's olderHistoryReachable gates.
              if (!history.capacityReached && !history.hasMore) {
                const features = sessionCapabilitiesRef.current?.features;
                const windowCaps = store.getSnapshot();
                const postTrimRetainedBytes =
                  detail.retainedBytes ?? windowCaps.retainedBytes;
                const byteCap =
                  detail.maxRetainedBytes ?? windowCaps.maxRetainedBytes;
                const olderHistoryReachable =
                  Array.isArray(features) &&
                  features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE) &&
                  postTrimRetainedBytes < byteCap;
                if (olderHistoryReachable) {
                  history.hasMore = true;
                  setTranscriptHistoryState({
                    hasMore: true,
                    loading: false,
                    capacityReached: false,
                    paginationError: history.paginationError,
                  });
                }
              }
            } else {
              // Re-anchor uncomputable — no retained block carries a
              // recordId. The current anchor points at an evicted record the
              // exclusive pagination contract can never return again; fail
              // closed instead of offering an affordance that skips the
              // evicted band.
              history.beforeRecordId = undefined;
              history.cursor = undefined;
              if (history.hasMore) {
                history.hasMore = false;
                setTranscriptHistoryState({
                  hasMore: false,
                  loading: history.loading,
                  capacityReached: history.capacityReached,
                  paginationError: history.paginationError,
                });
              }
            }
          }
          // Oldest-first eviction can invalidate an in-flight page's anchor;
          // bump the generation so the stale page is dropped on resolve. A
          // rewind leaves the anchor band untouched, so in-flight pages stay
          // valid and must not be dropped.
          if (detail.evictedOldest !== false) {
            paginationGenerationRef.current += 1;
            history.prefetched = undefined;
          }
          if (history.capacityReached) {
            // Eviction freed retention capacity, so the page rejected at the
            // latch may fit now — re-open the load-older affordance, but
            // only where the sibling paths would have offered it: the daemon
            // must support pagination and a positional anchor must exist.
            const features = sessionCapabilitiesRef.current?.features;
            const paginationSupported =
              Array.isArray(features) &&
              features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE);
            const anchored =
              history.beforeRecordId !== undefined ||
              history.cursor !== undefined;
            if (!paginationSupported || !anchored) {
              return;
            }
            // Admission-headroom gate: only re-open when the rejected page
            // would actually be admitted now. A count trim restores the
            // window to exactly maxBlocks (zero headroom), so without this
            // check every live block during streaming would re-open the
            // latch into an immediate fetch/reject cycle. Caps are stable
            // across a trim; the snapshot only backs detail-field fallbacks.
            const windowCaps = store.getSnapshot();
            const postTrimBlockCount =
              detail.blockCount ?? windowCaps.blocks.length;
            const postTrimRetainedBytes =
              detail.retainedBytes ?? windowCaps.retainedBytes;
            const blockCap = detail.maxBlocks ?? windowCaps.maxBlocks;
            const byteCap =
              detail.maxRetainedBytes ?? windowCaps.maxRetainedBytes;
            const rejected = history.rejectedPage;
            // A footprint-less latch (replay saturation) re-opens only on
            // real count headroom: while the count window is saturated,
            // count admission rejects every page regardless of bytes.
            const admissionHeadroom = rejected
              ? rejected.blocks + postTrimBlockCount <= blockCap &&
                rejected.bytes + postTrimRetainedBytes <= byteCap
              : postTrimBlockCount < blockCap;
            const reopenHistory = () => {
              history.rejectedPage = undefined;
              history.hasMore = true;
              history.capacityReached = false;
              setTranscriptHistoryState({
                hasMore: true,
                loading: false,
                capacityReached: false,
                paginationError: history.paginationError,
              });
            };
            if (admissionHeadroom) {
              reopenHistory();
              return;
            }
            if (!rejected || detail.evictedOldest !== false) return;
            const { beforeRecordId, cursor } = history;
            const generation = paginationGenerationRef.current;
            // Only the committed rewind snapshot knows which Mod logs survived.
            queueMicrotask(() => {
              if (
                sessionRef.current !== activeSession ||
                transcriptHistoryRef.current !== history ||
                paginationGenerationRef.current !== generation ||
                history.rejectedPage !== rejected ||
                history.beforeRecordId !== beforeRecordId ||
                history.cursor !== cursor ||
                !history.capacityReached ||
                history.loading
              ) {
                return;
              }
              const current = store.getSnapshot();
              const { droppedModLogIds, remainingBlocks, remainingBytes } =
                reclaimModLogCapacity(
                  current,
                  current.blocks.length + rejected.blocks,
                  current.retainedBytes + rejected.bytes,
                  blockCap,
                );
              if (
                droppedModLogIds.size > 0 &&
                remainingBlocks <= blockCap &&
                remainingBytes <= byteCap
              ) {
                reopenHistory();
              }
            });
          }
        },
      }),
    [maxBlocks, maxRetainedBytes, subagentTranscriptMode],
  );
  const sessionOpenScheduler = useMemo(
    () => openScheduler.createSessionOpenScheduler(),
    [],
  );
  const turnNavigationStore = useMemo(
    () =>
      createDaemonTurnNavigationStore({
        captureLiveBoundary: () => {
          const history = transcriptHistoryRef.current;
          const owner = sessionRef.current;
          const generation = paginationGenerationRef.current;
          const beforeRecordId = history.beforeRecordId;
          const repair = liveJournalRepairRef.current;
          return {
            beforeRecordId,
            reachable:
              !!owner &&
              owner.sessionId === history.sessionId &&
              !!beforeRecordId &&
              !repair &&
              !history.loading &&
              (history.persistedReachable ?? history.hasMore),
            isCurrent: () =>
              sessionRef.current === owner &&
              transcriptHistoryRef.current === history &&
              history.beforeRecordId === beforeRecordId &&
              !history.loading &&
              paginationGenerationRef.current === generation &&
              liveJournalRepairRef.current === repair,
          };
        },
      }),
    [],
  );
  const eventStreamRef = useRef<SessionEventStreamHandle | undefined>(
    undefined,
  );
  const eventStreamSuspensionRef = useRef<
    SessionEventStreamSuspension | undefined
  >(undefined);
  const setEventStreamContextSuspended = useSessionEventStreamSuspension(
    eventStreamRef,
    eventStreamSuspensionRef,
  );
  const acceptedPermissions = useMemo(createAcceptedPermissionTracker, []);
  const lastSessionIdRef = useRef<string | undefined>(undefined);
  const activePromptsRef = useRef<Map<string, ActivePrompt>>(new Map());
  const settledPromptsRef = useRef<Map<string, SettledPrompt>>(new Map());
  const locallyBoundPromptIdsRef = useRef<LocallyBoundPromptIds>(new Map());
  // Session whose locally bound prompts may have lost their terminal event
  // across an epoch reset. The fresh load decides whether they are still live.
  const epochResetSessionIdRef = useRef<string | undefined>(undefined);
  const promptSettlementListenersRef = useRef<Set<DaemonPromptSettledListener>>(
    new Set(),
  );
  const publishedPromptSettlementsRef = useRef(new Set<string>());
  const subscribeToPromptSettlement =
    useCallback<DaemonPromptSettlementSubscribe>((listener) => {
      promptSettlementListenersRef.current.add(listener);
      return () => promptSettlementListenersRef.current.delete(listener);
    }, []);
  const publishPromptSettlement = useCallback(
    (event: DaemonPromptSettledEvent) => {
      const key = getPromptSettledKey(event.sessionId, event.promptId);
      unbindPrompt(
        locallyBoundPromptIdsRef.current,
        event.sessionId,
        event.promptId,
      );
      if (publishedPromptSettlementsRef.current.has(key)) return false;
      publishedPromptSettlementsRef.current.add(key);
      const listeners = [...promptSettlementListenersRef.current];
      queueMicrotask(() => {
        for (const listener of listeners) {
          if (!promptSettlementListenersRef.current.has(listener)) continue;
          try {
            listener(event);
          } catch (error) {
            console.error(
              '[DaemonSessionProvider] prompt settlement listener failed',
              error,
            );
          }
        }
      });
      return true;
    },
    [],
  );
  const pendingSessionLoadRef = useRef<PendingSessionLoad | undefined>(
    undefined,
  );
  const pendingSessionLoadIdRef = useRef(0);
  const [restoring] = useState(retainedState.createRestoreBarrier);
  const liveJournalRepairRef = useRef<LiveJournalRepairEpisode | undefined>(
    undefined,
  );
  const repairReloadRef = useRef<
    DaemonSessionActions['reloadSession'] | undefined
  >(undefined);
  const refreshModelsRef = useRef<
    DaemonSessionActions['refreshModels'] | undefined
  >(undefined);
  const tryLiveJournalRepairRef = useRef<(() => void) | undefined>(undefined);
  const passiveAssistantDoneTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  // Daemon-authoritative "a prompt is in flight" state for the connected
  // session, pushed in by the host from the workspace live-state poll via
  // `actions.setDaemonActivePrompt`. The owner lets a signal published during
  // session loading wait for that exact session without leaking to another.
  const daemonActivePromptRef = useRef<DaemonActivePromptState | undefined>(
    undefined,
  );
  const heartbeatSupportedRef = useRef(false);
  const heartbeatFailureStateRef = useRef<HeartbeatFailureState>({
    consecutiveFailures: 0,
  });
  const manualSessionClearRef = useRef(false);
  const skipNextCleanupDetachSessionRef = useRef<
    DaemonSessionClient | undefined
  >(undefined);
  const contextErrorPreservedSessionRef = useRef<
    DaemonSessionClient | undefined
  >(undefined);
  const contextErrorPreservedProductContextRef = useRef<
    DaemonProductSessionContext | undefined
  >(undefined);
  const settledRestoredActivePromptSessionsRef = useRef<
    WeakSet<DaemonSessionClient>
  >(new WeakSet());
  const publishedRestoredFollowupSessionsRef = useRef<
    WeakSet<DaemonSessionClient>
  >(new WeakSet());
  const eventOptionsRef = useRef({ suppressOwnUserEcho, includeRawEvent });
  const reconnectConfigRef = useRef({ reconnectDelayMs, maxReconnectDelayMs });
  // Aborts the reconnect backoff wait so a caller can force an immediate SSE
  // rebuild (e.g. a prompt submitted while the stream is down).
  const reconnectAbortRef = useRef<AbortController | undefined>(undefined);
  const teardownRef = useSessionPageHideTeardown({
    sessionRef,
    eventStreamRef,
    reconnectAbortRef,
    pendingSessionLoadRef,
    adapterOwnedSessions: adapterOwnedSessionsRef.current,
    endpoint: {
      baseUrl: resolvedBaseUrl,
      token: resolvedToken,
      fetch: workspace?.restFetch,
    },
  });
  const loadWarningsRef = useRef(loadWarnings);
  const historyPageSizeRef = useRef(historyPageSize);
  const workspaceGenerationRef = useRef(props.workspaceGeneration);
  const subagentTranscriptModeRef = useRef(subagentTranscriptMode);
  const clientIdRef = useRef<string | undefined>(getStableClientId(clientId));
  eventOptionsRef.current = { suppressOwnUserEcho, includeRawEvent };
  reconnectConfigRef.current = { reconnectDelayMs, maxReconnectDelayMs };
  loadWarningsRef.current = loadWarnings;
  historyPageSizeRef.current = historyPageSize;
  subagentTranscriptModeRef.current = subagentTranscriptMode;
  const modelServiceId = createSessionRequest?.modelServiceId;
  const sessionScope = createSessionRequest?.sessionScope;
  const createSessionRequestRef = useRef(createSessionRequest);
  createSessionRequestRef.current = createSessionRequest;
  const [promptStatus, setPromptStatus] = useState<DaemonPromptStatus>('idle');
  const promptStatusRef = useRef(promptStatus);
  promptStatusRef.current = promptStatus;
  const [restoreSessionId, setRestoreSessionId] = useState<string | undefined>(
    initialRestoreSessionId,
  );
  const [restoreSessionContext, setRestoreSessionContext] = useState<
    DaemonProductSessionContext | undefined
  >(resolvedSessionContext);
  const [restoreMode, setRestoreMode] = useState<'load' | 'resume'>('load');
  const [restoreSessionNonce, setRestoreSessionNonce] = useState(0);
  const [attachSessionNonce, setAttachSessionNonce] = useState(0);
  const [newSessionNonce, setNewSessionNonce] = useState(0);
  const [connection, setConnection] = useReducer(applyConnectionUpdate, {
    capabilities: workspace?.capabilities,
    status: sessionContextResolutionError
      ? 'error'
      : autoConnect
        ? 'connecting'
        : 'idle',
    ...(initialRestoreSessionId ? { sessionId: initialRestoreSessionId } : {}),
    ...(resolvedSessionContext
      ? { sessionContext: resolvedSessionContext }
      : {}),
    ...(resolvedWorkspaceCwd ? { workspaceCwd: resolvedWorkspaceCwd } : {}),
    ...(sessionContextResolutionError
      ? { error: sessionContextResolutionError }
      : {}),
  });
  const turnNotifications = useTurnNotificationBinding(
    resolvedBaseUrl,
    connection,
  );
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const freshSession = freshState.useFreshEmptySessionTracker(setConnection);
  const inheritedGeneratedUi = useContext(GeneratedUiScopeContext);
  const ownGeneratedUiLifecycle = useMemo<GeneratedUiLifecycle>(() => {
    const listeners = new Set<(event: McpAppGeneratedUiInvalidation) => void>();
    const scopes = new Set<GeneratedUiScope>();
    const invalidate = (event: McpAppGeneratedUiInvalidation) => {
      for (const listener of listeners) listener(event);
    };
    return {
      subscribeInvalidation(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      invalidate,
      registerScope(scope) {
        scopes.add(scope);
        return () => {
          scopes.delete(scope);
        };
      },
      captureSessionDeletion(owner, workspaceCwd) {
        const scopeIds = [...scopes]
          .filter(
            (scope) =>
              workspaceCwd !== undefined &&
              scope.workspaceCwd === workspaceCwd &&
              scope.baseUrl === owner.baseUrl &&
              scope.token === owner.token,
          )
          .map((scope) => scope.id);
        return (sessionIds) => {
          for (const scopeId of scopeIds) {
            for (const sessionId of sessionIds) {
              invalidate({ scopeId, sessionId, reason: 'deleted' });
            }
          }
        };
      },
    };
  }, []);
  const generatedUiLifecycle =
    inheritedGeneratedUi?.lifecycle ?? ownGeneratedUiLifecycle;
  const generatedUiProvider = useMemo(
    () => ({ resolvedBaseUrl, resolvedToken, resolvedWorkspaceCwd }),
    [resolvedBaseUrl, resolvedToken, resolvedWorkspaceCwd],
  );
  const generatedUiProviderRef = useRef(generatedUiProvider);
  generatedUiProviderRef.current = generatedUiProvider;
  const confirmedGeneratedUiWorkspace = useRef<
    | {
        provider: typeof generatedUiProvider;
        requestedCwd?: string;
        cwd: string;
      }
    | undefined
  >(undefined);
  const getConfirmedGeneratedUiWorkspace = useCallback(() => {
    const confirmed = confirmedGeneratedUiWorkspace.current;
    const provider = generatedUiProviderRef.current;
    return confirmed &&
      confirmed.provider.resolvedBaseUrl === provider.resolvedBaseUrl &&
      confirmed.provider.resolvedToken === provider.resolvedToken &&
      [
        confirmed.provider.resolvedWorkspaceCwd,
        confirmed.requestedCwd,
        confirmed.cwd,
      ].includes(provider.resolvedWorkspaceCwd)
      ? confirmed
      : undefined;
  }, []);
  const confirmedWorkspace = getConfirmedGeneratedUiWorkspace();
  const generatedUiWorkspaceCwd =
    confirmedWorkspace?.cwd ?? resolvedWorkspaceCwd ?? connection.workspaceCwd;
  const ownGeneratedUiScope = useMemo<GeneratedUiScope>(
    () => ({
      id: String(++nextGeneratedUiScopeId),
      baseUrl: resolvedBaseUrl,
      token: resolvedToken,
      workspaceCwd: generatedUiWorkspaceCwd,
    }),
    [generatedUiWorkspaceCwd, resolvedBaseUrl, resolvedToken],
  );
  const inheritedScope = inheritedGeneratedUi?.scope;
  const inheritedGeneratedUiScopeRef = useRef(inheritedScope);
  inheritedGeneratedUiScopeRef.current = inheritedScope;
  const generatedUiScope = findGeneratedUiScope(
    [inheritedScope, ownGeneratedUiScope],
    resolvedBaseUrl,
    resolvedToken,
    generatedUiWorkspaceCwd,
  )!;
  const generatedUiScopeRef = useRef(generatedUiScope);
  generatedUiScopeRef.current = generatedUiScope;
  const resolveGeneratedUiScope = useCallback(
    (cwd: string | undefined) => {
      const confirmed = getConfirmedGeneratedUiWorkspace();
      const provider = generatedUiProviderRef.current;
      return findGeneratedUiScope(
        [inheritedGeneratedUiScopeRef.current, generatedUiScopeRef.current],
        resolvedBaseUrl,
        resolvedToken,
        confirmed &&
          (confirmed.requestedCwd === cwd ||
            provider.resolvedWorkspaceCwd === cwd)
          ? confirmed.cwd
          : cwd,
      );
    },
    [getConfirmedGeneratedUiWorkspace, resolvedBaseUrl, resolvedToken],
  );
  const generatedUiSessionScopes = useRef(
    new WeakMap<DaemonSessionClient, string>(),
  );
  const generatedUiRevocations = useRef(
    new WeakMap<DaemonSessionClient, number>(),
  );
  useLayoutEffect(() => {
    if (generatedUiScope !== ownGeneratedUiScope) return;
    const unregister = generatedUiLifecycle.registerScope(generatedUiScope);
    return () => {
      unregister();
      generatedUiLifecycle.invalidate({
        scopeId: generatedUiScope.id,
        reason: 'scope-changed',
      });
    };
  }, [generatedUiLifecycle, generatedUiScope, ownGeneratedUiScope]);
  const invalidateGeneratedUi = useCallback(
    (
      owner: DaemonSessionClient,
      reason: McpAppGeneratedUiInvalidation['reason'],
      sessionId: string | null = owner.sessionId,
    ) => {
      const scopeId = generatedUiSessionScopes.current.get(owner);
      if (!scopeId) return;
      generatedUiLifecycle.invalidate({
        scopeId,
        ...(sessionId !== null ? { sessionId } : {}),
        reason,
      });
    },
    [generatedUiLifecycle],
  );
  const initialClientIdDependencyRef = useRef(clientId);
  const knownCapabilities =
    workspace?.capabilities ??
    sessionCapabilitiesRef.current ??
    connection.capabilities;
  const legacyClientIdDependency =
    knownCapabilities &&
    !knownCapabilities.features.includes(CLIENT_IDENTITY_FEATURE)
      ? clientId
      : initialClientIdDependencyRef.current;
  if (
    knownCapabilities &&
    !knownCapabilities.features.includes(CLIENT_IDENTITY_FEATURE) &&
    legacyClientIdDependency
  ) {
    clientIdRef.current = getStableClientId(legacyClientIdDependency);
  }
  const setConnectionSynchronous = useCallback(
    (update: SetStateAction<DaemonConnectionState>) => {
      connectionRef.current = applyConnectionUpdate(
        connectionRef.current,
        update,
      );
      setConnection(update);
    },
    [],
  );
  useEffect(() => {
    if (!workspace?.capabilities) return;
    setConnection((current) =>
      current.capabilities === workspace.capabilities
        ? current
        : { ...current, capabilities: workspace.capabilities },
    );
  }, [workspace?.capabilities]);
  const noticeIdRef = useRef(0);
  const [notices, setNotices] = useState<DaemonSessionNotice[]>([]);
  const addNotice = useCallback<AddDaemonSessionNotice>((input) => {
    const notice: DaemonSessionNotice = {
      ...input,
      id: input.id ?? `daemon-notice-${Date.now()}-${++noticeIdRef.current}`,
      createdAt: input.createdAt ?? Date.now(),
    };
    setNotices((current) =>
      current.some((existing) => existing.id === notice.id)
        ? current
        : [...current.slice(-49), notice],
    );
    return notice;
  }, []);
  const dismissNotice = useCallback((id: string) => {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);
  const clearNotices = useCallback(() => {
    setNotices([]);
  }, []);
  const noticesValue = useMemo<SessionNoticesValue>(
    () => ({
      notices,
      dismissNotice,
      clearNotices,
    }),
    [clearNotices, dismissNotice, notices],
  );
  const [workspaceEventSignals, setWorkspaceEventSignals] =
    useState<DaemonWorkspaceEventSignals>(INITIAL_WORKSPACE_EVENT_SIGNALS);

  useEffect(() => {
    let observed = store.getBlockChangeSummary?.();
    const observe = () => {
      const next = store.getBlockChangeSummary?.();
      if (
        observed &&
        next &&
        observed.source === next.source &&
        observed.tailAppendBarrierRevision === next.tailAppendBarrierRevision
      ) {
        observed = next;
        return;
      }
      observed = next;
      turnNavigationStore.observeLiveBlocks(store.getSnapshot().blocks);
    };
    turnNavigationStore.observeLiveBlocks(store.getSnapshot().blocks);
    return store.subscribe(observe);
  }, [store, turnNavigationStore]);

  const materializeNavigationTranscriptEvents = useCallback(
    (
      events: readonly DaemonEvent[],
      nextBlockOrdinal: number,
      excludedRecordIds: ReadonlySet<string>,
    ) => {
      const activeSession = sessionRef.current;
      if (!activeSession) {
        throw new Error('Session changed before transcript materialization');
      }
      const isolatedStore = createDaemonTranscriptStore({
        nextOrdinal: nextBlockOrdinal,
        maxBlocks: Number.MAX_SAFE_INTEGER,
        maxRetainedBytes: Number.MAX_SAFE_INTEGER,
        retainSubagentBlocks: subagentTranscriptModeRef.current === 'full',
      });
      const replayOpts = {
        ...eventOptionsRef.current,
        suppressOwnUserEcho: false,
        replayToolTiming: createReplayToolTiming(),
      };
      const uiEvents: DaemonUiEvent[] = [];
      const encounteredRecordIds = new Set<string>();
      const appendFreshEvent = (event: DaemonUiEvent) => {
        for (const recordId of event.sourceRecordIds ?? []) {
          encounteredRecordIds.add(recordId);
        }
        if (
          !event.sourceRecordIds?.some((recordId) =>
            excludedRecordIds.has(recordId),
          )
        ) {
          uiEvents.push(event);
        }
      };
      for (const event of events) {
        try {
          const normalized = filterDaemonUiEventsForTranscript(
            event,
            normalizeAndFilterEvent(
              event,
              activeSession.clientId,
              replayOpts,
              setConnection,
              { updateConnection: false, suppressLog: true },
            ),
            addNotice,
            dismissNotice,
            { hideHistoryTruncation: true, suppressSideEffects: true },
          );
          const queuedOnlyTerminal = isQueuedOnlyTerminalEvent(event);
          const projected = queuedOnlyTerminal
            ? []
            : subagentTranscriptModeRef.current === 'summary'
              ? projectMainTranscriptEvents(normalized)
              : normalized;
          for (const uiEvent of projected) appendFreshEvent(uiEvent);
          if (!queuedOnlyTerminal) {
            if (event.type === 'turn_complete') {
              const stopReason =
                (event.data as DaemonTurnCompleteData | undefined)
                  ?.stopReason ?? 'end_turn';
              appendFreshEvent(assistantDoneFromTurnEvent(event, stopReason));
            } else if (event.type === 'turn_error') {
              appendFreshEvent(assistantDoneFromTurnEvent(event, 'error'));
            }
          }
        } catch (error) {
          console.warn(
            '[DaemonSessionProvider] Skipped malformed navigation history event',
            error,
          );
        }
      }
      isolatedStore.dispatch(uiEvents);
      const state = isolatedStore.getSnapshot();
      return {
        blocks: state.blocks,
        nextBlockOrdinal: state.nextOrdinal,
        encounteredRecordIds: [...encounteredRecordIds],
      };
    },
    [addNotice, dismissNotice],
  );

  const turnNavigationSupported =
    knownCapabilities?.features.includes(SESSION_TURN_NAVIGATION_FEATURE) ??
    false;
  const awaitingInitialHistory =
    transcriptHistoryRef.current.sessionId === connection.sessionId &&
    transcriptHistoryRef.current.initialPage === 'pending';
  useEffect(() => {
    const navigationSession = {
      sessionId: connection.sessionId,
      supported: turnNavigationSupported,
      skipInitialRefresh: connection.freshEmptySession === true,
    };
    const activeSession = sessionRef.current;
    const connectedSession =
      connection.status === 'connected' &&
      !awaitingInitialHistory &&
      activeSession?.sessionId === connection.sessionId
        ? activeSession
        : undefined;
    if (!connectedSession || !turnNavigationSupported) {
      turnNavigationStore.configure(navigationSession);
      return;
    }
    if (turnNavigationStore.getSnapshot().sessionId !== connection.sessionId) {
      turnNavigationStore.configure(navigationSession);
    }
    // A same-session reload can finish after its turn-index refresh.
    if (connection.loadingTranscript) return;
    const configureTurnNavigation = () => {
      if (sessionRef.current !== connectedSession) return;
      turnNavigationStore.configure({
        ...navigationSession,
        client: createTurnNavigationClient(
          connectedSession,
          () => subagentTranscriptModeRef.current === 'summary',
          materializeNavigationTranscriptEvents,
        ),
      });
    };
    if (typeof requestAnimationFrame !== 'function') {
      configureTurnNavigation();
      return;
    }
    // Let the replay commit paint before an auxiliary request competes with it.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(configureTurnNavigation);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    awaitingInitialHistory,
    connection.freshEmptySession,
    connection.loadingTranscript,
    connection.sessionId,
    connection.status,
    materializeNavigationTranscriptEvents,
    turnNavigationStore,
    turnNavigationSupported,
  ]);
  const hasCurrentSessionActivePromptRef = useRef<() => boolean>(() => false);
  const settleCurrentSessionRestoredPromptRef = useRef<() => boolean>(
    () => false,
  );
  // Apply the buffered transcript batch from outside the connect closure. The
  // action layer must settle against a committed store, not one that is still
  // 16ms behind (#9487).
  const flushCurrentTranscriptRef = useRef<() => void>(() => {});
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingLoad = pendingSessionLoadRef.current;
      if (pendingLoad) {
        detachPendingRestoredSession(pendingLoad);
        if (pendingLoad.timeout !== undefined)
          clearTimeout(pendingLoad.timeout);
        pendingLoad.reject(
          new DOMException('Session provider unmounted', 'AbortError'),
        );
        pendingSessionLoadRef.current = undefined;
      }
      liveJournalRepairRef.current?.controller?.abort();
      liveJournalRepairRef.current = undefined;
      tryLiveJournalRepairRef.current = undefined;
    };
  }, []);

  const runtimeStoppedOwnerRef = useRef<string | undefined>(undefined);
  const sessionEffectContext = restoreSessionContext ?? resolvedSessionContext;

  useEffect(() => {
    if (!autoConnect || teardownRef.current.pageHidden) return undefined;
    const runtimeStopOwner = JSON.stringify([
      resolvedBaseUrl,
      sessionContextKey(sessionEffectContext),
      restoreSessionId,
      restoreSessionNonce,
      attachSessionNonce,
      newSessionNonce,
    ]);
    if (runtimeStoppedOwnerRef.current === runtimeStopOwner) return undefined;
    runtimeStoppedOwnerRef.current = undefined;
    if (
      connectionRef.current.runtimeStopped ||
      connectionRef.current.capacityRecovery
    ) {
      setConnectionSynchronous((current) => ({
        ...current,
        runtimeStopped: false,
        runtimeStopPersistenceUnconfirmed: false,
        capacityRecovery: undefined,
      }));
    }
    if (sessionContextResolutionError) {
      setConnectionSynchronous((current) => ({
        ...current,
        status: 'error',
        error: sessionContextResolutionError,
        transcriptTooLarge: undefined,
      }));
      return undefined;
    }
    if (sessionEffectContext) {
      activeSessionContextRef.current = sessionEffectContext;
    }
    if (!workspaceClientRef.current && !resolvedBaseUrl) {
      setConnection({
        status: 'error',
        error:
          'DaemonSessionProvider requires a baseUrl prop or an ancestor DaemonWorkspaceProvider.',
      });
      return undefined;
    }
    const abort = new AbortController();
    const teardown = teardownRef.current;
    teardown.effectAbort = abort;
    let disposed = false;
    const preservingTranscriptDuringLoad =
      restoreMode === 'load' &&
      restoreSessionId !== undefined &&
      restoreSessionId === sessionRef.current?.sessionId &&
      sessionRef.current === skipNextCleanupDetachSessionRef.current;
    const effectPendingSessionLoad = pendingSessionLoadRef.current;
    const adapterOwnedSessions = adapterOwnedSessionsRef.current;
    const inFlight = createInFlightSessionGuard(
      teardown,
      adapterOwnedSessions,
      {
        baseUrl: resolvedBaseUrl,
        token: resolvedToken,
        fetch: teardown.fetch,
      },
    );
    let runnerSession = sessionRef.current;
    let runnerClient: DaemonClient | undefined;
    let generatedUiSubscriptionOwner: DaemonSessionClient | undefined;
    let unsubscribeGeneratedUiRevocation: (() => void) | undefined;

    // ── Batched transcript dispatch ────────────────────────────────
    // The live SSE loop dispatches transcript events through this batcher
    // instead of one `store.dispatch` per event. Each dispatch costs O(B) in
    // the reducer (block-array copy in `takeBlocksOwnership` + freeze), so a
    // burst of E buffered events draining at once — e.g. the stream catching
    // up when the tab returns from being hidden — is O(E×B) and can freeze the
    // main thread for minutes on a large transcript. Coalescing into one
    // dispatch per macrotask makes a burst O(B) once.
    //
    // The flush MUST be a macrotask (setTimeout), not a microtask: `for await`
    // drains already-buffered events back-to-back via microtasks, so a
    // microtask flush would run between every event and never coalesce. A
    // macrotask only runs once the generator blocks on a genuinely new network
    // event. Holding the batch for one frame also coalesces steady streaming:
    // copying a 50k-block immutable snapshot once per token otherwise consumes
    // the main thread before the render throttle can help. Control and terminal
    // paths call flushTranscriptSync below, so ordering and completion are not
    // delayed by the window.
    let pendingTranscriptEvents: DaemonUiEvent[] = [];
    let transcriptFlushTimer: ReturnType<typeof setTimeout> | undefined;
    const runTranscriptFlush = (force = false) => {
      transcriptFlushTimer = undefined;
      if (pendingTranscriptEvents.length === 0) return;
      if (
        !force &&
        runnerSession !== undefined &&
        sessionRef.current !== runnerSession
      ) {
        pendingTranscriptEvents = [];
        return;
      }
      const batch = pendingTranscriptEvents;
      pendingTranscriptEvents = [];
      // Swallow a reducer throw (log it) so it cannot escape as an uncaught
      // timer error or — via flushTranscriptSync — abort the catch block's
      // error recovery and the unmount cleanup.
      try {
        store.dispatch(batch);
      } catch (error) {
        console.error(
          '[DaemonSessionProvider] batched transcript dispatch failed',
          { eventCount: batch.length, error },
        );
      }
    };
    const cancelTranscriptFlush = () => {
      if (transcriptFlushTimer === undefined) return;
      clearTimeout(transcriptFlushTimer);
      transcriptFlushTimer = undefined;
    };
    const enqueueTranscriptEvents = (events: DaemonUiEvent[]) => {
      if (events.length === 0) return;
      for (const event of events) pendingTranscriptEvents.push(event);
      if (transcriptFlushTimer === undefined) {
        transcriptFlushTimer = setTimeout(
          runTranscriptFlush,
          TRANSCRIPT_DISPATCH_BATCH_MS,
        );
      }
    };
    // Apply buffered transcript events immediately. Called before any control
    // interaction that reads the store or dispatches a control event, so the
    // buffered content stays correctly ordered ahead of it.
    const flushTranscriptSync = () => {
      cancelTranscriptFlush();
      runTranscriptFlush(true);
    };
    flushCurrentTranscriptRef.current = flushTranscriptSync;
    const dispatchTranscriptNow = (events: DaemonUiEvent | DaemonUiEvent[]) => {
      flushTranscriptSync();
      store.dispatch(events);
    };
    // Drop buffered events. Used before `store.reset()`: pending events belong
    // to the epoch the reset is discarding, so flushing them would be wrong.
    const clearPendingTranscriptEvents = () => {
      cancelTranscriptFlush();
      pendingTranscriptEvents = [];
    };
    const tryLiveJournalRepair = () => {
      if (disposed || abort.signal.aborted) return;
      const repair = liveJournalRepairRef.current;
      if (
        !repair ||
        repair.attempted ||
        !repair.terminalSeen ||
        pendingSessionLoadRef.current ||
        transcriptHistoryRef.current.loading ||
        sessionRef.current?.sessionId !== repair.sessionId ||
        hasCurrentSessionActivePromptRef.current()
      ) {
        return;
      }
      const reload = repairReloadRef.current;
      if (!reload) return;
      repair.attempted = true;
      const controller = new AbortController();
      repair.controller = controller;
      void reload(controller.signal, { replaySource: 'memory' }).catch(
        (error: unknown) => {
          if (liveJournalRepairRef.current !== repair) return;
          addNotice({
            id: `daemon.live_journal_repair.failed:${repair.target.signature}`,
            severity: 'warning',
            category: 'connection',
            operation: 'load_session',
            code: 'daemon.live_journal_repair.failed',
            message:
              'Could not restore the complete turn. The retained replay remains visible.',
            debugMessage:
              error instanceof Error ? error.message : String(error),
            recoverable: true,
          });
          liveJournalRepairRef.current = undefined;
        },
      );
    };
    tryLiveJournalRepairRef.current = tryLiveJournalRepair;

    const run = async () => {
      // Let StrictMode discard its first effect before starting a session load.
      if (!runnerSession) {
        await Promise.resolve();
        if (disposed) return;
      }
      const client = resolveSessionClient();
      runnerClient = client;
      activeDaemonClientRef.current = client;
      let session: DaemonSessionClient | undefined;
      let capabilities:
        | Awaited<ReturnType<DaemonClient['capabilities']>>
        | undefined;
      let reconnectSessionId = restoreSessionId;
      let shouldCreateFreshSession =
        !manualSessionClearRef.current &&
        !restoreSessionId &&
        newSessionNonce > 0;
      let reconnectAttempt = 0;
      let retryablePayloadTooLargeAttempts = 0;
      let nextSseConnectReason: DaemonSseConnectReason | undefined;
      let nextMinStreamActivityAt: number | undefined;
      let resyncSnapshotPending = false;
      let skipMetadataRefresh = false;
      let standaloneCreateAttempted = false;
      let productContextFailure = false;
      let hasCurrentSessionActivePrompt = () => false;
      const getDaemonActivePrompt = (
        target: { workspaceCwd?: string; sessionId?: string } | undefined,
      ): boolean | undefined => {
        const state = daemonActivePromptRef.current;
        return state?.sessionId !== undefined &&
          target !== undefined &&
          state?.workspaceCwd === target.workspaceCwd &&
          state.sessionId === target.sessionId
          ? state.active
          : undefined;
      };
      // The one gate every non-terminal path asks before settling the pane to
      // idle. A settle is safe only when no prompt this browser is tracking is
      // still running AND the daemon is not reporting the turn in flight;
      // otherwise a transport hiccup or a quiet stretch inside a long tool call
      // reads as "turn finished" (#9487). Terminal events (turn_complete,
      // turn_error, prompt.cancelled) and lifecycle transitions do not ask —
      // they settle unconditionally, which is what makes them terminal.
      const maySettleToIdle = (
        target = session ?? sessionRef.current ?? connectionRef.current,
      ) => {
        const pendingLoad = pendingSessionLoadRef.current;
        if (
          pendingLoad?.reconcilePromptActivity &&
          pendingLoad.sessionId === target?.sessionId &&
          (pendingLoad.sessionContext?.kind !== 'workspace' ||
            pendingLoad.sessionContext.cwd === target?.workspaceCwd)
        ) {
          return false;
        }
        if (
          hasCurrentSessionActivePrompt() ||
          connectionRef.current.backgroundTurn
        )
          return false;
        if (getDaemonActivePrompt(target) === true) {
          // The counterpart to the settle breadcrumb in the action layer:
          // "the pane has said working for 40 minutes" is otherwise
          // indistinguishable from a genuinely long silent tool call.
          console.debug(
            '[DaemonSessionProvider] settle skipped: daemon reports the prompt in flight',
          );
          return false;
        }
        return true;
      };
      if (
        !restoreSessionId &&
        !reconnectSessionId &&
        !shouldCreateFreshSession &&
        (connectionRef.current.standaloneSession?.creationRecovery ||
          (manualSessionClearRef.current &&
            connectionRef.current.status === 'error'))
      ) {
        return;
      }
      // Set when the user explicitly deletes the session (server
      // publishes session_closed with reason 'client_close').
      // Reconnecting would auto-create a new session, undoing the
      // user's delete. Other session_closed reasons (idle_timeout,
      // last_client_detached) fall through to normal reconnect.
      let userDeletedSession = false;
      let workspaceRuntimeStopped = false;
      let stopPersistenceUnconfirmed = false;

      while (!disposed && !abort.signal.aborted) {
        try {
          if (availabilityRef.current) {
            await availabilityRef.current.waitUntilAvailable(abort.signal);
          }
        } catch {
          return;
        }
        if (disposed || abort.signal.aborted) return;
        const availabilityGeneration = availabilityRef.current?.getGeneration();
        const skipMetadataRefreshThisIteration = skipMetadataRefresh;
        skipMetadataRefresh = false;
        let metadataApplied = false;
        let loadingRequestedSession = false;
        const retained = retainedState.createRetainedWorktreeTracker(
          pendingSessionLoadIdRef,
          sessionRef,
          setConnection,
        );
        let generatedUiRestoreTarget:
          | { scopeId: string; sessionId: string }
          | undefined;
        let eventStream: SessionEventStreamHandle | undefined;
        let removeProviderAbortListener: (() => void) | undefined;
        let configStreamOwner: DaemonSessionClient | undefined;
        const clearEventStream = () => {
          removeProviderAbortListener?.();
          removeProviderAbortListener = undefined;
          clearSessionEventStream({
            eventStream,
            eventStreamRef,
            configStreamOwner,
            sessionRef,
            sessionConfigGeneration: sessionConfigGenerationRef.current,
            setConnection,
          });
        };
        try {
          // ── SSE Reconnection Strategy ────────────────────────────────
          //
          // Two reconnection paths depending on whether `session` survived
          // the previous iteration's error handler:
          //
          // PATH A — Incremental (session preserved, retriable errors):
          //   `session` is non-null → skip this entire `if (!session)` block
          //   → go straight to `activeSession.events()` which sends
          //   `Last-Event-ID` → daemon serves only missed events →
          //   store.dispatch() appends to existing blocks. No reset, no
          //   load(), minimal re-render.
          //
          // PATH B — Snapshot reload (session cleared, terminal/auth errors,
          //   ring eviction):
          //   `session` is null → enter this block → DaemonSessionClient
          //   .load() fetches compactedReplay + liveJournal → deferred
          //   store.reset() + store.dispatch(replayEvents) rebuilds the
          //   current bounded replay window in a single synchronous batch.
          //
          // The `needsStoreReset` flag defers store.reset() to avoid an
          // intermediate empty-blocks state that causes virtualizer
          // removeChild errors (see replay injection section below).
          // ─────────────────────────────────────────────────────────────
          let isSameSessionReconnect = false;
          let shouldInjectReplaySnapshot = false;
          let needsStoreReset = false;
          let attachedExistingSession = false;
          // Only populated when this attempt (re)loads the session: a reused
          // session object carries the snapshot from its original load, whose
          // usage may be older than the in-memory count.
          let replayUsage: ReturnType<typeof getReplayUsageSummary> = {};
          let repairingEpisode: LiveJournalRepairEpisode | undefined;
          let repairSuffix: LiveJournalRepairSuffix | undefined;
          if (!session) {
            const existingSession = sessionRef.current;
            const reusingContextErrorSession =
              existingSession !== undefined &&
              existingSession === contextErrorPreservedSessionRef.current &&
              restoreSessionId === existingSession.sessionId &&
              sessionContextKey(sessionEffectContext) ===
                sessionContextKey(
                  contextErrorPreservedProductContextRef.current,
                );
            if (
              existingSession &&
              ((!restoreSessionId &&
                !reconnectSessionId &&
                !shouldCreateFreshSession) ||
                reusingContextErrorSession)
            ) {
              session = existingSession;
              reconnectSessionId = existingSession.sessionId;
              lastSessionIdRef.current = existingSession.sessionId;
              attachedExistingSession = true;
              if (reusingContextErrorSession) {
                contextErrorPreservedSessionRef.current = undefined;
                contextErrorPreservedProductContextRef.current = undefined;
              }
            }
          }
          if (!session) {
            if (!preservingTranscriptDuringLoad) {
              setConnection((current) => ({
                ...current,
                status: 'connecting',
                worktreeRestoreCode: undefined,
                retainedWorktree: undefined,
                error: undefined,
                errorStatus: resolveConnectionErrorStatus(
                  undefined,
                  current.errorStatus,
                ),
              }));
            }
            const getWorkspaceCapabilities =
              workspaceGetCapabilitiesRef.current;
            const caps =
              workspaceCapabilitiesRef.current ??
              (getWorkspaceCapabilities
                ? await getWorkspaceCapabilities()
                : await client.capabilities());
            if (disposed || abort.signal.aborted) return;
            capabilities = caps;
            sessionCapabilitiesRef.current = caps;
            const historyPaginationSupported =
              Array.isArray(caps.features) &&
              caps.features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE);
            heartbeatSupportedRef.current =
              Array.isArray(caps.features) &&
              caps.features.includes('client_heartbeat');
            const legacyWorkspaceCwd =
              resolvedWorkspaceCwdRef.current ?? caps.workspaceCwd;
            const effectSessionContext =
              restoreSessionContext ??
              resolvedSessionContextRef.current ??
              (legacyWorkspaceCwd
                ? {
                    kind: 'workspace' as const,
                    cwd: legacyWorkspaceCwd,
                  }
                : undefined);
            let effectWorkspaceCwd: string | undefined;
            if (effectSessionContext?.kind === 'workspace') {
              effectWorkspaceCwd = effectSessionContext.cwd;
            } else if (effectSessionContext?.kind === 'live') {
              try {
                effectWorkspaceCwd = resolveLiveSessionWorkspaceCwd(caps);
              } catch (error) {
                productContextFailure = true;
                throw error;
              }
            }
            const workspaceScoped =
              effectSessionContext?.kind === 'workspace' ||
              effectSessionContext === undefined;
            activeSessionContextRef.current = effectSessionContext;
            activeWorkspaceCwdRef.current = effectWorkspaceCwd;
            const capabilityFeatures = Array.isArray(caps.features)
              ? caps.features
              : [];
            const canPreheatPrimaryWorkspace =
              workspaceScoped &&
              effectWorkspaceCwd === caps.workspaceCwd &&
              capabilityFeatures.includes(WORKSPACE_ACP_PREHEAT_FEATURE);
            const canReadPrimaryAcpStatus =
              canPreheatPrimaryWorkspace &&
              capabilityFeatures.includes(WORKSPACE_ACP_STATUS_FEATURE);
            const canUseSkillsConfigRuntime =
              workspaceScoped &&
              effectWorkspaceCwd !== undefined &&
              capabilityFeatures.includes(
                WORKSPACE_SKILLS_CONFIG_RUNTIME_FEATURE,
              );
            const skillsRuntimeClient =
              canUseSkillsConfigRuntime && effectWorkspaceCwd
                ? client.workspaceByCwd(effectWorkspaceCwd)
                : undefined;
            if (
              (shouldDeferInitialSessionCreation ||
                manualSessionClearRef.current) &&
              !restoreSessionId &&
              !reconnectSessionId &&
              !shouldCreateFreshSession
            ) {
              if (!workspaceScoped) {
                let standaloneOptions:
                  | DaemonStandaloneSessionOptions
                  | undefined;
                let standaloneOptionsError: string | undefined;
                if (
                  effectSessionContext?.kind === 'standalone' &&
                  capabilityFeatures.includes(
                    STANDALONE_SESSION_OPTIONS_CAPABILITY,
                  )
                ) {
                  try {
                    standaloneOptions =
                      await client.getStandaloneSessionOptions();
                    standaloneOptionsError =
                      extractStandaloneOptionsError(standaloneOptions);
                  } catch (error) {
                    standaloneOptionsError =
                      error instanceof Error ? error.message : String(error);
                    console.warn(
                      '[DaemonSessionProvider] standalone session options failed in deferred connect:',
                      error,
                    );
                  }
                }
                if (disposed || abort.signal.aborted) return;
                const providerModelStatus =
                  mapProviderStatus(standaloneOptions);
                const keepLoadedStandaloneCatalog =
                  Boolean(standaloneOptionsError) &&
                  providerModelStatus.models.length === 0;
                // The options request can outlive a first-prompt create: the
                // composer does not block while this branch is still
                // connecting, so the session may already be attached by the
                // time the response lands. Never publish over it.
                setConnection((current) =>
                  current.status === 'error' || current.sessionId
                    ? current
                    : {
                        ...clearNonWorkspaceSessionState(current),
                        status: 'connected',
                        sessionContext: effectSessionContext,
                        workspaceCwd: undefined,
                        standaloneSession: standaloneOptionsError
                          ? { optionsError: standaloneOptionsError }
                          : undefined,
                        gitBranch: undefined,
                        gitStatus: undefined,
                        commands: undefined,
                        skills: undefined,
                        ...(keepLoadedStandaloneCatalog
                          ? retainStandaloneDraftCatalog(current)
                          : {
                              models: standaloneOptions
                                ? providerModelStatus.models
                                : undefined,
                              currentModel: providerModelStatus.currentModel,
                              currentMode: providerModelStatus.currentMode,
                              contextWindow: providerModelStatus.contextWindow,
                            }),
                        providers: undefined,
                        newSessionPolicy: undefined,
                        capabilities: caps,
                        error: undefined,
                        errorStatus: undefined,
                      },
                );
                return;
              }
              // Prefetch skills for slash autocomplete before the first prompt.
              const [providerResult, skillsResult, acpStatusResult, gitResult] =
                await Promise.allSettled([
                  effectWorkspaceCwd && effectWorkspaceCwd !== caps.workspaceCwd
                    ? client
                        .workspaceByCwd(effectWorkspaceCwd)
                        .workspaceProviders()
                    : client.workspaceProviders(),
                  prefetchSkills
                    ? skillsRuntimeClient
                      ? skillsRuntimeClient.workspaceConfigSkills()
                      : client.workspaceSkills()
                    : Promise.resolve(undefined),
                  prefetchSkills &&
                  !canUseSkillsConfigRuntime &&
                  canReadPrimaryAcpStatus
                    ? client.workspaceAcpStatus()
                    : Promise.resolve(undefined),
                  prefetchGitBranch
                    ? effectWorkspaceCwd
                      ? client.workspaceByCwd(effectWorkspaceCwd).workspaceGit()
                      : client.workspaceGit()
                    : Promise.resolve(undefined),
                ]);
              if (disposed || abort.signal.aborted) return;
              if (providerResult.status === 'rejected') {
                console.warn(
                  '[DaemonSessionProvider] workspaceProviders failed in deferred connect:',
                  providerResult.reason,
                );
              }
              if (skillsResult.status === 'rejected') {
                console.warn(
                  '[DaemonSessionProvider] workspaceSkills failed in deferred connect:',
                  skillsResult.reason,
                );
              }
              if (
                canReadPrimaryAcpStatus &&
                acpStatusResult.status === 'rejected'
              ) {
                console.warn(
                  '[DaemonSessionProvider] workspaceAcpStatus failed in deferred connect:',
                  acpStatusResult.reason,
                );
              }
              const providers =
                providerResult.status === 'fulfilled'
                  ? providerResult.value
                  : undefined;
              const providerModelStatus = mapProviderStatus(providers);
              const welcomeCurrentModel =
                providerModelStatus.policyModel ??
                providerModelStatus.currentModel;
              const welcomeContextWindow =
                providerModelStatus.policyModel !== undefined
                  ? (providerModelStatus.models.find(
                      (model) => model.id === providerModelStatus.policyModel,
                    )?.contextWindow ?? providerModelStatus.contextWindow)
                  : providerModelStatus.contextWindow;
              const {
                commands: deferredSkillCommands,
                skills: deferredSkills,
              } = mapWorkspaceSkills(
                skillsResult.status === 'fulfilled'
                  ? skillsResult.value
                  : undefined,
              );
              const preserveClearedSessionCommands =
                connectionRef.current.workspaceCwd === effectWorkspaceCwd &&
                (skillsResult.status === 'rejected' ||
                  (manualSessionClearRef.current &&
                    deferredSkillCommands.length === 0));
              setConnection((current) => ({
                ...current,
                status: 'connected',
                sessionContext: effectSessionContext,
                workspaceCwd: effectWorkspaceCwd,
                standaloneSession: undefined,
                gitBranch:
                  !prefetchGitBranch &&
                  current.workspaceCwd === effectWorkspaceCwd
                    ? current.gitBranch
                    : gitResult.status === 'fulfilled'
                      ? (gitResult.value?.branch ?? undefined)
                      : undefined,
                models: providerModelStatus.models,
                currentModel: welcomeCurrentModel,
                newSessionPolicy: providerModelStatus.newSessionPolicy,
                currentMode: providerModelStatus.currentMode,
                contextWindow: welcomeContextWindow,
                providers,
                capabilities: caps,
                commands: preserveClearedSessionCommands
                  ? current.commands
                  : !prefetchSkills || skillsResult.status === 'rejected'
                    ? undefined
                    : deferredSkillCommands,
                skills: preserveClearedSessionCommands
                  ? current.skills
                  : !prefetchSkills || skillsResult.status === 'rejected'
                    ? undefined
                    : deferredSkills,
              }));
              if (prefetchSkills && skillsRuntimeClient) {
                void (async () => {
                  try {
                    const runtime = await skillsRuntimeClient.ensureRuntime();
                    const refreshed = await loadReadyWorkspaceSkills(
                      skillsRuntimeClient,
                      runtime,
                      () =>
                        disposed ||
                        abort.signal.aborted ||
                        connectionRef.current.sessionId !== undefined,
                    );
                    if (!refreshed) return;
                    const { commands, skills: refreshedSkills } =
                      mapWorkspaceSkills(refreshed);
                    setConnection((current) =>
                      current.sessionId
                        ? current
                        : { ...current, commands, skills: refreshedSkills },
                    );
                  } catch (error) {
                    console.warn(
                      '[DaemonSessionProvider] workspace Skills runtime preparation failed:',
                      error,
                    );
                  }
                })();
              } else if (
                prefetchSkills &&
                canPreheatPrimaryWorkspace &&
                !(
                  acpStatusResult.status === 'fulfilled' &&
                  acpStatusResult.value?.channelLive === true
                ) &&
                !workspaceAcpPreheatInFlightRef.current
              ) {
                workspaceAcpPreheatInFlightRef.current = true;
                void (async () => {
                  try {
                    const preheat = await client.workspaceAcpPreheat(5_000);
                    if (
                      disposed ||
                      abort.signal.aborted ||
                      !preheat.ready ||
                      connectionRef.current.sessionId
                    ) {
                      return;
                    }
                    const refreshed = await client.workspaceSkills();
                    if (
                      disposed ||
                      abort.signal.aborted ||
                      connectionRef.current.sessionId
                    ) {
                      return;
                    }
                    const { commands, skills } = mapWorkspaceSkills(refreshed);
                    setConnection((current) =>
                      current.sessionId
                        ? current
                        : { ...current, commands, skills },
                    );
                  } catch (error) {
                    console.warn(
                      '[DaemonSessionProvider] ACP preheat for workspace skills failed:',
                      error,
                    );
                  } finally {
                    workspaceAcpPreheatInFlightRef.current = false;
                  }
                })();
              }
              return;
            }
            const targetSessionId = restoreSessionId ?? reconnectSessionId;
            const requestClientId = legacyClientIdDependency
              ? clientIdRef.current
              : getStableClientId(undefined, targetSessionId);
            const legacyClientRebind =
              targetSessionId !== undefined &&
              targetSessionId === connectionRef.current.sessionId &&
              connectionRef.current.clientId !== undefined &&
              requestClientId !== connectionRef.current.clientId;
            const shouldResumeRequestedSession =
              Boolean(restoreSessionId) &&
              restoreMode === 'resume' &&
              !legacyClientRebind;
            loadingRequestedSession = Boolean(restoreSessionId);
            if (targetSessionId && !preservingTranscriptDuringLoad) {
              setConnection((current) => ({
                ...current,
                sessionId: targetSessionId,
                retryStatus: undefined,
                error: undefined,
                errorStatus: undefined,
                missingSession: false,
                sessionArchived: undefined,
                transcriptTooLarge: retainTranscriptTooLarge(
                  current.transcriptTooLarge,
                  targetSessionId,
                ),
                loadingTranscript: true,
              }));
            }
            const currentPendingLoad = pendingSessionLoadRef.current;
            const attemptedLoad =
              currentPendingLoad !== undefined &&
              currentPendingLoad.sessionId === targetSessionId &&
              restoreSessionContextMatches(
                currentPendingLoad.sessionContext,
                effectSessionContext,
              )
                ? currentPendingLoad
                : undefined;
            const restoreRequestTimeoutMs =
              attemptedLoad?.requestTimeoutMs ??
              resolveSessionRestoreTimeouts(capabilities).requestTimeoutMs;
            const restoreRequest = {
              timeoutMs: restoreRequestTimeoutMs,
              workspaceGeneration: workspaceGenerationRef.current,
              // Workspace restores only: the standalone request type omits
              // source attribution, and the daemon applies it solely when the
              // restored session has none persisted (legacy upgrade path).
              ...(effectSessionContext?.kind !== 'standalone' &&
              sessionSourceTypeRef.current !== undefined
                ? { sourceType: sessionSourceTypeRef.current }
                : {}),
              ...(!shouldResumeRequestedSession &&
              subagentTranscriptModeRef.current === 'summary'
                ? {
                    liveReplayMode: 'summary' as const,
                    compactedReplayMode: 'summary' as const,
                  }
                : {}),
              ...(historyPaginationSupported &&
              (!restoreSessionId || restoreMode === 'load') &&
              attemptedLoad?.replaySource !== 'memory' &&
              historyPageSizeRef.current !== undefined
                ? { historyPageSize: historyPageSizeRef.current }
                : {}),
            };
            let nextSession: DaemonSessionClient;
            const suppliedSession =
              restoreSessionId &&
              effectSessionContext?.kind !== 'standalone' &&
              !shouldResumeRequestedSession
                ? takePendingRestoredSession(attemptedLoad)
                : undefined;
            if (targetSessionId && effectSessionContext?.kind === 'workspace') {
              const scope = resolveGeneratedUiScope(effectWorkspaceCwd);
              if (scope) {
                generatedUiRestoreTarget = {
                  scopeId: scope.id,
                  sessionId: targetSessionId,
                };
              }
            }
            const workspaceAdapter =
              effectSessionContext?.kind === 'workspace' &&
              sessionAdapterRef.current?.supportsWorkspace
                ? sessionAdapterRef.current
                : undefined;
            if (suppliedSession) {
              nextSession = suppliedSession;
            } else if (targetSessionId) {
              const standalone = effectSessionContext?.kind === 'standalone';
              const standaloneAdapter = standalone
                ? sessionAdapterRef.current
                : undefined;
              // A revisit must not race the restore's archive lock or its stale client detach.
              const released = restoring.pending(
                client,
                effectSessionContext,
                targetSessionId,
              );
              if (released) {
                clearTimeout(attemptedLoad?.timeout);
                await released;
                if (
                  disposed ||
                  abort.signal.aborted ||
                  (attemptedLoad &&
                    pendingSessionLoadRef.current !== attemptedLoad)
                )
                  return;
                attemptedLoad?.restartWatchdog?.();
              }
              retained.track(effectSessionContext, targetSessionId);
              if (workspaceAdapter && effectWorkspaceCwd) {
                nextSession = await workspaceAdapter.load(
                  client,
                  targetSessionId,
                  {
                    ...restoreRequest,
                    workspaceCwd: effectWorkspaceCwd,
                    signal: abort.signal,
                    ...(shouldResumeRequestedSession ? { resume: true } : {}),
                  },
                  requestClientId,
                  DaemonSessionClient,
                );
                requireWorkspaceSession(
                  nextSession,
                  effectWorkspaceCwd,
                  targetSessionId,
                );
              } else if (standaloneAdapter) {
                nextSession = await standaloneAdapter.load(
                  client,
                  targetSessionId,
                  restoreRequest,
                  requestClientId,
                  DaemonSessionClient,
                );
              } else {
                const method = standalone
                  ? shouldResumeRequestedSession
                    ? 'resumeStandalone'
                    : 'loadStandalone'
                  : shouldResumeRequestedSession
                    ? 'resume'
                    : 'load';
                nextSession = await DaemonSessionClient[method](
                  client,
                  targetSessionId,
                  standalone
                    ? restoreRequest
                    : { ...restoreRequest, workspaceCwd: effectWorkspaceCwd },
                  requestClientId,
                );
              }
              retained.clear();
              if (
                standaloneAdapter ||
                (workspaceAdapter && effectWorkspaceCwd)
              ) {
                adapterOwnedSessions.add(nextSession);
                inFlight.set(nextSession);
                await nextSession.hydrateReplaySnapshot(abort.signal);
              }
            } else if (effectSessionContext?.kind === 'standalone') {
              standaloneCreateAttempted = true;
              const createOptions: CreateStandaloneSessionOptions = {
                ...(modelServiceId !== undefined ? { modelServiceId } : {}),
                ...(createSessionRequestRef.current?.approvalMode !== undefined
                  ? {
                      approvalMode: resolveStandaloneApprovalMode(
                        createSessionRequestRef.current.approvalMode,
                      ),
                    }
                  : {}),
              };
              const adapter = sessionAdapterRef.current;
              nextSession = adapter
                ? await adapter.create(
                    client,
                    createOptions,
                    DaemonSessionClient,
                  )
                : await DaemonSessionClient.createStandalone(
                    client,
                    createOptions,
                  );
              if (adapter) adapterOwnedSessions.add(nextSession);
              standaloneCreateAttempted = false;
              freshSession.markIfFresh(nextSession);
            } else {
              if (effectSessionContext?.kind === 'live') {
                productContextFailure = true;
                throw new Error('Live session context does not support create');
              }
              // Reconnecting must not repeat an adapter write whose outcome is unknown.
              productContextFailure = Boolean(workspaceAdapter);
              nextSession = await createWorkspaceSession(
                client,
                {
                  ...(workspaceAdapter
                    ? createSessionRequestRef.current
                    : undefined),
                  ...(modelServiceId !== undefined ? { modelServiceId } : {}),
                  ...(shouldCreateFreshSession
                    ? { sessionScope: 'thread' as const }
                    : sessionScope !== undefined
                      ? { sessionScope }
                      : {}),
                  workspaceCwd: effectWorkspaceCwd,
                },
                requestClientId,
              );
              productContextFailure = false;
              freshSession.markIfFresh(nextSession);
            }
            loadingRequestedSession = false;
            inFlight.set(nextSession);
            if (!legacyClientIdDependency && nextSession.clientId) {
              clientIdRef.current = nextSession.clientId;
              persistStableClientId(
                nextSession.clientId,
                nextSession.sessionId,
              );
            }
            if (disposed || abort.signal.aborted) {
              inFlight.release(nextSession);
              return;
            }
            // A tail refresh may finish after the reader leaves the bottom or
            // after its action times out. Undo that new attachment and keep the
            // old session rather than committing a now-unwanted snapshot.
            if (
              preservingTranscriptDuringLoad &&
              attemptedLoad?.sessionId === nextSession.sessionId &&
              (attemptedLoad.signal?.aborted ||
                pendingSessionLoadRef.current !== attemptedLoad)
            ) {
              const previousSession = sessionRef.current;
              if (
                inFlight.take(nextSession) &&
                nextSession !== previousSession
              ) {
                await nextSession.detach().catch((error: unknown) => {
                  console.warn(
                    '[DaemonSessionProvider] detach cancelled reload failed:',
                    error,
                  );
                });
              }
              if (pendingSessionLoadRef.current === attemptedLoad) {
                pendingSessionLoadRef.current = undefined;
                if (attemptedLoad.timeout !== undefined) {
                  clearTimeout(attemptedLoad.timeout);
                }
                attemptedLoad.reject(
                  new DOMException('Session load cancelled', 'AbortError'),
                );
              }
              if (skipNextCleanupDetachSessionRef.current === previousSession) {
                skipNextCleanupDetachSessionRef.current = undefined;
              }
              loadingRequestedSession = false;
              if (previousSession?.sessionId === nextSession.sessionId) {
                session = previousSession;
                reconnectSessionId = previousSession.sessionId;
                reconnectAttempt = 0;
                skipMetadataRefresh = true;
                continue;
              }
              return;
            }
            if (
              attemptedLoad?.reconcilePromptActivity &&
              getDaemonActivePrompt(nextSession) !== false
            ) {
              daemonActivePromptRef.current = undefined;
            }
            if (attemptedLoad?.replaySource === 'memory') {
              const episode = liveJournalRepairRef.current;
              const freshReplayEvents = [
                ...nextSession.replaySnapshot.compactedReplay,
                ...nextSession.replaySnapshot.liveJournal,
              ];
              const suffix = episode
                ? findLiveJournalRepairSuffix(
                    freshReplayEvents,
                    episode.target.promptId,
                  )
                : undefined;
              if (
                !episode ||
                episode.sessionId !== nextSession.sessionId ||
                nextSession.replayDegraded === true ||
                !suffix
              ) {
                const previousSession = sessionRef.current;
                if (
                  inFlight.take(nextSession) &&
                  nextSession !== previousSession
                ) {
                  await nextSession.detach().catch((error: unknown) => {
                    console.warn(
                      '[DaemonSessionProvider] detach rejected repair load failed:',
                      error,
                    );
                  });
                }
                if (pendingSessionLoadRef.current === attemptedLoad) {
                  pendingSessionLoadRef.current = undefined;
                  if (attemptedLoad.timeout !== undefined) {
                    clearTimeout(attemptedLoad.timeout);
                  }
                  attemptedLoad.reject(
                    new Error(
                      nextSession.replayDegraded === true
                        ? 'Fresh replay is degraded'
                        : 'Fresh replay does not contain the complete target turn',
                    ),
                  );
                }
                if (
                  skipNextCleanupDetachSessionRef.current === previousSession
                ) {
                  skipNextCleanupDetachSessionRef.current = undefined;
                }
                if (previousSession?.sessionId === nextSession.sessionId) {
                  session = previousSession;
                  reconnectSessionId = previousSession.sessionId;
                  reconnectAttempt = 0;
                  skipMetadataRefresh = true;
                  continue;
                }
                return;
              }
              repairingEpisode = episode;
              repairSuffix = suffix;
            }
            const previousSessionId = lastSessionIdRef.current;
            if (previousSessionId !== nextSession.sessionId) {
              clearNotices();
            }
            // Commit the load-embedded artifact snapshot in its own render
            // before the replay injects, so the session-level header entry
            // paints ahead of the conversation body. Only the artifact fields
            // are touched; catchingUp and the rest of the connection state are
            // left to the existing replay/attach logic below.
            if (nextSession.restoredArtifacts !== undefined) {
              flushSync(() => {
                setConnection((current) => ({
                  ...current,
                  sessionId: nextSession.sessionId,
                  restoredArtifacts: nextSession.restoredArtifacts,
                  restoredArtifactsSessionId: nextSession.sessionId,
                  // Authoritative data landed; the click-time hint is retired.
                  artifactCountHint: undefined,
                  artifactCountHintSessionId: undefined,
                }));
              });
            }
            // Defer store.reset() until right before replay dispatch
            // (after the await below) so that reset + dispatch share a
            // single queueMicrotask notification. Without deferral, the
            // microtask fires during the await and React sees an
            // intermediate empty-blocks state, which causes removeChild
            // errors in the virtualizer.
            if (
              previousSessionId !== undefined &&
              nextSession.sessionId !== previousSessionId
            ) {
              setPromptStatus('idle');
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              // Do not reset daemonActivePromptRef here: the bridge may have
              // already published authority for the target while it was
              // loading. Owner matching below prevents the previous session's
              // value from leaking into the new one (#9487).
              needsStoreReset = true;
            } else if (previousSessionId !== undefined) {
              const replaySnapshotEventCount =
                nextSession.replaySnapshot.compactedReplay.length +
                nextSession.replaySnapshot.liveJournal.length;
              if (replaySnapshotEventCount > 0 || resyncSnapshotPending) {
                // Rebuilding the transcript store is not a turn boundary. The
                // episode-start updater below can only preserve a state this
                // reset has not already flattened, so an observer pane whose
                // ring-evicted reload carries a replay snapshot would lose the
                // indicator for the rest of the turn (#9487).
                if (maySettleToIdle(nextSession)) setPromptStatus('idle');
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                needsStoreReset = true;
              } else {
                store.dispatch({
                  type: 'assistant.done',
                  reason: 'reconnected',
                });
                if (store.getSnapshot().awaitingResync) {
                  store.clearAwaitingResync();
                }
              }
            }
            resyncSnapshotPending = false;
            isSameSessionReconnect =
              previousSessionId !== undefined &&
              previousSessionId === nextSession.sessionId;
            shouldInjectReplaySnapshot =
              nextSession.replaySnapshot.compactedReplay.length > 0 ||
              nextSession.replaySnapshot.liveJournal.length > 0;
            const replayEvents = [
              ...nextSession.replaySnapshot.compactedReplay,
              ...nextSession.replaySnapshot.liveJournal,
            ];
            replayUsage = getReplayUsageSummary(replayEvents);
            if (disposed || abort.signal.aborted) {
              inFlight.release(nextSession);
              return;
            }
            inFlight.take(nextSession);
            session = nextSession;
            reconnectSessionId = session.sessionId;
            shouldCreateFreshSession = false;
            lastSessionIdRef.current = session.sessionId;
            sessionRef.current = session;
          }

          const activeSession = session;
          const activeStandaloneState = getStandaloneConnectionState(
            activeSession.session,
          );
          const activeProductSessionContext =
            activeStandaloneState !== undefined ||
            isStandaloneDaemonSession(activeSession.session) ||
            activeSessionContextRef.current?.kind === 'standalone'
              ? ({ kind: 'standalone' } as const)
              : activeSessionContextRef.current?.kind === 'live'
                ? activeSessionContextRef.current
                : daemonClientSessionContext(activeSession);
          if (!activeProductSessionContext) {
            throw new Error(
              'The session did not identify its workspace or standalone context',
            );
          }
          turnNotifications.remember(
            activeSession,
            activeProductSessionContext,
          );
          turnNotifications.activate(activeSession);
          const followupScope = followupOwner(
            resolvedBaseUrl,
            resolvedToken,
            sessionContextKey(activeProductSessionContext),
            activeSession.sessionId,
          );
          const activeWorkspaceScoped =
            activeProductSessionContext.kind === 'workspace';
          if (activeWorkspaceScoped) {
            confirmedGeneratedUiWorkspace.current = {
              provider: generatedUiProviderRef.current,
              requestedCwd: activeWorkspaceCwdRef.current,
              cwd: activeProductSessionContext.cwd,
            };
          }
          // Buffered SSE events can arrive before the connected render binds
          // this session. Never assign a different workspace's current scope.
          if (
            activeWorkspaceScoped &&
            !generatedUiSessionScopes.current.has(activeSession)
          ) {
            const scope = resolveGeneratedUiScope(activeSession.workspaceCwd);
            if (scope) {
              generatedUiSessionScopes.current.set(activeSession, scope.id);
            }
          }
          if (generatedUiSubscriptionOwner !== activeSession) {
            unsubscribeGeneratedUiRevocation?.();
            generatedUiSubscriptionOwner = activeSession;
            unsubscribeGeneratedUiRevocation =
              activeSession.subscribeGeneratedUiRevocation?.((revision) => {
                const scope = resolveGeneratedUiScope(
                  activeSession.workspaceCwd,
                );
                if (
                  disposed ||
                  abort.signal.aborted ||
                  !activeWorkspaceScoped ||
                  sessionRef.current !== activeSession ||
                  !scope ||
                  generatedUiSessionScopes.current.get(activeSession) !==
                    scope.id ||
                  (generatedUiRevocations.current.get(activeSession) ?? 0) >=
                    revision
                )
                  return;
                generatedUiRevocations.current.set(activeSession, revision);
                invalidateGeneratedUi(activeSession, 'policy', null);
              });
          }
          if (runnerSession !== activeSession) {
            setConnectionSynchronous((current) => ({
              ...current,
              backgroundTurn:
                current.sessionId === activeSession.sessionId &&
                current.finishedBackgroundTurnId ===
                  activeSession.backgroundTurn?.turnId
                  ? undefined
                  : activeSession.backgroundTurn,
              backgroundTurnObservedAt: performance.now(),
              finishedBackgroundTurnId:
                current.sessionId === activeSession.sessionId
                  ? activeSession.backgroundTurn
                    ? current.finishedBackgroundTurnId
                    : (current.backgroundTurn?.turnId ??
                      current.finishedBackgroundTurnId)
                  : undefined,
            }));
          }
          runnerSession = activeSession;
          // Prompt activity is session state returned by /load. Surface it
          // immediately so a refreshed page shows the running state without
          // waiting for auxiliary data such as providers, commands, or context.
          //
          // `activePromptsRef` only tracks prompts submitted by this browser
          // instance. After a page refresh, `/load` can attach to a daemon
          // session whose prompt is still running, but there is no local
          // controller/promise to put in `activePromptsRef`. Keep that restored
          // live state separately so `session.replay_complete` (history caught
          // up) does not get mistaken for `turn_complete` (prompt finished).
          const daemonActivePrompt = getDaemonActivePrompt(activeSession);
          if (daemonActivePrompt === false) {
            settledRestoredActivePromptSessionsRef.current.add(activeSession);
          }
          const restoredActivePromptSettled =
            settledRestoredActivePromptSessionsRef.current.has(activeSession);
          let restoredActivePrompt =
            activeSession.hasActivePrompt === true &&
            !restoredActivePromptSettled;
          if (restoredActivePrompt && !activeSession.backgroundTurn) {
            if (
              followupGroup(followupScope) ||
              getRestoredFollowupSuggestion(followupScope)
            ) {
              clearSidechannelFollowupSuggestion(followupScope);
            }
          } else if (
            !restoredActivePrompt &&
            !publishedRestoredFollowupSessionsRef.current.has(activeSession)
          ) {
            publishedRestoredFollowupSessionsRef.current.add(activeSession);
            if (
              activeSession.restoredFollowupSuggestion?.sessionId ===
              activeSession.sessionId
            ) {
              publishRestoredFollowupSuggestion(
                activeSession.restoredFollowupSuggestion,
                followupScope,
              );
            }
          }
          const settleRestoredActivePrompt = () => {
            // `hasActivePrompt` is a load/resume snapshot on this session client.
            // Once a terminal event consumes it, keep it consumed across SSE
            // reconnects for the same client; later prompts from this page are
            // still tracked independently in activePromptsRef.
            if (!restoredActivePrompt) return false;
            settledRestoredActivePromptSessionsRef.current.add(activeSession);
            restoredActivePrompt = false;
            return true;
          };
          const hasSessionActivePrompt = () =>
            restoredActivePrompt ||
            hasLocallySubmittedPrompt(
              activePromptsRef.current,
              activeSession.sessionId,
            );
          hasCurrentSessionActivePrompt = hasSessionActivePrompt;
          hasCurrentSessionActivePromptRef.current = hasSessionActivePrompt;
          settleCurrentSessionRestoredPromptRef.current =
            settleRestoredActivePrompt;
          setPromptStatus((current) =>
            hasSessionActivePrompt()
              ? 'streaming'
              : // A Last-Event-ID resume on the same session is not a turn
                // boundary. `hasSessionActivePrompt()` only knows about
                // prompts this browser submitted plus the one-shot /load
                // snapshot, so for an observer pane it reads false mid-turn
                // and would reset a running turn to idle. Keep whatever the
                // stream already established while the daemon still reports
                // the prompt in flight (#9487).
                daemonActivePrompt === true && current !== 'idle'
                ? current
                : 'idle',
          );

          const pendingLoad = pendingSessionLoadRef.current;
          const pendingLoadToResolve =
            pendingLoad?.sessionId === activeSession.sessionId &&
            restoreSessionContextMatches(
              pendingLoad.sessionContext,
              activeSessionContextRef.current,
            )
              ? pendingLoad
              : undefined;
          activeSessionContextRef.current = activeProductSessionContext;

          // Feed replay snapshot (compacted history + live journal) into
          // the store before starting the SSE loop. The SSE stream begins
          // from lastEventId, so only post-snapshot events are delivered.
          //
          // This runs before the providers/commands/context fetches below:
          // the snapshot is already in hand, so the transcript paints one
          // metadata round-trip earlier (visible on high-latency mobile).
          //
          // The deferred store.reset() runs here — in the same synchronous
          // block as store.dispatch() — so the queueMicrotask notification
          // only fires once with the fully-populated state.
          const {
            compactedReplay,
            liveJournal,
            lifecycleReplay,
            lifecycleReplayIncomplete,
          } = activeSession.replaySnapshot;
          const replayEvents = [...compactedReplay, ...liveJournal];
          trajectoryLiveStore.begin(activeSession, {
            sessionId: activeSession.sessionId,
            scope: sessionContextKey(activeProductSessionContext),
            epoch: activeSession.eventEpoch,
            lastEventId: activeSession.lastEventId,
            events: lifecycleReplay
              ? [...replayEvents, ...lifecycleReplay]
              : replayEvents,
            incomplete:
              lifecycleReplayIncomplete === true ||
              (historyPageSizeRef.current !== undefined &&
                lifecycleReplay === undefined) ||
              activeSession.replayDegraded === true ||
              activeSession.replayPartial === true ||
              activeSession.historyHasMore === true ||
              !activeSession.replaySnapshotComplete,
          });
          const markerStillVisible =
            repairingEpisode?.markerBlockId !== undefined &&
            store
              .getSnapshot()
              .blocks.some(
                (block) => block.id === repairingEpisode?.markerBlockId,
              );
          // Prefer a recordId carried by an actual `session_update` in the
          // retained window; fall back to the `history_truncated` marker's
          // stamped anchor only when no session_update has one. The marker
          // sits at position 0, so a single `.find()` would let its (more
          // recent) anchor win over earlier session_update recordIds still
          // in the window, causing `beforeRecordId` to re-fetch records
          // the client already displays. Last resort: the daemon's
          // `historyAnchorRecordId` — the latest recordId it read from the
          // persisted transcript — which covers live sessions whose
          // in-flight turn capped the journal before any turn boundary
          // (no recordId anywhere in the retained window or marker).
          const firstPersistedRecordId =
            replayEvents
              .filter((e) => e.type === 'session_update')
              .map(getPersistedReplayRecordId)
              .find((recordId): recordId is string => recordId !== undefined) ??
            replayEvents
              .filter((e) => e.type === 'history_truncated')
              .map(getPersistedReplayRecordId)
              .find((recordId): recordId is string => recordId !== undefined) ??
            activeSession.historyAnchorRecordId;
          const replayHistoryWasTruncated = replayEvents.some(
            hasFullTranscriptBeforeReplay,
          );
          const canPageHistory =
            Array.isArray(capabilities?.features) &&
            capabilities.features.includes(
              SESSION_TRANSCRIPT_PAGINATION_FEATURE,
            );
          const initialHistoryPage =
            canPageHistory &&
            !isSameSessionReconnect &&
            firstPersistedRecordId === undefined &&
            (activeSession.historyHasMore === true ||
              activeSession.replayPartial === true ||
              replayHistoryWasTruncated) &&
            replayEvents.every((event) => event.type === 'history_truncated');
          const historyHasMore = repairingEpisode
            ? transcriptHistoryRef.current.hasMore
            : initialHistoryPage ||
              (canPageHistory &&
                (activeSession.historyHasMore || replayHistoryWasTruncated) &&
                firstPersistedRecordId !== undefined);
          const replayInjected =
            shouldInjectReplaySnapshot && replayEvents.length > 0;
          // After the snapshot is consumed the replay-derived inputs above
          // (firstPersistedRecordId, replayHistoryWasTruncated) recompute
          // empty on delta-resume reconnects; keep the history state that
          // the original injection initialized instead of clobbering it.
          if (
            !repairingEpisode &&
            (replayInjected ||
              transcriptHistoryRef.current.sessionId !==
                activeSession.sessionId)
          ) {
            transcriptHistoryRef.current = {
              sessionId: activeSession.sessionId,
              ...(initialHistoryPage
                ? { initialPage: 'pending' }
                : firstPersistedRecordId !== undefined
                  ? { beforeRecordId: firstPersistedRecordId }
                  : {}),
              hasMore: historyHasMore,
              persistedReachable: historyHasMore,
              loading: false,
              capacityReached: false,
              paginationError: false,
            };
            setTranscriptHistoryState({
              hasMore: historyHasMore,
              loading: false,
              capacityReached: false,
              paginationError: false,
            });
          } else if (
            repairingEpisode &&
            !markerStillVisible &&
            firstPersistedRecordId !== undefined
          ) {
            transcriptHistoryRef.current.beforeRecordId =
              firstPersistedRecordId;
            transcriptHistoryRef.current.cursor = undefined;
            transcriptHistoryRef.current.prefetched = undefined;
          }
          if (needsStoreReset && !replayInjected) {
            // Reset needed but no replay data (e.g. fresh session) — reset
            // immediately since there is no dispatch to batch with.
            store.reset();
            acceptedPermissions.clearSession(activeSession.sessionId);
          }
          if (replayInjected) {
            const replayOpts = {
              ...eventOptionsRef.current,
              suppressOwnUserEcho: false,
              replayToolTiming: createReplayToolTiming(),
            };
            const sourceEvents =
              repairingEpisode && repairSuffix && markerStillVisible
                ? repairSuffix.events
                : replayEvents;
            const { target: replayTarget, checkpointIndex } =
              findLiveJournalRepairPlan(
                activeSession.sessionId,
                sourceEvents,
                liveJournal,
                activeSession.lastEventId,
                activeSession.replayDegraded,
              );
            const notificationReplayEvents: DaemonEvent[] = [];
            const eventGroups: Array<{
              transcript: DaemonUiEvent[];
              sideEffects: DaemonUiEvent[];
            }> = [];
            for (const replayEvent of sourceEvents) {
              const isNewRepairEvent =
                repairingEpisode !== undefined &&
                replayEvent.id !== undefined &&
                !repairingEpisode.observedSnapshotEventIds.has(
                  replayEvent.id,
                ) &&
                !(
                  replayEvent.id > repairingEpisode.snapshotLastEventId &&
                  replayEvent.id <= repairingEpisode.lastObservedEventId
                );
              try {
                const replayUiEvents = normalizeAndFilterEvent(
                  replayEvent,
                  activeSession.clientId,
                  replayOpts,
                  setConnection,
                  {
                    updateConnection:
                      repairingEpisode !== undefined && isNewRepairEvent,
                    suppressLog:
                      repairingEpisode !== undefined && !isNewRepairEvent,
                  },
                );
                const transcriptEvents = filterDaemonUiEventsForTranscript(
                  replayEvent,
                  replayUiEvents,
                  addNotice,
                  dismissNotice,
                  {
                    hideHistoryTruncation: historyHasMore,
                    suppressSideEffects:
                      repairingEpisode !== undefined && !isNewRepairEvent,
                  },
                );
                const queuedOnlyTerminal =
                  isQueuedOnlyTerminalEvent(replayEvent);
                const projectedEvents = queuedOnlyTerminal
                  ? []
                  : subagentTranscriptModeRef.current === 'summary'
                    ? projectMainTranscriptEvents(transcriptEvents)
                    : transcriptEvents;
                const groupEvents = [...projectedEvents];
                if (!isQueuedOnlyTerminalEvent(replayEvent)) {
                  if (replayEvent.type === 'turn_complete') {
                    const stopReason =
                      (replayEvent.data as DaemonTurnCompleteData | undefined)
                        ?.stopReason ?? 'end_turn';
                    groupEvents.push(
                      assistantDoneFromTurnEvent(replayEvent, stopReason),
                    );
                  } else if (replayEvent.type === 'turn_error') {
                    groupEvents.push(
                      assistantDoneFromTurnEvent(replayEvent, 'error'),
                    );
                  }
                }
                notificationReplayEvents.push(replayEvent);
                eventGroups.push({
                  transcript: groupEvents,
                  sideEffects: queuedOnlyTerminal
                    ? []
                    : repairingEpisode === undefined
                      ? projectedEvents
                      : isNewRepairEvent
                        ? replayUiEvents
                        : [],
                });
                if (isNewRepairEvent) {
                  const followupSuggestion =
                    parseSidechannelFollowupSuggestion(replayEvent);
                  if (
                    followupSuggestion?.sessionId === activeSession.sessionId
                  ) {
                    publishSidechannelFollowupSuggestion(
                      followupSuggestion,
                      true,
                      followupScope,
                    );
                  }
                  const midTurnInjected =
                    parseSidechannelMidTurnInjected(replayEvent);
                  if (midTurnInjected) {
                    publishSidechannelMidTurnInjected(midTurnInjected);
                  }
                  if (isPendingPromptEvent(replayEvent)) {
                    publishPendingPromptEvent(replayEvent);
                  }
                }
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error);
                if (repairingEpisode === undefined || isNewRepairEvent) {
                  addNotice({
                    severity: 'warning',
                    category: 'protocol',
                    operation: 'normalize_event',
                    code: 'daemon.replay_event_malformed',
                    message: 'Skipped malformed replay event',
                    debugMessage: message,
                    recoverable: true,
                  });
                  console.warn(
                    '[DaemonSessionProvider] skipped malformed replay event:',
                    error,
                  );
                }
                eventGroups.push({ transcript: [], sideEffects: [] });
              }
            }
            const allUiEvents = eventGroups.flatMap(
              (group) => group.transcript,
            );
            let replayExceededCapacity = false;
            let replayTrimmed = false;
            let replayTrimmedAnchor: string | undefined;
            const rebuildReplay =
              repairingEpisode !== undefined ||
              replayTarget !== undefined ||
              needsStoreReset ||
              store.getSnapshot().blocks.length === 0;
            if (rebuildReplay) {
              // Ordinary replay rebuilds under the same cap as live growth:
              // a session loaded mid-turn can carry a live journal with tens
              // of thousands of events, and retaining it all (the previous
              // uncapped rebuild) exhausted renderer memory. Trimming keeps
              // the most recent blocks; older history stays reachable via
              // pagination.
              const replayMaxBlocks =
                repairingEpisode && markerStillVisible
                  ? repairingEpisode.checkpoint.maxBlocks
                  : maxBlocks;
              const observeReplayTrim = (
                detail: DaemonTranscriptTruncationDetail,
              ) => {
                // A rewind also fires `kind: 'blocks'` but with
                // `evictedOldest: false` — it drops the NEWEST blocks and
                // leaves the oldest pagination anchor valid, so it must not
                // latch the capacity/re-anchor path (same gate as the live
                // store's onTruncation handler above).
                if (detail.kind === 'blocks' && detail.evictedOldest !== false)
                  replayTrimmed = true;
              };
              // Both rebuild branches can trim (count cap or byte budget), so
              // both observe it — a marker-visible repair seeded from the
              // checkpoint is just as able to evict the pagination anchor as
              // an ordinary rebuild.
              const replayStore = createDaemonTranscriptStore(
                repairingEpisode && markerStillVisible
                  ? {
                      ...repairingEpisode.checkpoint,
                      maxBlocks: replayMaxBlocks,
                      onTruncation: observeReplayTrim,
                    }
                  : {
                      maxBlocks: replayMaxBlocks,
                      retainSubagentBlocks:
                        subagentTranscriptModeRef.current === 'full',
                      // Rebuild under the same byte budget as the live store
                      // so an oversized replay is trimmed to the same ceiling.
                      ...(maxRetainedBytes !== undefined
                        ? { maxRetainedBytes }
                        : {}),
                      // The count cap and the default byte budget can both
                      // evict mid-rebuild; observe either so the pagination
                      // anchor and capacity indicator reconcile below.
                      onTruncation: observeReplayTrim,
                    },
              );
              let nextCheckpoint: DaemonTranscriptState | undefined;
              if (checkpointIndex < 0 && repairingEpisode === undefined) {
                // Ordinary replay needs no intermediate checkpoint. Dispatch
                // once so rebuilding a long transcript stays O(B), not O(E×B).
                replayStore.dispatch(allUiEvents);
              } else {
                for (const [index, group] of eventGroups.entries()) {
                  if (index === checkpointIndex) {
                    nextCheckpoint = replayStore.getSnapshot();
                  }
                  replayStore.dispatch(group.transcript);
                }
              }
              const replayState = replayStore.getSnapshot();
              // A rebuild trim (count cap or byte budget) evicted older
              // blocks; a merely saturated window leaves no in-store room
              // for pagination either way — surface capacityReached for both.
              // Repair rebuilds reconcile too: they evict the anchor just as
              // an ordinary rebuild does.
              replayExceededCapacity =
                replayTrimmed ||
                (replayState.blocks.length >= replayMaxBlocks &&
                  !replayState.blocks.some(isEvictableModLog));
              if (replayExceededCapacity) {
                // The pre-trim anchor can sit inside the trimmed stretch;
                // re-anchor below to the oldest RETAINED record so
                // pagination fetches exactly the dropped records.
                replayTrimmedAnchor = replayState.blocks.find(
                  (block) => (block.sourceRecordIds?.length ?? 0) > 0,
                )?.sourceRecordIds?.[0];
              }
              // Replay must never ratchet the retention window above the
              // configured cap: the committed cap is what bounds every
              // later dispatch, and an escalation here turned one large
              // replay into permanent unbounded retention.
              const committedMaxBlocks = replayMaxBlocks;
              store.reset({
                ...replayState,
                maxBlocks: committedMaxBlocks,
              });
              acceptedPermissions.clearSession(activeSession.sessionId);
              if (replayTarget && nextCheckpoint) {
                const markerBlock = store
                  .getSnapshot()
                  .blocks.find(
                    (block) =>
                      block.kind === 'status' &&
                      block.source === 'history_truncated' &&
                      isRecord(block.data) &&
                      block.data['scope'] === 'live_journal',
                  );
                const existingRepair = liveJournalRepairRef.current;
                liveJournalRepairRef.current =
                  existingRepair?.target.signature === replayTarget.signature &&
                  existingRepair.attempted
                    ? existingRepair
                    : {
                        sessionId: activeSession.sessionId,
                        target: replayTarget,
                        checkpoint: {
                          ...nextCheckpoint,
                          maxBlocks: committedMaxBlocks,
                        },
                        ...(markerBlock
                          ? { markerBlockId: markerBlock.id }
                          : {}),
                        observedSnapshotEventIds: new Set(
                          liveJournal.flatMap((event) =>
                            event.id === undefined ? [] : [event.id],
                          ),
                        ),
                        snapshotLastEventId: activeSession.lastEventId ?? 0,
                        lastObservedEventId: activeSession.lastEventId ?? 0,
                        terminalSeen: false,
                        attempted: false,
                      };
              } else if (repairingEpisode) {
                liveJournalRepairRef.current = undefined;
              }
            } else if (allUiEvents.length > 0) {
              store.dispatch(allUiEvents);
            }
            const sideEffectEvents = eventGroups.flatMap(
              (group) => group.sideEffects,
            );
            if (sideEffectEvents.length > 0) {
              bumpSessionEventSignals(
                sideEffectEvents,
                setWorkspaceEventSignals,
                activeWorkspaceScoped ? activeSession.workspaceCwd : undefined,
                false,
              );
            }
            if (replayExceededCapacity) {
              transcriptHistoryRef.current.persistedReachable = true;
              if (replayTrimmed) {
                if (replayTrimmedAnchor !== undefined) {
                  transcriptHistoryRef.current.beforeRecordId =
                    replayTrimmedAnchor;
                } else {
                  // The rebuild trimmed but no retained block carries a
                  // recordId, so a re-anchor to a retained record is
                  // uncomputable. Any pre-trim anchor points at an evicted
                  // record the exclusive pagination contract can never return
                  // again — drop it unconditionally, mirroring the live store's
                  // fail-closed branch. Scanning only the fresh replayEvents
                  // would miss recordIds trimmed from the repair checkpoint in
                  // a marker-visible live-journal repair, leaving a stale anchor
                  // with the affordance still on; when no recordId ever existed
                  // the anchor is already undefined, so the drop is a no-op.
                  transcriptHistoryRef.current.beforeRecordId = undefined;
                }
                // A rebuild trim can evict the records a cursor points past;
                // drop it so the beforeRecordId (re-anchored or pre-trim) is
                // authoritative.
                transcriptHistoryRef.current.cursor = undefined;
              }
              // Trimmed/saturated replay content stays persisted daemon-side
              // and is fetchable through pagination, so keep the load-older
              // affordance — but only while admission has real headroom: a
              // positional anchor and byte-budget room. Without byte-budget
              // headroom (e.g. a single oversized block whose estimate alone
              // exceeds the budget) no page can ever be admitted, so offering
              // the affordance would burn it on the first click with no
              // terminal signal.
              const postRebuild = store.getSnapshot();
              const olderHistoryReachable =
                Array.isArray(capabilities?.features) &&
                capabilities.features.includes(
                  SESSION_TRANSCRIPT_PAGINATION_FEATURE,
                ) &&
                transcriptHistoryRef.current.beforeRecordId !== undefined &&
                (postRebuild.retainedBytes < postRebuild.maxRetainedBytes ||
                  postRebuild.blocks.some(isEvictableModLog));
              transcriptHistoryRef.current.hasMore = olderHistoryReachable;
              transcriptHistoryRef.current.capacityReached = true;
              setTranscriptHistoryState({
                hasMore: olderHistoryReachable,
                loading: false,
                capacityReached: true,
                paginationError: false,
              });
            }
            for (const replayEvent of replayEvents) {
              settleActivePromptFromTurnEvent(
                activePromptsRef.current,
                settledPromptsRef.current,
                activeSession.sessionId,
                replayEvent,
                store,
                setPromptStatus,
                passiveAssistantDoneTimerRef,
                {
                  requireBoundPromptId: true,
                  transcriptAlreadyApplied: true,
                },
              );
              // A terminal that arrives through replay is never re-delivered
              // live: the snapshot is released below and SSE resumes from
              // `lastEventId`. Publish here or a host keyed on
              // `onAssistantTurnSettled` waits forever for a turn it can
              // already see finished. The admission key survives active
              // controller cleanup during reconnect and session switches,
              // while keeping ordinary history loading silent.
              const replaySettlement = promptSettledFromTurnEvent(
                activeSession.sessionId,
                replayEvent,
              );
              if (
                replaySettlement &&
                locallyBoundPromptIdsRef.current
                  .get(replaySettlement.sessionId)
                  ?.has(replaySettlement.promptId)
              ) {
                publishPromptSettlement({
                  ...replaySettlement,
                  replay: true,
                  ...(isQueuedOnlyTerminalEvent(replayEvent)
                    ? { queued: true }
                    : {}),
                });
              }
            }
            if (sessionRef.current === activeSession) {
              for (const event of notificationReplayEvents) {
                turnNotifications.observe(activeSession, event, true, () =>
                  getTurnNotificationContent(
                    event,
                    store.getSnapshot().blocks,
                    getActiveSessionDisplayName(activeSession),
                  ),
                );
              }
            }
            setConnection((c) => ({ ...c, catchingUp: undefined }));
            // Release the raw snapshot only after the injection above
            // completed: if normalization/dispatch threw, the recovery path
            // reloads the session, and the still-retained snapshot keeps the
            // window consistent until then. On success it is never read again
            // (SSE continues from lastEventId; older history via pagination),
            // so dropping it unpins busy-session snapshots that can reach
            // tens of MiB after adaptive journal growth.
            activeSession.consumeReplaySnapshot();
          }
          if (epochResetSessionIdRef.current === activeSession.sessionId) {
            epochResetSessionIdRef.current = undefined;
            if (!hasSessionActivePrompt()) {
              locallyBoundPromptIdsRef.current.delete(activeSession.sessionId);
            }
          }
          const reuseWorkflowMode =
            workflowModeSessionRef.current === activeSession;
          workflowModeSessionRef.current = activeSession;
          const isFreshEmptySession = freshSession.resolveOnConnect({
            activeSession,
            isSameSessionReconnect,
            resyncSnapshotPending,
            skipMetadataRefreshThisIteration,
            replayInjected,
            reconnectAttempt,
          });
          sessionOpenScheduler.beginOpen(activeSession, {
            waitForCoreTranscript:
              transcriptHistoryRef.current.initialPage === 'pending',
          });
          setConnectionSynchronous((current) => ({
            ...current,
            capabilities: capabilities ?? current.capabilities,
            workflowMode: reuseWorkflowMode ? current.workflowMode : undefined,
            workflowModeStatus: 'syncing',
            workflowModePending: false,
            status: 'connected',
            sessionId: activeSession.sessionId,
            freshEmptySession: isFreshEmptySession ? true : undefined,
            followupScope,
            sessionContext: activeProductSessionContext,
            ...(activeSession.clientId
              ? { clientId: activeSession.clientId }
              : {}),
            workspaceCwd: activeWorkspaceScoped
              ? activeProductSessionContext.cwd
              : undefined,
            gitBranch:
              activeWorkspaceScoped &&
              current.workspaceCwd === activeProductSessionContext.cwd
                ? current.gitBranch
                : undefined,
            standaloneSession:
              activeProductSessionContext.kind === 'standalone'
                ? getStandaloneConnectionState(activeSession.session)
                : undefined,
            ...getConnectedDisplayNameFields(current, activeSession),
            tokenUsage:
              replayUsage.tokenUsage ??
              (current.sessionId === activeSession.sessionId
                ? current.tokenUsage
                : undefined),
            tokenCount:
              replayUsage.tokenCount ??
              (current.sessionId === activeSession.sessionId
                ? (current.tokenCount ?? 0)
                : 0),
            contextWindow:
              replayUsage.contextWindow ??
              (current.sessionId === activeSession.sessionId
                ? current.contextWindow
                : undefined),
            goalState: freshState.resolveFreshConnectedGoalState(
              isFreshEmptySession,
              current,
              activeSession.sessionId,
            ),
            restoredArtifacts: activeSession.restoredArtifacts,
            restoredArtifactsSessionId: activeSession.sessionId,
            artifactCountHint: undefined,
            artifactCountHintSessionId: undefined,
            // The session is open here; the metadata refresh below may lag.
            transcriptTooLarge: undefined,
            loadingTranscript: undefined,
            catchingUp: replayInjected
              ? current.catchingUp
              : isSameSessionReconnect ||
                activeSession.lastEventId != null ||
                undefined,
          }));
          // First-prompt configuration writes and the stream share the
          // attachment's ownership even while metadata is pending (#16065).
          resetSessionConfigSync(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          if (pendingLoadToResolve) {
            lastHandledSessionIdRef.current = activeSession.sessionId;
            lastHandledSessionContextRef.current = activeProductSessionContext;
            lastHandledClientIdRef.current = undefined;
            pendingSessionLoadRef.current = undefined;
            if (pendingLoadToResolve.timeout !== undefined) {
              clearTimeout(pendingLoadToResolve.timeout);
            }
            if (skipNextCleanupDetachSessionRef.current === activeSession) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
            pendingLoadToResolve.resolve();
          }

          const canReuseSessionMetadata =
            skipMetadataRefreshThisIteration ||
            (attachedExistingSession &&
              connectionRef.current.commands !== undefined &&
              connectionRef.current.skills !== undefined &&
              connectionRef.current.supportedCommands !== undefined &&
              connectionRef.current.context !== undefined);
          const configCurrent = beginSessionConfigRead(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          const configState = getSessionConfigSync(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          const isConfigOwner = () =>
            !disposed &&
            !abort.signal.aborted &&
            sessionRef.current === activeSession &&
            sessionConfigGenerationRef.current.get(activeSession) ===
              configState &&
            (!eventStream ||
              (!eventStream.controller.signal.aborted &&
                eventStreamRef.current === eventStream));
          const atLoad = connectionRef.current;
          const goalStateAtLoadStart = atLoad.goalState;
          const readRecovery =
            !canReuseSessionMetadata || !!atLoad.context?.recovery;
          const recoveryGeneration = readRecovery
            ? advanceSessionRecoveryGeneration(
                sessionRecoveryGenerationRef.current,
                activeSession,
              )
            : undefined;
          const metadataPromise = openScheduler.scheduleInitialMetadata(
            sessionOpenScheduler,
            activeSession,
            {
              readRecovery,
              canReuseSessionMetadata,
              isFreshEmptySession,
              activeWorkspaceScoped,
              prefetchGitBranch,
              skipMetadataRefreshThisIteration,
              activeProductSessionContext,
              atLoad,
              client,
              goalStateAtLoadStart,
              isConfigOwner,
              setConnection,
            },
          );

          const liveUpdates = new Set<DaemonEvent['type']>();
          // Until context arrives, a live turn may already invalidate
          // interrupted-prompt recovery in that snapshot.
          let recoverySupported = readRecovery;
          let freshInitialContextApplied = false;
          const applyMetadata = async () => {
            const results = await metadataPromise;
            if (!results || !isConfigOwner()) return;
            const [providerResult, commandResult, contextResult, gitResult] =
              results;
            const providers =
              providerResult?.status === 'fulfilled'
                ? providerResult.value
                : undefined;
            const supportedCommands =
              commandResult?.status === 'fulfilled'
                ? commandResult.value
                : undefined;
            const context =
              contextResult?.status === 'fulfilled'
                ? contextResult.value
                : undefined;
            const gitBranch =
              gitResult?.status === 'fulfilled'
                ? (gitResult.value?.branch ?? undefined)
                : undefined;
            recoverySupported = !!context?.recovery;
            const loadWarningTexts = [
              providerResult?.status === 'rejected'
                ? loadWarningsRef.current?.models
                : undefined,
              commandResult?.status === 'rejected'
                ? loadWarningsRef.current?.commands
                : undefined,
              contextResult?.status === 'rejected'
                ? loadWarningsRef.current?.context
                : undefined,
            ].filter((warning): warning is string => Boolean(warning));
            const providerModelStatus = mapProviderStatus(providers);
            const contextModelStatus = mapSessionContextModels(context);
            const contextModelState = context?.state.models;
            const hasContextModelCatalog =
              isRecord(contextModelState) &&
              Array.isArray(contextModelState['availableModels']);
            const sessionModels =
              contextModelStatus &&
              (contextModelStatus.models.length > 0 || hasContextModelCatalog)
                ? mergeModelMetadata(
                    contextModelStatus.models,
                    providerModelStatus.models,
                  )
                : providerModelStatus.models;
            const sessionCurrentModel =
              contextModelStatus?.currentModel ??
              providerModelStatus.currentModel;
            const providerContextWindow =
              sessionCurrentModel === providerModelStatus.currentModel
                ? providerModelStatus.contextWindow
                : providerModelStatus.models.find(
                    (model) => model.id === sessionCurrentModel,
                  )?.contextWindow;
            const sessionContextWindow =
              contextModelStatus?.contextWindow ??
              sessionModels.find((model) => model.id === sessionCurrentModel)
                ?.contextWindow ??
              providerContextWindow;
            const { commands, skills } =
              mapSupportedCommands(supportedCommands);
            const currentMode = getCurrentMode(context);
            const configSnapshotCurrent = configCurrent();
            if (
              isFreshEmptySession &&
              configSnapshotCurrent &&
              context !== undefined
            )
              freshInitialContextApplied = true;

            setConnectionSynchronous((current) => {
              if (current.sessionId !== activeSession.sessionId) {
                return current;
              }
              const catalogCurrent =
                current.models === atLoad.models &&
                current.providers === atLoad.providers;
              const modelCurrent =
                catalogCurrent &&
                configSnapshotCurrent &&
                !liveUpdates.has('model_switched') &&
                current.currentModel === atLoad.currentModel;
              const modeCurrent =
                configSnapshotCurrent &&
                !liveUpdates.has('session_snapshot') &&
                !liveUpdates.has('approval_mode_changed') &&
                current.currentMode === atLoad.currentMode &&
                current.planExecutionMode === atLoad.planExecutionMode;
              const commandsCurrent =
                current.commands === atLoad.commands &&
                current.skills === atLoad.skills;
              const recoverySnapshotCurrent =
                context?.sessionId === activeSession.sessionId &&
                recoveryGeneration !== undefined &&
                sessionRecoveryGenerationRef.current.get(activeSession) ===
                  recoveryGeneration;
              const nextContext =
                configSnapshotCurrent && context && !context.unavailable
                  ? context
                  : (current.context ??
                    (context?.recovery
                      ? {
                          v: context.v,
                          sessionId: context.sessionId,
                          workspaceCwd: context.workspaceCwd,
                          state: {},
                        }
                      : undefined));
              const nextProviders = activeWorkspaceScoped
                ? catalogCurrent
                  ? (providers ?? current.providers)
                  : current.providers
                : undefined;
              return {
                ...current,
                // Empty snapshots are authoritative too, unless a newer
                // command list has already arrived on the stream or the engine
                // marked the status method unavailable (`-32601`).
                commands:
                  commandsCurrent &&
                  supportedCommands !== undefined &&
                  !supportedCommands.unavailable
                    ? commands
                    : current.commands,
                skills:
                  commandsCurrent &&
                  supportedCommands !== undefined &&
                  !supportedCommands.unavailable
                    ? skills
                    : current.skills,
                models:
                  catalogCurrent &&
                  (sessionModels.length > 0 || hasContextModelCatalog)
                    ? sessionModels
                    : current.models,
                currentModel: modelCurrent
                  ? (sessionCurrentModel ?? current.currentModel)
                  : current.currentModel,
                currentMode: modeCurrent
                  ? (currentMode ??
                    current.currentMode ??
                    providerModelStatus.currentMode)
                  : current.currentMode,
                planExecutionMode:
                  modeCurrent && currentMode !== undefined
                    ? getPlanExecutionMode(context)
                    : current.planExecutionMode,
                ...(configSnapshotCurrent && context !== undefined
                  ? context.unavailable
                    ? current.workflowModeStatus === 'syncing'
                      ? { workflowModeStatus: 'unknown' as const }
                      : {}
                    : isFreshEmptySession
                      ? mapWorkflowMode(context.state.configOptions ?? [])
                      : {
                          ...mapWorkflowMode(context.state.configOptions ?? []),
                          workflowModeStatus: 'syncing' as const,
                        }
                  : {}),
                reasoning:
                  modelCurrent && context !== undefined && !context.unavailable
                    ? mapSessionContextReasoning(context)
                    : current.reasoning,
                contextSummaryCount:
                  context?.sessionId === activeSession.sessionId &&
                  current.contextSummaryCount === atLoad.contextSummaryCount &&
                  typeof context.state._meta?.['contextSummaryCount'] ===
                    'number'
                    ? context.state._meta['contextSummaryCount']
                    : current.contextSummaryCount,
                contextWindow:
                  modelCurrent && current.contextWindow === atLoad.contextWindow
                    ? (sessionContextWindow ?? current.contextWindow)
                    : current.contextWindow,
                providers: nextProviders,
                newSessionPolicy: nextProviders?.newSessionPolicy,
                supportedCommands:
                  current.supportedCommands === atLoad.supportedCommands
                    ? (supportedCommands ?? current.supportedCommands)
                    : current.supportedCommands,
                context: nextContext
                  ? {
                      ...nextContext,
                      recovery: recoverySnapshotCurrent
                        ? context?.recovery
                        : ((current.context?.sessionId ===
                          activeSession.sessionId
                            ? current.context.recovery
                            : undefined) ??
                          (context?.recovery
                            ? { ...context.recovery, canContinue: false }
                            : undefined)),
                    }
                  : undefined,
                gitBranch:
                  activeWorkspaceScoped &&
                  prefetchGitBranch &&
                  !liveUpdates.has('git_branch_changed') &&
                  current.gitBranch === atLoad.gitBranch &&
                  gitResult.status === 'fulfilled'
                    ? gitBranch
                    : activeWorkspaceScoped
                      ? current.gitBranch
                      : undefined,
                gitStatus: activeWorkspaceScoped
                  ? current.gitStatus
                  : undefined,
              };
            });
            if (loadWarningTexts.length > 0) {
              const existingWarningTexts = repairingEpisode
                ? new Set(
                    store
                      .getSnapshot()
                      .blocks.flatMap((block) =>
                        block.kind === 'status' ? [block.text] : [],
                      ),
                  )
                : undefined;
              const warningEvents = loadWarningTexts
                .filter((text) => !existingWarningTexts?.has(text))
                .map((text) => ({
                  type: 'status' as const,
                  text,
                }));
              if (warningEvents.length > 0) {
                store.dispatch(warningEvents);
              }
              const repair = liveJournalRepairRef.current;
              if (
                warningEvents.length > 0 &&
                repair?.sessionId === activeSession.sessionId
              ) {
                const checkpointStore = createDaemonTranscriptStore({
                  ...repair.checkpoint,
                  maxBlocks: repair.checkpoint.maxBlocks,
                });
                checkpointStore.dispatch(warningEvents);
                repair.checkpoint = checkpointStore.getSnapshot();
              }
            }
            metadataApplied = true;
          };
          const metadataReady = applyMetadata().catch((error: unknown) => {
            console.warn('Failed to apply session metadata', error);
          });
          let sawEvent = false;
          let resyncRequested = false;
          const requestEpochResetReload = () => {
            console.warn(
              '[DaemonSessionProvider] event stream resync (sessionId=%s, reason=epoch_reset)',
              activeSession.sessionId,
            );
            invalidateGeneratedUi(activeSession, 'epoch', null);
            // An epoch reset means the daemon/EventBus timeline was rebuilt.
            // The current SSE cursor and any restored/local prompt activity may
            // describe the old epoch, so do a full /load and let
            // hasActivePrompt from that fresh snapshot become authoritative.
            const active = activePromptsRef.current.get(
              activeSession.sessionId,
            );
            if (locallyBoundPromptIdsRef.current.has(activeSession.sessionId)) {
              epochResetSessionIdRef.current = activeSession.sessionId;
            }
            active?.controller.abort();
            activePromptsRef.current.delete(activeSession.sessionId);
            if (restoredActivePrompt) {
              settleRestoredActivePrompt();
            }
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setPromptStatus('idle');
            clearPendingTranscriptEvents();
            acceptedPermissions.reconcile(activeSession.sessionId, store);
            // Keep the visible transcript until the replacement snapshot loads.
            resyncSnapshotPending = true;
            if (!sessionAdapterRef.current) activeSession.setLastEventId(0);
            reconnectSessionId = activeSession.sessionId;
            resyncRequested = true;
            nextSseConnectReason = 'state_resync';
            session = undefined;
            sessionRef.current = undefined;
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            setConnection((current) => ({
              ...current,
              status: 'connecting',
              error: undefined,
              errorStatus: resolveConnectionErrorStatus(
                undefined,
                current.errorStatus,
              ),
            }));
          };
          if (eventStreamSuspensionRef.current?.isSuspended()) {
            await eventStreamSuspensionRef.current.waitWhileSuspended(
              abort.signal,
            );
          }
          if (
            disposed ||
            abort.signal.aborted ||
            sessionRef.current !== activeSession
          )
            return;
          const boundStream = bindSessionEventStream(
            activeSession.sessionId,
            abort.signal,
            eventStreamRef,
          );
          eventStream = boundStream.eventStream;
          const eventStreamController = eventStream.controller;
          removeProviderAbortListener = boundStream.removeProviderAbortListener;
          configStreamOwner = activeSession;
          let replayingEvents = activeSession.lastEventId !== undefined;
          let initialConfigReadRequested = false;
          const refreshConfig = () => {
            if (!isConfigOwner()) return;
            queueSessionConfigRefresh(
              sessionConfigGenerationRef.current,
              activeSession,
              () => {
                if (!isConfigOwner()) return;
                const readCurrent = beginSessionConfigRead(
                  sessionConfigGenerationRef.current,
                  activeSession,
                );
                const { models } = connectionRef.current;
                void withActionTimeout(
                  activeSession.context(),
                  'Refresh session configuration timed out',
                ).then(
                  (updated) => {
                    setConnectionSynchronous((current) =>
                      isConfigOwner() &&
                      readCurrent() &&
                      current.sessionId === activeSession.sessionId
                        ? updated.sessionId === activeSession.sessionId
                          ? applySessionConfigContext(current, updated, models)
                          : { ...current, workflowModeStatus: 'unknown' }
                        : current,
                    );
                  },
                  () =>
                    setConnectionSynchronous((current) =>
                      isConfigOwner() && readCurrent()
                        ? { ...current, workflowModeStatus: 'unknown' }
                        : current,
                    ),
                );
              },
            );
          };
          const requestInitialConfigRead = () => {
            if (
              initialConfigReadRequested ||
              replayingEvents ||
              !isConfigOwner()
            )
              return;
            initialConfigReadRequested = true;
            // A second configuration read supersedes the first. Keep it
            // behind the snapshot without delaying event consumption. For a
            // freshly created empty session, the initial read is already
            // authoritative unless it failed.
            void metadataReady.then(() => {
              if (isFreshEmptySession && freshInitialContextApplied) return;
              refreshConfig();
            });
          };
          const startedReplayingEvents = replayingEvents;
          const sseConnectReason = nextSseConnectReason;
          nextSseConnectReason = undefined;
          const minStreamActivityAt = nextMinStreamActivityAt;
          nextMinStreamActivityAt = undefined;
          const recoveryEventCursor = activeSession.lastEventId ?? 0;
          trajectoryLiveStore.reconnect(
            activeSession,
            activeSession.lastEventId === undefined,
          );
          const touchActivity = () => {
            boundStream.eventStream.lastActivityAt = Date.now();
          };
          for await (const event of activeSession.events({
            signal: eventStreamController.signal,
            maxQueued,
            onEpoch: () => requestInitialConfigRead(),
            onEventStreamReady: touchActivity,
            onActivity: touchActivity,
            ...(sseConnectReason ? { sseConnectReason } : {}),
            ...(minStreamActivityAt !== undefined
              ? { minStreamActivityAt }
              : {}),
          })) {
            touchActivity();
            if (sessionRef.current !== activeSession) {
              break;
            }
            if (!freshState.isFreshEmptyPassiveEvent(event.type)) {
              freshSession.clear(activeSession);
            }
            if (event.type === 'replay_complete') replayingEvents = false;
            requestInitialConfigRead();
            const configUpdate = getConfigOptionsUpdate(event);
            if (configUpdate && !replayingEvents && isConfigOwner()) {
              observeSessionConfig(
                sessionConfigGenerationRef.current,
                activeSession,
              );
              setConnectionSynchronous((current) => {
                if (
                  !isConfigOwner() ||
                  current.sessionId !== activeSession.sessionId
                ) {
                  return current;
                }
                const { configOptions } = configUpdate;
                const next = applyConfigOptions(current, configOptions);
                if (
                  !configUpdate.reasoningPersisted ||
                  !Array.isArray(configOptions)
                ) {
                  return next;
                }
                const persistedModelId = current.currentModel;
                const nextModels =
                  next.reasoning &&
                  persistedModelId &&
                  current.models?.some((model) => model.id === persistedModelId)
                    ? current.models.map((model) =>
                        model.id === persistedModelId
                          ? {
                              ...model,
                              reasoningPreview: next.reasoning,
                            }
                          : model,
                      )
                    : current.models;
                return {
                  ...next,
                  ...(nextModels ? { models: nextModels } : {}),
                  providers: withPersistedReasoningPreview(
                    current.providers,
                    current.currentModel,
                    configOptions,
                  ),
                };
              });
              if (
                mapWorkflowMode(configUpdate.configOptions)
                  .workflowModeStatus === 'unknown'
              )
                refreshConfig();
            }
            trajectoryLiveStore.ingest(
              activeSession,
              event,
              activeSession.eventEpoch,
            );
            if (!sawEvent) {
              sawEvent = true;
              reconnectAttempt = 0;
              retryablePayloadTooLargeAttempts = 0;
            }
            const currentRepair = liveJournalRepairRef.current;
            if (
              currentRepair?.sessionId === activeSession.sessionId &&
              event.id !== undefined
            ) {
              currentRepair.lastObservedEventId = Math.max(
                currentRepair.lastObservedEventId,
                event.id,
              );
            }
            if (event.type === WORKSPACE_REGISTRATION_CHANGED_EVENT) {
              const currentPromptId = activePromptsRef.current.get(
                activeSession.sessionId,
              )?.promptId;
              if (
                !replayingEvents &&
                isConfigOwner() &&
                workspaceClientRef.current === activeSession.client &&
                isDaemonEventType(event, event.type) &&
                event.data.sessionId === activeSession.sessionId &&
                event.originatorClientId === activeSession.clientId &&
                (!currentPromptId || currentPromptId === event.promptId) &&
                // The SDK advances this cursor after yielding each event.
                event.id > (activeSession.lastEventId ?? 0)
              ) {
                void refreshCapabilitiesRef
                  .current?.()
                  .catch((error: unknown) => {
                    console.warn(
                      'Could not refresh registered projects',
                      error,
                    );
                  });
              }
              continue;
            }
            try {
              if (
                freshState.shouldForwardTurnNavigationEvent(
                  event.type,
                  startedReplayingEvents,
                )
              )
                turnNavigationStore.handleSessionEvent(
                  event.type,
                  activeSession,
                  { replaying: replayingEvents },
                );
              acceptedPermissions.observeEvent(activeSession.sessionId, event);
              if (event.type === 'session_messages_deleted') {
                invalidateGeneratedUi(activeSession, 'deleted');
                if (event.originatorClientId !== activeSession.clientId) {
                  setConnection((current) => ({
                    ...current,
                    loadingTranscript: true,
                  }));
                  const before = store.getSnapshot().blocks;
                  const data = event.data as {
                    deletedGroupIds: string[];
                    deletedPromptIds: string[];
                  };
                  removeDeletedMessageBlocks(
                    store,
                    data.deletedGroupIds,
                    data.deletedPromptIds,
                  );
                  void repairReloadRef
                    .current?.(new AbortController().signal)
                    .finally(() => {
                      if (
                        sessionRef.current?.sessionId ===
                        activeSession.sessionId
                      )
                        restoreLocalDeletionBlocks(store, before);
                    })
                    .catch((error: unknown) => {
                      console.warn(
                        'Failed to reload deleted message history',
                        error,
                      );
                    });
                }
                continue;
              }
              if (event.type === 'session_rewound') {
                invalidateGeneratedUi(activeSession, 'rewound');
                clearSidechannelFollowupSuggestion(followupScope);
              }
              const swarmUpdated = parseSwarmUpdatedEvent(
                event,
                activeSession.sessionId,
              );
              if (swarmUpdated.matched) {
                if (swarmUpdated.signal) {
                  setConnection((current) =>
                    sessionRef.current === activeSession
                      ? { ...current, swarmUpdate: swarmUpdated.signal }
                      : current,
                  );
                }
                continue;
              }

              const followupSuggestion =
                parseSidechannelFollowupSuggestion(event);
              if (followupSuggestion) {
                if (followupSuggestion.sessionId === activeSession.sessionId)
                  publishSidechannelFollowupSuggestion(
                    followupSuggestion,
                    replayingEvents,
                    followupScope,
                  );
                continue;
              }
              const midTurnInjected = parseSidechannelMidTurnInjected(event);
              if (midTurnInjected) {
                // Keep the sidechannel for queue dedupe, but still normalize the
                // event below so chat UIs can render the inserted-message status.
                publishSidechannelMidTurnInjected(midTurnInjected);
                if (event.originatorClientId !== activeSession.clientId) {
                  publishSidechannelRemotePrompt({
                    sessionId: activeSession.sessionId,
                    kind: 'prompt',
                  });
                }
                if (sessionRef.current !== activeSession) break;
              }
              if (isPendingPromptEvent(event)) {
                if (
                  event.type === 'pending_prompt_completed' &&
                  isRecord(event.data) &&
                  event.data['state'] === 'removed' &&
                  typeof event.data['promptId'] === 'string'
                ) {
                  turnNavigationStore.recordPromptRemoved(
                    event.data['promptId'],
                  );
                }
                publishPendingPromptEvent(event);
                if (sessionRef.current !== activeSession) break;
                if (event.type === 'pending_prompt_started') {
                  clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                  setPromptStatus('waiting');
                }
              }
              const backgroundTerminal =
                connectionRef.current.backgroundTurn !== undefined &&
                eventPromptId(event) ===
                  connectionRef.current.backgroundTurn.turnId;
              const localPrompt = activePromptsRef.current.get(
                activeSession.sessionId,
              );
              const ignoreStaleTerminal =
                (event.type === 'turn_complete' ||
                  event.type === 'turn_error') &&
                connectionRef.current.backgroundTurn &&
                eventPromptId(event) !==
                  connectionRef.current.backgroundTurn.turnId &&
                (!localPrompt ||
                  (localPrompt.promptId !== undefined &&
                    eventPromptId(event) !== localPrompt.promptId));
              const queuedOnlyTerminal = isQueuedOnlyTerminalEvent(event);
              const normalizedUiEvents = normalizeAndFilterEvent(
                event,
                activeSession.clientId,
                eventOptionsRef.current,
                (update) => {
                  if (sessionRef.current !== activeSession) return;
                  const before = connectionRef.current;
                  setConnectionSynchronous(update);
                  // An accepted event can explicitly clear an already empty
                  // field, so comparing values alone misses a newer update.
                  if (!metadataApplied && connectionRef.current !== before) {
                    liveUpdates.add(event.type);
                  }
                },
              );
              const uiEvents = queuedOnlyTerminal
                ? []
                : filterDaemonUiEventsForTranscript(
                    event,
                    normalizedUiEvents,
                    addNotice,
                    dismissNotice,
                  );
              // A `/send` message is recorded here without a turn here, so it
              // never says this session is working.
              const turnEvents = uiEvents.filter((e) => !isSentMessageEvent(e));
              if (!replayingEvents)
                invalidateFollowupOnPrompt(followupScope, turnEvents);
              if (
                event.originatorClientId !== activeSession.clientId &&
                uiEvents.some((item) => item.type === 'user.text.delta')
              ) {
                publishSidechannelRemotePrompt({
                  sessionId: activeSession.sessionId,
                  kind: 'prompt',
                });
              }
              if (
                event.type === 'model_switched' &&
                isRecord(event.data) &&
                event.data['subscriptionSignedOut'] === true &&
                activeWorkspaceScoped &&
                sessionRef.current === activeSession
              ) {
                void refreshModelsRef
                  .current?.(undefined, { reloadProviders: false })
                  .catch((error: unknown) =>
                    console.warn(
                      'Unable to read models after a model switch',
                      error,
                    ),
                  );
              }
              const recoveryEventCurrent =
                (recoverySupported ||
                  connectionRef.current.context?.recovery) &&
                (event.id === undefined || event.id > recoveryEventCursor);
              if (
                recoveryEventCurrent &&
                (event.type === 'pending_prompt_started' ||
                  hasActiveGenerationSignal(turnEvents) ||
                  turnEvents.some((item) => item.type === 'user.text.delta'))
              ) {
                advanceSessionRecoveryGeneration(
                  sessionRecoveryGenerationRef.current,
                  activeSession,
                );
                setConnection((current) =>
                  sessionRef.current === activeSession &&
                  current.context?.recovery?.canContinue
                    ? {
                        ...current,
                        context: {
                          ...current.context,
                          recovery: {
                            ...current.context.recovery,
                            canContinue: false,
                          },
                        },
                      }
                    : current,
                );
              }
              const generatedUiPolicyChanged = uiEvents.some(
                isGeneratedUiPolicyEvent,
              );
              if (
                generatedUiPolicyChanged ||
                (recoveryEventCurrent &&
                  ((!queuedOnlyTerminal &&
                    (event.type === 'turn_complete' ||
                      event.type === 'turn_error')) ||
                    // A rewind can drop the interrupted turn itself.
                    event.type === 'session_rewound' ||
                    uiEvents.some((item) => item.type === 'prompt.cancelled')))
              ) {
                const generation = advanceSessionRecoveryGeneration(
                  sessionRecoveryGenerationRef.current,
                  activeSession,
                );
                const policyConfigCurrent = generatedUiPolicyChanged
                  ? beginSessionConfigRead(
                      sessionConfigGenerationRef.current,
                      activeSession,
                    )
                  : undefined;
                const publishContext = (
                  updated?: DaemonSessionContextStatus,
                  configReadSettled = false,
                ) => {
                  // Publish receipt invalidation even when the read fails or
                  // the response owner is wrong.
                  if (
                    disposed ||
                    abort.signal.aborted ||
                    eventStreamController.signal.aborted
                  )
                    return;
                  setConnection((current) => {
                    if (
                      current.sessionId !== activeSession.sessionId ||
                      eventStreamRef.current !== eventStream ||
                      sessionRef.current !== activeSession
                    )
                      return current;
                    const next =
                      policyConfigCurrent?.() && isConfigOwner()
                        ? updated?.sessionId === activeSession.sessionId
                          ? updated.unavailable
                            ? current.workflowModeStatus === 'syncing'
                              ? {
                                  ...current,
                                  workflowModeStatus: 'unknown' as const,
                                }
                              : current
                            : applyConfigOptions(
                                current,
                                updated.state.configOptions ?? [],
                              )
                          : configReadSettled
                            ? {
                                ...current,
                                workflowModeStatus: 'unknown' as const,
                              }
                            : current
                        : current;
                    return updated?.sessionId === activeSession.sessionId &&
                      !updated.unavailable &&
                      generation ===
                        sessionRecoveryGenerationRef.current.get(activeSession)
                      ? {
                          ...next,
                          context: {
                            ...(next.context?.sessionId === updated.sessionId
                              ? next.context
                              : { ...updated, state: {} }),
                            recovery: updated.recovery,
                          },
                        }
                      : { ...next };
                  });
                };
                if (generatedUiPolicyChanged) {
                  invalidateGeneratedUi(activeSession, 'policy', null);
                  activeSession.session.generatedUi = undefined;
                  publishContext();
                }
                void withActionTimeout(
                  activeSession.context(),
                  'Refresh session context timed out',
                ).then(
                  (updated) => publishContext(updated, true),
                  () => publishContext(undefined, true),
                );
              }
              const transcriptUiEvents =
                subagentTranscriptModeRef.current === 'summary'
                  ? projectMainTranscriptEvents(uiEvents)
                  : uiEvents;
              if (event.type === 'state_resync_required') {
                const reason =
                  typeof event.data === 'object' && event.data !== null
                    ? (event.data as Record<string, unknown>).reason
                    : undefined;
                if (reason === 'epoch_reset') {
                  requestEpochResetReload();
                  break;
                }
              }
              bumpSessionEventSignals(
                uiEvents,
                setWorkspaceEventSignals,
                activeWorkspaceScoped
                  ? activeProductSessionContext.cwd
                  : undefined,
              );
              if (turnEvents.length > 0) {
                const hasGenerationSignal =
                  hasActiveGenerationSignal(turnEvents);
                setPromptStatus((current) =>
                  current === 'waiting' ||
                  (current === 'idle' && hasGenerationSignal)
                    ? 'streaming'
                    : current,
                );
              }
              // Flush buffered transcript events before settling a turn so the
              // turn's content is applied ahead of the assistant.done that
              // settle (and the restored-prompt / observer branches below)
              // dispatch. Guarded to turn terminals so steady streaming keeps
              // batching.
              const pendingRepair = liveJournalRepairRef.current;
              const repairTargetsTerminal =
                pendingRepair?.sessionId === activeSession.sessionId &&
                (event.type === 'turn_complete' ||
                  event.type === 'turn_error') &&
                eventPromptId(event) === pendingRepair.target.promptId;
              if (
                event.type === 'turn_complete' ||
                event.type === 'turn_error'
              ) {
                flushTranscriptSync();
              }
              // An old background terminal must not claim a local prompt
              // whose HTTP admission has not returned its ID yet.
              const activePromptSettled =
                !backgroundTerminal &&
                !ignoreStaleTerminal &&
                settleActivePromptFromTurnEvent(
                  activePromptsRef.current,
                  settledPromptsRef.current,
                  activeSession.sessionId,
                  event,
                  store,
                  setPromptStatus,
                  passiveAssistantDoneTimerRef,
                );
              let restoredPromptSettled = false;
              if (
                !activePromptSettled &&
                !queuedOnlyTerminal &&
                !ignoreStaleTerminal &&
                // A background execution's own terminal is not authoritative
                // for a restored FOREGROUND prompt; the live-state authority
                // still releases a background-only session on its next poll.
                !(
                  backgroundTerminal &&
                  getDaemonActivePrompt(activeSession) === true
                ) &&
                restoredActivePrompt &&
                (event.type === 'turn_complete' || event.type === 'turn_error')
              ) {
                // A refreshed page restores an already-running prompt without a
                // local ActivePrompt entry or prompt promise to settle. The daemon
                // terminal event is still authoritative, so end the restored
                // running state here instead of relying on the observer branch.
                settleRestoredActivePrompt();
                restoredPromptSettled = true;
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                const stopReason =
                  event.type === 'turn_complete'
                    ? ((event.data as DaemonTurnCompleteData | undefined)
                        ?.stopReason ?? 'end_turn')
                    : 'error';
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, stopReason),
                );
                if (!hasSessionActivePrompt()) {
                  setPromptStatus('idle');
                }
              }
              const hasBlockPathDebugEvent = uiEvents.some(
                (e) =>
                  e.type === 'debug' &&
                  !isUnrecognizedDiagnosticReason(e.debugReason),
              );
              // The debug guard below reads the committed store's active
              // assistant block, but batching leaves earlier chunks from this
              // same burst in the pending buffer until the macrotask flush. An
              // observer burst that interleaves a debug event between assistant
              // chunks would otherwise miss the still-pending assistant block
              // and let the debug event split it. Commit the buffer first so the
              // guard sees the effective state. Scoped to block-path debug events
              // because unrecognized diagnostics route to the sidechannel.
              if (!hasSessionActivePrompt() && hasBlockPathDebugEvent) {
                flushTranscriptSync();
              }
              const shouldGuardAssistant =
                !hasSessionActivePrompt() &&
                store.getSnapshot().activeAssistantBlockId != null;
              // `unrecognized_*` debug events route to the sidechannel
              // instead of `blocks[]` (#8823), so they cannot split the
              // streaming assistant block and must not be dropped here;
              // only block-path debug events still need the guard.
              const eventsToDispatch = shouldGuardAssistant
                ? transcriptUiEvents.filter(
                    (e) =>
                      e.type !== 'debug' ||
                      isUnrecognizedDiagnosticReason(e.debugReason),
                  )
                : transcriptUiEvents;
              enqueueTranscriptEvents(eventsToDispatch);
              for (const uiEvent of uiEvents) {
                if (
                  event.type === 'prompt_cancelled' &&
                  uiEvent.type === 'prompt.cancelled' &&
                  !queuedOnlyTerminal &&
                  (restoredActivePrompt ||
                    uiEvent.originatorClientId !== activeSession.clientId)
                ) {
                  dispatchTranscriptNow(
                    assistantDoneFromTurnEvent(event, 'cancelled'),
                  );
                  const cancellingRestoredPrompt = restoredActivePrompt;
                  settleRestoredActivePrompt();
                  restoredPromptSettled = true;
                  clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                  if (!cancellingRestoredPrompt) {
                    activePromptsRef.current.delete(activeSession.sessionId);
                  }
                  if (!hasSessionActivePrompt()) {
                    setPromptStatus('idle');
                  }
                } else if (uiEvent.type === 'session.replay_complete') {
                  // Flush first so the awaitingResync read below reflects every
                  // event up to replay_complete (e.g. a buffered
                  // state_resync_required from this same burst).
                  flushTranscriptSync();
                  setConnection((c) => ({ ...c, catchingUp: undefined }));
                  if (store.getSnapshot().awaitingResync) {
                    store.clearAwaitingResync();
                  }
                  if (!hasSessionActivePrompt()) {
                    clearPassiveAssistantDoneTimer(
                      passiveAssistantDoneTimerRef,
                    );
                    dispatchTranscriptNow({
                      type: 'assistant.done',
                      reason: 'replay_complete',
                    });
                    // "History caught up" is not "turn finished". Finishing the
                    // replayed streaming block above is right either way, but
                    // an observer pane reconnecting mid-turn would otherwise
                    // settle here and — inside a long silent tool call there is
                    // no next event to revive it — stay settled (#9487).
                    if (maySettleToIdle()) {
                      setPromptStatus('idle');
                    }
                  }
                }
              }
              // A restored active prompt is not in activePromptsRef because this
              // browser did not submit it. Treat it as active here too; otherwise
              // the passive observer timer can briefly mark a still-running turn
              // idle between sparse tool/thinking updates.
              const isObserver =
                !activePromptSettled &&
                !queuedOnlyTerminal &&
                !restoredPromptSettled &&
                !hasSessionActivePrompt();
              if (isObserver) {
                const hasUserMsg = turnEvents.some(
                  (e) => e.type === 'user.text.delta',
                );
                if (hasUserMsg) {
                  setPromptStatus('waiting');
                } else if (hasActiveGenerationSignal(turnEvents)) {
                  setPromptStatus((current) =>
                    current === 'idle' ? 'streaming' : current,
                  );
                }
              }
              if (
                isObserver &&
                !ignoreStaleTerminal &&
                event.type === 'turn_complete'
              ) {
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                const stopReason =
                  (event.data as DaemonTurnCompleteData | undefined)
                    ?.stopReason ?? 'end_turn';
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, stopReason),
                );
                setPromptStatus('idle');
              } else if (
                isObserver &&
                !ignoreStaleTerminal &&
                event.type === 'turn_error'
              ) {
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, 'error'),
                );
                setPromptStatus('idle');
              } else if (isObserver && hasActiveGenerationSignal(turnEvents)) {
                schedulePassiveAssistantDone(
                  store,
                  passiveAssistantDoneTimerRef,
                  'passive_observer',
                  3000,
                  () => {
                    // Silence is not a terminal signal: one tool call
                    // routinely runs far longer than this window without
                    // emitting an event, and dropping the pane's loading
                    // state there is exactly the mid-turn indicator loss in
                    // #9487. The stale streaming block is still finished
                    // above; settle the prompt state only when the daemon
                    // does not contradict it.
                    if (!maySettleToIdle()) return;
                    setPromptStatus('idle');
                  },
                );
              }
              if (sessionRef.current === activeSession) {
                turnNotifications.observe(activeSession, event, false, () => {
                  if (event.type === 'permission_request')
                    flushTranscriptSync();
                  return getTurnNotificationContent(
                    event,
                    store.getSnapshot().blocks,
                    connectionRef.current.sessionId === activeSession.sessionId
                      ? connectionRef.current.displayName
                      : getActiveSessionDisplayName(activeSession),
                  );
                });
              }
              if (
                event.type === 'turn_complete' ||
                event.type === 'turn_error'
              ) {
                // `turn_error` adds its terminal error block after the earlier
                // pre-settlement flush. Commit that projection before hosts run.
                flushTranscriptSync();
                const settlement = promptSettledFromTurnEvent(
                  activeSession.sessionId,
                  event,
                );
                if (settlement && !repairTargetsTerminal) {
                  publishPromptSettlement({
                    ...settlement,
                    ...(queuedOnlyTerminal ? { queued: true } : {}),
                    ...(replayingEvents ? { replay: true } : {}),
                  });
                }
              }
              if (repairTargetsTerminal && pendingRepair) {
                pendingRepair.terminalSeen = true;
                queueMicrotask(tryLiveJournalRepair);
              } else if (pendingRepair?.terminalSeen) {
                queueMicrotask(tryLiveJournalRepair);
              }
              // ── state_resync_required handling ──────────────────────
              // Resyncs are transcript recovery signals, not prompt terminal
              // signals. For epoch_reset and ring_evicted we reload the session
              // snapshot; the fresh /load response is the source of truth for
              // hasActivePrompt and transcript replay.
              if (event.type === 'state_resync_required') {
                const reason =
                  typeof event.data === 'object' && event.data !== null
                    ? (event.data as Record<string, unknown>).reason
                    : undefined;
                if (reason !== 'epoch_reset') {
                  // Resync asks us to rebuild transcript state, but it is not a
                  // prompt terminal signal. Keep loading alive for local/restored
                  // prompts until turn_complete, turn_error, or prompt_cancelled.
                  if (maySettleToIdle()) {
                    setPromptStatus('idle');
                    clearPassiveAssistantDoneTimer(
                      passiveAssistantDoneTimerRef,
                    );
                  }
                  clearPendingTranscriptEvents();
                  acceptedPermissions.reconcile(activeSession.sessionId, store);
                  resyncSnapshotPending = true;
                  // The transport cannot guarantee incremental replay. Reload
                  // the snapshot so compactedReplay/liveJournal rebuild the window.
                  console.warn(
                    '[DaemonSessionProvider] event stream resync (sessionId=%s, reason=%s)',
                    activeSession.sessionId,
                    typeof reason === 'string' ? reason : 'unknown',
                  );
                  resyncRequested = true;
                  nextSseConnectReason = 'state_resync';
                  session = undefined;
                  sessionRef.current = undefined;
                  hasCurrentSessionActivePromptRef.current = () => false;
                  settleCurrentSessionRestoredPromptRef.current = () => false;
                  setConnection((current) => ({
                    ...current,
                    status: 'connecting',
                    error: undefined,
                    errorStatus: resolveConnectionErrorStatus(
                      undefined,
                      current.errorStatus,
                    ),
                  }));
                  break;
                }
              }
              // session_closed with reason 'client_close' means the
              // user explicitly deleted the session. Stop the
              // reconnect loop — without this, the next iteration
              // would call createOrAttach and auto-create a new
              // session, undoing the user's delete action.
              // Other reasons (idle_timeout, last_client_detached)
              // fall through to the normal reconnect path.
              if (
                event.type === 'session_closed' &&
                (event.data as Record<string, unknown> | undefined)?.reason ===
                  'client_close'
              ) {
                userDeletedSession = true;
                const closedData = event.data as Record<string, unknown>;
                workspaceRuntimeStopped =
                  closedData.cause === 'workspace_runtime_stop';
                stopPersistenceUnconfirmed =
                  closedData.persistenceUnconfirmed === true;
                const closedSessionId = activeSession.sessionId;
                acceptedPermissions.clearSession(closedSessionId);
                invalidateGeneratedUi(
                  activeSession,
                  workspaceRuntimeStopped ? 'runtime-stopped' : 'deleted',
                  workspaceRuntimeStopped ? null : closedSessionId,
                );
                const active = activePromptsRef.current.get(closedSessionId);
                active?.controller.abort();
                activePromptsRef.current.delete(closedSessionId);
                session = undefined;
                sessionRef.current = undefined;
                break;
              }
            } catch (error) {
              if (sessionRef.current !== activeSession) break;
              const message =
                error instanceof Error ? error.message : String(error);
              addNotice({
                severity: 'warning',
                category: 'protocol',
                operation: 'normalize_event',
                code: 'daemon.event_malformed',
                message: 'Skipped malformed daemon event',
                debugMessage: message,
                recoverable: true,
              });
              console.warn(
                '[DaemonSessionProvider] skipped malformed daemon event:',
                error,
              );
            }
          }
          trajectoryLiveStore.invalidate(activeSession, 'stream_closed');
          retryablePayloadTooLargeAttempts = 0;
          if (
            sessionRef.current !== activeSession &&
            !resyncRequested &&
            !userDeletedSession
          ) {
            clearPendingTranscriptEvents();
            clearEventStream();
            return;
          }
          // The stream ended or broke: apply any buffered transcript events now
          // so post-loop handling (and consumers reading the snapshot) see a
          // complete transcript without waiting for the scheduled flush.
          flushTranscriptSync();
          const restartRequested = eventStream.restartRequested;
          const streamSuspended =
            eventStream.suspended === true ||
            eventStreamSuspensionRef.current?.isSuspended() === true;
          clearEventStream();
          if (streamSuspended && !disposed && !abort.signal.aborted) {
            await eventStreamSuspensionRef.current?.waitWhileSuspended(
              abort.signal,
            );
            if (disposed || abort.signal.aborted) return;
            nextSseConnectReason = 'resume';
            reconnectAttempt = 0;
            skipMetadataRefresh = metadataApplied;
            continue;
          }
          if (workspaceRuntimeStopped) {
            runtimeStoppedOwnerRef.current = runtimeStopOwner;
            dispatchTranscriptNow({
              type: 'assistant.done',
              reason: 'cancelled',
            });
            setPromptStatus('idle');
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            setConnectionSynchronous((current) => ({
              ...current,
              status: 'disconnected',
              runtimeStopped: true,
              runtimeStopPersistenceUnconfirmed: stopPersistenceUnconfirmed,
              loadingTranscript: false,
              catchingUp: false,
              backgroundTurn: undefined,
              goalState: undefined,
              retryStatus: undefined,
              error: undefined,
              errorStatus: undefined,
            }));
            return;
          }
          if (restartRequested) {
            nextSseConnectReason =
              eventStream.restartConnectReason ?? 'prompt_restart';
            nextMinStreamActivityAt = eventStream.restartMinStreamActivityAt;
            reconnectAttempt = 0;
            skipMetadataRefresh = metadataApplied;
            continue;
          }
          if (userDeletedSession) {
            // Session was explicitly closed (user deleted it). Do NOT
            // reconnect — doing so would auto-create a new session.
            // Note: we intentionally do NOT call setRestoreSessionId(undefined)
            // here because restoreSessionId is in the useEffect dependency
            // array — changing it would trigger an effect re-run that could
            // create a new session via createOrAttach.
            dispatchTranscriptNow({
              type: 'assistant.done',
              reason: 'cancelled',
            });
            setPromptStatus('idle');
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setConnection((current) => ({
              ...clearNonWorkspaceSessionState(current),
              status: 'disconnected',
              sessionId: undefined,
              context: undefined,
              workflowMode: undefined,
              workflowModeStatus: 'unknown',
              workflowModePending: false,
              reasoning: undefined,
              models: getWorkspaceModelsAfterSessionClear(current),
              backgroundTurn: undefined,
              finishedBackgroundTurnId: undefined,
              backgroundTurnObservedAt: undefined,
              goalState: undefined,
              retryStatus: undefined,
              error: undefined,
              errorStatus: undefined,
              missingSession: false,
              sessionArchived: undefined,
              transcriptTooLarge: undefined,
            }));
            return;
          }
          if (manualSessionClearRef.current) {
            session = undefined;
            sessionRef.current = undefined;
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            return;
          }
          if (!disposed && !abort.signal.aborted && !resyncRequested) {
            void availabilityRef.current?.check();
            nextSseConnectReason = 'stream_end';
            // Keep the session handle after a normal SSE close so the next
            // subscription can resume from DaemonSessionClient.lastEventId.
            if (sessionRef.current === activeSession) {
              console.debug('[DaemonSessionProvider] SSE stream ended');
              acceptedPermissions.reconcile(activeSession.sessionId, store);
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              if (maySettleToIdle()) {
                // A transport close is only a safe "done" signal for passive
                // observers. When a local/restored prompt is still active, the
                // daemon may continue running while we reconnect via
                // Last-Event-ID, so keep the prompt in streaming state until a
                // real turn_complete/turn_error/prompt_cancelled arrives. The
                // daemon's live prompt state is the same authority: while it
                // reports the turn in flight, a dropped stream (proxy idle
                // timeout mid silent tool gap) must not settle the pane — the
                // resume finds no new events inside the gap to revive it
                // (#9487).
                setPromptStatus('idle');
                dispatchTranscriptNow({
                  type: 'assistant.done',
                  reason: 'stream_ended',
                });
              }
            }
            setConnection((current) => ({
              ...current,
              status: current.status === 'error' ? 'error' : 'disconnected',
              error: current.status === 'error' ? current.error : undefined,
              errorStatus: resolveConnectionErrorStatus(
                undefined,
                current.errorStatus,
              ),
            }));
          }
        } catch (error) {
          inFlight.release();
          if (runnerSession)
            trajectoryLiveStore.invalidate(runnerSession, 'stream_error');
          const restartRequested = eventStream?.restartRequested === true;
          const restartConnectReason = eventStream?.restartConnectReason;
          const restartMinStreamActivityAt =
            eventStream?.restartMinStreamActivityAt;
          const streamSuspended = eventStream?.suspended === true;
          clearEventStream();
          if (session && sessionRef.current !== session) {
            clearPendingTranscriptEvents();
            return;
          }
          if (streamSuspended && !disposed && !abort.signal.aborted) {
            flushTranscriptSync();
            await eventStreamSuspensionRef.current?.waitWhileSuspended(
              abort.signal,
            );
            if (disposed || abort.signal.aborted) return;
            nextSseConnectReason = 'resume';
            reconnectAttempt = 0;
            skipMetadataRefresh = metadataApplied;
            continue;
          }
          if (restartRequested && !disposed && !abort.signal.aborted) {
            flushTranscriptSync();
            nextSseConnectReason = restartConnectReason ?? 'prompt_restart';
            nextMinStreamActivityAt = restartMinStreamActivityAt;
            reconnectAttempt = 0;
            skipMetadataRefresh = metadataApplied;
            continue;
          }
          if (disposed || abort.signal.aborted) return;
          availabilityRef.current?.reportFailure(
            error,
            undefined,
            availabilityGeneration,
          );
          // The loop threw, so the in-try post-loop flush was skipped. Apply
          // buffered transcript events now: leaving them with a scheduled timer
          // would let it fire after a reconnect reset and dispatch stale events.
          // Flush (not clear) because the retriable path below resumes via
          // Last-Event-ID without resetting the store — clearing would drop
          // events the SSE client already yielded (lastSeenEventId has advanced
          // past them).
          flushTranscriptSync();
          const capacityRejected = isAcpChildCapacityError(error);
          const message = capacityRejected
            ? getTranslator('en')('daemon.capacity.exhausted')
            : error instanceof Error
              ? error.message
              : String(error);
          const errorStatus = extractHttpStatus(error);
          if (
            activeSessionContextRef.current?.kind === 'standalone' &&
            !standaloneCreateAttempted
          ) {
            setConnection((current) => ({
              ...current,
              standaloneSession: {
                ...current.standaloneSession,
                errorCode: getDaemonErrorCode(error),
              },
            }));
          }
          if (standaloneCreateAttempted) {
            standaloneCreateAttempted = false;
            manualSessionClearRef.current = true;
            const outcomeUnknown =
              error instanceof DaemonStandaloneCreationOutcomeUnknownError;
            setConnection((current) => ({
              ...getConnectionAfterSessionClear(
                current,
                current.sessionId,
                false,
              ),
              status: 'error',
              ...(outcomeUnknown ? { sessionId: error.sessionId } : {}),
              sessionContext: { kind: 'standalone' },
              workspaceCwd: undefined,
              standaloneSession: outcomeUnknown
                ? {
                    creationRecovery: error.recovery,
                    errorCode: getDaemonErrorCode(error.originalError),
                  }
                : {
                    errorCode:
                      error instanceof DaemonCapabilityMissingError
                        ? error.capability
                        : getDaemonErrorCode(error),
                  },
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                outcomeUnknown
                  ? extractHttpStatus(error.originalError)
                  : errorStatus,
                current.errorStatus,
              ),
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          }
          const pendingLoad = pendingSessionLoadRef.current;
          const pendingLoadContextMatches =
            pendingLoad === undefined ||
            restoreSessionContextMatches(
              pendingLoad.sessionContext,
              activeSessionContextRef.current,
            );
          const retainedOutcome = retained.resolve(
            error,
            pendingLoadContextMatches,
            pendingLoad?.sessionId,
          );
          if (retainedOutcome === 'stale') return;
          const restoreRetryDelayMs = getRestoreInProgressRetryDelayMs(error);
          const pendingLoadMatches =
            pendingLoadContextMatches &&
            (pendingLoad === undefined ||
              pendingLoad.sessionId === restoreSessionId);
          if (
            !capacityRejected &&
            autoReconnect &&
            loadingRequestedSession &&
            ((restoreRetryDelayMs !== undefined && pendingLoadMatches) ||
              (pendingLoad?.sessionId === restoreSessionId &&
                pendingLoadContextMatches &&
                isClosingSessionLoadError(
                  error,
                  !capabilities?.features.includes(CLIENT_IDENTITY_FEATURE),
                )))
          ) {
            reconnectAttempt += 1;
            const reconnectConfig = reconnectConfigRef.current;
            await delay(
              restoreRetryDelayMs ??
                getReconnectDelayMs(
                  reconnectAttempt,
                  reconnectConfig.reconnectDelayMs,
                  reconnectConfig.maxReconnectDelayMs,
                ),
              abort.signal,
            );
            if (
              pendingLoad !== undefined &&
              pendingSessionLoadRef.current !== pendingLoad
            ) {
              return;
            }
            continue;
          }
          const failedSessionId =
            session?.sessionId ??
            reconnectSessionId ??
            epochResetSessionIdRef.current;
          const recoverySessionId = restoreSessionId ?? reconnectSessionId;
          const isAuthFailure = isAuthFailureHttpError(error);
          const isRetryable413 = isRetryablePayloadTooLargeHttpError(error);
          if (isRetryable413) {
            retryablePayloadTooLargeAttempts += 1;
          }
          const worktreeRestore = getWorktreeRestoreIntegrityError(error);
          const isTerminal =
            isTerminalSessionHttpError(error) ||
            (isRetryable413 &&
              retryablePayloadTooLargeAttempts >
                MAX_RETRYABLE_PAYLOAD_TOO_LARGE_ATTEMPTS);
          if (failedSessionId && (isAuthFailure || isTerminal)) {
            locallyBoundPromptIdsRef.current.delete(failedSessionId);
            if (epochResetSessionIdRef.current === failedSessionId) {
              epochResetSessionIdRef.current = undefined;
            }
            const active = activePromptsRef.current.get(failedSessionId);
            active?.controller.abort();
            activePromptsRef.current.delete(failedSessionId);
          }
          // Retriable transport failures are not prompt terminal events. Keep
          // restored/local prompts in streaming state until the daemon sends
          // turn_complete, turn_error, or prompt_cancelled — and likewise an
          // observed turn the daemon still reports in flight: the reconnect
          // resumes into the same silent gap with no events to revive a
          // settled indicator (#9487).
          clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
          if (isAuthFailure || isTerminal || maySettleToIdle()) {
            setPromptStatus('idle');
          }
          if (
            pendingLoad &&
            pendingLoadContextMatches &&
            (pendingLoad.sessionId === restoreSessionId ||
              pendingLoad.sessionId === reconnectSessionId)
          ) {
            if (
              skipNextCleanupDetachSessionRef.current?.sessionId ===
              pendingLoad.sessionId
            ) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
            detachPendingRestoredSession(pendingLoad);
            pendingSessionLoadRef.current = undefined;
            if (pendingLoad.timeout !== undefined) {
              clearTimeout(pendingLoad.timeout);
            }
            pendingLoad.reject(retained.formatRejection(error));
          }
          if (retainedOutcome === 'park') {
            retained.park(
              runnerSession,
              preservingTranscriptDuringLoad,
              capabilities,
              message,
              errorStatus,
            );
            return;
          }
          if (
            capacityRejected ||
            (session === undefined &&
              activeSessionContextRef.current?.kind === 'standalone' &&
              isSessionWriterBlockedCode(getDaemonErrorCode(error))) ||
            productContextFailure ||
            error instanceof AdapterSessionMismatch ||
            error instanceof DaemonCapabilityMissingError ||
            (session === undefined &&
              activeSessionContextRef.current?.kind !== 'workspace' &&
              activeSessionContextRef.current !== undefined &&
              isDaemonErrorExplicitlyNonRetryable(error))
          ) {
            setConnection((current) => ({
              ...current,
              status: 'error',
              capacityRecovery:
                capacityRejected && recoverySessionId
                  ? {
                      error,
                      sessionId: recoverySessionId,
                      sessionContext: activeSessionContextRef.current,
                      mode: restoreMode === 'load' ? 'load' : 'resume',
                    }
                  : undefined,
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              transcriptTooLarge: parseTranscriptTooLargeError(error),
              standaloneSession:
                activeSessionContextRef.current?.kind === 'standalone'
                  ? {
                      ...current.standaloneSession,
                      errorCode:
                        error instanceof DaemonCapabilityMissingError
                          ? error.capability
                          : getDaemonErrorCode(error),
                    }
                  : undefined,
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          }
          if (isAuthFailure || isTerminal) {
            if (session) {
              acceptedPermissions.clearSession(session.sessionId);
              invalidateGeneratedUi(
                session,
                isAuthFailure ? 'auth-failed' : 'deleted',
                isAuthFailure ? null : session.sessionId,
              );
            } else if (generatedUiRestoreTarget) {
              generatedUiLifecycle.invalidate({
                scopeId: generatedUiRestoreTarget.scopeId,
                ...(isAuthFailure
                  ? {}
                  : { sessionId: generatedUiRestoreTarget.sessionId }),
                reason: isAuthFailure ? 'auth-failed' : 'deleted',
              });
            }
            // Auth failures (401/403) and terminal session errors (404/410, and
            // 409 session_archived) must clear the session — the server-side
            // state is gone or inaccessible, so delta resume is impossible.
            session = undefined;
            sessionRef.current = undefined;
            if (isAuthFailure) {
              setConnection((current) => ({
                ...clearNonWorkspaceSessionState(current),
                status: 'error',
                sessionId: undefined,
                context: undefined,
                workflowMode: undefined,
                workflowModeStatus: 'unknown',
                workflowModePending: false,
                reasoning: undefined,
                models: getWorkspaceModelsAfterSessionClear(current),
                backgroundTurn: undefined,
                finishedBackgroundTurnId: undefined,
                backgroundTurnObservedAt: undefined,
                goalState: undefined,
                retryStatus: undefined,
                error: message,
                errorStatus: resolveConnectionErrorStatus(
                  errorStatus,
                  current.errorStatus,
                ),
                transcriptTooLarge: undefined,
                missingSession: false,
                capabilities: capabilities ?? current.capabilities,
                loadingTranscript: undefined,
                catchingUp: undefined,
              }));
              return;
            }
            const missingLoadedSession =
              loadingRequestedSession &&
              isMissingSessionHttpStatus(errorStatus);
            console.warn(
              '[DaemonSessionProvider] terminal session error (sessionId=%s, status=%d, message=%s)',
              failedSessionId,
              errorStatus,
              message,
            );
            setConnection((current) => ({
              ...clearNonWorkspaceSessionState(current),
              status: 'disconnected',
              worktreeRestoreCode: worktreeRestore?.code,
              sessionId: undefined,
              context: undefined,
              workflowMode: undefined,
              workflowModeStatus: 'unknown',
              workflowModePending: false,
              reasoning: undefined,
              models: getWorkspaceModelsAfterSessionClear(current),
              backgroundTurn: undefined,
              finishedBackgroundTurnId: undefined,
              backgroundTurnObservedAt: undefined,
              goalState: undefined,
              retryStatus: undefined,
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              // SSE errors should not create the missing-session empty state,
              // but they also must not clear one confirmed by load/heartbeat.
              missingSession:
                missingLoadedSession || current.missingSession === true,
              sessionArchived: isSessionArchivedHttpError(error) || undefined,
              transcriptTooLarge: parseTranscriptTooLargeError(error),
              capabilities: capabilities ?? current.capabilities,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          } else if (
            preservingTranscriptDuringLoad &&
            session === undefined &&
            pendingLoad?.sessionId === restoreSessionId &&
            sessionRef.current?.sessionId === restoreSessionId
          ) {
            // The refresh failed before replacing the old handle. Resume its
            // SSE directly instead of retrying load and registering another
            // attachment after the caller's promise has already been rejected.
            session = sessionRef.current;
            reconnectSessionId = session.sessionId;
            reconnectAttempt = 0;
            skipMetadataRefresh = true;
            continue;
          } else if (isRestoreInProgressLoadError(error)) {
            setConnection((current) => ({
              ...current,
              status: 'error',
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              transcriptTooLarge: retainTranscriptTooLarge(
                current.transcriptTooLarge,
                recoverySessionId,
              ),
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          } else {
            // Retriable error (network failure, timeout, etc.) — preserve
            // the session so the next iteration skips the full load() and
            // goes straight to events(). DaemonSessionClient tracks
            // lastSeenEventId internally; the next SSE subscription sends
            // Last-Event-ID and the daemon serves only delta events.
            // The transcript store is NOT reset — new events append to
            // existing blocks, avoiding a full re-render.
            console.debug(
              '[DaemonSessionProvider] retriable SSE error, preserving session for delta resume (sessionId=%s)',
              session?.sessionId,
            );
            if (eventStream) {
              nextSseConnectReason = 'transport_error';
            }
          }
          if (session && sessionRef.current === session) {
            acceptedPermissions.reconcile(session.sessionId, store);
          }
          if (!autoReconnect) {
            session = undefined;
            sessionRef.current = undefined;
            setConnection((current) => ({
              ...current,
              status: 'error',
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              transcriptTooLarge:
                parseTranscriptTooLargeError(error) ??
                retainTranscriptTooLarge(
                  current.transcriptTooLarge,
                  recoverySessionId,
                ),
              missingSession: false,
            }));
            return;
          }
          setConnection((current) => ({
            ...current,
            status: 'disconnected',
            errorStatus: resolveConnectionErrorStatus(
              errorStatus,
              current.errorStatus,
            ),
            missingSession: false,
            sessionArchived: undefined,
            transcriptTooLarge: retainTranscriptTooLarge(
              current.transcriptTooLarge,
              recoverySessionId,
            ),
            loadingTranscript: undefined,
          }));
        }

        if (disposed || abort.signal.aborted) return;
        if (!autoReconnect) {
          sessionRef.current = undefined;
          setConnection((current) => ({
            ...current,
            status: 'disconnected',
            loadingTranscript: undefined,
            catchingUp: undefined,
          }));
          return;
        }

        reconnectAttempt += 1;
        setConnection((current) => ({
          ...current,
          status: 'disconnected',
          error: undefined,
        }));
        await waitForSessionEventStreamReconnect(
          reconnectAttempt,
          reconnectConfigRef.current,
          abort.signal,
          reconnectAbortRef,
        );
        if (
          disposed ||
          abort.signal.aborted ||
          manualSessionClearRef.current ||
          isReconnectSuperseded(session, sessionRef.current)
        )
          return;
      }
    };

    void run();
    return () => {
      const isUnmounting = !mountedRef.current;
      const session = isUnmounting
        ? (sessionRef.current ?? runnerSession)
        : runnerSession;
      if (session) trajectoryLiveStore.invalidate(session, 'stream_closed');
      disposed = true;
      if (teardown.effectAbort === abort) teardown.effectAbort = undefined;
      unsubscribeGeneratedUiRevocation?.();
      abort.abort();
      const ownsCurrentSession =
        session !== undefined && sessionRef.current === session;
      const ownsEmptyState =
        session === undefined && sessionRef.current === undefined;
      const keepSessionForNextEffect =
        ownsCurrentSession &&
        (session === skipNextCleanupDetachSessionRef.current ||
          sessionContextResolutionErrorRef.current !== undefined);
      if (isUnmounting) sessionOpenScheduler.cancelAll();
      else if (!keepSessionForNextEffect)
        sessionOpenScheduler.cancelOwner(session);
      if (
        ownsCurrentSession &&
        sessionContextResolutionErrorRef.current !== undefined
      ) {
        contextErrorPreservedSessionRef.current = session;
        contextErrorPreservedProductContextRef.current =
          activeSessionContextRef.current;
      } else if (contextErrorPreservedSessionRef.current === session) {
        contextErrorPreservedSessionRef.current = undefined;
        contextErrorPreservedProductContextRef.current = undefined;
      }
      if (ownsCurrentSession || ownsEmptyState) {
        if (!keepSessionForNextEffect || isUnmounting || !session) {
          trajectoryLiveStore.clear();
        }
        // A same-attachment effect restart must flush events already yielded by
        // the SSE client, because its resume cursor has advanced past them.
        flushTranscriptSync();
      } else {
        // A replacement attachment owns the store now. Never let the old
        // runner's pending macrotask append its buffered events to that owner.
        clearPendingTranscriptEvents();
      }
      acceptedPermissions.clearOnCleanup({
        sessionId: session?.sessionId,
        currentSessionId: sessionRef.current?.sessionId,
        ownsCurrentSession,
        ownsEmptyState,
        keepSession: keepSessionForNextEffect && !isUnmounting,
      });
      if (ownsCurrentSession && (!keepSessionForNextEffect || isUnmounting)) {
        hasCurrentSessionActivePromptRef.current = () => false;
        settleCurrentSessionRestoredPromptRef.current = () => false;
        setPromptStatus('idle');
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      }
      if (
        effectPendingSessionLoad !== undefined &&
        pendingSessionLoadRef.current === effectPendingSessionLoad &&
        (ownsCurrentSession || ownsEmptyState) &&
        (!keepSessionForNextEffect || isUnmounting)
      ) {
        detachPendingRestoredSession(pendingSessionLoadRef.current);
        if (pendingSessionLoadRef.current.timeout !== undefined) {
          clearTimeout(pendingSessionLoadRef.current.timeout);
        }
        pendingSessionLoadRef.current.reject(
          new DOMException('Session load interrupted by cleanup', 'AbortError'),
        );
        pendingSessionLoadRef.current = undefined;
      }
      if (isUnmounting) {
        detachPendingRestoredSession(pendingSessionLoadRef.current);
      }
      inFlight.release();
      if (runnerClient && activeDaemonClientRef.current === runnerClient) {
        activeDaemonClientRef.current = undefined;
      }
      if (ownsCurrentSession && (!keepSessionForNextEffect || isUnmounting)) {
        detachDaemonSessionBestEffort({
          session,
          adapterOwnedSessions,
          baseUrl: resolvedBaseUrl,
          token: resolvedToken,
          fetch: teardown.fetch,
          warnOnFailure: true,
        });
        sessionRef.current = undefined;
      }
    };
  }, [
    teardownRef,
    restoring,
    autoConnect,
    autoReconnect,
    generatedUiLifecycle,
    invalidateGeneratedUi,
    prefetchGitBranch,
    prefetchSkills,
    turnNotifications,
    resolvedBaseUrl,
    resolvedToken,
    resolveSessionClient,
    createWorkspaceSession,
    resolveGeneratedUiScope,
    sessionEffectContext,
    hasSessionAdapter,
    sessionContextResolutionError,
    modelServiceId,
    sessionScope,
    maxQueued,
    maxBlocks,
    maxRetainedBytes,
    store,
    sessionOpenScheduler,
    turnNavigationStore,
    trajectoryLiveStore,
    acceptedPermissions,
    freshSession,
    restoreSessionId,
    restoreSessionContext,
    restoreMode,
    restoreSessionNonce,
    attachSessionNonce,
    newSessionNonce,
    legacyClientIdDependency,
    shouldDeferInitialSessionCreation,
    clearNotices,
    addNotice,
    dismissNotice,
    publishPromptSettlement,
    setConnectionSynchronous,
  ]);

  useEffect(() => {
    if (
      availability !== 'available' ||
      !heartbeatSupportedRef.current ||
      connection.status !== 'connected' ||
      heartbeatIntervalMs <= 0 ||
      heartbeatFailureThreshold <= 0 ||
      !connection.sessionId
    ) {
      return undefined;
    }
    let disposed = false;
    const timer = setInterval(() => {
      const session = sessionRef.current;
      if (!session) return;
      if (heartbeatFailureStateRef.current.session !== session) {
        heartbeatFailureStateRef.current = {
          session,
          consecutiveFailures: 0,
        };
      }
      const heartbeatFailureState = heartbeatFailureStateRef.current;
      session
        .heartbeat()
        .then(() => {
          if (
            disposed ||
            sessionRef.current !== session ||
            heartbeatFailureStateRef.current !== heartbeatFailureState
          ) {
            return;
          }
          if (
            heartbeatFailureState.consecutiveFailures >=
            heartbeatFailureThreshold
          ) {
            setConnection((current) =>
              current.sessionId === session.sessionId
                ? {
                    ...current,
                    status: 'connected',
                    error: undefined,
                    errorStatus: undefined,
                  }
                : current,
            );
          }
          heartbeatFailureState.consecutiveFailures = 0;
          heartbeatFailureState.lastHttpError = undefined;
        })
        .catch((error: unknown) => {
          if (
            disposed ||
            sessionRef.current !== session ||
            heartbeatFailureStateRef.current !== heartbeatFailureState
          ) {
            return;
          }
          heartbeatFailureState.consecutiveFailures += 1;
          const message =
            error instanceof Error ? error.message : 'Session heartbeat failed';
          const thisErrorStatus = extractHttpStatus(error);
          if (thisErrorStatus !== undefined) {
            const lastStatus = heartbeatFailureState.lastHttpError?.status;
            heartbeatFailureState.lastHttpError = {
              status:
                resolveConnectionErrorStatus(thisErrorStatus, lastStatus) ??
                thisErrorStatus,
              message: isMissingSessionHttpStatus(lastStatus)
                ? (heartbeatFailureState.lastHttpError?.message ?? message)
                : message,
            };
          }
          if (
            heartbeatFailureState.consecutiveFailures <
            heartbeatFailureThreshold
          ) {
            return;
          }
          const errorStatus = heartbeatFailureState.lastHttpError?.status;
          const effectiveMessage =
            heartbeatFailureState.lastHttpError?.message ?? message;
          const authFailure =
            errorStatus !== undefined &&
            AUTH_FAILURE_HTTP_STATUSES.has(errorStatus);
          const missingSession = isMissingSessionHttpStatus(errorStatus);
          if (authFailure || missingSession) {
            invalidateGeneratedUi(
              session,
              authFailure ? 'auth-failed' : 'deleted',
              authFailure ? null : session.sessionId,
            );
            trajectoryLiveStore.invalidate(
              session,
              authFailure ? 'auth_failure' : 'session_missing',
            );
            const deadSessionId = session.sessionId;
            if (missingSession) {
              console.warn(
                '[DaemonSessionProvider] heartbeat detected missing session (sessionId=%s, status=%d)',
                deadSessionId,
                errorStatus,
              );
            } else {
              console.warn(
                '[DaemonSessionProvider] heartbeat auth failure (sessionId=%s, status=%d)',
                deadSessionId,
                errorStatus,
              );
            }
            locallyBoundPromptIdsRef.current.delete(deadSessionId);
            const active = activePromptsRef.current.get(deadSessionId);
            active?.controller.abort();
            activePromptsRef.current.delete(deadSessionId);
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setPromptStatus('idle');
            if (sessionRef.current === session) {
              if (missingSession) {
                manualSessionClearRef.current = true;
              }
              sessionRef.current = undefined;
            }
          }
          setConnection((current) =>
            current.sessionId === session.sessionId
              ? {
                  ...(authFailure || missingSession
                    ? clearNonWorkspaceSessionState(current)
                    : current),
                  status: authFailure ? 'error' : 'disconnected',
                  error: effectiveMessage,
                  errorStatus: resolveConnectionErrorStatus(
                    errorStatus,
                    current.errorStatus,
                  ),
                  transcriptTooLarge: undefined,
                  missingSession,
                  ...(authFailure || missingSession
                    ? {
                        sessionId: undefined,
                        context: undefined,
                        workflowMode: undefined,
                        workflowModeStatus: 'unknown',
                        workflowModePending: false,
                        reasoning: undefined,
                        models: getWorkspaceModelsAfterSessionClear(current),
                        backgroundTurn: undefined,
                        finishedBackgroundTurnId: undefined,
                        backgroundTurnObservedAt: undefined,
                        goalState: undefined,
                        retryStatus: undefined,
                        loadingTranscript: undefined,
                        catchingUp: undefined,
                      }
                    : {}),
                }
              : current,
          );
        });
    }, heartbeatIntervalMs);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [
    connection.sessionId,
    connection.status,
    heartbeatFailureThreshold,
    heartbeatIntervalMs,
    invalidateGeneratedUi,
    trajectoryLiveStore,
    availability,
  ]);

  const settleAdmittedPrompt = useCallback(
    (owner: DaemonSessionClient, promptId: string) => {
      const active = activePromptsRef.current.get(owner.sessionId);
      if (active?.promptId !== promptId) return;
      const terminal = active.replayedTurnEvents?.get(promptId);
      delete active.replayedTurnEvents;
      if (terminal) {
        settleActivePromptFromTurnEvent(
          activePromptsRef.current,
          settledPromptsRef.current,
          owner.sessionId,
          terminal,
          store,
          setPromptStatus,
          passiveAssistantDoneTimerRef,
          { requireBoundPromptId: true, transcriptAlreadyApplied: true },
        );
        turnNotifications.observe(owner, terminal, true);
      }
    },
    [store, turnNotifications],
  );

  const baseActions = useMemo<DaemonSessionActions>(
    () =>
      createDaemonSessionActions({
        getSessionAdapter: () => sessionAdapterRef.current,
        getClient: () =>
          workspaceClientRef.current ?? activeDaemonClientRef.current,
        getPromptStatus: () => promptStatusRef.current,
        store,
        sessionRef,
        activePromptsRef,
        settledPromptsRef,
        pendingSessionLoadRef,
        pendingSessionLoadIdRef,
        sessionConfigGeneration: sessionConfigGenerationRef.current,
        sessionRecoveryGeneration: sessionRecoveryGenerationRef.current,
        heartbeatSupportedRef,
        manualSessionClearRef,
        skipNextCleanupDetachSessionRef,
        passiveAssistantDoneTimerRef,
        daemonActivePromptRef,
        hasSessionActivePrompt: () =>
          hasCurrentSessionActivePromptRef.current(),
        settleRestoredActivePrompt: () =>
          settleCurrentSessionRestoredPromptRef.current(),
        flushTranscript: () => flushCurrentTranscriptRef.current(),
        getEventDetailMode: () => subagentTranscriptModeRef.current,
        resetCurrentSessionActivePrompt: () => {
          hasCurrentSessionActivePromptRef.current = () => false;
          settleCurrentSessionRestoredPromptRef.current = () => false;
        },
        ...createSessionEventStreamControls({
          eventStreamRef,
          reconnectAbortRef,
          sessionRef,
          teardownRef,
          adapterOwnedSessions: adapterOwnedSessionsRef.current,
          restartEventStreamOnPrompt,
        }),
        getCapabilities: () =>
          sessionCapabilitiesRef.current ?? connectionRef.current.capabilities,
        acceptedPermissions,
        getCreateSessionRequest: () => ({
          ...createSessionRequestRef.current,
          sessionScope: 'thread',
          workspaceCwd:
            activeWorkspaceCwdRef.current ?? sessionRef.current?.workspaceCwd,
        }),
        createDetachedSession: (
          workspaceCwd?: string,
          overrides?: DetachedCreateSessionOverrides,
        ) => {
          const client = resolveSessionClient();
          const request = buildDetachedSessionCreateRequest(
            createSessionRequestRef.current,
            workspaceCwd ??
              activeWorkspaceCwdRef.current ??
              sessionRef.current?.workspaceCwd,
            overrides,
          );
          const requestClientId = clientId
            ? clientIdRef.current
            : getStableClientId(undefined);
          return createWorkspaceSession(client, request, requestClientId).then(
            (owner) => {
              const ownerContext = daemonClientSessionContext(owner);
              return ownerContext
                ? turnNotifications.remember(owner, ownerContext)
                : owner;
            },
          );
        },
        createDetachedStandaloneSession: (overrides) => {
          const adapter = sessionAdapterRef.current;
          const client = resolveSessionClient();
          const approvalMode = resolveStandaloneApprovalMode(
            overrides?.approvalMode ??
              createSessionRequestRef.current?.approvalMode,
          );
          const modelServiceId =
            overrides?.modelServiceId ??
            createSessionRequestRef.current?.modelServiceId;
          const startupConfig = overrides?.startupConfig;
          const createOptions: CreateStandaloneSessionOptions = {
            ...(startupConfig
              ? { startupConfig }
              : modelServiceId !== undefined
                ? { modelServiceId }
                : {}),
            ...(approvalMode !== undefined ? { approvalMode } : {}),
          };
          const created = adapter
            ? adapter.create(client, createOptions, DaemonSessionClient)
            : DaemonSessionClient.createStandalone(client, createOptions);
          return created.then((owner) => {
            if (adapter) adapterOwnedSessionsRef.current.add(owner);
            return turnNotifications.remember(owner, { kind: 'standalone' });
          });
        },
        loadDetachedSession: (sessionId, context) => {
          const caps =
            sessionCapabilitiesRef.current ??
            connectionRef.current.capabilities;
          const isWorkspace = context.kind === 'workspace';
          return loadDetachedSession({
            client: resolveSessionClient(),
            sessionId,
            clientId: getStableClientId(legacyClientIdDependency),
            workspaceCwd: isWorkspace
              ? context.cwd
              : resolveLiveSessionWorkspaceCwd(caps),
            adapter: isWorkspace ? sessionAdapterRef.current : undefined,
            adapterOwnedSessions: adapterOwnedSessionsRef.current,
            request: {
              timeoutMs: resolveSessionRestoreTimeouts(caps).requestTimeoutMs,
              workspaceGeneration: workspaceGenerationRef.current,
              sourceType: sessionSourceTypeRef.current,
              historyPageSize: caps?.features.includes(
                SESSION_TRANSCRIPT_PAGINATION_FEATURE,
              )
                ? historyPageSizeRef.current
                : undefined,
            },
            summaryReplay: subagentTranscriptModeRef.current === 'summary',
          });
        },
        restoreDetachedWorktreeSession: (
          sessionId,
          { workspaceCwd, onProgress, released },
        ) => {
          const client =
            workspaceClientRef.current ??
            createDaemonClient({
              baseUrl: resolvedBaseUrl!,
              token: resolvedToken,
              clientType: 'unknown',
            });
          const capabilities = connectionRef.current.capabilities;
          const requestClientId = legacyClientIdDependency
            ? clientIdRef.current
            : getStableClientId(undefined, sessionId);
          if (released)
            restoring.track(client, workspaceCwd, sessionId, released);
          return DaemonSessionClient.restoreWorktree(
            client,
            sessionId,
            {
              workspaceCwd,
              onProgress,
              timeoutMs:
                resolveSessionRestoreTimeouts(capabilities).requestTimeoutMs,
              ...(sessionSourceTypeRef.current !== undefined
                ? { sourceType: sessionSourceTypeRef.current }
                : {}),
              ...(subagentTranscriptModeRef.current === 'summary'
                ? {
                    liveReplayMode: 'summary' as const,
                    compactedReplayMode: 'summary' as const,
                  }
                : {}),
              ...(historyPageSizeRef.current !== undefined &&
              capabilities?.features.includes(
                SESSION_TRANSCRIPT_PAGINATION_FEATURE,
              )
                ? { historyPageSize: historyPageSizeRef.current }
                : {}),
            },
            requestClientId,
          ).then((owner) =>
            turnNotifications.remember(owner, {
              kind: 'workspace',
              cwd: owner.workspaceCwd,
            }),
          );
        },
        getDefaultSessionContext: () => {
          const error = sessionContextResolutionErrorRef.current;
          if (error !== undefined) throw new Error(error);
          return resolvedSessionContextRef.current;
        },
        getConnection: () => connectionRef.current,
        addNotice,
        setConnection,
        setPromptStatus: (update) => {
          setPromptStatus(update);
        },
        setRestoreSessionId,
        setRestoreSessionContext,
        setRestoreMode,
        setRestoreSessionNonce,
        setAttachSessionNonce,
        setNewSessionNonce,
        clearLiveJournalRepair: () => {
          liveJournalRepairRef.current?.controller?.abort();
          liveJournalRepairRef.current = undefined;
        },
        markFreshEmptySession: freshSession.mark,
        clearFreshEmptySession: freshSession.clear,
        onGeneratedUiInvalidated: invalidateGeneratedUi,
        onPromptSettled: publishPromptSettlement,
        onPromptAdmitted: (owner, admission) => {
          bindPrompt(
            locallyBoundPromptIdsRef.current,
            owner.sessionId,
            admission.promptId,
          );
          if (sessionRef.current === owner) {
            if (admission.blockId) {
              const snapshot = store.getSnapshot();
              store.reset({
                ...snapshot,
                retainedBytes: undefined,
                blocks: snapshot.blocks.map((block) =>
                  block.id === admission.blockId &&
                  block.kind === 'user' &&
                  (block.promptId === undefined ||
                    block.promptId === admission.promptId)
                    ? { ...block, promptId: admission.promptId }
                    : block,
                ),
              });
            }
            turnNotifications.admit(owner, admission.promptId, admission.label);
          }
          if (
            sessionRef.current === owner &&
            turnNavigationStore.getSnapshot().sessionId === owner.sessionId
          ) {
            turnNavigationStore.recordPromptAdmitted(admission);
          }
          settleAdmittedPrompt(owner, admission.promptId);
        },
        onContinuationAdmitted: (owner, promptId) => {
          turnNotifications.admit(owner, promptId);
          settleAdmittedPrompt(owner, promptId);
        },
        onPromptRemoved: (owner, promptId, sessionId) => {
          unbindPrompt(
            locallyBoundPromptIdsRef.current,
            sessionId ?? owner.sessionId,
            promptId,
          );
          if (sessionId === undefined && sessionRef.current === owner)
            turnNotifications.remove(owner, promptId);
          if (
            sessionId === undefined &&
            sessionRef.current === owner &&
            turnNavigationStore.getSnapshot().sessionId === owner.sessionId
          ) {
            turnNavigationStore.recordPromptRemoved(promptId);
          }
        },
      }),
    [
      teardownRef,
      restoring,
      addNotice,
      invalidateGeneratedUi,
      clientId,
      legacyClientIdDependency,
      resolvedBaseUrl,
      publishPromptSettlement,
      resolvedToken,
      resolveSessionClient,
      createWorkspaceSession,
      restartEventStreamOnPrompt,
      settleAdmittedPrompt,
      turnNotifications,
      store,
      turnNavigationStore,
      acceptedPermissions,
      freshSession,
    ],
  );
  const actions = useMemo(
    () =>
      openScheduler.bindSessionActions(
        baseActions,
        sessionOpenScheduler,
        sessionRef,
        hasCurrentSessionActivePromptRef,
      ),
    [baseActions, sessionOpenScheduler],
  );
  repairReloadRef.current = actions.reloadSession;
  refreshModelsRef.current = actions.refreshModels;
  const modelPreferencesVersion =
    workspaceEventSignals.modelPreferencesVersion ?? 0;
  const lastModelPreferencesVersionRef = useRef(modelPreferencesVersion);
  useEffect(() => {
    if (modelPreferencesVersion === lastModelPreferencesVersionRef.current) {
      return;
    }
    lastModelPreferencesVersionRef.current = modelPreferencesVersion;
    const current = connectionRef.current;
    if (
      current.status !== 'connected' ||
      current.sessionContext?.kind !== 'workspace' ||
      !current.sessionId
    ) {
      return;
    }
    const refreshModels = refreshModelsRef.current;
    if (!refreshModels) return;
    void refreshModels(undefined, {
      reloadProviders: false,
      observeConfig: false,
    }).catch((error: unknown) => {
      console.warn(
        'Unable to refresh models after a model preference change',
        error,
      );
    });
  }, [modelPreferencesVersion]);
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || session.sessionId !== connection.sessionId) {
      transcriptHistoryRef.current.prefetched = undefined;
      return;
    }
    if (connection.status !== 'connected' || !transcriptHistoryState.hasMore)
      return;
    prefetchHistoryPage(
      session,
      transcriptHistoryRef.current,
      paginationGenerationRef.current,
      historyPageSize,
      subagentTranscriptMode,
    );
  }, [
    connection.sessionId,
    connection.status,
    historyPageSize,
    subagentTranscriptMode,
    transcriptHistoryState.hasMore,
  ]);
  useEffect(() => {
    if (promptStatus !== 'idle') return;
    queueMicrotask(() => tryLiveJournalRepairRef.current?.());
  }, [promptStatus]);
  const loadMoreTranscript = useCallback<DaemonTranscriptHistory['loadMore']>(
    async (options) => {
      const history = transcriptHistoryRef.current;
      const activeSession = sessionRef.current;
      if (
        history.loading ||
        !activeSession ||
        activeSession.sessionId !== history.sessionId
      ) {
        return;
      }
      if (history.paginationError) {
        if (options?.force !== true) {
          return;
        }
        // A fail-closed trim can drop both anchors. With neither cursor nor
        // beforeRecordId, the daemon defaults the request to the journal's
        // oldest page, which would be prepended below the window and re-stamp
        // a bogus anchor. Only the initial recovery deliberately reads the
        // latest page without an anchor.
        if (
          !history.initialPage &&
          history.beforeRecordId === undefined &&
          history.cursor === undefined
        ) {
          return;
        }
        // The failed page's cursor was never advanced, so clearing the
        // latched error retries that exact page.
        history.paginationError = false;
        history.hasMore = true;
      } else if (!history.hasMore) {
        return;
      }

      history.loading = true;
      setTranscriptHistoryState({
        hasMore: true,
        loading: true,
        capacityReached: false,
        paginationError: false,
      });
      const fetchPaginationGeneration = paginationGenerationRef.current;
      let terminalFailure = false;
      sessionOpenScheduler.beginCoreTranscript(activeSession);
      try {
        const page = await readHistoryPage(
          activeSession,
          history,
          fetchPaginationGeneration,
          historyPageSizeRef.current,
          subagentTranscriptModeRef.current,
          options?.restorePosition,
        );
        if (
          sessionRef.current !== activeSession ||
          transcriptHistoryRef.current !== history
        ) {
          return;
        }
        if (paginationGenerationRef.current !== fetchPaginationGeneration) {
          // A retention trim re-anchored pagination while this page was in
          // flight. The page was fetched against the stale anchor; merging it
          // would advance the anchor below the evicted band and make the
          // evicted-but-persisted records unreachable. Drop it without
          // mutating pagination state — every record it carries is older
          // than the new anchor and will be re-served by the next fetch.
          history.loading = false;
          setTranscriptHistoryState({
            hasMore: history.hasMore,
            loading: false,
            capacityReached: history.capacityReached,
            paginationError: history.paginationError,
          });
          return;
        }
        if (page.partial || page.replayError) {
          terminalFailure = true;
          throw new Error(
            page.replayError ??
              'Earlier session history was only partially read',
          );
        }

        const replayOpts = {
          ...eventOptionsRef.current,
          suppressOwnUserEcho: false,
          replayToolTiming: createReplayToolTiming(),
        };
        const nextBeforeRecordId = page.events
          .map(getPersistedReplayRecordId)
          .find((recordId): recordId is string => recordId !== undefined);
        const uiEvents: DaemonUiEvent[] = [];
        for (const replayEvent of page.events) {
          try {
            const transcriptEvents = filterDaemonUiEventsForTranscript(
              replayEvent,
              normalizeAndFilterEvent(
                replayEvent,
                activeSession.clientId,
                replayOpts,
                setConnection,
                { updateConnection: false },
              ),
              addNotice,
              dismissNotice,
            );
            uiEvents.push(
              ...(subagentTranscriptModeRef.current === 'summary'
                ? projectMainTranscriptEvents(transcriptEvents)
                : transcriptEvents),
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            addNotice({
              severity: 'warning',
              category: 'protocol',
              operation: 'normalize_event',
              code: 'daemon.replay_event_malformed',
              message: 'Skipped malformed history event',
              debugMessage: message,
              recoverable: true,
            });
            console.warn(
              '[DaemonSessionProvider] skipped malformed history event:',
              error,
            );
          }
        }
        const admission =
          uiEvents.length > 0
            ? materializeTranscriptHistory(
                store.getSnapshot(),
                uiEvents,
                maxBlocks,
              )
            : undefined;
        if (admission && !admission.admitted) {
          if (admission.impossible) {
            // A page that alone exceeds the whole window (block count or
            // byte budget) can never be admitted in any occupancy state.
            // Surface a terminal pagination failure instead of a re-openable
            // capacity latch — otherwise every later trim would re-offer the
            // same doomed page, and everything older than it would stay
            // unreachable with no terminal signal.
            history.rejectedPage = undefined;
            terminalFailure = true;
            throw new Error(
              'Earlier history page exceeds the transcript retention window',
            );
          }
          if (history.initialPage === 'pending') {
            history.initialPage = 'attempted';
          }
          history.hasMore = false;
          history.loading = false;
          history.capacityReached = true;
          // Remember the rejected page's footprint: the eviction re-open
          // must only fire once enough capacity has been freed for THIS page
          // to be admitted, or streaming trims churn fetch/reject/re-render.
          history.rejectedPage = {
            blocks: admission.pageBlocks,
            bytes: admission.pageBytes,
          };
          setTranscriptHistoryState({
            hasMore: false,
            loading: false,
            capacityReached: true,
            paginationError: false,
          });
          return;
        }
        const historyMaterialization = admission?.admitted
          ? admission.materialization
          : undefined;
        if (historyMaterialization) {
          history.rejectedPage = undefined;
          store.reset(
            applyTranscriptHistory(store.getSnapshot(), historyMaterialization),
          );
          const repair = liveJournalRepairRef.current;
          if (repair?.sessionId === activeSession.sessionId) {
            repair.checkpoint = applyTranscriptHistory(
              repair.checkpoint,
              historyMaterialization,
            );
          }
        }
        const { blocks } = store.getSnapshot();
        const hasCapacity =
          blocks.length < maxBlocks || blocks.some(isEvictableModLog);
        history.initialPage = undefined;
        history.capacityReached = page.hasMore && !hasCapacity;
        history.cursor =
          nextBeforeRecordId === undefined ? page.nextCursor : undefined;
        history.beforeRecordId = nextBeforeRecordId;
        history.hasMore = page.hasMore && hasCapacity;
        history.persistedReachable = page.hasMore;
        history.loading = false;
        setTranscriptHistoryState({
          hasMore: history.hasMore,
          loading: false,
          capacityReached: history.capacityReached,
          paginationError: false,
        });
      } catch (error) {
        if (
          sessionRef.current !== activeSession ||
          transcriptHistoryRef.current !== history
        ) {
          return;
        }
        if (paginationGenerationRef.current !== fetchPaginationGeneration) {
          // A retention trim re-anchored — or the fail-closed branch dropped —
          // the pagination anchor while this fetch was in flight. Restoring
          // `hasMore` here would revive the load-older affordance in the
          // anchor-less state the fail-closed branch just closed, and the next
          // fetch (no cursor, no beforeRecordId) would default to the oldest
          // page and corrupt the anchor. Leave the fail-closed state intact.
          history.loading = false;
          setTranscriptHistoryState({
            hasMore: history.hasMore,
            loading: false,
            capacityReached: history.capacityReached,
            paginationError: history.paginationError,
          });
          return;
        }
        const retryable =
          !terminalFailure &&
          (!(error instanceof DaemonHttpError) ||
            error.status >= 500 ||
            error.status === 408 ||
            error.status === 429);
        if (history.initialPage === 'pending') {
          history.initialPage = 'attempted';
        }
        history.hasMore = retryable;
        history.loading = false;
        history.capacityReached = false;
        history.paginationError = true;
        setTranscriptHistoryState({
          hasMore: retryable,
          loading: false,
          capacityReached: false,
          paginationError: true,
        });
        if (retryable) {
          addNotice({
            severity: 'warning',
            category: 'user_action',
            operation: 'load_session',
            code: 'daemon.transcript_history.failed',
            message: 'Failed to load earlier session history',
            debugMessage:
              error instanceof Error ? error.message : String(error),
            recoverable: retryable,
          });
        }
        throw error;
      } finally {
        sessionOpenScheduler.endCoreTranscript(activeSession);
        tryLiveJournalRepairRef.current?.();
      }
      // Overlap the next raw request with rendering the page just accepted.
      // The effect above handles initial load, reconnect and capacity recovery.
      if (
        sessionRef.current === activeSession &&
        transcriptHistoryRef.current === history &&
        paginationGenerationRef.current === fetchPaginationGeneration &&
        connectionRef.current.status === 'connected' &&
        connectionRef.current.sessionId === activeSession.sessionId
      ) {
        prefetchHistoryPage(
          activeSession,
          history,
          fetchPaginationGeneration,
          historyPageSizeRef.current,
          subagentTranscriptModeRef.current,
        );
      }
    },
    [addNotice, dismissNotice, maxBlocks, sessionOpenScheduler, store],
  );
  useEffect(() => {
    if (connection.status === 'connected' && awaitingInitialHistory) {
      void loadMoreTranscript().catch(() => {});
    }
  }, [
    awaitingInitialHistory,
    connection.sessionId,
    connection.status,
    loadMoreTranscript,
  ]);
  const transcriptHistoryValue = useMemo<DaemonTranscriptHistory>(() => {
    const history = transcriptHistoryRef.current;
    const active =
      connection.sessionId === history.sessionId &&
      sessionRef.current?.sessionId === history.sessionId;
    return {
      hasMore: active && transcriptHistoryState.hasMore,
      boundary: active ? (history.beforeRecordId ?? history.cursor) : undefined,
      loading: active && transcriptHistoryState.loading,
      capacityReached: active && transcriptHistoryState.capacityReached,
      paginationError: active && transcriptHistoryState.paginationError,
      loadMore: loadMoreTranscript,
    };
  }, [connection.sessionId, loadMoreTranscript, transcriptHistoryState]);
  const lastHandledSessionIdRef = useRef<
    string | undefined | typeof UNHANDLED_SESSION
  >(UNHANDLED_SESSION);
  const lastHandledSessionContextRef = useRef<
    DaemonProductSessionContext | undefined
  >(undefined);
  const lastHandledClientIdRef = useRef<string | undefined>(undefined);

  // Commit the controlled session change before the transcript reset notifies
  // subscribers. In React 18 a passive effect can otherwise render an empty
  // outgoing list before unmount, losing its reading position and preview.
  useLayoutEffect(() => {
    if (sessionContextResolutionError) return;
    const targetSessionContext =
      resolvedSessionContext ??
      // A failed controlled load leaves the target's workspace on the
      // connection for error rendering; never feed it back into the next
      // workspace-less switch.
      (connectionRef.current.error
        ? undefined
        : connectionRef.current.sessionContext);
    if (
      lastHandledSessionIdRef.current === sessionId &&
      sessionContextKey(lastHandledSessionContextRef.current) ===
        sessionContextKey(targetSessionContext) &&
      lastHandledClientIdRef.current === clientId
    ) {
      return;
    }
    lastHandledSessionIdRef.current = sessionId;
    lastHandledSessionContextRef.current = targetSessionContext;
    lastHandledClientIdRef.current = clientId;

    const currentSessionId = connectionRef.current.sessionId;
    if (
      sessionId === currentSessionId &&
      sessionContextKey(targetSessionContext) ===
        sessionContextKey(connectionRef.current.sessionContext) &&
      !connectionRef.current.standaloneSession?.creationRecovery
    ) {
      return;
    }
    setRestoreSessionContext(targetSessionContext);

    const request = sessionId
      ? actions.loadSession(sessionId, {
          ...(targetSessionContext !== undefined
            ? { sessionContext: targetSessionContext }
            : {}),
        })
      : currentSessionId
        ? actions.clearSession()
        : undefined;

    if (!request) return;

    void request.catch((error: unknown) => {
      console.warn(
        '[DaemonSessionProvider] controlled session transition failed:',
        error,
      );
    });
  }, [
    actions,
    clientId,
    resolvedSessionContext,
    sessionContextResolutionError,
    sessionId,
  ]);

  const ownerGuardValue = useMemo<DaemonSessionOwnerGuard>(
    () => ({
      capture: (options) => {
        const session = sessionRef.current;
        const includeRecovery = options?.includeRecovery === true;
        const recoveryGeneration = session
          ? sessionRecoveryGenerationRef.current.get(session)
          : undefined;
        return {
          isCurrent: () =>
            sessionRef.current === session &&
            (!includeRecovery ||
              (session !== undefined &&
                sessionRecoveryGenerationRef.current.get(session) ===
                  recoveryGeneration)),
        };
      },
    }),
    [],
  );

  const appSession = sessionRef.current;
  const modRowEpoch = appSession?.eventEpoch;
  const modRowsSupported =
    connection.capabilities?.features.includes('session_mod_rows') ?? false;
  const modRows = useMemo(() => {
    if (
      !modRowsSupported ||
      !appSession ||
      appSession.sessionId !== connection.sessionId
    )
      return undefined;
    return new ModRowAsker(async (row) => {
      if (
        sessionRef.current !== appSession ||
        appSession.eventEpoch !== modRowEpoch
      )
        return { status: 'unanswered' };
      return await appSession.askModRow(row);
    });
  }, [appSession, connection.sessionId, modRowEpoch, modRowsSupported]);
  const hookStatistics = useMemo<HookStatisticsSource | undefined>(() => {
    const session = appSession;
    if (
      !session ||
      !session.workspaceCwd ||
      session.sessionId !== connection.sessionId
    )
      return undefined;
    const workspace =
      connection.sessionContext?.kind === 'workspace'
        ? connection.sessionContext.cwd
        : undefined;
    return {
      workspaceCwd: workspace,
      sessionId: session.sessionId,
      navigation: turnNavigationStore,
      async readPage(promptId, options) {
        if (sessionRef.current !== session)
          throw new Error('Hook session changed');
        const client = workspace
          ? session.client.workspaceByCwd(workspace)
          : session.client;
        const page = await client.getSessionTurnHooksPage(
          session.sessionId,
          promptId,
          {
            ...options,
            clientId: session.clientId,
          },
        );
        if (sessionRef.current !== session)
          throw new Error('Hook session changed');
        return page;
      },
    };
  }, [
    appSession,
    connection.sessionId,
    connection.sessionContext,
    turnNavigationStore,
  ]);
  const generatedUi = appSession?.session?.generatedUi;
  const generatedUiClientId = appSession?.clientId;
  const generatedUiEventEpoch = appSession?.eventEpoch;
  const generatedUiOwnerSource = useMemo<
    McpAppGeneratedUiOwnerSource | undefined
  >(() => {
    if (
      !appSession ||
      (appSession.restoreStrategy !== undefined &&
        appSession.restoreStrategy.kind !== 'workspace') ||
      !appSession.workspaceCwd ||
      !generatedUiClientId ||
      connection.status !== 'connected' ||
      connection.sessionId !== appSession.sessionId ||
      connection.workspaceCwd !== appSession.workspaceCwd ||
      generatedUiScope.workspaceCwd !== appSession.workspaceCwd
    )
      return undefined;
    const previousScope = generatedUiSessionScopes.current.get(appSession);
    if (previousScope && previousScope !== generatedUiScope.id)
      return undefined;
    generatedUiSessionScopes.current.set(appSession, generatedUiScope.id);
    return {
      scopeId: generatedUiScope.id,
      sessionId: appSession.sessionId,
      clientId: generatedUiClientId,
      workspaceCwd: appSession.workspaceCwd,
      eventEpoch: generatedUiEventEpoch,
      captureOwner() {
        const owner = ownerGuardValue.capture({ includeRecovery: true });
        const rev = generatedUiRevocations.current.get(appSession);
        return {
          isCurrent: () =>
            // Owner rejects later recovery; rev rejects ABA policy flips.
            owner.isCurrent() &&
            !manualSessionClearRef.current &&
            generatedUiScopeRef.current === generatedUiScope &&
            sessionRef.current === appSession &&
            appSession.clientId === generatedUiClientId &&
            appSession.eventEpoch === generatedUiEventEpoch &&
            connectionRef.current.status === 'connected' &&
            connectionRef.current.sessionId === appSession.sessionId &&
            generatedUiRevocations.current.get(appSession) === rev &&
            isGeneratedUiCurrent(generatedUi, appSession.session.generatedUi),
        };
      },
    };
  }, [
    appSession,
    connection.sessionId,
    connection.status,
    connection.workspaceCwd,
    generatedUi,
    generatedUiClientId,
    generatedUiEventEpoch,
    generatedUiScope,
    ownerGuardValue,
  ]);
  const generatedUiOwner = useMemo<McpAppGeneratedUiOwner>(
    () => ({
      scopeId: generatedUiScope.id,
      workspaceCwd: generatedUiScope.workspaceCwd,
      source: generatedUiOwnerSource,
      subscribeInvalidation: generatedUiLifecycle.subscribeInvalidation,
      invalidate: generatedUiLifecycle.invalidate,
      captureSessionDeletion: (workspaceCwd) =>
        generatedUiLifecycle.captureSessionDeletion(
          generatedUiScope,
          workspaceCwd,
        ),
    }),
    [generatedUiLifecycle, generatedUiOwnerSource, generatedUiScope],
  );
  useLayoutEffect(() => {
    if (
      appSession &&
      generatedUiOwnerSource &&
      generatedUi?.version === 1 &&
      generatedUi.enabled === false
    ) {
      invalidateGeneratedUi(appSession, 'policy', null);
    }
  }, [appSession, generatedUi, generatedUiOwnerSource, invalidateGeneratedUi]);
  const generatedUiScopeContext = useMemo(
    () => ({ scope: generatedUiScope, lifecycle: generatedUiLifecycle }),
    [generatedUiLifecycle, generatedUiScope],
  );
  const mcpAppGeneratedUi = useMemo(() => {
    if (
      !appSession ||
      !appSession.clientId ||
      connection.status !== 'connected' ||
      appSession.sessionId !== connection.sessionId ||
      !generatedUi
    )
      return undefined;
    return { sessionId: appSession.sessionId, status: generatedUi };
  }, [appSession, connection.sessionId, connection.status, generatedUi]);
  const viewStateSupported =
    knownCapabilities?.features.includes(GENERATED_UI_STATE_FEATURE) === true;
  const mcpAppTools = useMemo(() => {
    const session = appSession;
    if (
      !session ||
      !session.clientId ||
      session.sessionId !== connection.sessionId
    )
      return undefined;
    return {
      sessionId: session.sessionId,
      callTool: (
        request: import('../../mcpAppHostContext.js').McpAppToolCallRequest,
        signal: AbortSignal,
      ) => {
        if (sessionRef.current !== session)
          return Promise.reject(new Error('MCP App session changed'));
        const clientId = session.clientId;
        if (!clientId)
          return Promise.reject(new Error('MCP App client is not attached'));
        return session.client.callMcpAppTool(
          session.sessionId,
          request,
          clientId,
          signal,
        );
      },
      ...(viewStateSupported
        ? {
            viewState: {
              get: (cardId: string) => {
                if (sessionRef.current !== session || !session.clientId)
                  return Promise.reject(new Error('MCP App session changed'));
                return session.client.getGeneratedUiState(
                  session.sessionId,
                  cardId,
                  session.clientId,
                );
              },
              set: (
                cardId: string,
                write: { baseRevision: number; value: unknown },
              ) => {
                if (sessionRef.current !== session || !session.clientId)
                  return Promise.reject(new Error('MCP App session changed'));
                return session.client.setGeneratedUiState(
                  session.sessionId,
                  cardId,
                  write,
                  session.clientId,
                );
              },
            },
          }
        : {}),
    };
  }, [appSession, connection.sessionId, viewStateSupported]);

  return (
    <GeneratedUiScopeContext.Provider value={generatedUiScopeContext}>
      <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
        <TrajectoryLiveContext.Provider value={trajectoryLiveStore}>
          <McpAppGeneratedUiContext.Provider value={mcpAppGeneratedUi}>
            <McpAppToolsContext.Provider value={mcpAppTools}>
              <DaemonStoreContext.Provider value={store}>
                <DaemonTurnNavigationContext.Provider
                  value={turnNavigationStore}
                >
                  <DaemonConnectionContext.Provider value={connection}>
                    <DaemonPromptStatusContext.Provider value={promptStatus}>
                      <DaemonSessionNoticesContext.Provider
                        value={noticesValue}
                      >
                        <DaemonWorkspaceEventSignalsContext.Provider
                          value={workspaceEventSignals}
                        >
                          <DaemonActionsContext.Provider value={actions}>
                            <DaemonSessionOwnerGuardContext.Provider
                              value={ownerGuardValue}
                            >
                              <DaemonTranscriptHistoryContext.Provider
                                value={transcriptHistoryValue}
                              >
                                <DaemonPromptSettlementContext.Provider
                                  value={subscribeToPromptSettlement}
                                >
                                  <HookStatisticsContext.Provider
                                    value={hookStatistics}
                                  >
                                    <ModRowAskerContext.Provider
                                      value={modRows}
                                    >
                                      <LocalOnlyApprovalClientContext.Provider
                                        value={appSession?.client}
                                      >
                                        <DaemonSessionEventStreamSuspensionProvider
                                          value={setEventStreamContextSuspended}
                                        >
                                          {children}
                                        </DaemonSessionEventStreamSuspensionProvider>
                                      </LocalOnlyApprovalClientContext.Provider>
                                    </ModRowAskerContext.Provider>
                                  </HookStatisticsContext.Provider>
                                </DaemonPromptSettlementContext.Provider>
                              </DaemonTranscriptHistoryContext.Provider>
                            </DaemonSessionOwnerGuardContext.Provider>
                          </DaemonActionsContext.Provider>
                        </DaemonWorkspaceEventSignalsContext.Provider>
                      </DaemonSessionNoticesContext.Provider>
                    </DaemonPromptStatusContext.Provider>
                  </DaemonConnectionContext.Provider>
                </DaemonTurnNavigationContext.Provider>
              </DaemonStoreContext.Provider>
            </McpAppToolsContext.Provider>
          </McpAppGeneratedUiContext.Provider>
        </TrajectoryLiveContext.Provider>
      </McpAppGeneratedUiOwnerContext.Provider>
    </GeneratedUiScopeContext.Provider>
  );
}

function promptSettledFromTurnEvent(
  sessionId: string,
  event: DaemonEvent,
): DaemonPromptSettledEvent | undefined {
  if (event.type !== 'turn_complete' && event.type !== 'turn_error') {
    return undefined;
  }
  const promptId = eventPromptId(event);
  if (!promptId) return undefined;
  const originator = event.originatorClientId
    ? { originatorClientId: event.originatorClientId }
    : {};
  if (event.type === 'turn_error') {
    const data = isRecord(event.data) ? event.data : {};
    return {
      sessionId,
      promptId,
      ...originator,
      outcome: 'failed',
      error: {
        // Same defaults `matchTurnEvent` applies when it turns this frame into
        // the submitter's `DaemonHttpError`, so the rejected promise and the
        // published settlement report one failure identically. A codeless
        // `turn_error` is the common shape — the bridge omits `code` whenever
        // `extractErrorCode` finds none.
        message: getString(data, 'message') ?? 'Prompt failed',
        code: getString(data, 'code') ?? 'turn_error',
      },
    };
  }
  const stopReason =
    (event.data as DaemonTurnCompleteData | undefined)?.stopReason ??
    'end_turn';
  return {
    sessionId,
    promptId,
    ...originator,
    outcome:
      stopReason === 'cancelled'
        ? 'cancelled'
        : stopReason === 'error'
          ? 'failed'
          : 'completed',
    stopReason,
  };
}

/**
 * Settle the session's active prompt from a `turn_complete` / `turn_error`
 * event. Dispatches `assistant.done` directly on `store`, so callers that have
 * buffered (batched) transcript events must flush them first
 * (`flushTranscriptSync()`) — otherwise `assistant.done` is applied ahead of
 * the turn's still-buffered transcript content.
 */
function settleActivePromptFromTurnEvent(
  activePrompts: Map<string, ActivePrompt>,
  settledPrompts: Map<string, SettledPrompt>,
  sessionId: string,
  event: DaemonEvent,
  store: DaemonTranscriptStore,
  setPromptStatus: Dispatch<SetStateAction<DaemonPromptStatus>>,
  passiveAssistantDoneTimerRef: TimerRef,
  opts: {
    requireBoundPromptId?: boolean;
    transcriptAlreadyApplied?: boolean;
  } = {},
): boolean {
  if (event.type !== 'turn_complete' && event.type !== 'turn_error') {
    return false;
  }
  const queuedOnly = isQueuedOnlyTerminalEvent(event);
  const transcriptAlreadyApplied =
    opts.transcriptAlreadyApplied === true || queuedOnly;
  const promptId = (event.data as { promptId?: string } | null | undefined)
    ?.promptId;
  if (!promptId) return false;
  const active = activePrompts.get(sessionId);
  if (!active) return false;
  if (
    active.promptId === undefined &&
    (opts.requireBoundPromptId || active.replayedTurnEvents)
  ) {
    // Keep continuation terminals until the ACK identifies their owner; a
    // later queued turn can finish before that ACK too.
    active.replayedTurnEvents?.set(promptId, event);
    if (!opts.requireBoundPromptId && !queuedOnly) {
      store.dispatch(
        assistantDoneFromTurnEvent(
          event,
          event.type === 'turn_error'
            ? 'error'
            : ((event.data as DaemonTurnCompleteData | undefined)?.stopReason ??
                'end_turn'),
        ),
      );
    }
    return false;
  }
  if (active.promptId !== undefined && active.promptId !== promptId) {
    return false;
  }

  if (!transcriptAlreadyApplied) {
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
  }
  try {
    const result = matchTurnEvent(event, promptId);
    if (!result) return false;
    if (!transcriptAlreadyApplied) {
      store.dispatch(assistantDoneFromTurnEvent(event, result.stopReason));
      setPromptStatus('idle');
    }
    if (active.resolve) {
      activePrompts.delete(sessionId);
      active.resolve(result);
    } else {
      activePrompts.delete(sessionId);
      settledPrompts.set(getPromptSettledKey(sessionId, promptId), {
        status: 'resolved',
        result,
      });
    }
  } catch (error) {
    if (!transcriptAlreadyApplied) {
      store.dispatch(assistantDoneFromTurnEvent(event, 'error'));
      setPromptStatus('idle');
    }
    if (active.reject) {
      activePrompts.delete(sessionId);
      active.reject(error);
    } else {
      activePrompts.delete(sessionId);
      settledPrompts.set(getPromptSettledKey(sessionId, promptId), {
        status: 'rejected',
        error,
      });
    }
  }
  return true;
}

function isPromptLifecycleTurnEvent(event: DaemonEvent): boolean {
  return event.type === 'turn_complete';
}

function normalizeAndFilterEvent(
  event: DaemonEvent,
  clientId: string | undefined,
  opts: {
    suppressOwnUserEcho: boolean;
    includeRawEvent: boolean;
    replayToolTiming?: ReturnType<typeof createReplayToolTiming>;
  },
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  behavior: { updateConnection?: boolean; suppressLog?: boolean } = {},
): DaemonUiEvent[] {
  if (!behavior.suppressLog) {
    logSettingsReloadEvent(event);
  }
  if (behavior.updateConnection !== false) {
    updateConnectionFromDaemonEvent(event, setConnection);
  }
  const normalized = normalizeDaemonEvent(event, {
    clientId,
    suppressOwnUserEcho: opts.suppressOwnUserEcho,
    includeRawEvent: opts.includeRawEvent,
  });
  opts.replayToolTiming?.(event, normalized);
  const goalStatusEvent = normalizeGoalStatusEvent(event);
  if (isPromptLifecycleTurnEvent(event)) {
    const cancellation = normalized.filter(
      (item) => item.type === 'prompt.cancelled',
    );
    return goalStatusEvent ? [...cancellation, goalStatusEvent] : cancellation;
  }
  return goalStatusEvent ? [...normalized, goalStatusEvent] : normalized;
}

function logSettingsReloadEvent(event: DaemonEvent): void {
  if (event.type !== 'settings_reloaded') return;
  console.debug(
    '[DaemonSessionProvider] settings reloaded:',
    getSettingsReloadLogData(event),
  );
}

function getSettingsReloadLogData(event: DaemonEvent): Record<string, unknown> {
  const log: Record<string, unknown> = {};
  if (event.id !== undefined) log['eventId'] = event.id;
  if (!isRecord(event.data)) {
    log['payload'] = 'non-object';
    return log;
  }

  const env = getSettingsReloadEnvLog(event.data['env']);
  const changedKeys = getStringArray(event.data['changedKeys']);
  const sessionsRefreshed = getStringArray(event.data['sessionsRefreshed']);
  const sessionsSkipped = getStringArray(event.data['sessionsSkipped']);
  const childReloaded = event.data['childReloaded'];
  const childError = getString(event.data, 'childError');

  if (env) log['env'] = env;
  if (changedKeys) log['changedKeys'] = changedKeys;
  if (typeof childReloaded === 'boolean') log['childReloaded'] = childReloaded;
  if (sessionsRefreshed) log['sessionsRefreshed'] = sessionsRefreshed;
  if (sessionsSkipped) log['sessionsSkipped'] = sessionsSkipped;
  if (childError) log['childError'] = childError;
  return log;
}

function getSettingsReloadEnvLog(
  value: unknown,
): { updatedKeys: string[]; removedKeys: string[] } | undefined {
  if (!isRecord(value)) return undefined;
  return {
    updatedKeys: getStringArray(value['updatedKeys']) ?? [],
    removedKeys: getStringArray(value['removedKeys']) ?? [],
  };
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function filterDaemonUiEventsForTranscript(
  sourceEvent: DaemonEvent,
  events: DaemonUiEvent[],
  addNotice: AddDaemonSessionNotice,
  dismissNotice: (id: string) => void,
  behavior: {
    hideHistoryTruncation?: boolean;
    suppressSideEffects?: boolean;
  } = {},
): DaemonUiEvent[] {
  if (behavior.hideHistoryTruncation && isHistoricalReplayMarker(sourceEvent)) {
    return [];
  }
  if (
    !behavior.suppressSideEffects &&
    sourceEvent.type === 'session_snapshot' &&
    isRecord(sourceEvent.data) &&
    sourceEvent.data['recordingDegraded'] === false
  ) {
    const sessionId = getString(sourceEvent.data, 'sessionId');
    if (sessionId) {
      dismissNotice(`daemon.session_recording_degraded:${sessionId}`);
    }
  }
  const filtered: DaemonUiEvent[] = [];
  for (const event of events) {
    if (event.type !== 'error') {
      filtered.push(event);
      continue;
    }
    if (sourceEvent.type === 'turn_error') {
      filtered.push(event);
      continue;
    }
    if (behavior.suppressSideEffects) continue;
    const notice = addNotice(
      daemonErrorEventToNotice(sourceEvent, event as DaemonUiErrorEvent),
    );
    if (notice.category === 'protocol' || notice.category === 'connection') {
      console.warn('[DaemonSessionProvider] daemon notice:', notice);
    }
  }
  return filtered;
}

type DaemonUiErrorEvent = Extract<DaemonUiEvent, { type: 'error' }>;

function daemonErrorEventToNotice(
  sourceEvent: DaemonEvent,
  event: DaemonUiErrorEvent,
): SessionNoticeInput {
  const base = {
    message: event.text,
    debugMessage: event.text,
    recoverable: event.recoverable,
  };

  switch (sourceEvent.type) {
    case 'session_recording_degraded':
    case 'session_snapshot': {
      const sessionId = isRecord(sourceEvent.data)
        ? getString(sourceEvent.data, 'sessionId')
        : undefined;
      return {
        ...base,
        ...(sessionId
          ? { id: `daemon.session_recording_degraded:${sessionId}` }
          : {}),
        severity: 'warning',
        category: 'system',
        operation: 'record_session',
        code: 'daemon.session_recording_degraded',
      };
    }
    case 'model_switch_failed':
      return {
        ...base,
        severity: 'error',
        category: 'user_action',
        operation: 'switch_model',
        code: 'daemon.switch_model.failed',
      };
    case 'session_died':
      return {
        ...base,
        severity: 'error',
        category: 'connection',
        operation: 'stream',
        code: event.errorKind ?? 'daemon.session_died',
      };
    case 'client_evicted':
      return {
        ...base,
        severity: 'warning',
        category: 'connection',
        operation: 'stream',
        code: 'daemon.client_evicted',
      };
    case 'stream_error':
      return {
        ...base,
        severity: 'warning',
        category: 'connection',
        operation: 'stream',
        code: event.errorKind ?? 'daemon.stream_error',
      };
    default:
      return {
        ...base,
        severity: 'warning',
        category: 'protocol',
        operation: 'normalize_event',
        code: event.code ?? 'daemon.protocol.error',
      };
  }
}

export function useDaemonSession(): DaemonSessionContextValue {
  return {
    store: useDaemonTranscriptStore(),
    connection: useDaemonConnection(),
    promptStatus: useDaemonPromptStatus(),
    actions: useDaemonActions(),
  };
}

export function useDaemonTranscriptStore(): DaemonTranscriptStore {
  const store = useContext(DaemonStoreContext);
  if (!store) {
    throw new Error(
      'useDaemonTranscriptStore must be used within DaemonSessionProvider',
    );
  }
  return store;
}

export function useDaemonTranscriptHistory(): DaemonTranscriptHistory {
  const history = useContext(DaemonTranscriptHistoryContext);
  if (!history) {
    throw new Error(
      'useDaemonTranscriptHistory must be used within DaemonSessionProvider',
    );
  }
  return history;
}

export function useDaemonTurnNavigationStore(): DaemonTurnNavigationStore {
  return useDaemonHistoryNavigationStore();
}

export function useDaemonHistoryNavigationStore(): DaemonHistoryNavigationStore {
  const store = useContext(DaemonTurnNavigationContext);
  if (!store) {
    throw new Error(
      'useDaemonTurnNavigationStore must be used within DaemonSessionProvider',
    );
  }
  return store;
}

export function useOptionalDaemonHistoryNavigationStore():
  | DaemonHistoryNavigationStore
  | undefined {
  return useContext(DaemonTurnNavigationContext);
}

export function useDaemonTurnNavigationState(): DaemonTurnNavigationSnapshot {
  const store = useDaemonTurnNavigationStore();
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

export function useDaemonTranscriptState(): DaemonTranscriptState {
  const store = useDaemonTranscriptStore();
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

export function useDaemonTranscriptBlocks(): readonly DaemonTranscriptBlock[] {
  const store = useDaemonTranscriptStore();
  const getBlocks = useCallback(() => store.getSnapshot().blocks, [store]);
  return useSyncExternalStore(store.subscribe, getBlocks, getBlocks);
}

export function useDaemonPendingPermissions() {
  // wenshao R5 (qwen3.7-max): subscribe at the blocks level instead of
  // the full transcript state. `selectPendingPermissionBlocks` reads
  // only `state.blocks`; subscribing to the full state caused this
  // hook to re-render on every daemon event (text deltas, tool
  // updates, sidechannel changes) even when blocks were unchanged.
  const blocks = useDaemonTranscriptBlocks();
  return useMemo(() => selectDaemonPendingPermissions(blocks), [blocks]);
}

export function useDaemonActiveTodoList() {
  const blocks = useDaemonTranscriptBlocks();
  return useMemo(() => selectDaemonActiveTodoList(blocks), [blocks]);
}

export function useDaemonStreamingState() {
  const store = useDaemonTranscriptStore();
  const promptStatus = useDaemonPromptStatus();
  const getStreamingState = useCallback(
    () => selectDaemonStreamingState(store.getSnapshot().blocks, promptStatus),
    [promptStatus, store],
  );
  return useSyncExternalStore(
    store.subscribe,
    getStreamingState,
    getStreamingState,
  );
}

export function useDaemonActions(): DaemonSessionActions {
  const actions = useContext(DaemonActionsContext);
  if (!actions) {
    throw new Error(
      'useDaemonActions must be used within DaemonSessionProvider',
    );
  }
  return actions;
}

export function useOptionalDaemonActions(): DaemonSessionActions | undefined {
  return useContext(DaemonActionsContext);
}

export function useDaemonSessionOwnerGuard(): DaemonSessionOwnerGuard {
  const guard = useContext(DaemonSessionOwnerGuardContext);
  if (!guard) {
    throw new Error(
      'useDaemonSessionOwnerGuard must be used within DaemonSessionProvider',
    );
  }
  return guard;
}

export function useDaemonWorkspaceEventSignals():
  | DaemonWorkspaceEventSignals
  | undefined {
  return useContext(DaemonWorkspaceEventSignalsContext);
}

export function useDaemonPromptStatus(): DaemonPromptStatus {
  const promptStatus = useContext(DaemonPromptStatusContext);
  if (!promptStatus) {
    throw new Error(
      'useDaemonPromptStatus must be used within DaemonSessionProvider',
    );
  }
  return promptStatus;
}

function useDaemonPromptSettledSubscription(
  listener: DaemonPromptSettledListener | undefined,
): DaemonPromptSettlementSubscribe | undefined {
  const subscribe = useContext(DaemonPromptSettlementContext);
  const listenerRef = useRef(listener);
  listenerRef.current = listener;
  useEffect(
    () => subscribe?.((event) => listenerRef.current?.(event)),
    [subscribe],
  );
  return subscribe;
}

export function useDaemonPromptSettled(
  listener: DaemonPromptSettledListener | undefined,
): void {
  const subscribe = useDaemonPromptSettledSubscription(listener);
  if (listener !== undefined && !subscribe) {
    throw new Error(
      'useDaemonPromptSettled must be used within DaemonSessionProvider',
    );
  }
}

export function useOptionalDaemonPromptSettled(
  listener: DaemonPromptSettledListener | undefined,
): void {
  useDaemonPromptSettledSubscription(listener);
}

export function useDaemonConnection(): DaemonConnectionState {
  const connection = useContext(DaemonConnectionContext);
  if (!connection) {
    throw new Error(
      'useDaemonConnection must be used within DaemonSessionProvider',
    );
  }
  return connection;
}

export function useDaemonSessionNotices(): {
  notices: readonly DaemonSessionNotice[];
  dismissNotice(id: string): void;
  clearNotices(): void;
} {
  const value = useContext(DaemonSessionNoticesContext);
  if (!value) {
    throw new Error(
      'useDaemonSessionNotices must be used within DaemonSessionProvider',
    );
  }
  return value;
}

/**
 * The message a person sent to another session with `/send`, as recorded in
 * this one. It is not a turn of this session.
 */
function isSentMessageEvent(event: DaemonUiEvent): boolean {
  if (event.type !== 'user.text.delta') return false;
  return (
    parseQwenAgentMessageMeta(event.meta?.[QWEN_AGENT_MESSAGE_META_KEY])
      ?.sentTo !== undefined
  );
}

function hasActiveGenerationSignal(
  events: ReadonlyArray<DaemonUiEvent>,
): boolean {
  return events.some(
    (event) =>
      event.type === 'assistant.text.delta' ||
      event.type === 'thought.text.delta' ||
      (event.type === 'tool.update' &&
        !event.nameOnly &&
        !event.toolCallId.startsWith('mcp-app-')),
  );
}

function normalizeGoalStatusEvent(event: DaemonEvent): DaemonUiEvent | null {
  if (event.type !== 'session_update') return null;
  const data = isRecord(event.data) ? event.data : undefined;
  const update = isRecord(data?.['update'])
    ? data['update']
    : isRecord(event.data)
      ? event.data
      : undefined;
  if (!update || update['sessionUpdate'] !== 'agent_message_chunk') {
    return null;
  }
  const meta = update['_meta'];
  if (!isRecord(meta)) return null;
  const status = normalizeGoalStatus(meta['goalStatus']);
  if (status) {
    return createGoalStatusUiEvent(
      event,
      restoreCanonicalGoalStatusKind(status, meta['goalState']),
    );
  }

  // Per-iteration "checking" events are deliberately not turned into
  // transcript cards: one card per stop-hook turn floods the transcript, and
  // the active goal state is already visible in the status bar. Which kinds do
  // become cards is decided by `normalizeGoalStatus` below, not here -- it
  // admits `paused`, `cleared` and `usage_limited` as well as the terminal
  // kinds, and dropping any of them regresses the bug recorded beside its
  // `paused` entry. This return is only the fallthrough for an event that
  // carried no card.
  return null;
}

function createGoalStatusUiEvent(
  event: DaemonEvent,
  status: Record<string, unknown>,
): DaemonUiEvent {
  return {
    type: 'status',
    ...(event.id !== undefined ? { eventId: event.id } : {}),
    ...(event.originatorClientId
      ? { originatorClientId: event.originatorClientId }
      : {}),
    text: '',
    source: 'goal',
    data: status,
  };
}

function restoreCanonicalGoalStatusKind(
  status: Record<string, unknown>,
  goalState: unknown,
): Record<string, unknown> {
  // V2 updates pair a legacy card with canonical state. Keep the legacy wire
  // value stable for older clients while restoring its precise Web Shell label.
  if (status['kind'] !== 'aborted' || !isRecord(goalState)) return status;
  const goal = goalState['goal'];
  if (!isRecord(goal)) return status;
  const canonicalStatus = goal['status'];
  if (canonicalStatus !== 'blocked' && canonicalStatus !== 'usage_limited') {
    return status;
  }
  return { ...status, kind: canonicalStatus };
}

function normalizeGoalStatus(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const kind = getString(value, 'kind');
  if (
    kind !== 'set' &&
    kind !== 'cleared' &&
    kind !== 'achieved' &&
    kind !== 'failed' &&
    kind !== 'aborted' &&
    kind !== 'usage_limited' &&
    // Rejecting 'paused' made every surface keep showing a paused goal as
    // actively running: the card never rendered and the active-goal
    // derivation fell back to the previous 'set' card.
    kind !== 'paused'
  ) {
    return null;
  }
  const condition = getString(value, 'condition');
  if (!condition) return null;
  const iterations = getNumber(value, 'iterations');
  const durationMs = getNumber(value, 'durationMs');
  const setAt = getNumber(value, 'setAt');
  const lastReason = getString(value, 'lastReason');
  return {
    kind,
    condition,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(setAt !== undefined ? { setAt } : {}),
    ...(lastReason ? { lastReason } : {}),
  };
}

function getString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const raw = value[key];
  return typeof raw === 'string' ? raw : undefined;
}

function getNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const raw = value[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function affectsDictation(key: string): boolean {
  // A full reload diffs the child's last read, not the active microphone's grant.
  return (
    !key ||
    key === 'settings_reloaded' ||
    key === 'general' ||
    key === 'general.voice' ||
    key.startsWith('general.voice.') ||
    key === 'voiceModel'
  );
}

function affectsModelPreferences(key: string | undefined): boolean {
  return key === 'model.preferences' || key === 'model.reasoningEffort';
}

function bumpSessionEventSignals(
  events: readonly DaemonUiEvent[],
  setSignals: Dispatch<SetStateAction<DaemonWorkspaceEventSignals>>,
  workspaceCwd?: string,
  includeArtifactEvents = true,
): void {
  let memory = 0;
  let agents = 0;
  let tools = 0;
  let settings = 0;
  let voiceSettings = 0;
  let modelPreferences = 0;
  const skillMutations: Array<
    NonNullable<DaemonWorkspaceEventSignals['lastSkillMutation']>
  > = [];
  const seenSkillMutationIds = new Set<string>();
  let mcp = 0;
  let extensions = 0;
  let artifacts = 0;
  let sources = 0;
  let lastExtensionChange:
    | DaemonWorkspaceEventSignals['lastExtensionChange']
    | undefined;
  let init = 0;
  let auth = 0;
  const subSessionTasks = new Map<string, number>();

  for (const event of events) {
    if (event.type === 'session.sub_session_task.changed') {
      subSessionTasks.set(
        event.sessionId,
        (subSessionTasks.get(event.sessionId) ?? 0) + 1,
      );
      continue;
    }
    if (event.type === 'session.source.changed') {
      if (includeArtifactEvents) sources += 1;
      continue;
    }
    if (event.type === 'session.artifact.changed') {
      if (includeArtifactEvents) artifacts += 1;
      continue;
    }
    if (!workspaceCwd) continue;
    switch (event.type) {
      case 'workspace.memory.changed':
        memory += 1;
        break;
      case 'workspace.agent.changed':
        agents += 1;
        break;
      case 'workspace.tool.toggled':
        tools += 1;
        break;
      case 'workspace.settings.changed':
        if (event.mutation?.kind === 'skill_toggle') {
          if (!seenSkillMutationIds.has(event.mutation.id)) {
            seenSkillMutationIds.add(event.mutation.id);
            skillMutations.push(event.mutation);
          }
        } else {
          settings += 1;
          if (affectsDictation(event.key)) voiceSettings += 1;
          if (affectsModelPreferences(event.key)) modelPreferences += 1;
        }
        break;
      case 'workspace.mcp.budget_warning':
      case 'workspace.mcp.child_refused':
      case 'workspace.mcp.server_restarted':
      case 'workspace.mcp.server_restart_refused':
      case 'workspace.mcp.server_changed':
        mcp += 1;
        break;
      case 'workspace.extensions.changed':
        extensions += 1;
        lastExtensionChange = {
          ...(event.status ? { status: event.status } : {}),
          ...(event.source ? { source: event.source } : {}),
          ...(event.name ? { name: event.name } : {}),
          ...(event.version ? { version: event.version } : {}),
          ...(event.error ? { error: event.error } : {}),
          refreshed: event.refreshed,
          failed: event.failed,
        };
        break;
      case 'workspace.initialized':
        init += 1;
        break;
      case 'auth.device_flow.started':
      case 'auth.device_flow.throttled':
      case 'auth.device_flow.authorized':
      case 'auth.device_flow.failed':
      case 'auth.device_flow.cancelled':
        auth += 1;
        break;
      default:
        break;
    }
  }

  if (
    memory +
      agents +
      tools +
      settings +
      mcp +
      extensions +
      artifacts +
      sources +
      init +
      auth ===
      0 &&
    skillMutations.length === 0 &&
    subSessionTasks.size === 0
  )
    return;

  setSignals((current) => {
    const existing = workspaceCwd
      ? (current.skillMutationsByCwd?.[workspaceCwd] ?? [])
      : [];
    const existingIds = new Set(existing.map((mutation) => mutation.id));
    const newSkillMutations = skillMutations.filter(
      (mutation) => !existingIds.has(mutation.id),
    );
    if (
      memory +
        agents +
        tools +
        settings +
        mcp +
        extensions +
        artifacts +
        sources +
        init +
        auth ===
        0 &&
      newSkillMutations.length === 0 &&
      subSessionTasks.size === 0
    ) {
      return current;
    }
    const subSessionTaskVersions = { ...current.subSessionTaskVersions };
    for (const [sessionId, count] of subSessionTasks) {
      subSessionTaskVersions[sessionId] =
        (subSessionTaskVersions[sessionId] ?? 0) + count;
    }
    return {
      memoryVersion: current.memoryVersion + memory,
      agentsVersion: current.agentsVersion + agents,
      toolsVersion: current.toolsVersion + tools,
      settingsVersion: current.settingsVersion + settings,
      voiceSettingsVersion: (current.voiceSettingsVersion ?? 0) + voiceSettings,
      modelPreferencesVersion:
        (current.modelPreferencesVersion ?? 0) + modelPreferences,
      skillsVersion: current.skillsVersion + newSkillMutations.length,
      mcpVersion: current.mcpVersion + mcp,
      extensionsVersion: current.extensionsVersion + extensions,
      artifactsVersion: current.artifactsVersion + artifacts,
      sourcesVersion: (current.sourcesVersion ?? 0) + sources,
      ...(newSkillMutations.length > 0
        ? { lastSkillMutation: newSkillMutations.at(-1) }
        : current.lastSkillMutation
          ? { lastSkillMutation: current.lastSkillMutation }
          : {}),
      ...(newSkillMutations.length > 0 && workspaceCwd
        ? {
            skillMutationsByCwd: {
              ...current.skillMutationsByCwd,
              [workspaceCwd]: [...existing, ...newSkillMutations],
            },
          }
        : current.skillMutationsByCwd
          ? { skillMutationsByCwd: current.skillMutationsByCwd }
          : {}),
      ...(lastExtensionChange ? { lastExtensionChange } : {}),
      ...(Object.keys(subSessionTaskVersions).length > 0
        ? { subSessionTaskVersions }
        : {}),
      initVersion: current.initVersion + init,
      authVersion: current.authVersion + auth,
    };
  });
}

function isTerminalSessionHttpError(error: unknown): boolean {
  if (
    isSessionArchivedHttpError(error) ||
    isWorkspaceChangedHttpError(error) ||
    getWorktreeRestoreIntegrityError(error)
  ) {
    return true;
  }
  if (isRetryablePayloadTooLargeHttpError(error)) return false;
  const status = extractHttpStatus(error);
  return status !== undefined && TERMINAL_SESSION_HTTP_STATUSES.has(status);
}

function isAuthFailureHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  return status !== undefined && AUTH_FAILURE_HTTP_STATUSES.has(status);
}
