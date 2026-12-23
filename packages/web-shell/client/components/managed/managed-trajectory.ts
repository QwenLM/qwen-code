/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Managed trajectory data layer (S2).
 *
 * Adapts the neutral Managed provider protocols (transcript paging, live
 * session events, bounded diagnostics projections) onto the narrow surfaces
 * the existing trajectory projection pipeline already consumes, so S3 can
 * reuse `createTrajectoryPageLoader` and `trajectory-live-store` unchanged.
 *
 * Every carried value is recorded data: timing frames come only from
 * executor-measured activity diagnostics, and absent measurements stay
 * absent. Per-request history timing and per-round tokens are not exposed by
 * the Managed read surface; this layer never synthesizes them. See
 * `docs/design/2026-12-12-managed-trajectory-data-layer.md`.
 */

import {
  extractToolPhaseBreakdown,
  normalizeTranscriptTraceId,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonEvent,
  DaemonTranscriptToolPhaseBreakdown,
} from '@qwen-code/sdk/daemon';
import { createManagedToolPhaseFrame } from '../../trajectory/managed-phase-meta';
import { parseContextCompressionMeta } from '../../utils/contextCompression';
import type { TrajectoryTranscriptClient } from '../../trajectory/transcriptPageLoader';
import type { TrajectoryPageResult } from '../../trajectory/useTrajectoryWindow';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
  ManagedDiagnosticStats,
  ManagedDiagnosticTurnTimingItem,
} from './managed-agent-provider';
import {
  childScopedCallId,
  childScopedItemId,
  childScopedSegmentId,
  collectManagedToolInventory,
  managedToolOccurrenceKeyOfEvent,
  projectManagedSubagents,
  type ChildEventProjectionContext,
  type ManagedSubagentLink,
  type ManagedSubagentToolTimingsResult,
  type ManagedToolInventory,
  type ManagedToolOccurrence,
} from './managed-trajectory-subagents';
import {
  planManagedRequestTimingInsertions,
  readManagedTrajectoryModelTelemetry,
  readManagedTrajectoryStats,
} from './managed-trajectory-stats';
import {
  collectTranscriptTurnIds,
  MAX_MANAGED_TURN_TIMING_IDS,
  planManagedPhaseInsertions,
} from './managed-trajectory-phases';

type Schemas = components['schemas'];

/** The transcript route hard-caps a page at 100 items (8 MiB byte budget). */
export const MANAGED_TRAJECTORY_PAGE_LIMIT = 100;

const ACTIVITY_PAGE_SIZE = 100;
const DEFAULT_ACTIVITY_PAGE_BUDGET = 4;

export interface ManagedTrajectoryCapabilities {
  /** Backward-paginated transcript history is available. */
  history: boolean;
  /** The live session event stream is available. */
  live: boolean;
  /** Tool execution timing may be joined from activity measurements. */
  toolTiming: boolean;
  /** Session model statistics may be joined from `session-stats/query`. */
  modelStats: boolean;
}

/**
 * Capability declarations for the panel entry. S3 gates on these instead of
 * `managedMode` checks; `history`/`live` alone suffice to show the trajectory
 * while the timing surface degrades per the coverage reads.
 */
export function managedTrajectoryCapabilities(
  provider: ManagedAgentProvider,
  session: Pick<ManagedAgentSessionSummary, 'capabilities'>,
): ManagedTrajectoryCapabilities {
  const diagnostics = session.capabilities.diagnostics === true;
  return {
    history: typeof provider.getTranscript === 'function',
    live: typeof provider.subscribeEvents === 'function',
    toolTiming:
      diagnostics && typeof provider.diagnostics?.listActivity === 'function',
    modelStats:
      diagnostics && typeof provider.diagnostics?.getStatistics === 'function',
  };
}

export interface ManagedTrajectoryOptions {
  /**
   * Join executor-measured tool timing into history pages. Defaults to true
   * when the provider exposes `diagnostics.listActivity`; a failed or
   * unauthorized activity read degrades to "no timing frames", never to a
   * failed transcript page.
   */
  toolTiming?: boolean;
  /**
   * Join recorded model request timing from `diagnostics.getStatistics`.
   * Defaults to true when `provider.diagnostics.getStatistics` is exposed.
   */
  modelStats?: boolean;
  /**
   * Join sanitized backend Turn phase timings and optional `traceId` from
   * `diagnostics.listTurnTimings`. Defaults to true when exposed (unless
   * `toolTiming` is explicitly disabled and `turnTimings` is omitted); any
   * failure degrades silently to P0 coarse phases.
   */
  turnTimings?: boolean;
  /**
   * Project direct child sessions (`child_agent` / `workflow`) linked via tool
   * activity `taskId` underneath their spawning tool calls at depth 1. Defaults
   * to true when `toolTiming` is active; pages with no candidate `taskId` make
   * zero extra requests.
   */
  subagents?: boolean;
  /** Invoked with the latest stats envelope read alongside a transcript page. */
  onStatsRead?: (stats: ManagedDiagnosticStats | undefined) => void;
}

export interface ManagedTrajectoryBootstrap {
  page: TrajectoryPageResult;
  /** Transcript coverage; resume the live stream after this sequence. */
  lastEventId: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionUpdateFrame(
  sessionId: string,
  update: Record<string, unknown>,
  id?: number,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: { sessionId, update },
    ...(id !== undefined ? { id } : {}),
  };
}

/**
 * Stable row identity derived from the materialized item, mirroring the
 * daemon's record/segment stamps: the reducer merges text deltas only within
 * a segment, and the trajectory keys rows by segmentId/sourceRecordIds, so
 * prepending older pages keeps row keys (and selection/collapse state) stable
 * instead of falling back to reducer-allocated block ids.
 */
function transcriptIdentity(
  data: Record<string, unknown>,
  segmentId?: string,
): Record<string, unknown> | undefined {
  const itemId = data['itemId'];
  if (typeof itemId !== 'string' || itemId.length === 0) return undefined;
  const partId = data['contentPartId'];
  const segment =
    segmentId ??
    (typeof partId === 'string' && partId.length > 0 ? partId : itemId);
  return {
    'qwen.session.recordId': itemId,
    qwenTranscript: { segmentId: segment, sourceRecordIds: [itemId] },
  };
}

/**
 * An attachment-only prompt still opens its turn: the server stores the raw
 * input as `inputAttachments` and the TS projector hands it over verbatim, so
 * without a label frame the turn's rows would fold into the previous turn.
 * Labels name recorded attachments; they never invent prompt text.
 */
function attachmentLabel(block: Record<string, unknown>): string | undefined {
  if (block['type'] === 'image') return '[image]';
  if (block['type'] !== 'resource') return undefined;
  const resource = isRecord(block['resource']) ? block['resource'] : {};
  const uri = resource['uri'];
  const prefix = 'managed-input:///';
  if (typeof uri === 'string' && uri.startsWith(prefix)) {
    try {
      const name = decodeURIComponent(uri.slice(prefix.length));
      if (name.length > 0) return `[file: ${name}]`;
    } catch {
      // Malformed percent-encoding falls back to the bare label.
    }
  }
  return '[file]';
}

