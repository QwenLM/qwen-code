/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '../session-agents.js';
import type { AutoApprovalSnapshot } from './normalizer.js';
import type {
  DaemonPromptCancelledTranscriptBlock,
  DaemonResourceLink,
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonTextDeltaMeta,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptReducerOptions,
  DaemonTranscriptState,
  DaemonUiEvent,
  DaemonUiStatusEvent,
  DaemonUiTextEvent,
  DaemonUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason,
  DaemonUserShellStatus,
  DaemonUserShellTranscriptBlock,
} from './types.js';
import {
  DAEMON_PLAN_TOOL_CALL_ID,
  isUnrecognizedDiagnosticReason,
} from './types.js';
import { userShellEventMetadata } from './userShellMetadata.js';
import {
  createDaemonToolPreview,
  createDaemonToolResultPreview,
} from './toolPreview.js';
import {
  capToolName,
  detachString,
  getFirstString,
  isRecord,
} from './utils.js';

const DEFAULT_MAX_BLOCKS = 1_000;
/**
 * Byte budget for retained transcript blocks. Blocks carry raw tool payloads
 * (up to the daemon's per-frame cap each), so the block-count window alone
 * does not bound memory; trimming evicts the oldest blocks until the running
 * estimate is back under this budget. The ceiling is therefore budget + one
 * worst-case block.
 */
const DEFAULT_MAX_RETAINED_BYTES = 128 * 1024 * 1024;
/**
 * Cap for the `unrecognizedDiagnostics` sidechannel. Forward-compat noise
 * must stay inspectable without growing unboundedly in long sessions.
 */
export const UNRECOGNIZED_DIAGNOSTICS_LIMIT = 50;
const TRIMMED_TOOL_BLOCK_ID = '__trimmed_tool_block__';
const TRIMMED_PERMISSION_BLOCK_ID = '__trimmed_permission_block__';

/**
 * True when a `toolBlockByCallId` entry is the trimmed-block sentinel (the
 * original block was evicted by retention trimming). Lets consumers merge a
 * pagination-resurrected real mapping without letting the stale sentinel win.
 */
export function isTrimmedToolBlockId(blockId: string | undefined): boolean {
  return blockId === TRIMMED_TOOL_BLOCK_ID;
}

/**
 * True when a `permissionBlockByRequestId` entry is the trimmed-block
 * sentinel (the original block was evicted by retention trimming). Lets
 * consumers merge a pagination-resurrected real mapping without letting the
 * stale sentinel win.
 */
export function isTrimmedPermissionBlockId(
  blockId: string | undefined,
): boolean {
  return blockId === TRIMMED_PERMISSION_BLOCK_ID;
}
const MAX_TEXT_BLOCK_LENGTH = 100_000;
const TEXT_TRUNCATED_SUFFIX = '\n[truncated]\n';
const MAX_PENDING_TOOL_NAMES = 256;
const MAX_CLONE_DEPTH = 16;
const truncationCallbacks = new WeakMap<
  DaemonTranscriptState,
  NonNullable<DaemonTranscriptReducerOptions['onTruncation']>
>();
// Tracks FIFO order of TRIMMED_* sentinel keys so trimTranscriptState can
// update and cap trimmed indexes in O(evicted) instead of scanning every
// entry on every eviction. States created outside createDaemonTranscriptState
// fall back to a full scan once and then populate these sets.
const trimmedToolCallIdSets = new WeakMap<DaemonTranscriptState, Set<string>>();
const trimmedPermissionRequestIdSets = new WeakMap<
  DaemonTranscriptState,
  Set<string>
>();
type TimestampFormatOptions = {
  locale?: string;
  timeZone?: string;
  timeStyle?: 'short' | 'medium' | 'long' | 'full';
  dateStyle?: 'short' | 'medium' | 'long' | 'full';
};
const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function createDaemonTranscriptState(
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  const state: DaemonTranscriptState = {
    blocks: [],
    blockIndexById: createIndex(),
    toolBlockByCallId: createIndex(),
    pendingToolNameByCallId: createIndex(),
    pendingAutoApprovalByCallId: createIndex(),
    trimmedToolNotificationByCallId: createIndex(),
    permissionBlockByRequestId: createIndex(),
    activeAssistantBlockByParent: createIndex(),
    activeThoughtBlockByParent: createIndex(),
    // PR-E sidechannel: track current tool / approval mode / progress
    toolProgress: createIndex(),
    unrecognizedDiagnostics: [],
    awaitingResync: false,
    resyncRequiredCount: 0,
    nextOrdinal: 1,
    now: opts.now ?? Date.now(),
    maxBlocks: opts.maxBlocks ?? DEFAULT_MAX_BLOCKS,
    retainedBytes: 0,
    maxRetainedBytes: opts.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES,
    retainSubagentBlocks: opts.retainSubagentBlocks ?? true,
  };
  if (opts.onTruncation) truncationCallbacks.set(state, opts.onTruncation);
  trimmedToolCallIdSets.set(state, new Set());
  trimmedPermissionRequestIdSets.set(state, new Set());
  return state;
}

/**
 * Tool statuses that count as "in-flight" — when one of these is set, the
 * tool block is considered active and `state.currentToolCallId` mirrors
 * its id. Closed list; daemon-side may emit other status values (e.g.,
 * future `'paused'`) — those are NOT treated as in-flight here.
 */
const IN_FLIGHT_TOOL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'confirming',
  'running',
  'in_progress',
]);

/**
 * Tool statuses that terminate the in-flight phase. Any other status
 * (including unknown future ones) keeps the tool considered in-flight,
 * which is the forward-compat-friendly default — the alternative would
 * silently mark unknown states as terminal.
 */
const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'success',
  'failed',
  'error',
  'canceled',
  'cancelled',
]);
const RESYNC_PASSTHROUGH_TYPES: ReadonlySet<string> = new Set([
  'session.state_resync_required',
  'assistant.done',
  'status',
  'debug',
  'error',
]);

export function appendLocalUserTranscriptMessage(
  state: DaemonTranscriptState,
  text: string,
  opts: DaemonTranscriptReducerOptions & {
    images?: Array<{ data: string; mimeType: string }>;
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>;
    meta?: DaemonTextDeltaMeta;
  } = {},
): DaemonTranscriptState {
  const next = cloneTranscriptState(state, opts);
  finishAssistant(next);
  const block = createTextBlock(
    next,
    'user',
    text,
    undefined,
    undefined,
    opts.meta,
  );
  if (opts.images && opts.images.length > 0) {
    (block as DaemonTextTranscriptBlock).images = [...opts.images];
  }
  if (opts.files && opts.files.length > 0) {
    (block as DaemonTextTranscriptBlock).files = [...opts.files];
  }
  appendBlock(next, block);
  next.activeUserBlockId = block.id;
  return trimTranscriptState(next);
}

export function updateLocalUserTranscriptMessage(
  state: DaemonTranscriptState,
  blockId: string,
  patch: {
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>;
  },
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  const index = state.blockIndexById[blockId];
  if (index === undefined) return state;
  const existing = state.blocks[index];
  if (!existing || existing.kind !== 'user') return state;
  const next = cloneTranscriptState(state, opts);
  const updated: DaemonTextTranscriptBlock = { ...existing };
  if (patch.files !== undefined) {
    if (patch.files.length > 0) {
      updated.files = [...patch.files];
    } else {
      delete updated.files;
    }
  }
  takeBlocksOwnership(next);
  (next.blocks as DaemonTranscriptBlock[])[index] = updated;
  next.retainedBytes =
    Math.max(0, next.retainedBytes - estimateBlockBytes(existing)) +
    estimateBlockBytes(updated);
  return trimTranscriptState(next);
}

// Freeze retained COW collections at the dispatch boundary to catch consumers
// that mutate a shared snapshot (see reduceDaemonTranscriptEvents). This is a
// dev/CI safety net; the reducer's own ownership discipline does not depend on
// it, so skip the O(blocks) freeze in production. App bundlers statically
// replace `process.env.NODE_ENV`, folding the check to `false`. The `typeof
// process` guard keeps an unbundled browser consumer from throwing a
// ReferenceError —
// this module sits on the browser-hostile `daemon/ui` surface and Vite lib
// builds preserve `process.env.NODE_ENV` in their output — matching the
// existing SDK idiom (see ProcessTransport, cliPath).
const FREEZE_TRANSCRIPT_COLLECTIONS =
  typeof process !== 'undefined' && process.env.NODE_ENV !== 'production';

export function reduceDaemonTranscriptEvents(
  state: DaemonTranscriptState,
  events: readonly DaemonUiEvent[],
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  if (events.length === 0) return state;
  const maxBlocks = opts.maxBlocks ?? state.maxBlocks;
  const shareSideIndexes =
    state.blocks.length + events.length <= maxBlocks &&
    events.every(
      (event) =>
        (event.type === 'assistant.text.delta' ||
          event.type === 'thought.text.delta') &&
        event.parentToolCallId === undefined,
    );
  const next = cloneTranscriptState(state, opts, shareSideIndexes);
  for (const event of events) applyDaemonTranscriptEvent(next, event);
  const result = trimTranscriptState(next, shareSideIndexes);
  // With lazy COW, these collections can be shared across snapshots. Freeze
  // them at the dispatch boundary so external in-place mutation throws in
  // strict mode instead of poisoning every snapshot sharing the reference.
  if (FREEZE_TRANSCRIPT_COLLECTIONS) {
    Object.freeze(result.blocks);
    Object.freeze(result.blockIndexById);
    Object.freeze(result.toolBlockByCallId);
    Object.freeze(result.pendingToolNameByCallId);
    Object.freeze(result.pendingAutoApprovalByCallId);
    Object.freeze(result.activeAssistantBlockByParent);
    Object.freeze(result.activeThoughtBlockByParent);
    Object.freeze(result.trimmedToolNotificationByCallId);
    Object.freeze(result.permissionBlockByRequestId);
    for (const progress of Object.values(result.toolProgress)) {
      Object.freeze(progress);
    }
    Object.freeze(result.toolProgress);
  }
  return result;
}

export function applyOfflineDaemonTranscriptEvents(
  state: DaemonTranscriptState,
  events: readonly DaemonUiEvent[],
  opts: DaemonTranscriptReducerOptions = {},
): DaemonTranscriptState {
  if (events.length === 0) return state;
  // Offline projection owns `state` exclusively and never shares intermediate
  // snapshots, so mutating in place avoids O(N²) cloning of side indexes.
  if (opts.now !== undefined) state.now = opts.now;
  if (opts.maxBlocks !== undefined) state.maxBlocks = opts.maxBlocks;
  if (opts.maxRetainedBytes !== undefined) {
    state.maxRetainedBytes = opts.maxRetainedBytes;
  }
  if (opts.retainSubagentBlocks !== undefined) {
    state.retainSubagentBlocks = opts.retainSubagentBlocks;
  }
  if (opts.onTruncation !== undefined) {
    truncationCallbacks.set(state, opts.onTruncation);
  }
  ownedBlocks.set(state, state.blocks);
  ownedBlockIndexes.set(state, state.blockIndexById);
  for (const event of events) applyDaemonTranscriptEvent(state, event);
  return trimTranscriptState(state, false);
}

export function finalizeOfflineDaemonTranscriptState(
  state: DaemonTranscriptState,
): DaemonTranscriptState {
  const next = cloneTranscriptState(state, { now: 0 });
  finishAssistant(next);
  next.activeUserBlockId = undefined;
  Object.freeze(next.blocks);
  Object.freeze(next.blockIndexById);
  return next;
}

export function rebuildDaemonTranscriptBlockIndex(
  blocks: readonly DaemonTranscriptBlock[],
): Record<string, number> {
  const blockIndexById = createIndex<number>();
  blocks.forEach((block, index) => {
    blockIndexById[block.id] = index;
  });
  return blockIndexById;
}

function userBlockForAttachment(
  next: DaemonTranscriptState,
  event: Extract<
    DaemonUiEvent,
    {
      type: 'user.image.delta' | 'user.file.delta' | 'user.resource_link.delta';
    }
  >,
): DaemonTextTranscriptBlock {
  const activeUserIndex = next.activeUserBlockId
    ? next.blockIndexById[next.activeUserBlockId]
    : undefined;
  const activeUser =
    activeUserIndex !== undefined ? next.blocks[activeUserIndex] : undefined;
  if (
    activeUser?.kind === 'user' &&
    stringArraysEqual(activeUser.sourceRecordIds, event.sourceRecordIds) &&
    (activeUser.promptId === undefined ||
      event.promptId === undefined ||
      activeUser.promptId === event.promptId)
  ) {
    const block = getWritableBlockById(next, activeUser.id);
    if (block?.kind === 'user') {
      if (block.promptId === undefined && event.promptId !== undefined) {
        const bytesBefore = estimateBlockBytes(block);
        block.promptId = event.promptId;
        next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      }
      return block;
    }
  }
  const block = createTextBlock(
    next,
    'user',
    '',
    event.eventId,
    event.serverTimestamp,
    event.meta,
    event.sourceRecordIds,
    event.promptId,
    event.segmentId,
  ) as DaemonTextTranscriptBlock;
  appendBlock(next, block);
  next.activeUserBlockId = block.id;
  return block;
}

