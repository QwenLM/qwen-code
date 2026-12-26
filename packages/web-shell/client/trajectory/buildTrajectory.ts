/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractToolPhaseBreakdown,
  normalizeTranscriptTraceId,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptTimingMeta,
} from '@qwen-code/sdk/daemon';
import type {
  Trajectory,
  TrajectoryEntry,
  TrajectoryPhaseRow,
  TrajectoryRequestRow,
  TrajectoryRow,
  TrajectoryToolRow,
  TrajectoryTurn,
  TrajectoryTurnPhaseTimings,
} from './types';

import { sanitizePhaseTimings } from './managed-phase-meta';
import { resolveToolCallName } from '../adapters/toolClassification';

/**
 * User records the daemon injects mid-turn. They are real rows, but they do not
 * open a turn — the same split the transcript reader makes server-side with
 * `isReplayTurnStartType`.
 */
const INJECTED_USER_SOURCES: ReadonlySet<string> = new Set([
  'background_notification',
  'cron',
  'mid_turn_message_injected',
  'goal_runtime',
  'goal_control',
  // An @-mention of a workspace agent (or an agent's post) is recorded inline
  // and never opens a turn. The agent's reply (`agent_message`) arrives as an
  // assistant block, which never opens one either.
  'agent_mention',
]);

/**
 * Subagent prompt ids are `<session>#<subagentId>#<round>`; the main session
 * uses an empty middle (`<session>########<n>`). Same test core applies in
 * `openaiLogger`, kept in step with it.
 *
 * This is the only marker a daemon tool timing frame carries: `logToolCall`
 * does not expand subagent identity. Managed projection stamps `subagentId` on
 * the child tool frames it splices in, so readers prefer that field and fall
 * back to the prompt id.
 */
export function subagentIdFromPromptId(promptId?: string): string | undefined {
  if (promptId === undefined) return undefined;
  const parts = promptId.split('#');
  if (parts.length !== 3) return undefined;
  const [, subagentId, round] = parts;
  if (!subagentId || !round || !/^\d+$/.test(round)) return undefined;
  return subagentId;
}

/** Only message and tool blocks can sit under a subagent's tool call. */
function parentToolCallIdOf(block: DaemonTranscriptBlock): string | undefined {
  return 'parentToolCallId' in block ? block.parentToolCallId : undefined;
}

function isTurnStart(block: DaemonTextTranscriptBlock): boolean {
  const source = block.meta?.['source'];
  return typeof source !== 'string' || !INJECTED_USER_SOURCES.has(source);
}

/**
 * Fold a run of raw entries into turns and rows, pairing each timing frame with
 * what it measured.
 *
 * Nothing here invents a duration. A row whose frame never arrived — an
 * in-flight call, a session written before timing frames existed — carries no
 * timing at all rather than a value derived from arrival times.
 */