function childTranscriptIdentity(
  data: Record<string, unknown>,
  childSessionId: string,
  includePartSegment: boolean,
): Record<string, unknown> | undefined {
  const rawItemId = data['itemId'];
  if (typeof rawItemId !== 'string' || rawItemId.length === 0) return undefined;
  const scopedItemId = childScopedItemId(childSessionId, rawItemId);
  const partId = includePartSegment ? data['contentPartId'] : undefined;
  const segment =
    typeof partId === 'string' && partId.length > 0
      ? childScopedSegmentId(childSessionId, rawItemId, partId)
      : scopedItemId;
  return {
    'qwen.session.recordId': scopedItemId,
    qwenTranscript: { segmentId: segment, sourceRecordIds: [scopedItemId] },
  };
}

function textFrames(
  kind: 'agent_message_chunk' | 'agent_thought_chunk',
  event: ManagedAgentSessionEvent,
  child?: ChildEventProjectionContext,
): DaemonEvent[] {
  const data = isRecord(event.data) ? event.data : {};
  const text = data['text'];
  if (typeof text !== 'string' || text.length === 0) return [];
  const identity = child
    ? childTranscriptIdentity(data, child.childSessionId, true)
    : transcriptIdentity(data);
  const meta = child
    ? { ...(identity ?? {}), parentToolCallId: child.parentCallId }
    : identity;
  return [
    sessionUpdateFrame(
      child ? child.parentSessionId : event.sessionId,
      {
        sessionUpdate: kind,
        content: { type: 'text', text },
        ...(meta ? { _meta: meta } : {}),
      },
      child ? undefined : event.id,
    ),
  ];
}

function terminalToolStatus(data: Record<string, unknown>): string {
  if (data['cancelled'] === true) return 'cancelled';
  if (data['failed'] === true) return 'failed';
  const status = data['status'];
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  return 'completed';
}

function toolFrame(
  kind: 'tool_call' | 'tool_call_update',
  status: string,
  event: ManagedAgentSessionEvent,
  resolvedToolName?: string,
  subagentType?: string,
  child?: ChildEventProjectionContext,
): DaemonEvent[] {
  const data = isRecord(event.data) ? event.data : {};
  const rawToolCallId = data['toolCallId'];
  const rawCallId =
    typeof rawToolCallId === 'string' ? rawToolCallId.trim() : '';
  if (rawCallId.length === 0) return [];
  const toolCallId = child
    ? (child.scopedCallId ?? childScopedCallId(child.childSessionId, rawCallId))
    : rawCallId;
  const rawToolName = data['toolName'];
  const rawName = data['name'];
  const title = data['title'];
  const titleOnly =
    (typeof rawName !== 'string' || rawName.length === 0) &&
    typeof title === 'string' &&
    title.length > 0 &&
    (typeof rawToolName !== 'string' ||
      rawToolName.length === 0 ||
      rawToolName === title);
  const toolName =
    titleOnly && resolvedToolName
      ? resolvedToolName
      : typeof rawToolName === 'string' && rawToolName.length > 0
        ? rawToolName
        : resolvedToolName;
  const identity = child
    ? childTranscriptIdentity(data, child.childSessionId, false)
    : transcriptIdentity(data);
  const meta = child
    ? { ...(identity ?? {}), parentToolCallId: child.parentCallId }
    : subagentType
      ? { ...(identity ?? {}), subagentType }
      : identity;
  return [
    sessionUpdateFrame(
      child ? child.parentSessionId : event.sessionId,
      {
        sessionUpdate: kind,
        toolCallId,
        status,
        ...(typeof toolName === 'string' && toolName.length > 0
          ? { toolName }
          : {}),
        ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
        ...(meta ? { _meta: meta } : {}),
      },
      child ? undefined : event.id,
    ),
  ];
}

function userShellFrames(event: ManagedAgentSessionEvent): DaemonEvent[] {
  const data = isRecord(event.data) ? event.data : {};
  const command = data['command'];
  const output = data['output'];
  const exitCode = data['exitCode'];
  if (
    typeof command !== 'string' ||
    typeof output !== 'string' ||
    typeof exitCode !== 'number'
  )
    return [];
  const rawExecutionId = data['executionId'];
  const rawId = data['id'];
  const executionId =
    typeof rawExecutionId === 'string' && rawExecutionId.length > 0
      ? rawExecutionId
      : typeof rawId === 'string' && rawId.length > 0
        ? rawId
        : undefined;
  const itemIdentity = transcriptIdentity(data);
  const identity =
    itemIdentity ??
    (executionId
      ? {
          'qwen.session.recordId': executionId,
          qwenTranscript: {
            segmentId: executionId,
            sourceRecordIds: [executionId],
          },
        }
      : undefined);
  const envelope = {
    v: 1 as const,
    ...(event.id !== undefined ? { id: event.id } : {}),
    ...(Number.isFinite(event.at)
      ? { _meta: { serverTimestamp: event.at } }
      : {}),
  };
  const common = {
    sessionId: event.sessionId,
    ...(executionId !== undefined ? { executionId } : {}),
    ...(identity ? { update: { _meta: identity } } : {}),
  };
  const frames: DaemonEvent[] = [
    {
      ...envelope,
      type: 'user_shell_command',
      data: { ...common, command },
    },
  ];
  if (output.length > 0) {
    frames.push({
      ...envelope,
      type: 'shell_output',
      data: { ...common, output, source: 'user-shell' },
    });
  }
  frames.push({
    ...envelope,
    type: 'user_shell_result',
    data: {
      ...common,
      exitCode,
      ...(typeof data['timedOut'] === 'boolean'
        ? { timedOut: data['timedOut'] }
        : {}),
      ...(typeof data['aborted'] === 'boolean'
        ? { aborted: data['aborted'] }
        : {}),
      ...(typeof data['truncated'] === 'boolean'
        ? { truncated: data['truncated'] }
        : {}),
      ...(typeof data['error'] === 'string' && data['error'].length > 0
        ? { error: data['error'] }
        : {}),
    },
  });
  return frames;
}

function contextCompactedFrames(
  event: ManagedAgentSessionEvent,
  child?: ChildEventProjectionContext,
): DaemonEvent[] {
  const data = isRecord(event.data) ? event.data : {};
  const payload = data['contextCompression'];
  const meta = parseContextCompressionMeta(payload);
  if (meta?.phase !== 'done') return [];
  const result = meta.result;
  const before = `${result.originalTokenCountIsEstimated ? '~' : ''}${result.originalTokenCount}`;
  const after = `${result.newTokenCountIsEstimated ? '~' : ''}${result.newTokenCount}`;
  const warning = result.warning ? `\n⚠️ ${result.warning}` : '';
  const identity = child
    ? childTranscriptIdentity(data, child.childSessionId, false)
    : transcriptIdentity(data);
  return [
    sessionUpdateFrame(
      child ? child.parentSessionId : event.sessionId,
      {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `Context compressed (${before} -> ${after}).${warning}`,
        },
        _meta: {
          ...(identity ?? {}),
          ...(child ? { parentToolCallId: child.parentCallId } : {}),
          contextCompression: payload,
        },
      },
      child ? undefined : event.id,
    ),
  ];
}