function applyDaemonTranscriptEvent(
  next: DaemonTranscriptState,
  event: DaemonUiEvent,
): void {
  if (event.eventId !== undefined) {
    next.lastEventId = Math.max(next.lastEventId ?? 0, event.eventId);
  }
  if (
    next.awaitingResync &&
    !RESYNC_PASSTHROUGH_TYPES.has(event.type) &&
    !(event.type === 'session.rewound' && event.replay !== undefined)
  ) {
    // Diagnostic for the "permanently frozen
    // transcript" case. Without this log, consumers debugging a stuck UI
    // had no signal that events were being dropped. The latch is
    // intentional — daemon's `state_resync_required` means the SSE ring
    // evicted past our cursor, and we cannot safely continue without an
    // explicit re-sync (typically via session reconnect with new id).
    // But silent drop made diagnosis difficult. Use console.warn (not
    // console.error) so it surfaces in DevTools but doesn't escalate as
    // an uncaught issue. Throttled at the call site is the consumer's
    // job — this fires once per dropped event.
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- intentional diagnostic for awaitingResync silent-drop
      console.warn?.(
        `[daemon-ui] dropping event \`${event.type}\` while awaitingResync; ` +
          `state may be stale until session reconnect (lastResyncRequired: ${
            next.lastResyncRequired
              ? JSON.stringify(next.lastResyncRequired)
              : 'unknown'
          })`,
      );
    }
    return;
  }

  switch (event.type) {
    case 'user.shell.command':
      appendUserShellCommandBlock(next, event);
      break;
    case 'user.text.delta':
      if (!next.activeUserBlockId) {
        next.lastFollowupSuggestion = undefined;
      }
      appendTextDelta(next, 'user', 'activeUserBlockId', event.text, event);
      break;
    case 'user.image.delta': {
      const block = userBlockForAttachment(next, event);
      // Measure the retained block before the write path clones it (same
      // pattern as upsertToolBlock) so merged attachments stay counted
      // against the byte budget.
      const bytesBefore = estimateBlockBytes(block);
      if (event.meta) block.meta = { ...block.meta, ...event.meta };
      block.images = [
        ...(block.images ?? []),
        {
          data: event.data,
          mimeType: event.mimeType,
          ...(event.attachmentId ? { attachmentId: event.attachmentId } : {}),
        },
      ];
      next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      break;
    }
    case 'user.file.delta': {
      const fileBlock = userBlockForAttachment(next, event);
      const fileBytesBefore = estimateBlockBytes(fileBlock);
      if (event.meta) fileBlock.meta = { ...fileBlock.meta, ...event.meta };
      fileBlock.files = [
        ...(fileBlock.files ?? []),
        {
          name: event.name,
          mimeType: event.mimeType,
          attachmentId: event.attachmentId,
        },
      ];
      next.retainedBytes += estimateBlockBytes(fileBlock) - fileBytesBefore;
      break;
    }
    case 'user.resource_link.delta': {
      const block = userBlockForAttachment(next, event);
      const bytesBefore = estimateBlockBytes(block);
      if (event.meta) block.meta = { ...block.meta, ...event.meta };
      const links = block.resourceLinks ?? [];
      const index = links.findIndex(
        (link) => link.uri === event.resourceLink.uri,
      );
      const resourceLink = mergeResourceLink(links[index], event.resourceLink);
      block.resourceLinks =
        index < 0
          ? [...links, resourceLink]
          : links.map((link, position) =>
              position === index ? resourceLink : link,
            );
      block.updatedAt = next.now;
      if (event.eventId !== undefined) block.eventId = event.eventId;
      next.retainedBytes += estimateBlockBytes(block) - bytesBefore;
      break;
    }
    case 'assistant.text.delta':
      if (event.parentToolCallId && !next.retainSubagentBlocks) break;
      appendTextDelta(
        next,
        'assistant',
        'activeAssistantBlockId',
        event.text,
        event,
      );
      break;
    case 'assistant.done':
      if (
        event.branchRecordId &&
        event.promptId &&
        event.reason === 'end_turn'
      ) {
        const assistant = getWritableBlockById(
          next,
          findFinalVisibleAssistantForPrompt(next, event.promptId),
        );
        if (assistant?.kind === 'assistant') {
          assistant.branchRecordId = event.branchRecordId;
          assistant.sourceRecordIds = unionStrings(
            assistant.sourceRecordIds,
            event.sourceRecordIds,
          );
        }
      }
      finishAssistant(next, event);
      // PR-E cancellation propagation: when the assistant turn ENDS
      // abnormally, any in-flight tool block whose status the daemon
      // never updated to a terminal state would otherwise spin forever.
      // Force them to 'cancelled' so renderers can clear spinners.
      //
      // Scope this to application-layer
      // terminations only. Transport-layer events (`stream_ended`,
      // `reconnected`) are NOT cancellations — the tool is still
      // running on the daemon side. Marking it cancelled here causes a
      // visible spinner-to-red flash when SSE replay later corrects
      // status back to `running`. Leave in-flight tools untouched for
      // those reasons; the post-reconnect `tool_call_update` stream
      // will deliver the real terminal status.
      if (event.reason === 'cancelled' || event.reason === 'error') {
        propagateCancellationToInFlightTools(next);
      }
      break;
    case 'assistant.usage':
      if (isSubagentUsageDuplicate(next, event)) break;
      if (event.parentToolCallId && !next.retainSubagentBlocks) {
        applySubagentUsageToParentTool(next, event);
      } else {
        applyAssistantUsage(next, event);
      }
      break;
    case 'thought.text.delta':
      if (event.parentToolCallId && !next.retainSubagentBlocks) break;
      appendTextDelta(
        next,
        'thought',
        'activeThoughtBlockId',
        event.text,
        event,
      );
      break;
    case 'tool.update':
      if (event.parentToolCallId && !next.retainSubagentBlocks) {
        if (!event.nameOnly) {
          discardToolBlock(next, event.toolCallId);
        }
        break;
      }
      if (
        event.nameOnly &&
        !next.retainSubagentBlocks &&
        isSubagentToolEvent(event)
      ) {
        break;
      }
      upsertToolBlock(next, event);
      break;
    case 'shell.output':
      appendShellBlock(next, event);
      break;
    case 'user.shell.output':
      appendUserShellBlock(next, event);
      break;
    case 'user.shell.result':
      settleUserShellBlock(next, event);
      break;
    case 'permission.request':
      upsertPermissionBlock(next, event);
      break;
    case 'permission.resolved':
      resolvePermissionBlock(next, event);
      break;
    case 'model.changed':
      appendStatusBlock(
        next,
        'status',
        `Model switched: ${event.modelId}`,
        event,
      );
      break;
    case 'status':
    case 'debug':
      if (isUnrecognizedDiagnostic(event)) {
        appendUnrecognizedDiagnostic(next, event);
        break;
      }
      appendStatusBlock(next, event.type, event.text, event, {
        clearActiveText: event.clearActiveText,
      });
      break;
    case 'error':
      appendStatusBlock(next, event.type, event.text, event);
      break;
    // Session-meta / workspace / auth events do NOT push transcript blocks.
    // Renderers subscribe to the store and select them via separate
    // selectors (e.g., `selectApprovalMode`, `selectAvailableCommands`,
    // `selectAuthFlow`) — see `selectors.ts`. They are still observed by
    // the reducer so `lastEventId` advances monotonically, but the
    // chat-stream transcript stays focused on user/assistant/tool/shell/
    // permission content. PRs in the C/D series may opt some of these
    // into transcript projection as structured non-chat blocks.
    case 'session.approval_mode.changed':
      // PR-E sidechannel: mirror the new approval mode onto state so
      // renderers don't have to walk events.
      next.approvalMode = event.next;
      break;
    case 'session.metadata.changed':
    case 'session.artifact.changed':
    case 'session.source.changed':
    case 'session.swarm.updated':
    case 'session.sub_session_task.changed':
    case 'session.available_commands':
      // Intentional no-op against `blocks[]`.
      break;
    case 'session.state_resync_required':
      handleStateResyncRequired(next, event);
      break;
    case 'prompt.cancelled':
      // Cross-client: a peer (or this client's own dropped connection)
      // cancelled the active prompt. Clear in-flight tool spinners the
      // same way an `assistant.done(cancelled)` would, so multi-client
      // UIs don't show a tool spinning forever after a peer cancel.
      // Idempotent — safe if the daemon also later emits terminal
      // tool_call_update frames.
      propagateCancellationToInFlightTools(next);
      if (event.reason !== 'forward_failed') {
        appendPromptCancelledBlock(next, event);
      }
      break;
    case 'followup.suggestion':
      // Sidechannel: latest assist hint replaces any prior one for the
      // session. No transcript block — adapters render the suggestion
      // as ghost-text in their input placeholder via the sidechannel
      // selector. Self-invalidated by the adapter on next sendPrompt
      // (no wire round-trip).
      next.lastFollowupSuggestion = {
        suggestion: event.suggestion,
        ...(event.suggestions && event.suggestions.length > 0
          ? { suggestions: event.suggestions }
          : {}),
        promptId: event.promptId,
        ...(event.daemonPromptId
          ? { daemonPromptId: event.daemonPromptId }
          : {}),
      };
      break;
    case 'session.replay_complete':
      // Sidechannel signal only — consumers read it off the event
      // stream (or `selectors`) to drop a catch-up indicator. No
      // transcript mutation.
      break;
    case 'session.rewound':
      if (event.replay !== undefined) {
        const previousLength = next.blocks.length;
        const previousOldestRecordId = next.blocks.find(
          (block) => (block.sourceRecordIds?.length ?? 0) > 0,
        )?.sourceRecordIds?.[0];
        next.awaitingResync = false;
        next.lastResyncRequired = undefined;
        truncateTranscriptBeforeBlock(next, 0, false);
        for (const frame of event.replay)
          applyDaemonTranscriptEvent(next, frame);
        finishAssistant(next);
        next.activeUserBlockId = undefined;
        const callback = truncationCallbacks.get(next);
        // Retention and rewind notifications must observe the installed prefix.
        trimTranscriptState(next);
        if (previousLength > 0) {
          const oldestRetainedRecordId = next.blocks.find(
            (block) => (block.sourceRecordIds?.length ?? 0) > 0,
          )?.sourceRecordIds?.[0];
          callback?.({
            kind: 'blocks',
            oldestRetainedRecordId,
            evictedOldest: oldestRetainedRecordId !== previousOldestRecordId,
            replacedReplay: true,
            blockCount: next.blocks.length,
            retainedBytes: next.retainedBytes,
            maxBlocks: next.maxBlocks,
            maxRetainedBytes: next.maxRetainedBytes,
          });
        }
      } else {
        rewindTranscriptToUserTurn(next, event.targetTurnIndex);
      }
      break;
    case 'session.branched':
      appendStatusBlock(
        next,
        'status',
        `Branched conversation "${event.displayName}". You are now in the branch.`,
        event,
      );
      break;
    case 'workspace.memory.changed':
    case 'workspace.agent.changed':
    case 'workspace.tool.toggled':
    case 'workspace.settings.changed':
    case 'workspace.initialized':
    case 'workspace.mcp.budget_warning':
    case 'workspace.mcp.child_refused':
    case 'workspace.mcp.server_restarted':
    case 'workspace.mcp.server_restart_refused':
    case 'workspace.mcp.server_changed':
    case 'auth.device_flow.started':
    case 'auth.device_flow.throttled':
    case 'auth.device_flow.authorized':
    case 'auth.device_flow.failed':
    case 'auth.device_flow.cancelled':
      // Intentional no-op against `blocks[]`. Sidechannel state machines
      // (introduced in PR-A follow-ups) consume these via `selectors.ts`.
      break;
    default:
      // Forward compatibility: ignore UI events from a newer daemon SDK that
      // this reducer does not project yet. `lastEventId` was already advanced.
      void event;
  }
}

function handleStateResyncRequired(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'session.state_resync_required' }>,
): void {
  state.awaitingResync = true;
  state.resyncRequiredCount += 1;
  state.lastResyncRequired = {
    reason: event.reason,
    lastDeliveredId: event.lastDeliveredId,
    earliestAvailableId: event.earliestAvailableId,
  };
  propagateCancellationToInFlightTools(state);
  appendStatusBlock(
    state,
    'error',
    `State resync required: ${formatMissedRange(event.lastDeliveredId, event.earliestAvailableId)}.`,
    event,
  );
}

/**
 * Format `missed daemon events X-Y` defensively. The naive formula
 * `lastDeliveredId+1 .. earliestAvailableId-1` produces inverted output
 * for `gap == 0` (next-id-is-next, no actual gap) and confusing
 * single-event range for `gap == 1`. Round all edge cases to natural
 * phrasing so the diagnostic stays readable.
 */
export function formatMissedRange(
  lastDeliveredId: number,
  earliestAvailableId: number,
): string {
  const first = lastDeliveredId + 1;
  const last = earliestAvailableId - 1;
  if (last < first) return 'no events lost (resync requested without gap)';
  if (last === first) return `missed 1 daemon event (id ${first})`;
  return `missed daemon events ${first}-${last}`;
}

export function selectTranscriptBlocks(
  state: DaemonTranscriptState,
): readonly DaemonTranscriptBlock[] {
  return state.blocks;
}

export function selectPendingPermissionBlocks(
  state: DaemonTranscriptState,
): ReadonlyArray<Extract<DaemonTranscriptBlock, { kind: 'permission' }>> {
  return state.blocks.filter(
    (block): block is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
      block.kind === 'permission' && block.resolved === undefined,
  );
}

function finalizeStreamingTextBlock(
  state: DaemonTranscriptState,
  blockId: string | undefined,
  event?: DaemonUiEvent,
): void {
  const block = getWritableBlockById(state, blockId);
  if (block?.kind === 'assistant' || block?.kind === 'thought') {
    block.streaming = false;
    block.updatedAt = state.now;
    if (event?.eventId !== undefined) block.eventId = event.eventId;
    // Preserve the text event's own timestamp during history replay; later
    // finalize/status events can be much newer and would skew message times.
    if (
      block.serverTimestamp === undefined &&
      event?.serverTimestamp !== undefined
    ) {
      block.serverTimestamp = event.serverTimestamp;
    }
  }
}

function clearActiveAssistant(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(state, state.activeAssistantBlockId, event);
  state.activeAssistantBlockId = undefined;
}

/**
 * Fold a round's token usage onto the latest top-level assistant block in the
 * current user turn. A tool update finalizes the active text block before the
 * model stream's trailing usage frame arrives, so the active pointer alone is
 * not sufficient.
 * Subagent usage stays part of the spawning turn's total for compatibility.
 * Summary projections route it to the parent tool before calling this helper.
 *
 * A turn with no preceding top-level assistant text still drops the count
 * rather than crossing a user boundary or minting a stray empty block.
 */
function applyAssistantUsage(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): void {
  const activeBlockId =
    state.activeAssistantBlockId ??
    (event.parentToolCallId
      ? undefined
      : latestTopLevelAssistantBlockIdInCurrentTurn(state));
  const block = getWritableBlockById(state, activeBlockId);
  if (!block || block.kind !== 'assistant') return;
  const prev = block.usage;
  block.usage = {
    inputTokens: (prev?.inputTokens ?? 0) + event.usage.inputTokens,
    outputTokens: (prev?.outputTokens ?? 0) + event.usage.outputTokens,
    cachedTokens: (prev?.cachedTokens ?? 0) + (event.usage.cachedTokens ?? 0),
  };
  block.updatedAt = state.now;
}

function isSubagentUsageDuplicate(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): boolean {
  if (!event.sourceRecordIds?.length) return false;
  const sourceRecordIds = new Set(event.sourceRecordIds);
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    const block = state.blocks[i]!;
    if (block.kind === 'user' && !block.parentToolCallId) return false;
    if (
      block.kind !== 'tool' ||
      !block.sourceRecordIds?.some((id) => sourceRecordIds.has(id))
    ) {
      continue;
    }
    const rawOutput = isRecord(block.rawOutput) ? block.rawOutput : undefined;
    const summary =
      rawOutput && isRecord(rawOutput['executionSummary'])
        ? rawOutput['executionSummary']
        : undefined;
    // The same record and parent identify an aggregate already on the card,
    // even when merging live usage retained larger counts than this snapshot.
    if (summary && event.parentToolCallId === block.toolCallId) return true;
    return (
      summary?.['inputTokens'] === event.usage.inputTokens &&
      summary['outputTokens'] === event.usage.outputTokens &&
      (summary['cachedTokens'] ?? 0) === (event.usage.cachedTokens ?? 0)
    );
  }
  return false;
}

function latestTopLevelAssistantBlockIdInCurrentTurn(
  state: DaemonTranscriptState,
): string | undefined {
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    const block = state.blocks[i]!;
    if (block.kind === 'user' && !block.parentToolCallId) return undefined;
    if (block.kind === 'assistant' && !block.parentToolCallId) return block.id;
  }
  return undefined;
}

