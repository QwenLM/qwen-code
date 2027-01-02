/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDaemonTranscriptState,
  extractTranscriptTiming,
  getSessionUpdatePayload,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonEvent,
  DaemonTranscriptState,
  DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import {
  extractManagedPhase,
  extractManagedToolPhase,
  hasManagedPhaseMeta,
  hasManagedToolPhaseMeta,
} from './managed-phase-meta';
import type { TrajectoryEntry } from './types';

/**
 * The trajectory window holds whole transcript pages and is trimmed by dropping
 * pages, so the reducer's own block/byte ceilings must not evict anything: a
 * trimmed block would silently drop a row while its timing frame stayed.
 */
const NO_TRIM: number = Number.MAX_SAFE_INTEGER;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Record uuid the daemon stamps on a replayed event, used as row identity.
 * Mirrors the envelope shape the session provider reads.
 */
function persistedRecordId(
  update: Record<string, unknown>,
): string | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const recordId = meta?.['qwen.session.recordId'];
  return typeof recordId === 'string' && recordId.length > 0
    ? recordId
    : undefined;
}

/**
 * Chat surfaces a daemon error as a notice rather than a transcript block,
 * except on `turn_error` where it is the turn's outcome. The trajectory keeps
 * the same split so both views describe the same run; the notice side is the
 * session provider's job and has no place in a pure projection.
 */
function keepForTranscript(source: DaemonEvent, event: DaemonUiEvent): boolean {
  return event.type !== 'error' || source.type === 'turn_error';
}

/**
 * Project one contiguous run of raw daemon events into ordered trajectory
 * entries: the blocks the SDK reducer materializes, with each timing frame
 * placed where its telemetry record was written.
 *
 * A timing frame's position is the block count at the moment it arrived. The
 * telemetry record for a model request is written after that round's tool
 * results — which update blocks already in the list rather than appending — and
 * before the next assistant record, which appends. So "after the current last
 * block" lands the frame between the two, matching the record order on disk.
 *
 * A timing frame is never normalized at all. Every other reader turns it into
 * nothing, and leaning on that would put a row in the table the day a
 * normalizer started surfacing it.
 */