/**
 * Block frames for one projected Managed event. Result text and
 * lifecycle/context events produce no frames: turn boundaries derive from
 * user rows, and those surfaces belong to other slices.
 */
function managedEventFrames(
  event: ManagedAgentSessionEvent,
  resolvedToolNames?: ReadonlyMap<string, string>,
  subagentLabels?: ReadonlyMap<string, string>,
): DaemonEvent[] {
  const occurrenceKey = managedToolOccurrenceKeyOfEvent(event, callIdOf);
  const resolvedToolName =
    occurrenceKey !== undefined
      ? resolvedToolNames?.get(occurrenceKey)
      : undefined;
  const subagentType =
    occurrenceKey !== undefined
      ? subagentLabels?.get(occurrenceKey)
      : undefined;
  switch (event.type) {
    case 'accepted': {
      const data = isRecord(event.data) ? event.data : {};
      const prompt = Array.isArray(data['prompt']) ? data['prompt'] : [];
      const blocks = prompt.filter(isRecord);
      const hasText = blocks.some(
        (block) =>
          block['type'] === 'text' &&
          typeof block['text'] === 'string' &&
          block['text'].length > 0,
      );
      let index = 0;
      return blocks.flatMap((block) => {
        const text =
          block['type'] === 'text' &&
          typeof block['text'] === 'string' &&
          block['text'].length > 0
            ? block['text']
            : hasText
              ? undefined
              : attachmentLabel(block);
        if (text === undefined) return [];
        // Distinct segments per prompt block keep the reducer's newline
        // separator; the shared record id merges them into one user row.
        const identity = transcriptIdentity(data, `${data['itemId']}#${index}`);
        index += 1;
        return [
          sessionUpdateFrame(
            event.sessionId,
            {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text },
              ...(identity ? { _meta: identity } : {}),
            },
            event.id,
          ),
        ];
      });
    }
    case 'assistant_delta':
      return textFrames('agent_message_chunk', event);
    case 'user_shell':
      return userShellFrames(event);
    case 'context_compacted':
      return contextCompactedFrames(event);
    case 'assistant_thought':
      return textFrames('agent_thought_chunk', event);
    case 'tool_requested':
      return toolFrame(
        'tool_call',
        'pending',
        event,
        resolvedToolName,
        subagentType,
      );
    case 'tool_started':
      return toolFrame(
        'tool_call_update',
        'in_progress',
        event,
        resolvedToolName,
        subagentType,
      );
    case 'tool_completed':
      return toolFrame(
        'tool_call_update',
        terminalToolStatus(isRecord(event.data) ? event.data : {}),
        event,
        resolvedToolName,
        subagentType,
      );
    default:
      return [];
  }
}

function projectChildManagedEvent(
  event: ManagedAgentSessionEvent,
  context: ChildEventProjectionContext,
): DaemonEvent[] {
  const resolvedToolName = context.resolvedToolName;
  switch (event.type) {
    case 'assistant_delta':
      return textFrames('agent_message_chunk', event, context);
    case 'assistant_thought':
      return textFrames('agent_thought_chunk', event, context);
    case 'context_compacted':
      return contextCompactedFrames(event, context);
    case 'tool_requested':
      return toolFrame(
        'tool_call',
        'pending',
        event,
        resolvedToolName,
        undefined,
        context,
      );
    case 'tool_started':
      return toolFrame(
        'tool_call_update',
        'in_progress',
        event,
        resolvedToolName,
        undefined,
        context,
      );
    case 'tool_completed':
      return toolFrame(
        'tool_call_update',
        terminalToolStatus(isRecord(event.data) ? event.data : {}),
        event,
        resolvedToolName,
        undefined,
        context,
      );
    default:
      return [];
  }
}

function callIdOf(event: ManagedAgentSessionEvent): string | undefined {
  const data = isRecord(event.data) ? event.data : {};
  const toolCallId = data['toolCallId'];
  const trimmed = typeof toolCallId === 'string' ? toolCallId.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

function measuredDurationMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const duration = Number(value);
  return Number.isSafeInteger(duration) ? duration : undefined;
}

function toolStatusOf(
  execution: string,
): 'success' | 'error' | 'cancelled' | undefined {
  return execution === 'success' ||
    execution === 'error' ||
    execution === 'cancelled'
    ? execution
    : undefined;
}

interface ToolTiming {
  durationMs: number;
  startedAt?: number;
  toolName: string;
  toolStatus?: 'success' | 'error' | 'cancelled';
  phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  traceId?: string;
}

interface ToolPhaseExtra {
  toolName: string;
  phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  traceId?: string;
}

type ReadToolTimingsResult = ManagedSubagentToolTimingsResult;

interface ActivityEntry {
  readonly item: Schemas['ManagedActivityInvocation'];
  readonly callId: string;
  readonly toolName: string;
  readonly identityKey: string;
}

interface ManagedActivityBindings {
  readonly entryByOccurrenceKey: Map<string, ActivityEntry>;
  readonly ownerByEntryKey: Map<string, string>;
}

function createManagedActivityBindings(): ManagedActivityBindings {
  return {
    entryByOccurrenceKey: new Map(),
    ownerByEntryKey: new Map(),
  };
}

function activityEntryIdentityKey(
  item: Schemas['ManagedActivityInvocation'],
  callId: string,
): string {
  return [
    callId,
    typeof item.invocationId === 'string' ? item.invocationId.trim() : '',
    typeof item.assistantMessageId === 'string'
      ? item.assistantMessageId.trim()
      : '',
    item.ordinal ?? '',
    typeof item.taskId === 'string' ? item.taskId.trim() : '',
    typeof item.toolName === 'string' ? item.toolName.trim() : '',
    item.requestedAt ?? '',
  ].join('\u0000');
}

function recordedTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function activityToolNameMatches(
  occurrence: ManagedToolOccurrence,
  entry: ActivityEntry,
): boolean {
  if (!occurrence.toolName || !entry.toolName) return true;
  return occurrence.toolName === entry.toolName;
}

/**
 * Pairs activity entries with concrete tool invocations only when the match is
 * unique on both sides: one compatible activity entry for this occurrence and
 * one compatible occurrence for that entry. Entries already bound to another
 * concrete invocation on a newer/older transcript page are excluded. Anything
 * ambiguous is skipped so a reused call id across turns can never attribute
 * one call's task, timing, tool name, or child session to another.
 */