function applySubagentUsageToParentTool(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'assistant.usage' }>,
): void {
  if (!event.parentToolCallId) return;
  const block = getWritableBlockById(
    state,
    state.toolBlockByCallId[event.parentToolCallId],
  );
  if (block?.kind !== 'tool') return;
  const current = isRecord(block.rawOutput) ? block.rawOutput : undefined;
  const currentSummary = isRecord(current?.['executionSummary'])
    ? current['executionSummary']
    : undefined;
  const inputTokens =
    finiteNumber(currentSummary?.['inputTokens']) + event.usage.inputTokens;
  const outputTokens =
    finiteNumber(currentSummary?.['outputTokens']) + event.usage.outputTokens;
  const cachedTokens =
    finiteNumber(currentSummary?.['cachedTokens']) +
    (event.usage.cachedTokens ?? 0);
  block.rawOutput = {
    ...(current ?? { type: 'task_execution', status: 'running' }),
    executionSummary: {
      ...(currentSummary ?? {}),
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
  block.updatedAt = state.now;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function clearActiveThought(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(state, state.activeThoughtBlockId, event);
  state.activeThoughtBlockId = undefined;
}

function clearActiveAssistantForParent(
  state: DaemonTranscriptState,
  parentToolCallId: string,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(
    state,
    state.activeAssistantBlockByParent[parentToolCallId],
    event,
  );
  delete state.activeAssistantBlockByParent[parentToolCallId];
}

function clearActiveThoughtForParent(
  state: DaemonTranscriptState,
  parentToolCallId: string,
  event?: DaemonUiEvent,
): void {
  finalizeStreamingTextBlock(
    state,
    state.activeThoughtBlockByParent[parentToolCallId],
    event,
  );
  delete state.activeThoughtBlockByParent[parentToolCallId];
}

// Keyed (parentToolCallId) and scalar paths are independent, but replacing an
// active assistant/thought with another text kind must finalize the old block
// before clearing its active pointer.
function appendTextDelta(
  state: DaemonTranscriptState,
  kind: 'user' | 'assistant' | 'thought',
  activeKey:
    | 'activeUserBlockId'
    | 'activeAssistantBlockId'
    | 'activeThoughtBlockId',
  text: string,
  event: DaemonUiEvent,
): void {
  const parentId =
    kind !== 'user' && 'parentToolCallId' in event
      ? (event as DaemonUiTextEvent).parentToolCallId
      : undefined;

  const parentMap =
    parentId != null
      ? kind === 'assistant'
        ? state.activeAssistantBlockByParent
        : kind === 'thought'
          ? state.activeThoughtBlockByParent
          : undefined
      : undefined;

  const effectiveId =
    parentMap && parentId != null ? parentMap[parentId] : state[activeKey];

  const existing = getWritableBlockById(state, effectiveId);
  if (
    existing &&
    existing.kind === kind &&
    canMergeTextDelta(existing, event)
  ) {
    const separator =
      kind === 'user' &&
      existing.text.length > 0 &&
      text.length > 0 &&
      existing.segmentId !== event.segmentId &&
      !existing.text.endsWith('\n') &&
      !text.startsWith('\n')
        ? '\n'
        : '';
    existing.text = appendBoundedText(state, existing, separator + text);
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    if (event.serverTimestamp !== undefined) {
      existing.serverTimestamp = event.serverTimestamp;
    }
    if ('meta' in event && event.meta) {
      existing.meta = { ...existing.meta, ...event.meta };
    }
    // The merge predicate admits deltas when one side omits `promptId`;
    // backfill so a late exact-promptId lookup (e.g. `assistant.done`
    // attaching the branch checkpoint) still matches the merged block.
    if (existing.promptId === undefined && event.promptId !== undefined) {
      existing.promptId = event.promptId;
    }
    if (event.segmentId !== undefined) {
      existing.segmentId = event.segmentId;
    }
    if (kind === 'assistant' && event.branchRecordId) {
      existing.branchRecordId = event.branchRecordId;
    }
    if (kind !== 'user') existing.streaming = true;
    return;
  }
  if (existing?.kind === kind && kind !== 'user') {
    existing.streaming = false;
    existing.updatedAt = state.now;
  }

  const block = createTextBlock(
    state,
    kind,
    text,
    event.eventId,
    event.serverTimestamp,
    'meta' in event ? event.meta : undefined,
    event.sourceRecordIds,
    event.promptId,
    event.segmentId,
  );
  if (kind === 'assistant' && event.branchRecordId) {
    block.branchRecordId = event.branchRecordId;
  }
  if (kind !== 'user') block.streaming = true;
  if (kind === 'thought') block.collapsed = true;
  if (parentId != null) {
    (block as DaemonTextTranscriptBlock).parentToolCallId = parentId;
  }
  const eventAgent =
    'agent' in event ? (event as DaemonUiTextEvent).agent : undefined;
  if (eventAgent) {
    (block as DaemonTextTranscriptBlock).agent = eventAgent;
  }
  appendBlock(state, block);

  if (parentMap && parentId != null) {
    parentMap[parentId] = block.id;
  } else {
    state[activeKey] = block.id;
  }

  if (parentId != null) {
    if (kind === 'assistant') {
      clearActiveThoughtForParent(state, parentId);
    }
    if (kind === 'thought') {
      clearActiveAssistantForParent(state, parentId);
    }
  } else {
    if (kind !== 'user') state.activeUserBlockId = undefined;
    if (kind !== 'assistant') clearActiveAssistant(state);
    if (kind !== 'thought') clearActiveThought(state);
  }
}

function canMergeTextDelta(
  existing: DaemonTranscriptBlock,
  event: DaemonUiEvent,
): boolean {
  if (
    existing.kind !== 'user' &&
    existing.kind !== 'assistant' &&
    existing.kind !== 'thought'
  ) {
    return false;
  }
  const sameRecordedUser =
    existing.kind === 'user' &&
    (existing.sourceRecordIds?.length ?? 0) > 0 &&
    (event.sourceRecordIds?.length ?? 0) > 0;
  if (!sameRecordedUser && existing.meta?.qwenDiscreteMessage === true) {
    return false;
  }
  if (
    existing.promptId !== undefined &&
    event.promptId !== undefined &&
    existing.promptId !== event.promptId
  )
    return false;
  if (!sameRecordedUser && existing.segmentId !== event.segmentId) {
    return false;
  }
  if (
    event.type === 'assistant.text.delta' &&
    (existing.meta?.source === 'slash_command') !==
      (event.meta?.source === 'slash_command')
  ) {
    return false;
  }
  if (!stringArraysEqual(existing.sourceRecordIds, event.sourceRecordIds)) {
    return false;
  }
  return (
    sameRecordedUser ||
    !('meta' in event) ||
    event.meta?.qwenDiscreteMessage !== true
  );
}

function findFinalVisibleAssistantForPrompt(
  state: DaemonTranscriptState,
  promptId: string,
): string | undefined {
  for (let index = state.blocks.length - 1; index >= 0; index--) {
    const block = state.blocks[index];
    if (
      block?.kind === 'assistant' &&
      block.parentToolCallId === undefined &&
      block.promptId === promptId &&
      block.text.trim().length > 0
    ) {
      return block.id;
    }
  }
  return undefined;
}

function finishAssistant(
  state: DaemonTranscriptState,
  event?: DaemonUiEvent,
): void {
  clearActiveAssistant(state, event);

  for (const parentId of Object.keys(state.activeAssistantBlockByParent)) {
    clearActiveAssistantForParent(state, parentId, event);
  }
  for (const parentId of Object.keys(state.activeThoughtBlockByParent)) {
    clearActiveThoughtForParent(state, parentId, event);
  }
  clearActiveThought(state, event);
}

/**
 * Resolve which tool block an incoming `tool.update` event belongs to.
 * A Managed tool item stamps a stable `segmentId` (its persisted item id) on
 * every frame it emits, so a repeated call id from a later item has a
 * different segment id: only the block carrying that same segment id may
 * receive the update, and a fresh occurrence creates a new block. Daemon
 * tool frames omit `segmentId` because one call's create and result frames
 * legitimately carry different record ids (assistant record vs tool-result
 * record), so they keep the bare call-id mapping.
 */
function resolveToolBlockIdForEvent(
  state: DaemonTranscriptState,
  toolCallId: string,
  segmentId: string | undefined,
): string | undefined {
  const mappedId = state.toolBlockByCallId[toolCallId];
  if (mappedId === TRIMMED_TOOL_BLOCK_ID) return mappedId;
  const mappedIndex =
    mappedId !== undefined ? state.blockIndexById[mappedId] : undefined;
  const mapped =
    mappedIndex !== undefined ? state.blocks[mappedIndex] : undefined;
  const occurrenceConflict =
    mapped?.kind === 'tool' &&
    Boolean(mapped.segmentId) &&
    Boolean(segmentId) &&
    mapped.segmentId !== segmentId;
  if (!occurrenceConflict) return mappedId;
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const block = state.blocks[index];
    if (
      block?.kind === 'tool' &&
      block.toolCallId === toolCallId &&
      block.segmentId === segmentId
    ) {
      return block.id;
    }
  }
  return undefined;
}

function isSubagentToolBlock(block: DaemonToolTranscriptBlock): boolean {
  return Boolean(
    block.parentToolCallId ||
      block.subagentType ||
      block.subagentId ||
      (block.agent && block.agent.kind !== 'root'),
  );
}

function isSubagentToolEvent(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): boolean {
  return Boolean(
    event.parentToolCallId ||
      event.subagentType ||
      event.subagentId ||
      (event.agent && event.agent.kind !== 'root'),
  );
}

// Tuple key isolates (subagentId/parent, callId) and always starts with '[',
// so Object.keys enumerates strictly in insertion order even for numeric call ids.
// A present segmentId is appended as an object marker so segmented and legacy
// keys cannot collide while unsegmented events keep their historical shape.
function pendingToolNameKeyForEvent(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
  includeSegment = true,
): string | undefined {
  const segmentId = includeSegment ? event.segmentId : undefined;
  const segment = segmentId !== undefined ? [{ segmentId }] : [];
  if (!isSubagentToolEvent(event)) {
    return JSON.stringify([null, event.toolCallId, ...segment]);
  }
  if (event.subagentId) {
    return JSON.stringify([event.subagentId, event.toolCallId, ...segment]);
  }
  if (event.parentToolCallId) {
    return JSON.stringify([
      null,
      event.parentToolCallId,
      event.toolCallId,
      ...segment,
    ]);
  }
  return undefined;
}

function matchesNameOnlyTargetBlock(
  block: DaemonToolTranscriptBlock,
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): boolean {
  if (isSubagentToolBlock(block) !== isSubagentToolEvent(event)) {
    return false;
  }
  if (
    block.subagentId !== undefined &&
    event.subagentId !== undefined &&
    block.subagentId !== event.subagentId
  ) {
    return false;
  }
  if (
    block.parentToolCallId !== undefined &&
    event.parentToolCallId !== undefined &&
    block.parentToolCallId !== event.parentToolCallId
  ) {
    return false;
  }
  if (
    block.segmentId !== undefined &&
    event.segmentId !== undefined &&
    block.segmentId !== event.segmentId
  ) {
    return false;
  }
  return true;
}

function resolveNameOnlyTargetBlockId(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): string | undefined {
  if (event.segmentId === undefined && event.autoApproval !== undefined) {
    for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
      const block = state.blocks[index];
      if (
        block?.kind === 'tool' &&
        block.toolCallId === event.toolCallId &&
        block.autoApproval?.id === event.autoApproval.id &&
        matchesNameOnlyTargetBlock(block, event)
      ) {
        return block.id;
      }
    }
  }
  const mappedId = resolveToolBlockIdForEvent(
    state,
    event.toolCallId,
    event.segmentId,
  );
  if (mappedId !== undefined && mappedId !== TRIMMED_TOOL_BLOCK_ID) {
    const mappedIndex = state.blockIndexById[mappedId];
    const mapped =
      mappedIndex !== undefined ? state.blocks[mappedIndex] : undefined;
    if (mapped?.kind === 'tool' && matchesNameOnlyTargetBlock(mapped, event)) {
      return mapped.id;
    }
  }
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const block = state.blocks[index];
    if (
      block?.kind === 'tool' &&
      block.toolCallId === event.toolCallId &&
      matchesNameOnlyTargetBlock(block, event)
    ) {
      return block.id;
    }
  }
  return undefined;
}

function resolveToolUpdateBlockId(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): string | undefined {
  if (event.segmentId === undefined && event.autoApproval !== undefined) {
    for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
      const block = state.blocks[index];
      if (
        block?.kind === 'tool' &&
        block.toolCallId === event.toolCallId &&
        block.autoApproval?.id === event.autoApproval.id
      ) {
        return block.id;
      }
    }
  }
  return resolveToolBlockIdForEvent(state, event.toolCallId, event.segmentId);
}

function upsertToolBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): void {
  if (event.nameOnly) {
    const cappedName = capToolName(event.toolName);
    const pendingKey = pendingToolNameKeyForEvent(event);
    const hasSegmentBoundApprovalTarget =
      event.segmentId === undefined &&
      event.autoApproval !== undefined &&
      pendingKey !== undefined &&
      segmentedPendingKeys(state.pendingAutoApprovalByCallId, pendingKey).some(
        (key) =>
          state.pendingAutoApprovalByCallId[key]?.id === event.autoApproval?.id,
      );
    const namedId = hasSegmentBoundApprovalTarget
      ? undefined
      : resolveNameOnlyTargetBlockId(state, event);
    const index =
      namedId !== undefined ? state.blockIndexById[namedId] : undefined;
    const named = index !== undefined ? state.blocks[index] : undefined;
    // A metadata-only frame can arrive before the block it names (mid-run
    // attach: the client never saw the create frame). Hold its name and AUTO
    // approval snapshot until the create path can seed them, otherwise the
    // card keeps the "unknown Tool" label or loses its review. #16301
    if (named?.kind !== 'tool') {
      if (pendingKey !== undefined) {
        const incomingApproval = event.autoApproval;
        if (event.segmentId !== undefined) {
          const legacyKey = pendingToolNameKeyForEvent(event, false);
          const legacyName =
            legacyKey !== undefined
              ? state.pendingToolNameByCallId[legacyKey]
              : undefined;
          const legacyApproval =
            legacyKey !== undefined
              ? state.pendingAutoApprovalByCallId[legacyKey]
              : undefined;
          const existingApproval =
            state.pendingAutoApprovalByCallId[pendingKey] ?? legacyApproval;
          if (legacyKey !== undefined) {
            delete state.pendingToolNameByCallId[legacyKey];
            delete state.pendingAutoApprovalByCallId[legacyKey];
          }
          const nextName = cappedName ?? legacyName;
          if (nextName !== undefined) {
            rememberPendingToolName(state, pendingKey, nextName);
          }
          const candidateApproval = incomingApproval ?? legacyApproval;
          const nextApproval = mergeAutoApprovalSnapshot(
            existingApproval,
            candidateApproval,
          );
          if (nextApproval !== undefined) {
            rememberPendingAutoApproval(state, pendingKey, nextApproval);
          }
        } else {
          const segmentedNameKeys = segmentedPendingKeys(
            state.pendingToolNameByCallId,
            pendingKey,
          );
          if (cappedName) {
            const segmentedApprovalKeys = segmentedPendingKeys(
              state.pendingAutoApprovalByCallId,
              pendingKey,
            );
            const matchingApprovalKey = incomingApproval
              ? segmentedApprovalKeys.find(
                  (key) =>
                    state.pendingAutoApprovalByCallId[key]?.id ===
                    incomingApproval.id,
                )
              : undefined;
            if (matchingApprovalKey !== undefined) {
              rememberPendingToolName(state, matchingApprovalKey, cappedName);
            } else if (segmentedNameKeys.length === 0) {
              if (segmentedApprovalKeys.length === 0) {
                rememberPendingToolName(state, pendingKey, cappedName);
              } else if (
                incomingApproval === undefined &&
                segmentedApprovalKeys.length === 1
              ) {
                rememberPendingToolName(
                  state,
                  segmentedApprovalKeys[0]!,
                  cappedName,
                );
              }
            }
          }
          if (incomingApproval) {
            const segmentedApprovalKeys = segmentedPendingKeys(
              state.pendingAutoApprovalByCallId,
              pendingKey,
            );
            if (segmentedApprovalKeys.length === 0) {
              if (segmentedNameKeys.length === 1) {
                rememberPendingAutoApproval(
                  state,
                  segmentedNameKeys[0]!,
                  incomingApproval,
                );
              } else if (segmentedNameKeys.length === 0) {
                rememberPendingAutoApproval(
                  state,
                  pendingKey,
                  incomingApproval,
                );
              }
            } else {
              const segmentedKey = segmentedApprovalKeys.find(
                (key) =>
                  state.pendingAutoApprovalByCallId[key]?.id ===
                  incomingApproval.id,
              );
              if (segmentedKey !== undefined) {
                const existing =
                  state.pendingAutoApprovalByCallId[segmentedKey];
                if (
                  existing?.result === 'reviewing' &&
                  incomingApproval.result !== 'reviewing'
                ) {
                  rememberPendingAutoApproval(
                    state,
                    segmentedKey,
                    incomingApproval,
                  );
                }
              }
            }
          }
        }
      }
      return;
    }
    const nextToolName = named.toolName === undefined ? cappedName : undefined;
    const nextAutoApproval = mergeAutoApprovalSnapshot(
      named.autoApproval,
      event.autoApproval,
    );
    // Every named block's `ended` frame is a no-op; returning before the
    // copy-on-write path keeps it from swapping identities and bumping the
    // store revision for nothing.
    if (nextToolName === undefined && nextAutoApproval === named.autoApproval) {
      return;
    }
    const bytesBefore = estimateBlockBytes(named);
    const writable = getWritableBlockById(state, namedId);
    if (writable?.kind === 'tool') {
      if (event.subagentId && !writable.subagentId) {
        writable.subagentId = event.subagentId;
      }
      if (nextToolName !== undefined) {
        writable.toolName = nextToolName;
        if (writable.rawInput !== undefined) {
          writable.preview = createDaemonToolPreview(writable.rawInput, {
            title: writable.title === 'Tool' ? undefined : writable.title,
            toolName: nextToolName,
            toolKind: writable.toolKind,
          });
        }
        if (
          writable.rawOutput !== undefined ||
          writable.content !== undefined
        ) {
          const resultPreview = createDaemonToolResultPreview(
            writable.rawOutput,
            writable.content,
            {
              toolName: nextToolName,
              toolKind: writable.toolKind,
            },
          );
          if (resultPreview) writable.resultPreview = resultPreview;
        }
      }
      if (
        nextAutoApproval !== undefined &&
        nextAutoApproval !== writable.autoApproval
      ) {
        writable.autoApproval = nextAutoApproval;
      }
      writable.updatedAt = state.now;
      state.retainedBytes += estimateBlockBytes(writable) - bytesBefore;
    }
    return;
  }
  const compactTaskOutput =
    !state.retainSubagentBlocks &&
    isRecord(event.rawOutput) &&
    event.rawOutput['type'] === 'task_execution';
  let rawOutput = compactTaskExecutionOutput(
    event.rawOutput,
    state.retainSubagentBlocks,
  );
  const existingId = resolveToolUpdateBlockId(state, event);
  if (existingId === TRIMMED_TOOL_BLOCK_ID) {
    if (shouldRecreateTrimmedToolBlock(event)) {
      delete state.toolBlockByCallId[event.toolCallId];
      delete state.trimmedToolNotificationByCallId[event.toolCallId];
      return upsertToolBlock(state, event);
    }
    if (!state.trimmedToolNotificationByCallId[event.toolCallId]) {
      state.trimmedToolNotificationByCallId[event.toolCallId] = true;
      appendStatusBlock(
        state,
        'error',
        `Tool ${event.toolCallId} output trimmed (max blocks reached)`,
        event,
        { clearActiveText: false },
      );
    }
    return;
  }
  // Measure the block as currently retained BEFORE the write path clones it
  // (`getWritableBlockById` swaps in a COW clone, whose structure can estimate
  // slightly differently); the delta stays exact against what is actually
  // retained before and after.
  const retainedIndex =
    existingId !== undefined ? state.blockIndexById[existingId] : undefined;
  const retainedBefore =
    retainedIndex !== undefined ? state.blocks[retainedIndex] : undefined;
  const bytesBefore = retainedBefore ? estimateBlockBytes(retainedBefore) : 0;
  const existing = getWritableBlockById(state, existingId);
  const completedAt =
    event.status === 'completed' ? event.serverTimestamp : undefined;
  if (existing?.kind === 'tool') {
    const promptId = event.backgroundTurn?.turnId ?? event.promptId;
    if (existing.promptId === undefined && promptId !== undefined) {
      existing.promptId = promptId;
    }
    if (event.autoApproval) {
      const nextAutoApproval = mergeAutoApprovalSnapshot(
        existing.autoApproval,
        event.autoApproval,
      );
      if (
        nextAutoApproval !== undefined &&
        nextAutoApproval !== existing.autoApproval
      ) {
        existing.autoApproval = nextAutoApproval;
      }
    }
    if (event.startedAt !== undefined) existing.startedAt = event.startedAt;
    if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
    if (completedAt !== undefined) existing.completedAt ??= completedAt;
    if (event.subagentSessionReady !== undefined) {
      existing.subagentSessionReady =
        existing.subagentSessionReady === true || event.subagentSessionReady;
    }
    if (event.title !== undefined) {
      existing.title = event.title;
      if (event.titleIsMachine === undefined) delete existing.titleIsMachine;
      else existing.titleIsMachine = event.titleIsMachine;
    }
    if (event.status !== undefined) existing.status = event.status;
    const eventToolName = capToolName(event.toolName);
    const resolvedToolName = eventToolName ?? existing.toolName;
    const resolvedToolKind = event.toolKind ?? existing.toolKind;
    const previewTitle =
      event.title ?? (existing.title === 'Tool' ? undefined : existing.title);
    if (event.rawInput !== undefined) {
      existing.preview = createDaemonToolPreview(event.rawInput, {
        title: previewTitle,
        toolName: resolvedToolName,
        toolKind: resolvedToolKind,
      });
    } else if (
      eventToolName !== undefined &&
      existing.toolName === undefined &&
      existing.rawInput !== undefined
    ) {
      existing.preview = createDaemonToolPreview(existing.rawInput, {
        title: previewTitle,
        toolName: resolvedToolName,
        toolKind: resolvedToolKind,
      });
    }
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    if (event.details) existing.details = event.details;
    if (compactTaskOutput) delete existing.content;
    else if (event.content !== undefined) existing.content = event.content;
    if (event.locations !== undefined) existing.locations = event.locations;
    if (event.rawInput !== undefined) existing.rawInput = event.rawInput;
    if (rawOutput !== undefined) {
      if (
        compactTaskOutput &&
        isRecord(rawOutput) &&
        isRecord(existing.rawOutput)
      ) {
        const prevSummary = isRecord(existing.rawOutput['executionSummary'])
          ? existing.rawOutput['executionSummary']
          : undefined;
        const nextSummary = isRecord(rawOutput['executionSummary'])
          ? rawOutput['executionSummary']
          : undefined;
        if (prevSummary && nextSummary) {
          const inputTokens = Math.max(
            finiteNumber(prevSummary['inputTokens']),
            finiteNumber(nextSummary['inputTokens']),
          );
          const outputTokens = Math.max(
            finiteNumber(prevSummary['outputTokens']),
            finiteNumber(nextSummary['outputTokens']),
          );
          rawOutput = {
            ...rawOutput,
            executionSummary: {
              ...nextSummary,
              inputTokens,
              outputTokens,
              cachedTokens: Math.max(
                finiteNumber(prevSummary['cachedTokens']),
                finiteNumber(nextSummary['cachedTokens']),
              ),
              totalTokens: Math.max(
                finiteNumber(prevSummary['totalTokens']),
                finiteNumber(nextSummary['totalTokens']),
                inputTokens + outputTokens,
              ),
            },
          };
        } else if (prevSummary) {
          rawOutput = {
            ...rawOutput,
            executionSummary: { ...prevSummary },
          };
        }
      }
      existing.rawOutput = rawOutput;
      if (isBackgroundToolOutput(rawOutput)) existing.background = true;
    }
    const resultPreview =
      event.resultPreview ??
      createDaemonToolResultPreview(
        rawOutput ?? existing.rawOutput,
        event.content ?? existing.content,
        {
          toolName: resolvedToolName,
          toolKind: resolvedToolKind,
        },
      );
    if (resultPreview) existing.resultPreview = resultPreview;
    else if (
      event.resultPreview !== undefined ||
      rawOutput !== undefined ||
      event.content !== undefined
    ) {
      delete existing.resultPreview;
    }
    existing.sourceRecordIds = unionStrings(
      existing.sourceRecordIds,
      event.sourceRecordIds,
    );
    if (eventToolName) existing.toolName = eventToolName;
    if (event.toolKind) existing.toolKind = event.toolKind;
    // PR-K subagent nesting — daemon may stamp parent context on later
    // updates (e.g., when SubAgentTracker first sees the call) AND the
    // parent block may also appear later than the child. Track two
    // resolutions independently:
    //   (a) parentToolCallId: adopt first non-empty stamp; never overwrite
    //   (b) parentBlockId: back-fill whenever the parent block becomes
    //       visible AND we don't yet have it, regardless of when (a)
    //       happened. This handles the out-of-order case where the child
    //       arrived with parent stamp before the parent block existed.
    if (event.parentToolCallId && !existing.parentToolCallId) {
      existing.parentToolCallId = event.parentToolCallId;
    }
    if (existing.parentToolCallId && !existing.parentBlockId) {
      const candidateId = state.toolBlockByCallId[existing.parentToolCallId];
      if (candidateId && candidateId !== TRIMMED_TOOL_BLOCK_ID) {
        existing.parentBlockId = candidateId;
      }
    }
    if (event.subagentType && !existing.subagentType) {
      existing.subagentType = event.subagentType;
    }
    if (event.subagentId && !existing.subagentId) {
      existing.subagentId = event.subagentId;
    }
    // Same first-wins adoption as subagentType: a replayed result frame
    // carries the identity its start frame never had — persistence keeps
    // it only on the closing task_execution display.
    if (event.agent && !existing.agent) {
      existing.agent = event.agent;
    }
    state.retainedBytes += estimateBlockBytes(existing) - bytesBefore;
    updateCurrentToolPointer(state, event.toolCallId, event.status);
    return;
  }

  // PR-K subagent nesting — resolve `parentBlockId` at create time when
  // the parent's tool block already exists in state. Falls back to
  // undefined when the parent hasn't been seen yet (out-of-order events);
  // selectors fall back to `parentToolCallId` lookup in that case.
  const parentBlockId =
    event.parentToolCallId &&
    state.toolBlockByCallId[event.parentToolCallId] !== TRIMMED_TOOL_BLOCK_ID
      ? state.toolBlockByCallId[event.parentToolCallId]
      : undefined;
  // A lifecycle frame that arrived before this create (mid-run attach) left
  // its name here; consume it exactly once so the card is named from the
  // start and both preview builders see the resolved name. #16301
  const pendingKey = pendingToolNameKeyForEvent(event);
  const legacyPendingKey =
    event.segmentId !== undefined
      ? pendingToolNameKeyForEvent(event, false)
      : undefined;
  const pendingToolNameKey =
    pendingKey !== undefined &&
    state.pendingToolNameByCallId[pendingKey] !== undefined
      ? pendingKey
      : legacyPendingKey !== undefined &&
          state.pendingToolNameByCallId[legacyPendingKey] !== undefined
        ? legacyPendingKey
        : undefined;
  const pendingAutoApprovalKey =
    pendingKey !== undefined &&
    state.pendingAutoApprovalByCallId[pendingKey] !== undefined
      ? pendingKey
      : legacyPendingKey !== undefined &&
          state.pendingAutoApprovalByCallId[legacyPendingKey] !== undefined
        ? legacyPendingKey
        : undefined;
  const pendingToolName =
    pendingToolNameKey !== undefined
      ? state.pendingToolNameByCallId[pendingToolNameKey]
      : undefined;
  const pendingAutoApproval =
    pendingAutoApprovalKey !== undefined
      ? state.pendingAutoApprovalByCallId[pendingAutoApprovalKey]
      : undefined;
  if (pendingToolNameKey !== undefined) {
    delete state.pendingToolNameByCallId[pendingToolNameKey];
    if (pendingToolNameKey === pendingKey && legacyPendingKey !== undefined) {
      delete state.pendingToolNameByCallId[legacyPendingKey];
    }
  }
  if (pendingAutoApprovalKey !== undefined) {
    delete state.pendingAutoApprovalByCallId[pendingAutoApprovalKey];
    if (
      pendingAutoApprovalKey === pendingKey &&
      legacyPendingKey !== undefined &&
      state.pendingAutoApprovalByCallId[legacyPendingKey]?.id ===
        pendingAutoApproval?.id
    ) {
      delete state.pendingAutoApprovalByCallId[legacyPendingKey];
    }
  }
  const explicitToolName = capToolName(event.toolName);
  const toolName = explicitToolName ?? pendingToolName;
  const autoApproval = mergeAutoApprovalSnapshot(
    pendingAutoApproval,
    event.autoApproval,
  );
  const resultPreview =
    event.resultPreview ??
    createDaemonToolResultPreview(rawOutput, event.content, {
      toolName,
      toolKind: event.toolKind,
    });
  const block: DaemonToolTranscriptBlock = {
    id: allocateBlockId(state, 'tool'),
    kind: 'tool',
    toolCallId: event.toolCallId,
    ...(autoApproval && { autoApproval }),
    ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    title: event.title ?? explicitToolName ?? event.toolKind ?? 'Tool',
    ...(event.title !== undefined && event.titleIsMachine !== undefined
      ? { titleIsMachine: event.titleIsMachine }
      : {}),
    status: event.status ?? 'pending',
    preview: createDaemonToolPreview(event.rawInput, {
      title: event.title,
      toolName,
      toolKind: event.toolKind,
    }),
    ...(resultPreview ? { resultPreview } : {}),
    ...(isBackgroundToolOutput(rawOutput) ? { background: true } : {}),
    ...(event.subagentSessionReady !== undefined
      ? { subagentSessionReady: event.subagentSessionReady }
      : {}),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.promptId ? { promptId: event.promptId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.sourceRecordIds
      ? { sourceRecordIds: [...event.sourceRecordIds] }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.details ? { details: event.details } : {}),
    ...(!compactTaskOutput && event.content !== undefined
      ? { content: event.content }
      : {}),
    ...(event.locations !== undefined ? { locations: event.locations } : {}),
    ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(toolName ? { toolName } : {}),
    ...(event.toolKind ? { toolKind: event.toolKind } : {}),
    ...(event.parentToolCallId
      ? { parentToolCallId: event.parentToolCallId }
      : {}),
    ...(event.subagentType ? { subagentType: event.subagentType } : {}),
    ...(event.subagentId ? { subagentId: event.subagentId } : {}),
    ...(event.agent ? { agent: event.agent } : {}),
    ...(parentBlockId ? { parentBlockId } : {}),
  };
  appendBlock(state, block);
  state.toolBlockByCallId[event.toolCallId] = block.id;
  trimmedToolCallIdSets.get(state)?.delete(event.toolCallId);
  // PR-K back-fill: if any previously created child block recorded this
  // tool call as its parent (child-before-parent ordering) but couldn't
  // resolve `parentBlockId` at the time, fill it in now. Cheap O(n) scan;
  // only walks the live block array (no trimmed entries). Skipped entirely
  // for the common case (top-level tool with no children waiting).
  for (const candidate of state.blocks) {
    if (
      candidate.kind === 'tool' &&
      candidate.parentToolCallId === event.toolCallId &&
      !candidate.parentBlockId
    ) {
      const writable = getWritableBlockById(state, candidate.id);
      if (writable?.kind === 'tool') {
        writable.parentBlockId = block.id;
      }
    }
  }
  // Pass the EFFECTIVE status — the block
  // was just created with `event.status ?? 'pending'`. If we pass
  // raw `event.status === undefined`, `updateCurrentToolPointer` early-
  // returns and the block sits as visually-pending but currentToolCallId
  // never points at it. Effective-status keeps the pointer in sync
  // with what was actually written to the block.
  updateCurrentToolPointer(state, event.toolCallId, event.status ?? 'pending');
  clearActiveText(state, event.parentToolCallId);
}

function isBackgroundToolOutput(value: unknown): boolean {
  return isRecord(value) && value['status'] === 'background';
}

// Pending keys encode segmentId as a trailing object marker; match them by
// the unsegmented identity prefix without decoding keys.
function segmentedPendingKeys(
  pending: Record<string, unknown>,
  legacyKey: string,
): string[] {
  const prefix = `${legacyKey.slice(0, -1)},{"segmentId":`;
  return Object.keys(pending).filter((key) => key.startsWith(prefix));
}

/**
 * Park a late lifecycle name until its block is created. Bounded so a stream
 * of lifecycle frames for call ids that never materialise cannot grow the
 * snapshot without limit; the oldest entry is evicted first.
 */
function rememberPendingToolName(
  state: DaemonTranscriptState,
  key: string,
  toolName: string,
): void {
  const capped = capToolName(toolName);
  if (!capped) return;
  const pending = state.pendingToolNameByCallId;
  if (pending[key] === undefined) {
    const parked = Object.keys(pending);
    if (parked.length >= MAX_PENDING_TOOL_NAMES) {
      const oldest = parked[0];
      if (oldest !== undefined) delete pending[oldest];
    }
  }
  pending[key] = capped;
}

function mergeAutoApprovalSnapshot(
  existing: AutoApprovalSnapshot | undefined,
  incoming: AutoApprovalSnapshot | undefined,
): AutoApprovalSnapshot | undefined {
  if (incoming === undefined) return existing;
  if (
    existing !== undefined &&
    existing.id === incoming.id &&
    existing.result !== 'reviewing' &&
    incoming.result === 'reviewing'
  ) {
    return existing;
  }
  return incoming;
}

/**
 * Park a late approval snapshot until its block is created, using the same
 * bounded eviction rule as parked tool names.
 */
function rememberPendingAutoApproval(
  state: DaemonTranscriptState,
  key: string,
  autoApproval: AutoApprovalSnapshot,
): void {
  const pending = state.pendingAutoApprovalByCallId;
  const existing = pending[key];
  const merged = mergeAutoApprovalSnapshot(existing, autoApproval);
  if (existing !== undefined && merged === existing) {
    return;
  }
  if (pending[key] === undefined) {
    const parked = Object.keys(pending);
    if (parked.length >= MAX_PENDING_TOOL_NAMES) {
      const oldest = parked[0];
      if (oldest !== undefined) delete pending[oldest];
    }
  }
  pending[key] = autoApproval;
}

function discardToolBlock(
  state: DaemonTranscriptState,
  toolCallId: string,
): void {
  const blockId = state.toolBlockByCallId[toolCallId];
  if (!blockId || blockId === TRIMMED_TOOL_BLOCK_ID) return;
  const droppedIndex = state.blockIndexById[blockId];
  const dropped =
    droppedIndex !== undefined ? state.blocks[droppedIndex] : undefined;
  takeBlocksOwnership(state);
  state.blocks = state.blocks.filter((block) => block.id !== blockId);
  if (dropped) {
    state.retainedBytes = Math.max(
      0,
      state.retainedBytes - estimateBlockBytes(dropped),
    );
  }
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(state.blocks);
  ownedBlocks.set(state, state.blocks);
  ownedBlockIndexes.set(state, state.blockIndexById);
  delete state.toolBlockByCallId[toolCallId];
  trimmedToolCallIdSets.get(state)?.delete(toolCallId);
  delete state.toolProgress[toolCallId];
  if (state.currentToolCallId === toolCallId) {
    state.currentToolCallId = undefined;
  }
}