export function buildTrajectory(
  entries: readonly TrajectoryEntry[],
): Trajectory {
  const rows: TrajectoryRow[] = [];
  const turns: TrajectoryTurn[] = [];
  const rowIndexByKey = new Map<string, number>();
  const toolRowsInCurrentTurnByCallId = new Map<string, number>();
  const toolRowsAcrossWindowByCallId = new Map<string, number[]>();
  const toolRowByBlockId = new Map<string, number>();
  const countedSubagentTools = new Map<number, Set<string>>();

  let turn: TrajectoryTurn | undefined;
  let requestCount = 0;
  let currentRequestIndex: number | undefined;
  // Request row still waiting for the round's usage; cleared once one lands so
  // a later round's counts cannot be read back onto it.
  let usageRowIndex: number | undefined;
  // A leading standalone command or compaction marker opens a turn before the
  // first real prompt; the first prompt adopts that turn instead of opening a
  // second one.
  let leadingStandaloneOnly = false;

  const openTurn = (partial: boolean): TrajectoryTurn => {
    const created: TrajectoryTurn = {
      index: turns.length + 1,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial,
    };
    turns.push(created);
    turn = created;
    currentRequestIndex = undefined;
    usageRowIndex = undefined;
    leadingStandaloneOnly = false;
    toolRowsInCurrentTurnByCallId.clear();
    return created;
  };

  const uniqueKey = (candidate: string): string => {
    if (!rowIndexByKey.has(candidate)) return candidate;
    for (let n = 2; ; n += 1) {
      const suffixed = `${candidate}#${n}`;
      if (!rowIndexByKey.has(suffixed)) return suffixed;
    }
  };

  const push = (row: TrajectoryRow): number => {
    const index = rows.length;
    rows.push(row);
    rowIndexByKey.set(row.key, index);
    (turn ?? openTurn(true)).rowKeys.push(row.key);
    return index;
  };

  const blockKey = (prefix: string, block: DaemonTranscriptBlock): string =>
    uniqueKey(
      `${prefix}:${block.segmentId ?? block.sourceRecordIds?.[0] ?? block.id}`,
    );

  const summaryForRow = (
    rowIndex: number,
  ): TrajectoryToolRow['subagentSummary'] => {
    const parent = rows[rowIndex];
    if (parent?.kind !== 'tool') return undefined;
    parent.subagentSummary ??= { requests: 0, tools: 0, requestMs: 0 };
    return parent.subagentSummary;
  };

  const resolveToolRowByCallId = (callId: string): number | undefined => {
    const inTurn = toolRowsInCurrentTurnByCallId.get(callId);
    if (inTurn !== undefined) return inTurn;
    const acrossWindow = toolRowsAcrossWindowByCallId.get(callId);
    return acrossWindow?.length === 1 ? acrossWindow[0] : undefined;
  };

  const resolveParentTool = (
    subagentId: string,
  ): { callId: string; rowIndex: number } | undefined => {
    const candidates: string[] = [];
    for (
      let i = subagentId.indexOf('-');
      i >= 0;
      i = subagentId.indexOf('-', i + 1)
    ) {
      candidates.push(subagentId.slice(i + 1));
    }
    // A label's hyphen suffix can spell a call id that only exists on another
    // page, so every suffix is tried against the current turn before any of
    // them may claim an older row.
    const inTurn = candidates.filter((callId) =>
      toolRowsInCurrentTurnByCallId.has(callId),
    );
    if (inTurn.length > 1) return undefined;
    if (inTurn.length === 1) {
      const callId = inTurn[0]!;
      return { callId, rowIndex: toolRowsInCurrentTurnByCallId.get(callId)! };
    }
    const acrossWindow = candidates.filter(
      (callId) => (toolRowsAcrossWindowByCallId.get(callId)?.length ?? 0) > 0,
    );
    if (acrossWindow.length !== 1) return undefined;
    const callId = acrossWindow[0]!;
    const rowsForCall = toolRowsAcrossWindowByCallId.get(callId)!;
    return rowsForCall.length === 1
      ? { callId, rowIndex: rowsForCall[0]! }
      : undefined;
  };

  const countSubagentTool = (
    parentRowIndex: number,
    callKey: string | undefined,
  ) => {
    if (callKey === undefined) return;
    const summary = summaryForRow(parentRowIndex);
    if (!summary) return;
    let counted = countedSubagentTools.get(parentRowIndex);
    if (!counted) {
      counted = new Set<string>();
      countedSubagentTools.set(parentRowIndex, counted);
    }
    if (counted.has(callKey)) return;
    counted.add(callKey);
    summary.tools += 1;
  };

  const addRequest = (
    timing: DaemonTranscriptTimingMeta,
    recordId: string | undefined,
  ) => {
    const active = turn ?? openTurn(true);
    if (leadingStandaloneOnly && turn) turn.partial = true;
    leadingStandaloneOnly = false;
    const subagentId =
      timing.subagentId ?? subagentIdFromPromptId(timing.promptId);
    const span = {
      durationMs: timing.durationMs,
      ...(timing.startedAt !== undefined
        ? { startedAt: timing.startedAt }
        : {}),
      ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      ...(timing.firstVisibleOffsetMs !== undefined
        ? { firstVisibleOffsetMs: timing.firstVisibleOffsetMs }
        : {}),
    };
    const requestTraceId =
      timing.traceId !== undefined
        ? normalizeTranscriptTraceId(timing.traceId)
        : undefined;
    const row: TrajectoryRequestRow = {
      kind: 'request',
      key: uniqueKey(`req:${recordId ?? timing.responseId ?? rows.length}`),
      turnIndex: active.index,
      depth: subagentId !== undefined ? 1 : 0,
      status: timing.status ?? 'unknown',
      timing: span,
      ...(recordId !== undefined ? { recordId } : {}),
      ...(timing.model !== undefined ? { model: timing.model } : {}),
      ...(timing.executionId !== undefined
        ? { executionId: timing.executionId }
        : {}),
      ...(timing.responseId !== undefined
        ? { responseId: timing.responseId }
        : {}),
      ...(timing.promptId !== undefined ? { promptId: timing.promptId } : {}),
      ...(requestTraceId !== undefined ? { traceId: requestTraceId } : {}),
    };

    if (subagentId !== undefined) {
      // A delegated round is its own row but does not renumber the main
      // session, so main-session rows after it keep belonging to their request.
      row.subagentId = subagentId;
      const parent = resolveParentTool(subagentId);
      if (parent !== undefined) {
        row.parentToolCallId = parent.callId;
        const summary = summaryForRow(parent.rowIndex);
        if (summary) {
          summary.requests += 1;
          summary.requestMs += timing.durationMs;
        }
      }
      push(row);
      return;
    }

    requestCount += 1;
    currentRequestIndex = requestCount;
    row.requestIndex = currentRequestIndex;
    active.requestCount += 1;
    active.requestMs += timing.durationMs;
    usageRowIndex = push(row);
  };

  const addToolTiming = (timing: DaemonTranscriptTimingMeta) => {
    if (timing.callId === undefined) return;
    const fromSubagent =
      timing.subagentId ?? subagentIdFromPromptId(timing.promptId);
    if (fromSubagent !== undefined) {
      const parent = resolveParentTool(fromSubagent);
      if (parent !== undefined) {
        countSubagentTool(parent.rowIndex, timing.callId);
      }
    }
    const row = rows[resolveToolRowByCallId(timing.callId) ?? -1];
    if (row?.kind !== 'tool' || row.timing !== undefined) return;
    // A subagent's call id can repeat a main-session one, and the frame cannot
    // say which it is beyond its prompt id — so both the tool name and the side
    // of the session must agree before a frame is allowed to claim a row.
    if (
      timing.toolName !== undefined &&
      row.block.toolName !== undefined &&
      timing.toolName !== row.block.toolName &&
      timing.toolName !==
        resolveToolCallName(row.block.toolName, row.block.rawInput)
    ) {
      return;
    }
    if ((fromSubagent !== undefined) !== row.depth > 0) return;
    row.timing = {
      durationMs: timing.durationMs,
      ...(timing.startedAt !== undefined
        ? { startedAt: timing.startedAt }
        : {}),
    };
    if (timing.toolStatus !== undefined) row.toolStatus = timing.toolStatus;
    const phaseBreakdown =
      timing.phaseBreakdown !== undefined
        ? extractToolPhaseBreakdown(timing.phaseBreakdown)
        : undefined;
    if (phaseBreakdown !== undefined) row.phaseBreakdown = phaseBreakdown;
    const traceId =
      timing.traceId !== undefined
        ? normalizeTranscriptTraceId(timing.traceId)
        : undefined;
    if (traceId !== undefined) row.traceId = traceId;
  };

  const addToolPhase = (
    entry: Extract<TrajectoryEntry, { kind: 'toolPhase' }>,
  ) => {
    const row = rows[resolveToolRowByCallId(entry.callId) ?? -1];
    if (row?.kind !== 'tool' || row.depth > 0) return;
    if (
      entry.toolName !== undefined &&
      row.block.toolName !== undefined &&
      entry.toolName !== row.block.toolName &&
      entry.toolName !==
        resolveToolCallName(row.block.toolName, row.block.rawInput)
    ) {
      return;
    }
    if (
      row.phaseBreakdown === undefined &&
      entry.phaseBreakdown !== undefined
    ) {
      const phaseBreakdown = extractToolPhaseBreakdown(entry.phaseBreakdown);
      if (phaseBreakdown !== undefined) row.phaseBreakdown = phaseBreakdown;
    }
    if (row.traceId === undefined && entry.traceId !== undefined) {
      const traceId = normalizeTranscriptTraceId(entry.traceId);
      if (traceId !== undefined) row.traceId = traceId;
    }
  };

  const addBlock = (block: DaemonTranscriptBlock, ambiguousCallId?: true) => {
    const depth = parentToolCallIdOf(block) ? 1 : 0;
    const standalone =
      depth === 0 &&
      (block.kind === 'user_shell' ||
        (block.kind === 'assistant' &&
          block.meta?.['contextCompression'] !== undefined));
    if (block.kind === 'user' && depth === 0 && isTurnStart(block)) {
      const key = blockKey('user', block);
      if (leadingStandaloneOnly && turn) {
        leadingStandaloneOnly = false;
        turn.partial = false;
        turn.userRowKey = key;
        push({ kind: 'user', key, turnIndex: turn.index, depth, block });
        return;
      }
      const opened = openTurn(false);
      opened.userRowKey = key;
      push({ kind: 'user', key, turnIndex: opened.index, depth, block });
      return;
    }
    const hadTurn = turn !== undefined;
    const active = turn ?? openTurn(!standalone);
    if (standalone) {
      if (!hadTurn) leadingStandaloneOnly = true;
    } else {
      if (leadingStandaloneOnly && turn) turn.partial = true;
      leadingStandaloneOnly = false;
    }
    const base = {
      turnIndex: active.index,
      depth,
      // A standalone shell or compaction marker runs outside any model
      // round, so it must not inherit the previous request's collapse group.
      ...(depth === 0 && !standalone && currentRequestIndex !== undefined
        ? { requestIndex: currentRequestIndex }
        : {}),
    };

    switch (block.kind) {
      case 'user':
        push({ kind: 'user', key: blockKey('user', block), ...base, block });
        return;
      case 'assistant':
      case 'thought':
        push({
          kind: 'message',
          key: blockKey(block.kind, block),
          ...base,
          block: block as DaemonTextTranscriptBlock,
          thought: block.kind === 'thought',
        });
        return;
      case 'tool': {
        const tool = block as DaemonToolTranscriptBlock;
        const index = push({
          kind: 'tool',
          key: uniqueKey(`tool:${tool.toolCallId}`),
          ...base,
          block: tool,
          ...(ambiguousCallId ? { ambiguousCallId } : {}),
        });
        // First writer wins within the turn: a repeated call id in the same
        // turn is a replay of one call, while a new turn resolves its own
        // concrete invocation. Block-id lookup disambiguates a child tool whose
        // parent call id was reused in another turn.
        const rowsForCall =
          toolRowsAcrossWindowByCallId.get(tool.toolCallId) ?? [];
        rowsForCall.push(index);
        toolRowsAcrossWindowByCallId.set(tool.toolCallId, rowsForCall);
        if (!toolRowsInCurrentTurnByCallId.has(tool.toolCallId)) {
          toolRowsInCurrentTurnByCallId.set(tool.toolCallId, index);
        }
        if (!toolRowByBlockId.has(tool.id)) {
          toolRowByBlockId.set(tool.id, index);
        }
        if (depth === 0) {
          active.toolCount += 1;
        } else {
          const parentIndex = (() => {
            if (tool.parentBlockId !== undefined) {
              const byBlock = toolRowByBlockId.get(tool.parentBlockId);
              if (
                byBlock !== undefined &&
                rows[byBlock]?.turnIndex === active.index
              ) {
                return byBlock;
              }
            }
            return tool.parentToolCallId !== undefined
              ? resolveToolRowByCallId(tool.parentToolCallId)
              : undefined;
          })();
          if (parentIndex !== undefined) {
            countSubagentTool(parentIndex, tool.toolCallId);
          }
        }
        return;
      }
      default:
        push({ kind: 'other', key: blockKey('other', block), ...base, block });
    }
  };

  const addTurnPhase = (
    raw: TrajectoryTurnPhaseTimings | undefined,
    turnId: string | undefined,
    rawTraceId: string | undefined,
  ) => {
    const phaseTimings = raw
      ? sanitizePhaseTimings(raw, { allowStandaloneEnvironment: true })
      : undefined;
    const traceId =
      rawTraceId !== undefined
        ? normalizeTranscriptTraceId(rawTraceId)
        : undefined;
    if (!phaseTimings && traceId === undefined) return;
    const active = turn ?? openTurn(true);
    if (leadingStandaloneOnly && turn) turn.partial = true;
    leadingStandaloneOnly = false;
    if (traceId !== undefined) {
      active.traceId = traceId;
    }
    if (!phaseTimings) return;
    active.phaseTimings = active.phaseTimings
      ? { ...active.phaseTimings, ...phaseTimings }
      : phaseTimings;
    if (
      phaseTimings.environmentProvisionMs !== undefined &&
      phaseTimings.environmentStartedAt !== undefined &&
      phaseTimings.environmentStatus !== undefined
    ) {
      const existingIndex = active.rowKeys
        .map((key) => rowIndexByKey.get(key))
        .find((idx) => {
          const candidate = idx !== undefined ? rows[idx] : undefined;
          return (
            candidate?.kind === 'phase' && candidate.phase === 'environment'
          );
        });
      if (existingIndex !== undefined) {
        const existing = rows[existingIndex];
        if (existing?.kind === 'phase') {
          existing.status = phaseTimings.environmentStatus;
          existing.timing = {
            durationMs: phaseTimings.environmentProvisionMs,
            startedAt: phaseTimings.environmentStartedAt,
          };
          if (turnId !== undefined && turnId.length > 0) {
            existing.turnId = turnId;
          }
        }
        return;
      }
      const candidateKey =
        turnId !== undefined && turnId.length > 0
          ? `phase:env:${turnId}`
          : `phase:env:turn:${active.index}`;
      const row: TrajectoryPhaseRow = {
        kind: 'phase',
        key: uniqueKey(candidateKey),
        turnIndex: active.index,
        depth: 0,
        phase: 'environment',
        status: phaseTimings.environmentStatus,
        timing: {
          durationMs: phaseTimings.environmentProvisionMs,
          startedAt: phaseTimings.environmentStartedAt,
        },
        ...(turnId !== undefined && turnId.length > 0 ? { turnId } : {}),
      };
      push(row);
    }
  };

  for (const entry of entries) {
    if (entry.kind === 'block') {
      addBlock(entry.block, entry.ambiguousCallId);
    } else if (entry.kind === 'usage') {
      // The first counts reported after a round's frame are that round's.
      const request =
        usageRowIndex !== undefined ? rows[usageRowIndex] : undefined;
      if (request?.kind === 'request') {
        request.usage = entry.usage;
        if (entry.missingUsage) request.missingUsage = entry.missingUsage;
      }
      usageRowIndex = undefined;
    } else if (entry.kind === 'turnPhase') {
      addTurnPhase(entry.phaseTimings, entry.turnId, entry.traceId);
    } else if (entry.kind === 'toolPhase') {
      addToolPhase(entry);
    } else if (entry.timing.kind === 'request') {
      addRequest(entry.timing, entry.recordId);
    } else {
      addToolTiming(entry.timing);
    }
  }

  return { turns, rows, rowIndexByKey };
}