function pairActivityOccurrences(
  inventory: ManagedToolInventory,
  entriesByCallId: ReadonlyMap<string, readonly ActivityEntry[]>,
  paired: Map<string, ActivityEntry>,
  bindings?: ManagedActivityBindings,
): void {
  for (const [callId, occurrences] of inventory.byCallId) {
    const pending = occurrences.filter(
      (occurrence) => !paired.has(occurrence.key),
    );
    if (pending.length === 0) continue;
    const entries = (entriesByCallId.get(callId) ?? []).filter(
      (entry) => !bindings?.ownerByEntryKey.has(entry.identityKey),
    );
    if (entries.length === 0) continue;
    for (const occurrence of pending) {
      const candidates = entries.filter((entry) =>
        activityToolNameMatches(occurrence, entry),
      );
      if (candidates.length !== 1) continue;
      const entry = candidates[0]!;
      const occurrenceCandidates = pending.filter((candidate) =>
        activityToolNameMatches(candidate, entry),
      );
      if (occurrenceCandidates.length !== 1) continue;
      paired.set(occurrence.key, entry);
      bindings?.entryByOccurrenceKey.set(occurrence.key, entry);
      bindings?.ownerByEntryKey.set(entry.identityKey, occurrence.key);
    }
  }
}

function occurrencesCovered(
  inventory: ManagedToolInventory,
  entriesByCallId: ReadonlyMap<string, readonly ActivityEntry[]>,
  paired: ReadonlyMap<string, ActivityEntry>,
  bindings?: ManagedActivityBindings,
): boolean {
  for (const [callId, occurrences] of inventory.byCallId) {
    const entries = (entriesByCallId.get(callId) ?? []).filter(
      (entry) => !bindings?.ownerByEntryKey.has(entry.identityKey),
    );
    for (const occurrence of occurrences) {
      if (paired.has(occurrence.key)) continue;
      if (entries.length === 0) return false;
      const candidates = entries.filter((entry) =>
        activityToolNameMatches(occurrence, entry),
      );
      if (candidates.length === 0) return false;
    }
  }
  return true;
}

/**
 * Walk the activity projection newest-first within a bounded page budget,
 * collecting executor-measured durations, sanitized phase breakdowns,
 * validated traceIds, resolved tool names, and child-task links matched to
 * concrete tool invocations (persisted item when available). A reused call id
 * is matched only when the activity entry is unique for that invocation; if
 * ambiguity remains, the association is skipped. The walk stops once every
 * concrete invocation has been matched or seen as ambiguous; any read failure
 * degrades to what was joined so far — the transcript page stays complete.
 */