/**
 * The task-display projection carries exactly these two `executionMode`
 * literals. Fail closed: any other value (corrupted recording, future runtime
 * mode) must fall back to the legacy argument/status heuristic instead of
 * forcing a classification. Both consumer-side whitelists — Web Shell's
 * `projectSubagentToolUpdate` and web-shell's `daemonToolBlockToToolCall` —
 * call this single guard so live-summary and recorded-transcript clients
 * accept the same literal set; when a third mode lands, extend it here once.
 */
export function isTaskExecutionMode(
  value: unknown,
): value is 'foreground' | 'background' {
  return value === 'foreground' || value === 'background';
}

function compactTaskExecutionOutput(
  rawOutput: unknown,
  retainSubagentBlocks: boolean,
): unknown {
  if (
    retainSubagentBlocks ||
    !isRecord(rawOutput) ||
    rawOutput['type'] !== 'task_execution'
  ) {
    return rawOutput;
  }
  const compact: Record<string, unknown> = { type: 'task_execution' };
  for (const key of [
    'subagentName',
    'subagentColor',
    'taskDescription',
    'status',
    'executionMode',
    'subagentSessionReady',
    'terminateReason',
    'tokenCount',
    'executionSummary',
    'skills',
  ]) {
    if (rawOutput[key] !== undefined) compact[key] = rawOutput[key];
  }
  return compact;
}

/**
 * PR-E: maintain `state.currentToolCallId`. Sets when tool enters in-flight
 * status; clears when tool enters terminal status; leaves untouched for
 * unknown statuses (forward-compat).
 */
function updateCurrentToolPointer(
  state: DaemonTranscriptState,
  toolCallId: string,
  status: string | undefined,
): void {
  if (status === undefined) return;
  if (IN_FLIGHT_TOOL_STATUSES.has(status)) {
    state.currentToolCallId = toolCallId;
    return;
  }
  if (TERMINAL_TOOL_STATUSES.has(status)) {
    if (state.currentToolCallId === toolCallId) {
      state.currentToolCallId = findLatestInFlightToolCallId(state);
    }
    return;
  }
  // Unknown status (forward-compat): leave pointer as-is.
}

function findLatestInFlightToolCallId(
  state: DaemonTranscriptState,
): string | undefined {
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const block = state.blocks[index];
    if (block?.kind !== 'tool') continue;
    if (IN_FLIGHT_TOOL_STATUSES.has(block.status)) return block.toolCallId;
  }
  return undefined;
}

/**
 * PR-E cancellation propagation: walk every tool block whose status is
 * still in-flight and force it to `'cancelled'`. Triggered when
 * `assistant.done.reason === 'cancelled'` since the daemon does not
 * guarantee a terminal `tool_call_update` for every in-flight tool when
 * the parent prompt is cancelled.
 */
function propagateCancellationToInFlightTools(
  state: DaemonTranscriptState,
): void {
  // Skip trimmed sentinels up front. Without this filter
  // each cancellation walked the entire historical tool-call index (which
  // can hold up to `maxBlocks` trimmed sentinels in long sessions), even
  // though only 1-3 tools are typically in-flight. The `block.kind` check
  // would correctly reject sentinels later, but only after a redundant
  // index dereference.
  // Walk the live blocks rather than the call-id map: repeated call ids can
  // hold more than one tool block, and every in-flight occurrence must settle.
  for (const retained of [...state.blocks]) {
    if (retained.kind !== 'tool') continue;
    if (!IN_FLIGHT_TOOL_STATUSES.has(retained.status)) continue;
    const block = getWritableBlockById(state, retained.id);
    if (!block || block.kind !== 'tool') continue;
    block.status = 'cancelled';
    block.updatedAt = state.now;
  }
  state.currentToolCallId = undefined;
}

function appendShellBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'shell.output' }>,
): void {
  if (!event.text) return;
  const last = state.blocks[state.blocks.length - 1];
  if (
    last?.kind === 'shell' &&
    last.stream === event.stream &&
    last.segmentId === event.segmentId
  ) {
    const writable = getWritableBlockById(state, last.id);
    if (writable?.kind === 'shell') {
      writable.text = appendBoundedText(state, writable, event.text);
      writable.updatedAt = state.now;
      if (event.eventId !== undefined) writable.eventId = event.eventId;
    }
    return;
  }

  const blockId = allocateBlockId(state, 'shell');
  const block: DaemonShellTranscriptBlock = {
    id: blockId,
    kind: 'shell',
    text: truncateText(state, blockId, undefined, event.text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.stream ? { stream: event.stream } : {}),
  };
  appendBlock(state, block);
  clearActiveText(state);
}

function appendUserShellCommandBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'user.shell.command' }>,
): void {
  const blockId = allocateBlockId(state, 'user-shell');
  const block: DaemonUserShellTranscriptBlock = {
    id: blockId,
    kind: 'user_shell',
    text: '',
    command: event.command,
    ...(event.cwd ? { cwd: event.cwd } : {}),
    status: 'running',
    startedAt: event.serverTimestamp ?? state.now,
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...userShellEventMetadata(event),
    ...(event.originatorClientId
      ? { originatorClientId: event.originatorClientId }
      : {}),
    ...(event.shellExecutionId ? { executionId: event.shellExecutionId } : {}),
  };
  appendBlock(state, block);
  clearActiveText(state);
}
function settleUserShellBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'user.shell.result' }>,
): void {
  let target: DaemonUserShellTranscriptBlock | undefined;
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const candidate = state.blocks[index];
    if (candidate?.kind !== 'user_shell') continue;
    const pending =
      candidate.status === 'running' || candidate.status === undefined;
    const matches = event.shellExecutionId
      ? pending && candidate.executionId === event.shellExecutionId
      : pending;
    if (!matches) continue;
    target = candidate;
    break;
  }
  if (!target) return;
  const bytesBefore = estimateBlockBytes(target);
  const writable = getWritableBlockById(state, target.id);
  if (writable?.kind !== 'user_shell') return;
  const status: DaemonUserShellStatus = event.timedOut
    ? 'timed_out'
    : event.aborted
      ? 'aborted'
      : event.exitCode === 0
        ? 'completed'
        : 'failed';
  const completedAt = event.serverTimestamp ?? state.now;
  writable.status = status;
  if (event.exitCode !== undefined) writable.exitCode = event.exitCode;
  if (event.signal !== undefined) writable.signal = event.signal;
  if (event.aborted !== undefined) writable.aborted = event.aborted;
  if (event.timedOut !== undefined) writable.timedOut = event.timedOut;
  if (event.truncated === true) writable.truncated = true;
  if (event.error !== undefined) writable.error = event.error;
  writable.completedAt = completedAt;
  if (writable.startedAt !== undefined && completedAt >= writable.startedAt) {
    writable.durationMs = completedAt - writable.startedAt;
  }
  writable.updatedAt = state.now;
  if (event.eventId !== undefined) writable.eventId = event.eventId;
  state.retainedBytes += estimateBlockBytes(writable) - bytesBefore;
}
function appendUserShellText(
  state: DaemonTranscriptState,
  block: DaemonUserShellTranscriptBlock,
  text: string,
): void {
  const bytesBefore = estimateBlockBytes(block);
  const textBefore = block.text;
  if (block.text.length + text.length > MAX_TEXT_BLOCK_LENGTH) {
    block.truncated = true;
  }
  block.text = appendBoundedText(state, block, text);
  state.retainedBytes +=
    estimateBlockBytes(block) -
    bytesBefore -
    (block.text.length - textBefore.length) * 2;
}

function appendUserShellBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'user.shell.output' }>,
): void {
  if (!event.text) return;
  for (let index = state.blocks.length - 1; index >= 0; index -= 1) {
    const candidate = state.blocks[index];
    if (candidate?.kind !== 'user_shell' || candidate.status !== 'running') {
      continue;
    }
    if (
      event.shellExecutionId &&
      candidate.executionId !== event.shellExecutionId
    ) {
      continue;
    }
    const writable = getWritableBlockById(state, candidate.id);
    if (writable?.kind === 'user_shell') {
      const bytesBeforeFields = estimateBlockBytes(writable);
      writable.updatedAt = state.now;
      if (event.eventId !== undefined) writable.eventId = event.eventId;
      state.retainedBytes += estimateBlockBytes(writable) - bytesBeforeFields;
      appendUserShellText(state, writable, event.text);
    }
    return;
  }
  if (event.shellExecutionId) return;
  const last = state.blocks[state.blocks.length - 1];
  if (
    last?.kind === 'user_shell' &&
    last.stream === event.stream &&
    last.segmentId === event.segmentId
  ) {
    const writable = getWritableBlockById(state, last.id);
    if (writable?.kind === 'user_shell') {
      const bytesBeforeFields = estimateBlockBytes(writable);
      writable.updatedAt = state.now;
      if (event.eventId !== undefined) writable.eventId = event.eventId;
      state.retainedBytes += estimateBlockBytes(writable) - bytesBeforeFields;
      appendUserShellText(state, writable, event.text);
    }
    return;
  }

  const previous = last?.kind === 'user_shell' ? last : undefined;
  const blockId = allocateBlockId(state, 'user-shell');
  const block: DaemonUserShellTranscriptBlock = {
    id: blockId,
    kind: 'user_shell',
    text: truncateText(state, blockId, undefined, event.text),
    command: previous?.command ?? '',
    ...(previous?.cwd ? { cwd: previous.cwd } : {}),
    ...(event.text.length > MAX_TEXT_BLOCK_LENGTH ? { truncated: true } : {}),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...userShellEventMetadata(event, event.stream),
  };
  appendBlock(state, block);
  clearActiveText(state);
}

function upsertPermissionBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'permission.request' }>,
): void {
  const existingId = state.permissionBlockByRequestId[event.requestId];
  if (existingId === TRIMMED_PERMISSION_BLOCK_ID) return;
  const existing = getWritableBlockById(state, existingId);
  const preview = createDaemonToolPreview(event.toolCall, {
    title: event.title,
  });
  const toolIdentity = getPermissionToolIdentity(event.toolCall);
  if (existing?.kind === 'permission') {
    existing.title = event.title;
    existing.options = event.options.map((option) => ({ ...option }));
    existing.toolCall = event.toolCall;
    existing.preview = preview;
    if (toolIdentity.toolCallId) existing.toolCallId = toolIdentity.toolCallId;
    if (toolIdentity.toolName) existing.toolName = toolIdentity.toolName;
    if (toolIdentity.toolKind) existing.toolKind = toolIdentity.toolKind;
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    return;
  }

  const block: Extract<DaemonTranscriptBlock, { kind: 'permission' }> = {
    id: allocateBlockId(state, 'permission'),
    kind: 'permission',
    requestId: event.requestId,
    title: event.title,
    options: event.options.map((option) => ({ ...option })),
    preview,
    ...toolIdentity,
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.toolCall !== undefined ? { toolCall: event.toolCall } : {}),
  };
  appendBlock(state, block);
  state.permissionBlockByRequestId[event.requestId] = block.id;
  trimmedPermissionRequestIdSets.get(state)?.delete(event.requestId);
  clearActiveText(state);
}

function resolvePermissionBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'permission.resolved' }>,
): void {
  // Mirror the `upsertPermissionBlock` guard at
  // line ~544. When `maxBlocks` trimming has already evicted the original
  // permission request block, the index still carries the
  // `TRIMMED_PERMISSION_BLOCK_ID` sentinel for that requestId. Without
  // this guard, the `permission.resolved` event would (a) fail the
  // `getWritableBlockById` lookup (sentinel is not a real block id) and
  // (b) fall through to create a brand-new orphan resolution block, which
  // wastes a slot, accelerates further trimming, and violates the
  // trimmed-block contract.
  // The prior fix guarded only the sentinel.
  // After `pruneTrimmedPermissionIndexes` deletes a sentinel (long
  // sessions), a late `permission.resolved` for that requestId hits
  // `existingId === undefined`, bypasses the sentinel check, falls
  // through to the create branch, and produces an orphan resolution
  // block. Reject both sentinel AND undefined: an unknown requestId at
  // resolution time means either it was trimmed long ago OR the
  // daemon is buggy — in either case, do NOT manifest a new block.
  const existingId = state.permissionBlockByRequestId[event.requestId];
  if (existingId === undefined || existingId === TRIMMED_PERMISSION_BLOCK_ID) {
    return;
  }
  const existing = getWritableBlockById(state, existingId);
  if (existing?.kind === 'permission') {
    existing.resolved = event.outcome;
    existing.updatedAt = state.now;
    if (event.eventId !== undefined) existing.eventId = event.eventId;
    return;
  }
  const block: Extract<DaemonTranscriptBlock, { kind: 'permission' }> = {
    id: allocateBlockId(state, 'permission'),
    kind: 'permission',
    requestId: event.requestId,
    title: `Permission resolved: ${event.requestId}`,
    options: [],
    preview: { kind: 'generic', summary: event.outcome },
    resolved: event.outcome,
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
  };
  appendBlock(state, block);
  state.permissionBlockByRequestId[event.requestId] = block.id;
  trimmedPermissionRequestIdSets.get(state)?.delete(event.requestId);
  clearActiveText(state);
}

type UnrecognizedDiagnosticEvent = DaemonUiStatusEvent & {
  type: 'debug';
  debugReason: DaemonUnrecognizedDiagnosticReason;
};

function isUnrecognizedDiagnostic(
  event: DaemonUiStatusEvent,
): event is UnrecognizedDiagnosticEvent {
  return (
    event.type === 'debug' && isUnrecognizedDiagnosticReason(event.debugReason)
  );
}

/**
 * Route forward-compatibility noise to the bounded `unrecognizedDiagnostics`
 * sidechannel instead of `blocks[]`. Appending it as a status block would
 * run the default `clearActiveText`, finalizing the streaming assistant/
 * thought block so a following `assistant.usage` frame is dropped, and each
 * block would consume the `maxBlocks` budget — repeated noise then evicts
 * real conversation content in `trimTranscriptState`. Renderer-side
 * filtering runs strictly after these mutations, so hiding the block later
 * cannot prevent either symptom. `malformed_payload` diagnostics and
 * client-dispatched debug events keep their block semantics.
 */
function appendUnrecognizedDiagnostic(
  state: DaemonTranscriptState,
  event: UnrecognizedDiagnosticEvent,
): void {
  // The replaced `appendStatusBlock` path also reset the user pointer
  // (its non-user block append runs `state.activeUserBlockId = undefined`).
  // Keep that reset: diagnostics carry no association with the active user
  // block, and a stale pointer lets a later mergeable `user.text.delta`
  // with no promptId stamp (e.g. a peer client's `$ <cmd>` echo) append
  // onto an earlier user block, collapsing two turns into one and skewing
  // `rewindTranscriptToUserTurn`'s turn indexing. The streaming
  // assistant/thought pointer stays untouched — that is the whole point of
  // the sidechannel (see the doc above).
  state.activeUserBlockId = undefined;
  // The replaced `appendStatusBlock` path capped exactly these diagnostics at
  // `MAX_TEXT_BLOCK_LENGTH`; a single SSE frame can carry ~16M code units and
  // up to `UNRECOGNIZED_DIAGNOSTICS_LIMIT` entries persist, so the cap stays.
  // Shares `truncateTextAtLimit` with the block path; the only delta is the
  // truncation report, which has no block id to report under.
  const diagnostic: DaemonUnrecognizedDiagnostic = {
    debugReason: event.debugReason,
    text: truncateTextAtLimit(event.text),
    clientReceivedAt: state.now,
    ...(event.promptId !== undefined ? { promptId: event.promptId } : {}),
    ...(event.sourceRecordIds !== undefined
      ? { sourceRecordIds: event.sourceRecordIds }
      : {}),
    ...(event.branchRecordId !== undefined
      ? { branchRecordId: event.branchRecordId }
      : {}),
    ...(event.originatorClientId !== undefined
      ? { originatorClientId: event.originatorClientId }
      : {}),
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
  };
  const diagnostics = [...state.unrecognizedDiagnostics, diagnostic];
  state.unrecognizedDiagnostics =
    diagnostics.length > UNRECOGNIZED_DIAGNOSTICS_LIMIT
      ? diagnostics.slice(-UNRECOGNIZED_DIAGNOSTICS_LIMIT)
      : diagnostics;
}