export function projectTrajectoryWindow(
  events: readonly DaemonEvent[],
): TrajectoryEntry[] {
  let state: DaemonTranscriptState = createDaemonTranscriptState({
    maxBlocks: NO_TRIM,
    maxRetainedBytes: NO_TRIM,
    retainSubagentBlocks: true,
  });
  // Buffered so the reducer runs once per metering frame instead of once per
  // event: it copies the block list on every call, and a window is thousands
  // of events but only a handful of frames.
  let pending: DaemonUiEvent[] = [];
  const starts = new Set<string>();
  const ambiguousCalls = new Set<string>();
  const meters: Array<{
    entry: Extract<
      TrajectoryEntry,
      { kind: 'timing' | 'usage' | 'turnPhase' | 'toolPhase' }
    >;
    afterBlockCount: number;
  }> = [];

  const flush = () => {
    if (pending.length === 0) return;
    state = reduceDaemonTranscriptEvents(state, pending);
    pending = [];
  };

  for (const event of events) {
    const update =
      event.type === 'session_update' && isRecord(event.data)
        ? getSessionUpdatePayload(event.data)
        : undefined;
    // Keep the recorded ID even if a later result omits the start metadata.
    if (update?.['sessionUpdate'] === 'tool_call') {
      const display = update['toolCallId'];
      if (typeof display === 'string') {
        const meta = update['_meta'];
        const transcript = isRecord(meta) ? meta['qwenTranscript'] : undefined;
        const raw = isRecord(transcript) ? transcript['rawCallId'] : undefined;
        if (typeof raw === 'string' && raw && raw !== display) {
          ambiguousCalls.add(raw);
          ambiguousCalls.add(display);
        }
      }
    }
    const timing = update ? extractTranscriptTiming(update) : undefined;
    if (timing && update) {
      flush();
      const recordId = persistedRecordId(update);
      meters.push({
        entry: {
          kind: 'timing',
          timing,
          ...(recordId !== undefined ? { recordId } : {}),
        },
        afterBlockCount: state.blocks.length,
      });
      continue;
    }
    if (update && hasManagedPhaseMeta(update)) {
      const phase = extractManagedPhase(update);
      if (phase) {
        flush();
        meters.push({
          entry: {
            kind: 'turnPhase',
            ...(phase.turnId !== undefined ? { turnId: phase.turnId } : {}),
            ...(phase.phaseTimings !== undefined
              ? { phaseTimings: phase.phaseTimings }
              : {}),
            ...(phase.traceId !== undefined ? { traceId: phase.traceId } : {}),
          },
          afterBlockCount: state.blocks.length,
        });
      }
      continue;
    }
    if (update && hasManagedToolPhaseMeta(update)) {
      const toolPhase = extractManagedToolPhase(update);
      if (toolPhase) {
        flush();
        meters.push({
          entry: {
            kind: 'toolPhase',
            callId: toolPhase.callId,
            ...(toolPhase.toolName !== undefined
              ? { toolName: toolPhase.toolName }
              : {}),
            ...(toolPhase.phaseBreakdown !== undefined
              ? { phaseBreakdown: toolPhase.phaseBreakdown }
              : {}),
            ...(toolPhase.traceId !== undefined
              ? { traceId: toolPhase.traceId }
              : {}),
          },
          afterBlockCount: state.blocks.length,
        });
      }
      continue;
    }
    try {
      for (const uiEvent of normalizeDaemonEvent(event)) {
        if (!keepForTranscript(event, uiEvent)) continue;
        // Backward pages replay independently. Once a result creates a block,
        // a later start with the same ID cannot establish its launch turn.
        if (uiEvent.type === 'tool.update' && !uiEvent.nameOnly) {
          const id = uiEvent.toolCallId;
          if (update?.['sessionUpdate'] === 'tool_call') {
            if (starts.has(id)) ambiguousCalls.add(id);
            starts.add(id);
          } else if (!starts.has(id)) {
            ambiguousCalls.add(id);
          }
        }
        if (
          uiEvent.type === 'assistant.usage' &&
          uiEvent.parentToolCallId === undefined
        ) {
          flush();
          // Replay zero-fills an unreported side to satisfy ACP's numeric
          // fields, so the marker — not the number — carries "not reported".
          const meta = update?.['_meta'];
          const raw = isRecord(meta) ? meta['usage'] : undefined;
          const marked = isRecord(meta) ? meta['usageMissing'] : undefined;
          const entry: TrajectoryEntry = {
            kind: 'usage',
            usage: uiEvent.usage,
          };
          const absent = (side: 'input' | 'output', field: string) =>
            (Array.isArray(marked) && marked.includes(side)) ||
            (isRecord(raw) && !Number.isFinite(raw[field]));
          const noInput = absent('input', 'inputTokens');
          const noOutput = absent('output', 'outputTokens');
          if (noInput && noOutput) entry.missingUsage = 'both';
          else if (noInput) entry.missingUsage = 'input';
          else if (noOutput) entry.missingUsage = 'output';
          meters.push({
            entry,
            afterBlockCount: state.blocks.length,
          });
        }
        // Dispatched as well as recorded: the block keeps the folded counts
        // Chat renders, and the entry keeps the per-round split this view needs.
        pending.push(uiEvent);
      }
    } catch {
      // One malformed event must not cost the whole window. Chat drops it the
      // same way; there is nothing to recover from a frame that cannot be read.
    }
  }
  flush();

  const entries: TrajectoryEntry[] = [];
  let next = 0;
  for (const [index, block] of state.blocks.entries()) {
    while (next < meters.length && meters[next]!.afterBlockCount <= index) {
      entries.push(meters[next]!.entry);
      next += 1;
    }
    entries.push({
      kind: 'block',
      block,
      // A result alone cannot prove which turn launched the tool.
      ...(block.kind === 'tool' &&
      (!starts.has(block.toolCallId) || ambiguousCalls.has(block.toolCallId))
        ? { ambiguousCallId: true as const }
        : {}),
    });
  }
  for (; next < meters.length; next += 1) {
    entries.push(meters[next]!.entry);
  }
  return entries;
}