async function readToolTimings(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
  inventory: ManagedToolInventory,
  budget: number,
  bindings?: ManagedActivityBindings,
): Promise<ReadToolTimingsResult> {
  const timings = new Map<string, ToolTiming>();
  const extras = new Map<string, ToolPhaseExtra>();
  const taskLinks: ManagedSubagentLink[] = [];
  const toolNames = new Map<string, string>();
  const listActivity = provider.diagnostics?.listActivity;
  if (!listActivity || inventory.occurrences.length === 0) {
    return { timings, extras, taskLinks, toolNames };
  }
  const paired = new Map<string, ActivityEntry>();
  if (bindings) {
    for (const occurrence of inventory.occurrences) {
      const bound = bindings.entryByOccurrenceKey.get(occurrence.key);
      if (bound) paired.set(occurrence.key, bound);
    }
  }
  if (paired.size < inventory.occurrences.length) {
    const entriesByCallId = new Map<string, ActivityEntry[]>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < budget; page++) {
        const answer = await listActivity(sessionId, {
          ...request,
          kind: 'tools',
          limit: ACTIVITY_PAGE_SIZE,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        if (answer.kind !== 'tools') break;
        for (const item of answer.items) {
          const rawCallId = item.functionCallId;
          const callId =
            typeof rawCallId === 'string' ? rawCallId.trim() : rawCallId;
          if (typeof callId !== 'string' || !inventory.byCallId.has(callId)) {
            continue;
          }
          const identityKey = activityEntryIdentityKey(item, callId);
          const entry: ActivityEntry = {
            item,
            callId,
            toolName:
              typeof item.toolName === 'string' ? item.toolName.trim() : '',
            identityKey,
          };
          const bucket = entriesByCallId.get(callId);
          if (!bucket) {
            entriesByCallId.set(callId, [entry]);
            continue;
          }
          const existingIndex = bucket.findIndex(
            (candidate) => candidate.identityKey === identityKey,
          );
          if (existingIndex < 0) {
            bucket.push(entry);
            continue;
          }
          const existing = bucket[existingIndex]!;
          const existingDuration =
            existing.item.measurements != null
              ? measuredDurationMs(
                  existing.item.measurements.executionDurationMs,
                )
              : undefined;
          const newDuration =
            item.measurements != null
              ? measuredDurationMs(item.measurements.executionDurationMs)
              : undefined;
          if (existingDuration === undefined && newDuration !== undefined) {
            bucket[existingIndex] = entry;
          }
        }
        if (
          occurrencesCovered(inventory, entriesByCallId, paired, bindings) ||
          !answer.hasMore ||
          !answer.nextCursor ||
          answer.nextCursor === cursor
        ) {
          break;
        }
        cursor = answer.nextCursor;
      }
    } catch {
      // Degrade to what was already joined; coverage reads name the gap.
    }
    pairActivityOccurrences(inventory, entriesByCallId, paired, bindings);
  }
  for (const occurrence of inventory.occurrences) {
    const entry = paired.get(occurrence.key);
    if (!entry) continue;
    const { item } = entry;
    if (entry.toolName.length > 0) {
      toolNames.set(occurrence.key, entry.toolName);
    }
    const rawTaskId = item.taskId;
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
    if (taskId.length > 0) {
      taskLinks.push({
        parentKey: occurrence.key,
        parentCallId: occurrence.callId,
        taskId,
        ...(entry.toolName.length > 0
          ? { toolName: entry.toolName }
          : occurrence.toolName !== undefined
            ? { toolName: occurrence.toolName }
            : {}),
      });
    }
    const phaseBreakdown = extractToolPhaseBreakdown(item.phaseTimings);
    const traceId = normalizeTranscriptTraceId(item.traceId);
    const measurements = item.measurements;
    const durationMs =
      measurements != null
        ? measuredDurationMs(measurements.executionDurationMs)
        : undefined;
    if (durationMs === undefined) {
      if (phaseBreakdown !== undefined || traceId !== undefined) {
        extras.set(occurrence.key, {
          toolName: item.toolName,
          ...(phaseBreakdown !== undefined ? { phaseBreakdown } : {}),
          ...(traceId !== undefined ? { traceId } : {}),
        });
      }
      continue;
    }
    const toolStatus = toolStatusOf(item.execution);
    const startedAt = recordedTimestamp(item.requestedAt) ?? occurrence.firstAt;
    timings.set(occurrence.key, {
      durationMs,
      ...(startedAt !== undefined ? { startedAt } : {}),
      toolName: item.toolName,
      ...(toolStatus !== undefined ? { toolStatus } : {}),
      ...(phaseBreakdown !== undefined ? { phaseBreakdown } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
    });
  }
  return { timings, extras, taskLinks, toolNames };
}

async function readTurnTimings(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
  turnIds: readonly string[],
): Promise<Map<string, ManagedDiagnosticTurnTimingItem>> {
  const byTurnId = new Map<string, ManagedDiagnosticTurnTimingItem>();
  const listTurnTimings = provider.diagnostics?.listTurnTimings;
  if (typeof listTurnTimings !== 'function' || turnIds.length === 0) {
    return byTurnId;
  }
  const wanted = new Set(turnIds);
  try {
    const page = await listTurnTimings(sessionId, {
      ...request,
      turnIds,
    });
    if (!page || !Array.isArray(page.items)) return byTurnId;
    for (const item of page.items) {
      if (
        !item ||
        typeof item.turnId !== 'string' ||
        !wanted.has(item.turnId) ||
        byTurnId.has(item.turnId)
      ) {
        continue;
      }
      byTurnId.set(item.turnId, item);
    }
  } catch {
    // Gracefully degrade to P0 coarse phases on legacy 404/501 or transient errors.
  }
  return byTurnId;
}

interface ProjectedSubagentScope {
  readonly parentKeys: ReadonlySet<string>;
  readonly childSessionIds: ReadonlySet<string>;
}

async function readManagedTrajectoryPage(
  provider: ManagedAgentProvider,
  sessionId: string,
  opts: { direction?: 'backward'; limit?: number; cursor?: string },
  request: ManagedAgentRequestOptions,
  options: ManagedTrajectoryOptions,
  pageBounds?: {
    newerPageMinAt?: number;
    onOlderPageCursor?: (cursor: string, pageMinAt: number) => void;
    cachedModelTelemetry?: import('./managed-agent-provider').ManagedSessionModelTelemetry;
    onModelTelemetryRead?: (
      telemetry:
        | import('./managed-agent-provider').ManagedSessionModelTelemetry
        | undefined,
    ) => void;
    projectedSubagents?: ProjectedSubagentScope;
    onOlderPageSubagents?: (
      cursor: string,
      projected: ProjectedSubagentScope,
    ) => void;
    activityBindings?: ManagedActivityBindings;
  },
): Promise<ManagedTrajectoryBootstrap> {
  const limit = Math.max(
    1,
    Math.min(
      MANAGED_TRAJECTORY_PAGE_LIMIT,
      Math.floor(opts.limit ?? MANAGED_TRAJECTORY_PAGE_LIMIT),
    ),
  );
  let transcript: ManagedAgentSessionTranscript;
  try {
    transcript = await provider.getTranscript(sessionId, {
      ...request,
      ...(opts.cursor !== undefined ? { before: opts.cursor } : {}),
      limit,
    });
  } catch (error) {
    throw transcriptReadError(error);
  }
  const toolInventory = collectManagedToolInventory(
    transcript.events,
    callIdOf,
    recordedTimestamp,
  );
  const callIds = toolInventory.callIds;
  const toolTiming =
    options.toolTiming ??
    typeof provider.diagnostics?.listActivity === 'function';
  const modelStats =
    options.modelStats ??
    typeof provider.diagnostics?.getStatistics === 'function';
  const turnTimingsEnabled =
    options.turnTimings ??
    (options.toolTiming !== false &&
      typeof provider.diagnostics?.listTurnTimings === 'function');
  const turnIds = collectTranscriptTurnIds(
    transcript.events,
    MAX_MANAGED_TURN_TIMING_IDS,
  );
  const reuseCachedTelemetry =
    opts.cursor !== undefined && pageBounds?.cachedModelTelemetry !== undefined;
  const [toolResult, stats, serverTurnTimings, modelTelemetry] =
    await Promise.all([
      toolTiming && toolInventory.occurrences.length > 0
        ? readToolTimings(
            provider,
            sessionId,
            request,
            toolInventory,
            DEFAULT_ACTIVITY_PAGE_BUDGET,
            pageBounds?.activityBindings,
          )
        : Promise.resolve<ReadToolTimingsResult>({
            timings: new Map(),
            extras: new Map(),
            taskLinks: [],
            toolNames: new Map(),
          }),
      modelStats
        ? readManagedTrajectoryStats(provider, sessionId, request)
        : Promise.resolve(undefined),
      turnTimingsEnabled && turnIds.length > 0
        ? readTurnTimings(provider, sessionId, request, turnIds)
        : Promise.resolve(new Map<string, ManagedDiagnosticTurnTimingItem>()),
      !modelStats
        ? Promise.resolve(undefined)
        : reuseCachedTelemetry
          ? Promise.resolve(pageBounds?.cachedModelTelemetry)
          : readManagedTrajectoryModelTelemetry(provider, sessionId, request),
    ]);
  if (modelStats && !reuseCachedTelemetry) {
    pageBounds?.onModelTelemetryRead?.(modelTelemetry);
  }
  const { timings, extras: toolPhaseExtras, taskLinks, toolNames } = toolResult;
  if (modelStats) options.onStatsRead?.(stats);

  const subagentsEnabled = options.subagents ?? toolTiming;
  const subagentProjection =
    subagentsEnabled && taskLinks.length > 0
      ? await projectManagedSubagents(provider, sessionId, request, taskLinks, {
          toolTiming,
          modelStats,
          allParentCallIds: callIds,
          skipParentKeys: pageBounds?.projectedSubagents?.parentKeys,
          skipChildSessionIds: pageBounds?.projectedSubagents?.childSessionIds,
          callIdOf,
          recordedTimestamp,
          readToolTimings: (
            childSessionId,
            inventory: ManagedToolInventory,
            budget,
          ) =>
            readToolTimings(
              provider,
              childSessionId,
              request,
              inventory,
              budget,
            ),
          projectChildEvent: projectChildManagedEvent,
        })
      : undefined;

  const resolvedToolNames = new Map<string, string>();
  for (const [key, name] of toolNames) {
    if (name) resolvedToolNames.set(key, name);
  }
  for (const [key, timing] of timings) {
    if (timing.toolName && !resolvedToolNames.has(key)) {
      resolvedToolNames.set(key, timing.toolName);
    }
  }
  for (const [key, extra] of toolPhaseExtras) {
    if (extra.toolName && !resolvedToolNames.has(key)) {
      resolvedToolNames.set(key, extra.toolName);
    }
  }
  for (const link of taskLinks) {
    if (link.toolName && !resolvedToolNames.has(link.parentKey)) {
      resolvedToolNames.set(link.parentKey, link.toolName);
    }
  }

  const events: DaemonEvent[] = [];
  const lastFrameByOccurrenceKey = new Map<string, number>();
  const emittedIndexByTranscriptIndex = new Map<number, number>();
  let minFrameEventAt: number | undefined;
  for (let i = 0; i < transcript.events.length; i += 1) {
    const ev = transcript.events[i]!;
    const frames = managedEventFrames(
      ev,
      resolvedToolNames,
      subagentProjection?.labelByParentKey,
    );
    if (frames.length === 0) continue;
    const lastIndex = events.length + frames.length - 1;
    emittedIndexByTranscriptIndex.set(i, lastIndex);
    const at = ev.at;
    if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
      minFrameEventAt =
        minFrameEventAt === undefined ? at : Math.min(minFrameEventAt, at);
    }
    const occurrenceKey = managedToolOccurrenceKeyOfEvent(ev, callIdOf);
    if (occurrenceKey !== undefined) {
      lastFrameByOccurrenceKey.set(occurrenceKey, lastIndex);
    }
    events.push(...frames);
  }

  // The provider keeps only the cursor; the server hands one out exactly
  // when an older page exists, so its presence is the hasMore answer.
  const hasMore = transcript.olderCursor != null;
  if (hasMore && transcript.olderCursor != null) {
    if (minFrameEventAt !== undefined) {
      pageBounds?.onOlderPageCursor?.(transcript.olderCursor, minFrameEventAt);
    }
    if (pageBounds?.onOlderPageSubagents) {
      const nextParentKeys = new Set(pageBounds.projectedSubagents?.parentKeys);
      const nextChildSessionIds = new Set(
        pageBounds.projectedSubagents?.childSessionIds,
      );
      if (subagentProjection) {
        for (const parentKey of subagentProjection.labelByParentKey.keys()) {
          nextParentKeys.add(parentKey);
        }
        for (const childId of subagentProjection.projectedChildSessionIds) {
          nextChildSessionIds.add(childId);
        }
      }
      if (nextParentKeys.size > 0 || nextChildSessionIds.size > 0) {
        pageBounds.onOlderPageSubagents(transcript.olderCursor, {
          parentKeys: nextParentKeys,
          childSessionIds: nextChildSessionIds,
        });
      }
    }
  }

  // Plan tool timing (0), child subagent frames (1), model requests (2), and
  // turn phase timings (-1) against original event indices, then splice from
  // highest index down so indices never drift.
  const plannedInsertions: Array<{
    afterIndex: number;
    order: number;
    frames: readonly DaemonEvent[];
  }> = [];

  for (const [occurrenceKey, index] of lastFrameByOccurrenceKey.entries()) {
    const occurrence = toolInventory.byKey.get(occurrenceKey);
    const callId = occurrence?.callId;
    if (callId === undefined) continue;
    const timing = timings.get(occurrenceKey);
    if (timing) {
      plannedInsertions.push({
        afterIndex: index,
        order: 0,
        frames: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: {
                  timing: {
                    kind: 'tool',
                    callId,
                    durationMs: timing.durationMs,
                    ...(timing.startedAt !== undefined
                      ? { startedAt: timing.startedAt }
                      : {}),
                    toolName: timing.toolName,
                    ...(timing.toolStatus !== undefined
                      ? { toolStatus: timing.toolStatus }
                      : {}),
                    ...(timing.phaseBreakdown !== undefined
                      ? { phaseBreakdown: timing.phaseBreakdown }
                      : {}),
                    ...(timing.traceId !== undefined
                      ? { traceId: timing.traceId }
                      : {}),
                  },
                },
              },
            },
          },
        ],
      });
    } else {
      const extra = toolPhaseExtras.get(occurrenceKey);
      if (extra) {
        const extraFrame = createManagedToolPhaseFrame(sessionId, {
          callId,
          ...(extra.toolName ? { toolName: extra.toolName } : {}),
          ...(extra.phaseBreakdown !== undefined
            ? { phaseBreakdown: extra.phaseBreakdown }
            : {}),
          ...(extra.traceId !== undefined ? { traceId: extra.traceId } : {}),
        });
        if (extraFrame) {
          plannedInsertions.push({
            afterIndex: index,
            order: 0,
            frames: [extraFrame],
          });
        }
      }
    }
    const childFrames =
      subagentProjection?.framesByParentKey.get(occurrenceKey);
    if (childFrames && childFrames.length > 0) {
      plannedInsertions.push({
        afterIndex: index,
        order: 1,
        frames: childFrames,
      });
    }
  }

  const phaseInsertions = planManagedPhaseInsertions(
    sessionId,
    transcript.events,
    emittedIndexByTranscriptIndex,
    serverTurnTimings,
  );
  for (const insertion of phaseInsertions) {
    plannedInsertions.push({
      afterIndex: insertion.afterEventIndex,
      order: -1,
      frames: insertion.frames,
    });
  }

  const requestInsertions = planManagedRequestTimingInsertions(
    sessionId,
    stats,
    transcript.events,
    emittedIndexByTranscriptIndex,
    {
      isLatestPage: opts.cursor === undefined,
      hasMore,
      ...(pageBounds?.newerPageMinAt !== undefined
        ? { newerPageMinAt: pageBounds.newerPageMinAt }
        : {}),
      ...(modelTelemetry !== undefined ? { modelTelemetry } : {}),
    },
  );
  for (const insertion of requestInsertions) {
    plannedInsertions.push({
      afterIndex: insertion.afterEventIndex,
      order: 2,
      frames: insertion.frames,
    });
  }

  // Group by afterIndex descending; within the same afterIndex preserve
  // turn-phase (-1), tool-timing (0), subagent-children (1), then subsequent
  // model requests (2) in chronological order.
  const byIndex = new Map<number, DaemonEvent[]>();
  plannedInsertions.sort(
    (a, b) => a.afterIndex - b.afterIndex || a.order - b.order,
  );
  for (const entry of plannedInsertions) {
    const bucket = byIndex.get(entry.afterIndex);
    if (bucket) bucket.push(...entry.frames);
    else byIndex.set(entry.afterIndex, [...entry.frames]);
  }
  for (const index of [...byIndex.keys()].sort((a, b) => b - a)) {
    events.splice(index + 1, 0, ...byIndex.get(index)!);
  }

  return {
    page: {
      events,
      hasMore,
      ...(hasMore ? { nextCursor: transcript.olderCursor! } : {}),
    },
    lastEventId: transcript.lastEventId,
  };
}