function appendStatusBlock(
  state: DaemonTranscriptState,
  kind: 'status' | 'error' | 'debug',
  text: string,
  event?: DaemonUiEvent,
  opts: { clearActiveText?: boolean } = {},
): void {
  const allocated = allocateBlockId(state, kind);
  const blockId = event?.promptId?.startsWith('local-command:')
    ? `${event.promptId}:${allocated}`
    : allocated;
  const block: DaemonStatusTranscriptBlock = {
    id: blockId,
    kind,
    text: truncateText(state, blockId, undefined, text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event?.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event?.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event?.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event?.segmentId ? { segmentId: event.segmentId } : {}),
    ...(event?.type === 'error' && event.code ? { code: event.code } : {}),
    ...(event?.promptId ? { promptId: event.promptId } : {}),
    ...(event?.type === 'error' && event.errorKind
      ? { errorKind: event.errorKind }
      : {}),
    ...(event?.type === 'error' && event.loop ? { loop: event.loop } : {}),
    ...(event?.type === 'error' && event.source
      ? { source: event.source }
      : {}),
    ...((event?.type === 'status' || event?.type === 'debug') && event.source
      ? { source: event.source }
      : {}),
    ...((event?.type === 'status' ||
      event?.type === 'debug' ||
      event?.type === 'error') &&
    event.data !== undefined
      ? { data: event.data }
      : {}),
    ...((event?.type === 'status' || event?.type === 'debug') &&
    event.debugReason
      ? { debugReason: event.debugReason }
      : {}),
    ...(event?.type === 'model.changed'
      ? {
          data: {
            modelId: event.modelId,
            ...(event.previousModelId
              ? { previousModelId: event.previousModelId }
              : {}),
            ...(event.modelLabel ? { modelLabel: event.modelLabel } : {}),
            ...(event.previousModelLabel
              ? { previousModelLabel: event.previousModelLabel }
              : {}),
          },
        }
      : {}),
    ...(event?.type === 'session.branched'
      ? {
          source: 'session_branched',
          data: {
            sourceSessionId: event.sourceSessionId,
            newSessionId: event.newSessionId,
            displayName: event.displayName,
          },
        }
      : {}),
  };
  appendBlock(state, block);
  if (opts.clearActiveText !== false) clearActiveText(state);
  // Opt-out only protects the streaming assistant/thought block; the user
  // pointer must still reset, otherwise a later mergeable user.text.delta
  // (e.g. a peer client's prompt echo) appends onto the command echo block.
  else state.activeUserBlockId = undefined;
}

function appendPromptCancelledBlock(
  state: DaemonTranscriptState,
  event: Extract<DaemonUiEvent, { type: 'prompt.cancelled' }>,
): void {
  const existing = event.promptId
    ? state.blocks.find(
        (block) =>
          block.kind === 'prompt_cancelled' &&
          block.promptId === event.promptId,
      )
    : undefined;
  if (existing) {
    const existingReason =
      existing.kind === 'prompt_cancelled' ? existing.reason : undefined;
    const nextReason =
      event.reason && event.reason !== existingReason
        ? event.reason
        : undefined;
    if (event.elapsedMs === undefined && !nextReason) return;
    const block = getWritableBlockById(state, existing.id);
    if (block?.kind !== 'prompt_cancelled') return;
    const bytesBefore = estimateBlockBytes(block);
    if (event.elapsedMs !== undefined) {
      block.elapsedMs = event.elapsedMs;
    }
    if (nextReason) {
      block.reason = nextReason;
    }
    if (event.serverTimestamp !== undefined) {
      block.serverTimestamp = event.serverTimestamp;
    }
    if (event.sourceRecordIds) block.sourceRecordIds = event.sourceRecordIds;
    block.updatedAt = state.now;
    state.retainedBytes += estimateBlockBytes(block) - bytesBefore;
    return;
  }
  const block: DaemonPromptCancelledTranscriptBlock = {
    id: allocateBlockId(state, 'prompt_cancelled'),
    kind: 'prompt_cancelled',
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(event.promptId ? { promptId: event.promptId } : {}),
    ...(event.elapsedMs !== undefined ? { elapsedMs: event.elapsedMs } : {}),
    ...(event.sourceRecordIds
      ? { sourceRecordIds: event.sourceRecordIds }
      : {}),
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
  };
  appendBlock(state, block);
  clearActiveText(state);
}

function createTextBlock(
  state: DaemonTranscriptState,
  kind: 'user' | 'assistant' | 'thought',
  text: string,
  eventId?: number,
  serverTimestamp?: number,
  meta?: Record<string, unknown>,
  sourceRecordIds?: readonly string[],
  promptId?: string,
  segmentId?: string,
): DaemonTextTranscriptBlock {
  const allocated = allocateBlockId(state, kind);
  const localCommandId =
    typeof meta?.['localCommandId'] === 'string'
      ? meta['localCommandId']
      : promptId?.startsWith('local-command:')
        ? promptId
        : undefined;
  const blockId = localCommandId ? `${localCommandId}:${allocated}` : allocated;
  return {
    id: blockId,
    kind,
    text: truncateText(state, blockId, sourceRecordIds, text),
    clientReceivedAt: state.now,
    createdAt: state.now,
    updatedAt: state.now,
    ...(eventId !== undefined ? { eventId } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(sourceRecordIds ? { sourceRecordIds: [...sourceRecordIds] } : {}),
    ...(segmentId ? { segmentId } : {}),
    ...(promptId ? { promptId } : {}),
    ...(meta ? { meta: { ...meta } } : {}),
  };
}

function cloneTranscriptState(
  state: DaemonTranscriptState,
  opts: DaemonTranscriptReducerOptions,
  shareSideIndexes = false,
): DaemonTranscriptState {
  const next: DaemonTranscriptState = {
    ...state,
    now: opts.now ?? Date.now(),
    maxBlocks: opts.maxBlocks ?? state.maxBlocks,
    maxRetainedBytes: opts.maxRetainedBytes ?? state.maxRetainedBytes,
    retainSubagentBlocks:
      opts.retainSubagentBlocks ?? state.retainSubagentBlocks,
    // Lazy copy-on-write for
    // `blocks` + `blockIndexById`. Eager `[...state.blocks]` defeated the
    // `sortedBlocksCache` / `childrenIndexCache` WeakMaps — every dispatch
    // (even sidechannel-only events that don't touch blocks) produced a
    // fresh `blocks` reference, so the caches never hit. Now share the
    // reference; `takeBlocksOwnership` below copies just-in-time at the
    // first mutation. Identical behavior; the only observable diff is
    // that snapshots for non-block-mutating events keep the same
    // `state.blocks` identity, which is exactly what `useSyncExternalStore`
    // consumers + the WeakMap caches want.
    blocks: state.blocks,
    blockIndexById: state.blockIndexById,
    // Top-level streamed text cannot mutate these side indexes. Sharing them
    // avoids work proportional to historical tool count on every delta.
    toolBlockByCallId: shareSideIndexes
      ? state.toolBlockByCallId
      : createIndex(state.toolBlockByCallId),
    pendingToolNameByCallId: shareSideIndexes
      ? state.pendingToolNameByCallId
      : createIndex(state.pendingToolNameByCallId),
    pendingAutoApprovalByCallId: shareSideIndexes
      ? state.pendingAutoApprovalByCallId
      : createIndex(state.pendingAutoApprovalByCallId),
    activeAssistantBlockByParent: shareSideIndexes
      ? state.activeAssistantBlockByParent
      : createIndex(state.activeAssistantBlockByParent),
    activeThoughtBlockByParent: shareSideIndexes
      ? state.activeThoughtBlockByParent
      : createIndex(state.activeThoughtBlockByParent),
    trimmedToolNotificationByCallId: shareSideIndexes
      ? state.trimmedToolNotificationByCallId
      : createIndex(state.trimmedToolNotificationByCallId),
    permissionBlockByRequestId: shareSideIndexes
      ? state.permissionBlockByRequestId
      : createIndex(state.permissionBlockByRequestId),
    // Other reducer events may mutate the inner progress records, so those
    // paths still deep-clone them before applying updates.
    toolProgress: shareSideIndexes
      ? state.toolProgress
      : createIndex(
          Object.fromEntries(
            Object.entries(state.toolProgress).map(([k, v]) => [k, { ...v }]),
          ),
        ),
    lastResyncRequired:
      state.lastResyncRequired !== undefined
        ? { ...state.lastResyncRequired }
        : undefined,
    // Share the reference — the reducer assigns a new object when
    // updating (never mutates in-place), so reference stability across
    // unrelated dispatches lets `useSyncExternalStore` subscribers
    // (e.g. `useDaemonFollowupSuggestion`) skip re-renders for events
    // that don't touch the suggestion.
    lastFollowupSuggestion: state.lastFollowupSuggestion,
    // Same reference-stability contract: the reducer replaces the whole
    // array when appending, never mutates it in-place.
    unrecognizedDiagnostics: state.unrecognizedDiagnostics,
  };
  const onTruncation = opts.onTruncation ?? truncationCallbacks.get(state);
  if (onTruncation) truncationCallbacks.set(next, onTruncation);
  if (!shareSideIndexes) {
    const trimmedTools = trimmedToolCallIdSets.get(state);
    if (trimmedTools) trimmedToolCallIdSets.set(next, new Set(trimmedTools));
    const trimmedPerms = trimmedPermissionRequestIdSets.get(state);
    if (trimmedPerms) {
      trimmedPermissionRequestIdSets.set(next, new Set(trimmedPerms));
    }
  }
  return next;
}

function sharesSourceRecordId(
  a: DaemonTranscriptBlock,
  b: DaemonTranscriptBlock,
): boolean {
  const aIds = a.sourceRecordIds;
  const bIds = b.sourceRecordIds;
  if (!aIds?.length || !bIds?.length) return false;
  const set = new Set(aIds);
  return bIds.some((recordId) => set.has(recordId));
}

function trimTranscriptState(
  state: DaemonTranscriptState,
  sideIndexesShared = false,
): DaemonTranscriptState {
  const overByteBudget = state.retainedBytes > state.maxRetainedBytes;
  if (state.blocks.length <= state.maxBlocks && !overByteBudget) return state;
  // Count-based floor: keep at most the last `maxBlocks` blocks. Keep at least
  // one block: a non-positive, non-finite, or fractional maxBlocks is a
  // degenerate input that must not evict the whole window nor leave removeCount
  // fractional (the record snap below indexes blocks[removeCount] and would
  // read one past the end of the block array).
  const effectiveMaxBlocks = Math.max(
    1,
    Math.floor(Number.isFinite(state.maxBlocks) ? state.maxBlocks : 1),
  );
  let bytes = state.retainedBytes;
  let remainingCount = state.blocks.length;
  const droppedModLogs = new Set<string>();
  // Replayed Mod logs can follow a persisted page. Drop these ephemeral rows
  // before trimming the record-bearing prefix that anchors older history.
  for (const block of state.blocks) {
    if (
      remainingCount <= 1 ||
      (remainingCount <= effectiveMaxBlocks && bytes <= state.maxRetainedBytes)
    ) {
      break;
    }
    if (
      block.kind === 'status' &&
      block.source === 'mod_log' &&
      !block.sourceRecordIds?.length
    ) {
      droppedModLogs.add(block.id);
      remainingCount -= 1;
      bytes -= estimateBlockBytes(block);
    }
  }
  const retainedBlocks =
    droppedModLogs.size > 0
      ? state.blocks.filter((block) => !droppedModLogs.has(block.id))
      : state.blocks;
  let removeCount = Math.max(0, retainedBlocks.length - effectiveMaxBlocks);
  for (let i = 0; i < removeCount; i += 1) {
    bytes -= estimateBlockBytes(retainedBlocks[i]!);
  }
  // Byte budget: keep evicting oldest blocks until the retained estimate is
  // back under the budget. The last block always survives, so the ceiling is
  // budget + one worst-case block rather than strictly the budget.
  while (
    removeCount < retainedBlocks.length - 1 &&
    bytes > state.maxRetainedBytes
  ) {
    bytes -= estimateBlockBytes(retainedBlocks[removeCount]!);
    removeCount += 1;
  }
  // Snap the cut to record boundaries: one persisted record fans out into
  // several blocks sharing a sourceRecordIds entry, and trimming is
  // block-granular, so the boundary can land mid-record. A partially evicted
  // record is unrecoverable from both directions — exclusive-before
  // pagination anchored at the shared record never returns the evicted
  // sibling blocks, and the recordId dedup filter drops any later page that
  // still advertises the recordId. Advance the cut until it no longer lands
  // inside a record, keeping the at-least-one-block floor.
  while (
    removeCount > 0 &&
    removeCount < retainedBlocks.length - 1 &&
    sharesSourceRecordId(
      retainedBlocks[removeCount - 1]!,
      retainedBlocks[removeCount]!,
    )
  ) {
    bytes -= estimateBlockBytes(retainedBlocks[removeCount]!);
    removeCount += 1;
  }
  // The forward snap can be pinned by the floor: the byte loop evicts down to
  // the last block and the snap's `removeCount < len - 1` bound stops there even
  // when the evicted tail shares a record with the surviving block — a
  // mid-record cut the snap detects but cannot fix by advancing. Back the cut
  // off the floor instead, re-retaining siblings while the boundary pair still
  // shares a record so the record stays whole. A single record can fan out into
  // several contiguous blocks, so this loops; when nothing is left to evict the
  // `removeCount === 0` guard below keeps the whole window rather than cutting
  // mid-record. This trades at most one extra retained record against the
  // budget, extending the "budget + one worst-case block" ceiling the byte loop
  // above already documents.
  while (
    removeCount > 0 &&
    sharesSourceRecordId(
      retainedBlocks[removeCount - 1]!,
      retainedBlocks[removeCount]!,
    )
  ) {
    removeCount -= 1;
    bytes += estimateBlockBytes(retainedBlocks[removeCount]!);
  }
  // Nothing evictable (e.g. one oversized block): skip the callback and
  // rebuild so the snapshot remains stable.
  if (removeCount === 0 && droppedModLogs.size === 0) return state;
  state.retainedBytes = Math.max(0, bytes);
  const blocks =
    removeCount > 0 ? retainedBlocks.slice(removeCount) : retainedBlocks;
  state.blocks = blocks;
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(blocks);
  // Trim replaces both collections with fresh objects; register ownership so
  // future appends in the same dispatch don't copy them again.
  ownedBlocks.set(state, state.blocks);
  ownedBlockIndexes.set(state, state.blockIndexById);
  if (sideIndexesShared) {
    state.toolBlockByCallId = createIndex(state.toolBlockByCallId);
    state.activeAssistantBlockByParent = createIndex(
      state.activeAssistantBlockByParent,
    );
    state.activeThoughtBlockByParent = createIndex(
      state.activeThoughtBlockByParent,
    );
    state.trimmedToolNotificationByCallId = createIndex(
      state.trimmedToolNotificationByCallId,
    );
    state.permissionBlockByRequestId = createIndex(
      state.permissionBlockByRequestId,
    );
  }
  const trackedTrimmedTools = sideIndexesShared
    ? undefined
    : trimmedToolCallIdSets.get(state);
  const trackedTrimmedPerms = sideIndexesShared
    ? undefined
    : trimmedPermissionRequestIdSets.get(state);
  if (trackedTrimmedTools && trackedTrimmedPerms) {
    const evictedIds = new Set<string>(droppedModLogs);
    let evictedToolBlockIds: Set<string> | undefined;
    for (let i = 0; i < removeCount; i += 1) {
      const evicted = retainedBlocks[i]!;
      evictedIds.add(evicted.id);
      if (evicted.kind === 'tool') {
        (evictedToolBlockIds ??= new Set()).add(evicted.id);
        if (state.toolBlockByCallId[evicted.toolCallId] === evicted.id) {
          state.toolBlockByCallId[evicted.toolCallId] = TRIMMED_TOOL_BLOCK_ID;
          trackedTrimmedTools.add(evicted.toolCallId);
        }
      } else if (evicted.kind === 'permission') {
        if (
          state.permissionBlockByRequestId[evicted.requestId] === evicted.id
        ) {
          state.permissionBlockByRequestId[evicted.requestId] =
            TRIMMED_PERMISSION_BLOCK_ID;
          trackedTrimmedPerms.add(evicted.requestId);
        }
      }
    }
    const maxTrimmedEntries = Math.max(0, state.maxBlocks);
    while (trackedTrimmedTools.size > maxTrimmedEntries) {
      const oldest = trackedTrimmedTools.values().next().value;
      if (oldest === undefined) break;
      trackedTrimmedTools.delete(oldest);
      if (state.toolBlockByCallId[oldest] === TRIMMED_TOOL_BLOCK_ID) {
        delete state.toolBlockByCallId[oldest];
      }
      delete state.trimmedToolNotificationByCallId[oldest];
    }
    while (trackedTrimmedPerms.size > maxTrimmedEntries) {
      const oldest = trackedTrimmedPerms.values().next().value;
      if (oldest === undefined) break;
      trackedTrimmedPerms.delete(oldest);
      if (
        state.permissionBlockByRequestId[oldest] === TRIMMED_PERMISSION_BLOCK_ID
      ) {
        delete state.permissionBlockByRequestId[oldest];
      }
    }
    if (evictedToolBlockIds) {
      for (const block of state.blocks) {
        if (
          block.kind === 'tool' &&
          block.parentBlockId &&
          evictedToolBlockIds.has(block.parentBlockId)
        ) {
          const writable = getWritableBlockById(state, block.id);
          if (writable?.kind === 'tool') {
            writable.parentBlockId = undefined;
          }
        }
      }
    }
    if (state.activeUserBlockId && evictedIds.has(state.activeUserBlockId)) {
      state.activeUserBlockId = undefined;
    }
    if (
      state.activeAssistantBlockId &&
      evictedIds.has(state.activeAssistantBlockId)
    ) {
      state.activeAssistantBlockId = undefined;
    }
    if (
      state.activeThoughtBlockId &&
      evictedIds.has(state.activeThoughtBlockId)
    ) {
      state.activeThoughtBlockId = undefined;
    }
    for (const [parentId, blockId] of Object.entries(
      state.activeAssistantBlockByParent,
    )) {
      if (evictedIds.has(blockId)) {
        delete state.activeAssistantBlockByParent[parentId];
      }
    }
    for (const [parentId, blockId] of Object.entries(
      state.activeThoughtBlockByParent,
    )) {
      if (evictedIds.has(blockId)) {
        delete state.activeThoughtBlockByParent[parentId];
      }
    }
  } else {
    const keptIds = new Set(blocks.map((block) => block.id));
    for (const [toolCallId, blockId] of Object.entries(
      state.toolBlockByCallId,
    )) {
      if (!keptIds.has(blockId)) {
        state.toolBlockByCallId[toolCallId] = TRIMMED_TOOL_BLOCK_ID;
      }
    }
    pruneTrimmedToolIndexes(state);
    for (const [toolCallId] of Object.entries(
      state.trimmedToolNotificationByCallId,
    )) {
      if (state.toolBlockByCallId[toolCallId] !== TRIMMED_TOOL_BLOCK_ID) {
        delete state.trimmedToolNotificationByCallId[toolCallId];
      }
    }
    for (const [requestId, blockId] of Object.entries(
      state.permissionBlockByRequestId,
    )) {
      if (!keptIds.has(blockId)) {
        state.permissionBlockByRequestId[requestId] =
          TRIMMED_PERMISSION_BLOCK_ID;
      }
    }
    pruneTrimmedPermissionIndexes(state);
    // PR-K: tool blocks that survived trimming may still reference a
    // `parentBlockId` whose parent was just trimmed. The dangling id no
    // longer resolves via `blockIndexById`. Null it to give renderers a
    // clear "parent gone" signal. `parentToolCallId` stays — selectors keyed
    // on tool call id (not block id) survive trimming, and a downstream
    // re-fetch could resurrect the relationship if the parent ever
    // re-enters state via replay.
    for (const block of state.blocks) {
      if (block.kind !== 'tool') continue;
      if (block.parentBlockId && !keptIds.has(block.parentBlockId)) {
        const writable = getWritableBlockById(state, block.id);
        if (writable?.kind === 'tool') {
          writable.parentBlockId = undefined;
        }
      }
    }
    if (!keptIds.has(state.activeUserBlockId ?? '')) {
      state.activeUserBlockId = undefined;
    }
    if (!keptIds.has(state.activeAssistantBlockId ?? '')) {
      state.activeAssistantBlockId = undefined;
    }
    if (!keptIds.has(state.activeThoughtBlockId ?? '')) {
      state.activeThoughtBlockId = undefined;
    }
    for (const [parentId, blockId] of Object.entries(
      state.activeAssistantBlockByParent,
    )) {
      if (!keptIds.has(blockId)) {
        delete state.activeAssistantBlockByParent[parentId];
      }
    }
    for (const [parentId, blockId] of Object.entries(
      state.activeThoughtBlockByParent,
    )) {
      if (!keptIds.has(blockId)) {
        delete state.activeThoughtBlockByParent[parentId];
      }
    }
    const nextTrimmedTools = new Set<string>();
    for (const [toolCallId, blockId] of Object.entries(
      state.toolBlockByCallId,
    )) {
      if (blockId === TRIMMED_TOOL_BLOCK_ID) nextTrimmedTools.add(toolCallId);
    }
    trimmedToolCallIdSets.set(state, nextTrimmedTools);
    const nextTrimmedPerms = new Set<string>();
    for (const [requestId, blockId] of Object.entries(
      state.permissionBlockByRequestId,
    )) {
      if (blockId === TRIMMED_PERMISSION_BLOCK_ID) {
        nextTrimmedPerms.add(requestId);
      }
    }
    trimmedPermissionRequestIdSets.set(state, nextTrimmedPerms);
  }
  // Fired after the mutation completes so listeners observe the post-trim
  // window (e.g. re-anchoring an exclusive pagination anchor to the oldest
  // retained record — the evicted anchor can never be re-fetched).
  const oldestRetainedBlock = state.blocks.find(
    (block) => (block.sourceRecordIds?.length ?? 0) > 0,
  );
  truncationCallbacks.get(state)?.({
    kind: 'blocks',
    oldestRetainedRecordId: oldestRetainedBlock?.sourceRecordIds?.[0],
    evictedOldest: removeCount > 0,
    blockCount: state.blocks.length,
    retainedBytes: state.retainedBytes,
    maxBlocks: state.maxBlocks,
    maxRetainedBytes: state.maxRetainedBytes,
  });
  return state;
}

function shouldRecreateTrimmedToolBlock(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): boolean {
  return (
    event.toolCallId === DAEMON_PLAN_TOOL_CALL_ID ||
    event.toolKind === 'updated_plan'
  );
}

/**
 * Lazy copy-on-write for `state.blocks`.
 *
 * `cloneTranscriptState` shares the parent's `blocks` reference (not
 * eager-copies) so non-block-mutating events keep the same array
 * identity — enabling the `sortedBlocksCache` / `childrenIndexCache`
 * WeakMaps to actually hit across dispatches. The first call to this
 * helper within a given reducer pass converts the shared reference into
 * an owned copy; subsequent calls in the same dispatch are no-ops
 * (already owned).
 *
 * Ownership is tracked via the module-level `ownedBlocks` WeakMap keyed
 * on the state object. The WeakMap value matches `state.blocks` once
 * the state has taken ownership of that array.
 */
const ownedBlocks = new WeakMap<
  DaemonTranscriptState,
  readonly DaemonTranscriptBlock[]
>();
const ownedBlockIndexes = new WeakMap<
  DaemonTranscriptState,
  Readonly<Record<string, number>>
>();

function takeBlocksOwnership(state: DaemonTranscriptState): void {
  if (ownedBlocks.get(state) === state.blocks) return;
  state.blocks = [...state.blocks];
  ownedBlocks.set(state, state.blocks);
}

function takeBlockIndexOwnership(state: DaemonTranscriptState): void {
  if (ownedBlockIndexes.get(state) === state.blockIndexById) return;
  state.blockIndexById = createIndex(state.blockIndexById);
  ownedBlockIndexes.set(state, state.blockIndexById);
}

/**
 * Whether a transcript block is a user turn a rewind may target.
 *
 * The SDK's legacy ordinal traversal excludes background notifications and
 * injected mid-turn messages. Prompt-ID lookup uses the same classification
 * to ignore injected rows that share their owner's identity.
 */
export function isDaemonRewindUserBlock(
  block: DaemonTranscriptBlock | undefined,
): boolean {
  if (block?.kind !== 'user') return false;
  const meta = block.meta;
  const source = meta?.['source'];
  return (
    source !== 'background_notification' &&
    source !== 'mid_turn_message_injected' &&
    parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY])?.sentTo ===
      undefined
  );
}