/**
 * Rethrow read failures for the trajectory window hook: an expired cursor
 * returns the reader to latest. A pending projection lands in the hook's
 * generic retryable-unreadable arm — the distinct
 * `transcript_projection_pending` code is carried for consumers that key on
 * it, not parsed by the hook today. Other errors propagate unchanged.
 */
function transcriptReadError(error: unknown): unknown {
  const code = isRecord(error) ? error['code'] : undefined;
  if (
    code === 'invalid_message_cursor' ||
    code === 'cursor_expired' ||
    code === 'message_projection_changed'
  ) {
    return Object.assign(new Error('Managed transcript cursor expired.'), {
      body: { code: 'invalid_transcript_cursor' },
    });
  }
  if (code === 'message_projection_pending') {
    return Object.assign(
      new Error('Managed transcript projection is pending; retry the read.'),
      { body: { code: 'transcript_projection_pending' } },
    );
  }
  return error;
}

/**
 * A `TrajectoryTranscriptClient` over the Managed provider. S3's conversion
 * to a page loader is exactly `createTrajectoryPageLoader(client, sessionId,
 * scope)`; pass `pageSize <= MANAGED_TRAJECTORY_PAGE_LIMIT` to the window hook.
 */
export function createManagedTrajectoryTranscriptClient(
  provider: ManagedAgentProvider,
  request: ManagedAgentRequestOptions,
  options: ManagedTrajectoryOptions = {},
): TrajectoryTranscriptClient {
  const newerMinBySession = new Map<string, Map<string, number>>();
  const cachedTelemetryBySession = new Map<
    string,
    import('./managed-agent-provider').ManagedSessionModelTelemetry
  >();
  const projectedSubagentsBySession = new Map<
    string,
    Map<string, ProjectedSubagentScope>
  >();
  const activityBindingsBySession = new Map<string, ManagedActivityBindings>();
  return {
    async getSessionTranscriptPage(sessionId, opts) {
      if (opts.cursor === undefined) {
        projectedSubagentsBySession.delete(sessionId);
      }
      let activityBindings: ManagedActivityBindings;
      if (opts.cursor === undefined) {
        activityBindings = createManagedActivityBindings();
        activityBindingsBySession.set(sessionId, activityBindings);
      } else {
        const existing = activityBindingsBySession.get(sessionId);
        if (existing) {
          activityBindings = existing;
        } else {
          activityBindings = createManagedActivityBindings();
          activityBindingsBySession.set(sessionId, activityBindings);
        }
      }
      const newerPageMinAt =
        opts.cursor !== undefined
          ? newerMinBySession.get(sessionId)?.get(opts.cursor)
          : undefined;
      const cachedModelTelemetry =
        opts.cursor !== undefined
          ? cachedTelemetryBySession.get(sessionId)
          : undefined;
      const projectedSubagents =
        opts.cursor !== undefined
          ? projectedSubagentsBySession.get(sessionId)?.get(opts.cursor)
          : undefined;
      const { page } = await readManagedTrajectoryPage(
        provider,
        sessionId,
        opts,
        request,
        options,
        {
          activityBindings,
          ...(newerPageMinAt !== undefined ? { newerPageMinAt } : {}),
          ...(cachedModelTelemetry !== undefined
            ? { cachedModelTelemetry }
            : {}),
          onModelTelemetryRead: (telemetry) => {
            if (telemetry) {
              cachedTelemetryBySession.set(sessionId, telemetry);
            } else {
              cachedTelemetryBySession.delete(sessionId);
            }
          },
          onOlderPageCursor: (cursor, pageMinAt) => {
            let bounds = newerMinBySession.get(sessionId);
            if (!bounds) {
              bounds = new Map();
              newerMinBySession.set(sessionId, bounds);
            }
            bounds.set(cursor, pageMinAt);
          },
          ...(projectedSubagents !== undefined ? { projectedSubagents } : {}),
          onOlderPageSubagents: (cursor, projected) => {
            let scopes = projectedSubagentsBySession.get(sessionId);
            if (!scopes) {
              scopes = new Map();
              projectedSubagentsBySession.set(sessionId, scopes);
            }
            scopes.set(cursor, projected);
          },
        },
      );
      return page;
    },
  };
}