export function findDaemonRewindUserBlock(
  blocks: readonly DaemonTranscriptBlock[],
  promptId: string,
): DaemonTextTranscriptBlock | undefined {
  // Injected mid-turn rows may share their owner's prompt ID.
  const matches = blocks.filter(
    (block): block is DaemonTextTranscriptBlock =>
      block.kind === 'user' &&
      isDaemonRewindUserBlock(block) &&
      block.promptId === promptId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Applies a legacy daemon rewind event to this in-memory transcript only.
function rewindTranscriptToUserTurn(
  state: DaemonTranscriptState,
  targetTurnIndex: number,
): void {
  let userTurnIndex = 0;
  let lastUserIndex = -1;

  for (let index = 0; index < state.blocks.length; index += 1) {
    const block = state.blocks[index];
    // Same rule as the renderer, or a legacy turn index resolves onto the
    // injected row that does not occupy an ordinal.
    if (!isDaemonRewindUserBlock(block)) {
      continue;
    }
    lastUserIndex = index;
    if (userTurnIndex === targetTurnIndex) {
      truncateTranscriptBeforeBlock(state, index);
      return;
    }
    userTurnIndex += 1;
  }

  if (lastUserIndex >= 0 && targetTurnIndex >= userTurnIndex) {
    truncateTranscriptBeforeBlock(state, lastUserIndex);
  }
}

function truncateTranscriptBeforeBlock(
  state: DaemonTranscriptState,
  blockIndex: number,
  notify = true,
): void {
  takeBlocksOwnership(state);
  const originalLength = state.blocks.length;
  let droppedBytes = 0;
  for (let index = blockIndex; index < state.blocks.length; index += 1) {
    const block = state.blocks[index];
    if (block) droppedBytes += estimateBlockBytes(block);
  }
  state.blocks = state.blocks.slice(0, blockIndex);
  state.retainedBytes = Math.max(0, state.retainedBytes - droppedBytes);
  ownedBlocks.set(state, state.blocks);
  rebuildTranscriptIndexes(state);
  ownedBlockIndexes.set(state, state.blockIndexById);
  if (notify && state.blocks.length < originalLength) {
    // A rewind frees retention capacity just like an eviction does. Fire the
    // same 'blocks' truncation signal so consumers reconciling a pagination
    // capacity latch on freed capacity observe rewinds too. `evictedOldest`
    // is false: a rewind drops the NEWEST blocks, so the oldest pagination
    // anchor stays valid and must not be re-anchored.
    const oldestRetainedBlock = state.blocks.find(
      (block) => (block.sourceRecordIds?.length ?? 0) > 0,
    );
    truncationCallbacks.get(state)?.({
      kind: 'blocks',
      oldestRetainedRecordId: oldestRetainedBlock?.sourceRecordIds?.[0],
      evictedOldest: false,
      blockCount: state.blocks.length,
      retainedBytes: state.retainedBytes,
      maxBlocks: state.maxBlocks,
      maxRetainedBytes: state.maxRetainedBytes,
    });
  }
}

function rebuildTranscriptIndexes(state: DaemonTranscriptState): void {
  state.blockIndexById = rebuildDaemonTranscriptBlockIndex(state.blocks);
  state.toolBlockByCallId = createIndex();
  state.pendingToolNameByCallId = createIndex();
  state.pendingAutoApprovalByCallId = createIndex();
  state.permissionBlockByRequestId = createIndex();
  state.trimmedToolNotificationByCallId = createIndex();
  state.activeUserBlockId = undefined;
  state.activeAssistantBlockId = undefined;
  state.activeThoughtBlockId = undefined;
  state.activeAssistantBlockByParent = createIndex();
  state.activeThoughtBlockByParent = createIndex();
  state.currentToolCallId = undefined;
  state.lastFollowupSuggestion = undefined;
  const liveToolCallIds = new Set<string>();
  for (const block of state.blocks) {
    if (block.kind === 'tool') {
      state.toolBlockByCallId[block.toolCallId] = block.id;
      liveToolCallIds.add(block.toolCallId);
    } else if (block.kind === 'permission') {
      state.permissionBlockByRequestId[block.requestId] = block.id;
    }
  }

  for (const toolCallId of Object.keys(state.toolProgress)) {
    if (!liveToolCallIds.has(toolCallId)) {
      delete state.toolProgress[toolCallId];
    }
  }
  trimmedToolCallIdSets.set(state, new Set());
  trimmedPermissionRequestIdSets.set(state, new Set());
}

function appendBlock(
  state: DaemonTranscriptState,
  block: DaemonTranscriptBlock,
): void {
  takeBlocksOwnership(state);
  takeBlockIndexOwnership(state);
  (state.blockIndexById as Record<string, number>)[block.id] =
    state.blocks.length;
  (state.blocks as DaemonTranscriptBlock[]).push(block);
  state.retainedBytes += estimateBlockBytes(block);
}

function getWritableBlockById(
  state: DaemonTranscriptState,
  blockId: string | undefined,
): DaemonTranscriptBlock | undefined {
  if (!blockId) return undefined;
  const index = state.blockIndexById[blockId];
  if (index === undefined) return undefined;
  const block = state.blocks[index];
  if (!block || block.id !== blockId) return undefined;
  const cloned = cloneBlockForWrite(block);
  // Lazy COW: this writes to `state.blocks[index]`. Without ownership,
  // we'd mutate the parent state's array. Take ownership first.
  takeBlocksOwnership(state);
  (state.blocks as DaemonTranscriptBlock[])[index] = cloned;
  return cloned;
}

function cloneBlockForWrite(
  block: DaemonTranscriptBlock,
): DaemonTranscriptBlock {
  if (block.kind === 'permission') {
    return {
      ...block,
      options: block.options.map((option) => cloneJsonLike(option)),
      toolCall: cloneJsonLike(block.toolCall),
      preview: cloneJsonLike(block.preview),
    };
  }
  if (block.kind === 'tool') {
    return {
      ...block,
      preview: cloneJsonLike(block.preview),
      resultPreview: cloneJsonLike(block.resultPreview),
      content: cloneJsonLike(block.content),
      locations: cloneJsonLike(block.locations),
      rawInput: cloneJsonLike(block.rawInput),
      rawOutput: cloneJsonLike(block.rawOutput),
    };
  }
  if (block.kind === 'user' && block.resourceLinks) {
    return { ...block, resourceLinks: cloneJsonLike(block.resourceLinks) };
  }
  return { ...block };
}

function mergeResourceLink(
  existing: DaemonResourceLink | undefined,
  incoming: DaemonResourceLink,
): DaemonResourceLink {
  if (!existing) return cloneJsonLike(incoming);
  const merged = { ...incoming, ...existing };
  for (const key of [
    'mimeType',
    'size',
    'description',
    'title',
    'annotations',
    '_meta',
  ] as const) {
    if (existing[key] == null && incoming[key] !== undefined) {
      Object.assign(merged, { [key]: incoming[key] });
    }
  }
  for (const key of ['annotations', '_meta'] as const) {
    const previous = existing[key];
    const next = incoming[key];
    if (previous && next) {
      Object.assign(merged, {
        [key]: {
          ...next,
          ...Object.fromEntries(
            Object.entries(previous).filter(
              ([field, value]) => value != null || !(field in next),
            ),
          ),
        },
      });
    }
  }
  return cloneJsonLike(merged);
}

function allocateBlockId(state: DaemonTranscriptState, prefix: string): string {
  const id = `${prefix}-${state.nextOrdinal}`;
  state.nextOrdinal += 1;
  return id;
}

function getPermissionToolIdentity(toolCall: unknown): {
  toolCallId?: string;
  toolName?: string;
  toolKind?: string;
} {
  if (!isRecord(toolCall)) return {};
  const meta = isRecord(toolCall['_meta']) ? toolCall['_meta'] : undefined;
  const toolCallId = getFirstString(toolCall, ['toolCallId', 'id']);
  const toolName =
    getFirstString(meta, ['toolName']) ??
    getFirstString(toolCall, ['toolName', 'name']);
  const toolKind = getFirstString(toolCall, ['kind']);
  const identity: {
    toolCallId?: string;
    toolName?: string;
    toolKind?: string;
  } = {};
  if (toolCallId) identity.toolCallId = toolCallId;
  if (toolName) identity.toolName = toolName;
  if (toolKind) identity.toolKind = toolKind;
  return identity;
}

function clearActiveText(
  state: DaemonTranscriptState,
  parentToolCallId?: string,
): void {
  if (parentToolCallId) {
    clearActiveAssistantForParent(state, parentToolCallId);
    clearActiveThoughtForParent(state, parentToolCallId);
  } else {
    finishAssistant(state);
    state.activeUserBlockId = undefined;
  }
}

function appendBoundedText(
  state: DaemonTranscriptState,
  block: DaemonTranscriptBlock,
  text: string,
): string {
  const existing = 'text' in block ? block.text : '';
  let next: string;
  if (existing.length >= MAX_TEXT_BLOCK_LENGTH) {
    if (text) reportTextTruncation(state, block.id, block.sourceRecordIds);
    next = existing;
  } else {
    next = truncateText(
      state,
      block.id,
      block.sourceRecordIds,
      existing + text,
    );
  }
  state.retainedBytes += (next.length - existing.length) * 2;
  return next;
}

function truncateTextAtLimit(text: string): string {
  if (text.length <= MAX_TEXT_BLOCK_LENGTH) return text;
  const keepLength = Math.max(
    0,
    MAX_TEXT_BLOCK_LENGTH - TEXT_TRUNCATED_SUFFIX.length,
  );
  // detach: a bare slice would keep the oversized parent string's backing
  // store alive for as long as the block is retained.
  return `${detachString(text.slice(0, keepLength))}${TEXT_TRUNCATED_SUFFIX}`;
}

function truncateText(
  state: DaemonTranscriptState,
  blockId: string,
  sourceRecordIds: readonly string[] | undefined,
  text: string,
): string {
  if (text.length <= MAX_TEXT_BLOCK_LENGTH) return text;
  reportTextTruncation(state, blockId, sourceRecordIds);
  return truncateTextAtLimit(text);
}

function reportTextTruncation(
  state: DaemonTranscriptState,
  blockId: string,
  sourceRecordIds?: readonly string[],
): void {
  truncationCallbacks.get(state)?.({
    kind: 'text',
    blockId,
    sourceRecordIds,
  });
}

/**
 * Cheap structural size estimate of a retained value (bytes). Strings count
 * as 2 bytes per UTF-16 code unit; records/arrays add a small per-entry
 * overhead. Deliberately approximate: it drives the retention byte budget,
 * not billing. The walk is bounded by the same depth cap as cloning.
 */
function estimateRetainedBytes(value: unknown, depth = 0): number {
  if (depth > MAX_CLONE_DEPTH) return 0;
  if (typeof value === 'string') return value.length * 2;
  if (typeof value === 'number' || typeof value === 'boolean') return 16;
  // Binary payloads (Blob/File, ArrayBuffer, typed-array/DataView views) carry
  // their content in non-enumerable internal slots, so the record walk below
  // would only charge the fixed object overhead for them. Charge by real binary
  // size instead, or media-heavy transcripts never trip the budget — the OOM
  // class this budget exists to stop.
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) {
    let total = 32;
    for (const entry of value) {
      total += estimateRetainedBytes(entry, depth + 1);
    }
    return total;
  }
  if (isRecord(value)) {
    let total = 64;
    for (const [key, entry] of Object.entries(value)) {
      total += key.length * 2 + estimateRetainedBytes(entry, depth + 1);
    }
    return total;
  }
  return 0;
}

export function estimateDaemonTranscriptBlockBytes(
  block: DaemonTranscriptBlock,
): number {
  return estimateRetainedBytes(block);
}

const estimateBlockBytes = estimateDaemonTranscriptBlockBytes;

function createIndex<T>(
  source?: Readonly<Record<string, T>>,
): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}

function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function unionStrings(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!left && !right) return undefined;
  return [...new Set([...(left ?? []), ...(right ?? [])])];
}

function pruneTrimmedToolIndexes(state: DaemonTranscriptState): void {
  const maxTrimmedEntries = Math.max(0, state.maxBlocks);
  const trimmedToolCallIds = Object.entries(state.toolBlockByCallId)
    .filter(([, blockId]) => blockId === TRIMMED_TOOL_BLOCK_ID)
    .map(([toolCallId]) => toolCallId);
  const overflow = trimmedToolCallIds.length - maxTrimmedEntries;
  if (overflow <= 0) return;
  for (const toolCallId of trimmedToolCallIds.slice(0, overflow)) {
    delete state.toolBlockByCallId[toolCallId];
    delete state.trimmedToolNotificationByCallId[toolCallId];
  }
}

/**
 * Mirror `pruneTrimmedToolIndexes` for the
 * permission index. In long sessions where many permission requests are
 * trimmed out, `permissionBlockByRequestId` would grow unboundedly
 * because the trimmed sentinel `TRIMMED_PERMISSION_BLOCK_ID` is written
 * by `trimTranscriptState` but never deleted. Cap to `maxBlocks` worth
 * of trimmed entries — beyond that, the historical record of
 * "this requestId was once seen" stops being useful (any later resolved
 * event will fall through and we'd still rather drop it than orphan).
 */
function pruneTrimmedPermissionIndexes(state: DaemonTranscriptState): void {
  const maxTrimmedEntries = Math.max(0, state.maxBlocks);
  const trimmedRequestIds = Object.entries(state.permissionBlockByRequestId)
    .filter(([, blockId]) => blockId === TRIMMED_PERMISSION_BLOCK_ID)
    .map(([requestId]) => requestId);
  const overflow = trimmedRequestIds.length - maxTrimmedEntries;
  if (overflow <= 0) return;
  for (const requestId of trimmedRequestIds.slice(0, overflow)) {
    delete state.permissionBlockByRequestId[requestId];
  }
}

function cloneJsonLike<T>(value: T, depth = 0): T {
  if (depth > MAX_CLONE_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((entry) => cloneJsonLike(entry, depth + 1)) as T;
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        cloneJsonLike(entry, depth + 1),
      ]),
    ) as T;
  }
  return value;
}

/* ──────────────────────────────────────────────────────────────────────────
 * PR-B helpers: timestamp ordering + formatting
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Return transcript blocks sorted by **daemon-authoritative** ordering. Use
 * this instead of `state.blocks` when displaying a long session where event
 * id 5 may arrive AFTER event id 7 (typical in SSE replay-after-reconnect).
 *
 * Ordering precedence:
 *   1. `eventId` (daemon-monotonic SSE cursor) — primary key
 *   2. `serverTimestamp` (daemon wall clock) — fallback for synthetic frames
 *   3. `clientReceivedAt` (local clock) — last resort
 *
 * Returns a new array — callers can rely on referential stability of
 * untouched blocks (structural sharing in the reducer) but the array
 * itself is fresh.
 */
/**
 * Memoize by `state.blocks` array reference. The reducer
 * already preserves the same array reference for non-block-mutating events
 * (approval_mode change, session metadata, status, etc.), so this WeakMap
 * cache returns the same sorted array across renders that don't touch
 * `blocks`. Frees React `useSyncExternalStore`-style consumers from the
 * O(n log n) re-sort on every dispatch.
 */
const sortedBlocksCache = new WeakMap<
  readonly DaemonTranscriptBlock[],
  readonly DaemonTranscriptBlock[]
>();

export function selectTranscriptBlocksOrderedByEventId(
  state: DaemonTranscriptState,
): readonly DaemonTranscriptBlock[] {
  const cached = sortedBlocksCache.get(state.blocks);
  if (cached) return cached;
  const orderKeyByBlockId = buildEventOrderKeys(state.blocks);
  const sorted = [...state.blocks].sort((a, b) =>
    compareBlocksByEventOrder(a, b, orderKeyByBlockId),
  );
  sortedBlocksCache.set(state.blocks, sorted);
  return sorted;
}

/* ──────────────────────────────────────────────────────────────────────────
 * PR-E selectors — sidechannel state queries
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Return the currently-running tool block, or `undefined` when no tool is
 * in flight. Used by UI to render a "正在运行 X" header without scanning
 * `blocks[]`.
 */
export function selectCurrentTool(
  state: DaemonTranscriptState,
): Extract<DaemonTranscriptBlock, { kind: 'tool' }> | undefined {
  const id = state.currentToolCallId;
  if (!id) return undefined;
  const blockId = state.toolBlockByCallId[id];
  if (!blockId || blockId === TRIMMED_TOOL_BLOCK_ID) return undefined;
  const index = state.blockIndexById[blockId];
  if (index === undefined) return undefined;
  const block = state.blocks[index];
  return block?.kind === 'tool' ? block : undefined;
}

/**
 * Approval mode currently active for the session, mirrored from
 * `session.approval_mode.changed` events. `undefined` until the daemon
 * emits at least one change event.
 */
export function selectApprovalMode(
  state: DaemonTranscriptState,
): string | undefined {
  return state.approvalMode;
}

/**
 * Most recent follow-up suggestion observed for the session, mirrored
 * from `followup.suggestion` events. Adapters render the `suggestion`
 * as ghost-text in their input placeholder. Returns `undefined` until
 * the daemon emits at least one suggestion, or after the consumer
 * clears it via `clearFollowupSuggestion` (typically on sendPrompt).
 */
export function selectLastFollowupSuggestion(
  state: DaemonTranscriptState,
): DaemonTranscriptState['lastFollowupSuggestion'] {
  return state.lastFollowupSuggestion;
}

/**
 * Forward-compatibility diagnostics mirrored from normalizer-classified
 * `unrecognized_event` / `unrecognized_session_update` debug events. These
 * live outside `blocks[]` (see `appendUnrecognizedDiagnostic`), so developer
 * tooling can still inspect them after renderers hide them. Bounded by
 * `UNRECOGNIZED_DIAGNOSTICS_LIMIT`, newest last.
 */
export function selectUnrecognizedDiagnostics(
  state: DaemonTranscriptState,
): readonly DaemonUnrecognizedDiagnostic[] {
  return state.unrecognizedDiagnostics;
}

/**
 * Per-tool progress query. Returns `undefined` if no progress has been
 * recorded for the given toolCallId. The shape `{ ratio?, step? }` matches
 * the eventual `tool.progress` event payload (daemon-side emission
 * pending — SDK is ready to consume).
 *
 * @alpha The daemon does not emit `tool.progress` yet, so this selector is
 * provisional until that event lands.
 */
export function selectToolProgress(
  state: DaemonTranscriptState,
  toolCallId: string,
): { ratio?: number; step?: string } | undefined {
  return state.toolProgress[toolCallId];
}

/**
 * PR-K (post-rebase): return the **direct** child tool blocks of a given
 * sub-agent delegation, identified by the parent tool call id (the
 * `toolCallId` of the `Task`-equivalent tool the main agent called).
 *
 * Renderers use this to draw a nested view: render the parent tool block
 * as a folder header and the children as indented descendants. To walk
 * transitive descendants (nested sub-agents), call recursively on each
 * child's `toolCallId`.
 *
 * Returns an empty array when the parent has no recorded children, e.g.,
 * the daemon hasn't seen any sub-agent activity yet or the children were
 * already trimmed by `maxBlocks`. Blocks are returned in insertion order
 * (i.e., the order the reducer accumulated them).
 *
 * Daemon does not emit cycles, but a hypothetical buggy emit (A→B, B→A)
 * would surface as mutual children here; renderers walking parents must
 * detect cycles defensively.
 */
/**
 * Memoized reverse index. The naive `state.blocks.filter`
 * was O(n) per call; in a render tree with m parent blocks each querying
 * their children, total work was O(n*m). Now we build a single
 * `Map<parentToolCallId, DaemonToolTranscriptBlock[]>` lazily per
 * `state.blocks` reference (via WeakMap) — each lookup becomes O(1)
 * after the first call for a given snapshot.
 */
const childrenIndexCache = new WeakMap<
  readonly DaemonTranscriptBlock[],
  Map<string, readonly DaemonToolTranscriptBlock[]>
>();

const EMPTY_CHILD_LIST: readonly DaemonToolTranscriptBlock[] = Object.freeze(
  [],
);

function getOrBuildChildrenIndex(
  blocks: readonly DaemonTranscriptBlock[],
): Map<string, readonly DaemonToolTranscriptBlock[]> {
  const cached = childrenIndexCache.get(blocks);
  if (cached) return cached;
  const mutable = new Map<string, DaemonToolTranscriptBlock[]>();
  for (const block of blocks) {
    if (block.kind !== 'tool' || !block.parentToolCallId) continue;
    const list = mutable.get(block.parentToolCallId);
    if (list) list.push(block);
    else mutable.set(block.parentToolCallId, [block]);
  }
  // Freeze each child list at build time so
  // consumers can hold the cached reference across renders (React.memo /
  // useMemo identity remains stable) without risk of in-place mutation
  // corrupting other consumers sharing the same `state.blocks`
  // snapshot. Supersedes the earlier "[...cached]" shallow copy from
  // glm-5.1 — that defended against mutation but defeated identity
  // stability; freezing achieves both.
  const frozen = new Map<string, readonly DaemonToolTranscriptBlock[]>();
  for (const [parentId, list] of mutable) {
    frozen.set(parentId, Object.freeze(list));
  }
  childrenIndexCache.set(blocks, frozen);
  return frozen;
}

export function selectSubagentChildBlocks(
  state: DaemonTranscriptState,
  parentToolCallId: string,
): readonly DaemonToolTranscriptBlock[] {
  return (
    getOrBuildChildrenIndex(state.blocks).get(parentToolCallId) ??
    EMPTY_CHILD_LIST
  );
}

/**
 * Return whether a given tool block was invoked inside a sub-agent
 * delegation (has `parentToolCallId` set). Convenience for renderers
 * dispatching on flat-vs-nested rendering.
 */
export function isSubagentChildBlock(
  block: DaemonTranscriptBlock,
): block is DaemonToolTranscriptBlock {
  return block.kind === 'tool' && block.parentToolCallId !== undefined;
}

function compareBlocksByEventOrder(
  a: DaemonTranscriptBlock,
  b: DaemonTranscriptBlock,
  orderKeyByBlockId: ReadonlyMap<string, number>,
): number {
  const orderDelta =
    (orderKeyByBlockId.get(a.id) ?? 0) - (orderKeyByBlockId.get(b.id) ?? 0);
  if (orderDelta !== 0) return orderDelta;
  if (a.serverTimestamp !== undefined && b.serverTimestamp !== undefined) {
    return a.serverTimestamp - b.serverTimestamp;
  }
  // Last resort: client clock at the moment of receipt.
  return a.clientReceivedAt - b.clientReceivedAt;
}

function buildEventOrderKeys(
  blocks: readonly DaemonTranscriptBlock[],
): ReadonlyMap<string, number> {
  const orderKeyByBlockId = new Map<string, number>();
  let lastDaemonEventId: number | undefined;
  blocks.forEach((block, index) => {
    if (block.eventId !== undefined) {
      lastDaemonEventId = block.eventId;
      orderKeyByBlockId.set(block.id, block.eventId);
      return;
    }
    const syntheticBase =
      lastDaemonEventId === undefined
        ? Number.MIN_SAFE_INTEGER
        : lastDaemonEventId + 0.5;
    orderKeyByBlockId.set(block.id, syntheticBase + index / 1_000_000);
  });
  return orderKeyByBlockId;
}

/**
 * Format the most authoritative timestamp on a block as a localized
 * string. Prefers `serverTimestamp` (cross-client consistent), falls back
 * to `clientReceivedAt` (always set, but client-clock).
 *
 * Returns `''` if the block has neither — defensive against future block
 * types that may not carry timestamps.
 *
 * @example
 *   formatBlockTimestamp(block) // "2026-05-20 14:32:18"
 *   formatBlockTimestamp(block, { locale: 'zh-CN', timeStyle: 'short' })
 */
export function formatBlockTimestamp(
  block: DaemonTranscriptBlock,
  opts: TimestampFormatOptions = {},
): string {
  const ts = block.serverTimestamp ?? block.clientReceivedAt;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
  return getTimestampFormatter(opts).format(new Date(ts));
}

function getTimestampFormatter(
  opts: TimestampFormatOptions,
): Intl.DateTimeFormat {
  const key = JSON.stringify([
    opts.locale ?? '',
    opts.timeZone ?? '',
    opts.dateStyle ?? 'short',
    opts.timeStyle ?? 'medium',
  ]);
  const cached = timestampFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(opts.locale, {
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    dateStyle: opts.dateStyle ?? 'short',
    timeStyle: opts.timeStyle ?? 'medium',
  });
  timestampFormatterCache.set(key, formatter);
  return formatter;
}