/** Latest page plus the coverage sequence the live stream resumes after. */
export function readManagedTrajectoryBootstrap(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
  options: ManagedTrajectoryOptions = {},
): Promise<ManagedTrajectoryBootstrap> {
  return readManagedTrajectoryPage(
    provider,
    sessionId,
    { limit: MANAGED_TRAJECTORY_PAGE_LIMIT },
    request,
    options,
  );
}

function toolLifecycleFrame(
  sessionId: string,
  callId: string,
  lifecycle: Record<string, unknown>,
  id?: number,
): DaemonEvent {
  return sessionUpdateFrame(
    sessionId,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      _meta: { toolLifecycle: { v: 1, kind: 'tool', ...lifecycle } },
    },
    id,
  );
}

/**
 * Pure live-frame mapper for `trajectoryLiveStore.ingest`. Only tool
 * lifecycle frames are emitted: Managed live events have no model-round
 * granularity, so request lifecycle frames would be fabricated. Tool
 * settlement needs the measured duration and is handled by the feed below.
 */
function liveToolName(data: Record<string, unknown>): string | undefined {
  const toolName = data['toolName'];
  if (typeof toolName === 'string' && toolName.length > 0) return toolName;
  const title = data['title'];
  if (typeof title === 'string' && title.length > 0) return title;
  return undefined;
}

export function managedTrajectoryLiveFrames(
  event: ManagedAgentSessionEvent,
): DaemonEvent[] {
  if (event.type === 'stream_gap') {
    return [
      {
        v: 1,
        type: 'state_resync_required',
        data: { reason: 'stream_gap' },
      },
    ];
  }
  if (event.type !== 'tool_started') return [];
  const data = isRecord(event.data) ? event.data : {};
  const rawCallId = data['toolCallId'];
  const callId = typeof rawCallId === 'string' ? rawCallId.trim() : '';
  const toolName = liveToolName(data);
  if (callId.length === 0 || !toolName) return [];
  return [
    toolLifecycleFrame(
      event.sessionId,
      callId,
      {
        executionId: callId,
        sessionId: event.sessionId,
        callId,
        toolName,
        phase: 'started',
        executionStatus: 'running',
        startedAt: event.at,
      },
      event.id,
    ),
  ];
}

export interface ManagedTrajectoryTurnSettledInfo {
  /**
   * True when at least one started live tool overlay settled without a
   * measured activity duration, so the caller should reset the live store's
   * running overlays instead of leaving them stuck as running.
   */
  readonly resetLiveOverlays: boolean;
  /**
   * Sequence of a non-turn event (a standalone shell or compaction outcome)
   * whose materialized item may lag the live stream; callers can wait for
   * transcript projection coverage through this sequence before refreshing.
   */
  readonly eventId?: number;
}

export interface ManagedTrajectoryLiveFeedOptions {
  request: ManagedAgentRequestOptions;
  /** Coverage sequence from the bootstrap read; older frames are deduped. */
  lastEventId?: number;
  /**
   * Called after a turn settles (after its tool overlays were settled from
   * one bounded activity read) or after a user-initiated shell command
   * completes, asking the caller to refresh the trajectory window.
   */
  onTurnSettled?(info?: ManagedTrajectoryTurnSettledInfo): void;
  /**
   * Declared timing capability of the selected session; when false the
   * settlement path skips its activity read (R1-17).
   */
  toolTiming?: boolean | (() => boolean);
}

const SETTLED_TYPES = new Set(['completed', 'failed', 'cancelled']);

/**
 * Live DaemonEvent feed for `trajectoryLiveStore.ingest`.
 *
 * - Establishment yields one synthetic `replay_complete` transport signal so
 *   the store goes live under the caller's epoch; it carries no data.
 * - `tool_started` yields a started lifecycle frame with the server-recorded
 *   start timestamp.
 * - Turn settlement triggers one bounded activity read and yields ended
 *   lifecycle frames only for calls with an observed start and an available
 *   executor measurement; frames violating `endedAt >= startedAt` are
 *   dropped, never adjusted. Without a measurement the overlay settles
 *   through the window refresh `onTurnSettled` asks for.
 * - A completed `user_shell` event asks for the same window refresh without
 *   touching running overlays; its command and output live in the transcript
 *   item page rather than in a live lifecycle frame.
 * - A `context_compacted` event asks for the same window refresh; its marker
 *   lives in the transcript item page as a completed compression record.
 * - `stream_gap` yields `state_resync_required` and ends the feed; the caller
 *   reloads the transcript and resumes after its coverage sequence. The
 *   provider also projects `stream.reconciled` (Harness recovery retracted
 *   earlier deltas) onto `stream_gap`, so reconciliation forces the same
 *   reload rather than keeping retracted text.
 */
export function createManagedTrajectoryLiveFeed(
  provider: ManagedAgentProvider,
  sessionId: string,
  options: ManagedTrajectoryLiveFeedOptions,
): AsyncIterable<DaemonEvent> {
  return {
    [Symbol.asyncIterator]() {
      const frames: DaemonEvent[] = [];
      // Concurrent next() calls are legal (e.g. Promise.race with a timeout);
      // a FIFO of resolvers keeps every waiter reachable, where a single wake
      // slot would be overwritten by the second caller and starve the first.
      const waiters: Array<() => void> = [];
      let done = false;
      let failure: unknown;
      const push = (frame: DaemonEvent) => {
        frames.push(frame);
        waiters.shift()?.();
      };
      const controller = new AbortController();
      const outerSignal = options.request.signal;
      const onOuterAbort = () => controller.abort();
      const finish = (error?: unknown) => {
        done = true;
        if (error !== undefined) failure = error;
        outerSignal?.removeEventListener('abort', onOuterAbort);
        for (const waiter of waiters.splice(0)) waiter();
      };
      if (outerSignal) {
        if (outerSignal.aborted) controller.abort();
        else outerSignal.addEventListener('abort', onOuterAbort);
      }
      const started = new Map<
        string,
        { startedAt: number; toolName: string }
      >();
      const pending = new Map<string, number>();

      const settleTurn = async (turnSettledAt: number): Promise<boolean> => {
        const calls = [...pending.entries()];
        pending.clear();
        // Also collect any started tools that never saw a separate
        // tool_completed event before turn settlement so they cannot stay
        // stuck as running overlays.
        for (const [callId] of started.entries()) {
          if (!calls.some(([id]) => id === callId)) {
            calls.push([callId, turnSettledAt]);
          }
        }
        // Consume the observed starts regardless of the read outcome: a call
        // completed in this feed is not completed again by a well-formed
        // stream, and retaining starts across failed reads would leak one
        // entry per call for the life of the feed.
        const starts = new Map<
          string,
          { startedAt: number; toolName: string }
        >();
        for (const [callId] of calls) {
          const start = started.get(callId);
          if (start) starts.set(callId, start);
          started.delete(callId);
        }
        const listActivity = provider.diagnostics?.listActivity;
        if (calls.length === 0 || !listActivity) {
          return starts.size > 0;
        }
        const timing =
          typeof options.toolTiming === 'function'
            ? options.toolTiming()
            : options.toolTiming;
        if (timing === false) return starts.size > 0;
        let answer: Schemas['ManagedDiagnosticActivityPage'];
        try {
          answer = await listActivity(sessionId, {
            ...options.request,
            signal: controller.signal,
            kind: 'tools',
            limit: ACTIVITY_PAGE_SIZE,
          });
        } catch {
          return starts.size > 0; // Caller clears running overlays while refreshing window.
        }
        if (answer.kind !== 'tools') return starts.size > 0;
        let settledCount = 0;
        for (const [callId, endedAt] of calls) {
          const start = starts.get(callId);
          if (!start) continue;
          const item = answer.items.find(
            (candidate) =>
              typeof candidate.functionCallId === 'string' &&
              candidate.functionCallId.trim() === callId,
          );
          const measurements = item?.measurements;
          if (!item || measurements == null) continue;
          const durationMs = measuredDurationMs(
            measurements.executionDurationMs,
          );
          const outcome = toolStatusOf(item.execution);
          if (durationMs === undefined || outcome === undefined) continue;
          if (endedAt < start.startedAt) continue;
          settledCount += 1;
          // No sequence id: a synthetic settlement frame must not enter the
          // store's Last-Event-ID dedupe.
          push(
            toolLifecycleFrame(sessionId, callId, {
              executionId: callId,
              sessionId,
              callId,
              toolName: start.toolName,
              phase: 'ended',
              executionStatus: outcome,
              startedAt: start.startedAt,
              endedAt,
              executionDurationMs: durationMs,
              outcome,
            }),
          );
        }
        return settledCount < starts.size;
      };

      void (async () => {
        try {
          for await (const event of provider.subscribeEvents(sessionId, {
            ...options.request,
            signal: controller.signal,
            lastEventId: options.lastEventId,
            onEstablished: () =>
              push({ v: 1, type: 'replay_complete', data: {} }),
          })) {
            if (event.type === 'stream_gap') {
              push({
                v: 1,
                type: 'state_resync_required',
                data: { reason: 'stream_gap' },
              });
              break;
            }
            for (const frame of managedTrajectoryLiveFrames(event)) {
              push(frame);
            }
            const callId = callIdOf(event);
            if (event.type === 'tool_started' && callId !== undefined) {
              const data = isRecord(event.data) ? event.data : {};
              const toolName = liveToolName(data);
              if (toolName) {
                started.set(callId, { startedAt: event.at, toolName });
              }
            } else if (
              event.type === 'tool_completed' &&
              callId !== undefined
            ) {
              pending.set(callId, event.at);
            } else if (SETTLED_TYPES.has(event.type)) {
              const resetLiveOverlays = await settleTurn(event.at);
              options.onTurnSettled?.({ resetLiveOverlays });
            } else if (
              event.type === 'user_shell' ||
              event.type === 'context_compacted'
            ) {
              options.onTurnSettled?.({
                resetLiveOverlays: false,
                eventId: event.id,
              });
            }
          }
          finish();
        } catch (error) {
          finish(error);
        }
      })();

      return {
        async next() {
          while (frames.length === 0 && !done) {
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
            });
          }
          if (frames.length > 0) return { value: frames.shift()!, done: false };
          if (failure !== undefined) throw failure;
          return { value: undefined as never, done: true };
        },
        async return() {
          controller.abort();
          finish();
          return { value: undefined as never, done: true };
        },
      };
    },
  };
}
