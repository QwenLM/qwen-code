/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
  UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  collectPendingBranchToolCalls,
  updatePendingBranchToolCalls,
  type BranchToolCallIdentity,
} from './branch-points.js';
import { getToolCallFingerprint } from '../core/toolCallIdUtils.js';
import { canonicalToolName } from '../tools/tool-names.js';
import { getSessionTurnRecordHint } from './session-turn-state.js';

interface TrackedCompressionEntry {
  uuid: string;
  turnCount: number;
  // Chain metadata is all `buildChatCompressionRecordPayload` reads from a
  // prior compression. Keeping just the summary prefix lets an idle session
  // release every superseded compressedHistory tail while a rewind that prunes
  // the newest compression can still chain from the surviving one.
  summaryPrefixLength?: number;
  compressedPrefix: Content[];
  trimmedBeforeBase: boolean;
}

interface TrackedHookLifecycleEntry {
  promptId: string;
  executionId: string;
}

export interface ChatRecordingIdleHibernationInfo {
  canHibernate: boolean;
  activeBranchRecordCount: number;
  conversationFilePath: string | undefined;
  lastRecordUuid: string | null;
}

export function findRestoreToolBranchAnchor(
  activeBranchRecords: readonly ChatRecord[],
  input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
  },
) {
  const matches = activeBranchRecords.flatMap((record, index) =>
    (record.message?.parts ?? []).flatMap((part) =>
      part.functionCall?.id === input.originalCallId
        ? [{ record, index, call: part.functionCall }]
        : [],
    ),
  );
  if (matches.length !== 1)
    throw new Error('Restore call anchor is missing or ambiguous');
  const anchor = matches[0]!;
  if (
    anchor.record.type !== 'assistant' ||
    anchor.record.sessionId !== input.sessionId ||
    typeof anchor.call.name !== 'string' ||
    getToolCallFingerprint(
      canonicalToolName(anchor.call.name),
      anchor.call.args,
    ) !== getToolCallFingerprint(canonicalToolName(input.name), input.args) ||
    (input.promptId !== undefined &&
      activeBranchRecords
        .slice(0, anchor.index + 1)
        .findLast(
          (record) => record.type === 'user' && record.subtype === undefined,
        )?.promptId !== input.promptId)
  )
    throw new Error('Restore call anchor does not match the checkpoint');
  return anchor;
}

export function applyActiveBranchAppend(
  records: ChatRecord[],
  baseUuid: string | null,
  pendingToolCalls: BranchToolCallIdentity[],
  idleTrimState: ChatRecordingIdleTrimState,
  record: ChatRecord,
  currentTurnCount: number,
): {
  records: ChatRecord[];
  baseUuid: string | null;
  pendingToolCalls: BranchToolCallIdentity[];
} {
  let nextRecords = records;
  let nextBaseUuid = baseUuid;
  let nextPending = pendingToolCalls;
  const currentTail = nextRecords.at(-1)?.uuid ?? null;
  if (record.parentUuid !== currentTail) {
    const parentIndex =
      record.parentUuid === null
        ? -1
        : nextRecords.findIndex(
            (candidate) => candidate.uuid === record.parentUuid,
          );
    nextRecords = parentIndex < 0 ? [] : nextRecords.slice(0, parentIndex + 1);
    if (parentIndex < 0) {
      nextBaseUuid = record.parentUuid ?? null;
    }
    nextPending = collectPendingBranchToolCalls(nextRecords);
    idleTrimState.syncWithActiveBranch(nextRecords);
  }
  nextRecords.push(record);
  idleTrimState.recordAppended(record, currentTurnCount);
  updatePendingBranchToolCalls(nextPending, record);
  return {
    records: nextRecords,
    baseUuid: nextBaseUuid,
    pendingToolCalls: nextPending,
  };
}

export function buildIdleHibernationInfo(params: {
  state: string;
  hasWriteFailure: boolean;
  hasTopologyFence: boolean;
  hasManagedSink: boolean;
  pendingBranchToolCallCount: number;
  lastRecordUuid: string | null;
  conversationFilePath: string | undefined;
  activeBranchRecordCount: number;
}): ChatRecordingIdleHibernationInfo {
  return {
    canHibernate:
      params.state === 'active' &&
      !params.hasWriteFailure &&
      !params.hasTopologyFence &&
      !params.hasManagedSink &&
      params.pendingBranchToolCallCount === 0 &&
      params.lastRecordUuid !== null &&
      Boolean(params.conversationFilePath),
    activeBranchRecordCount: params.activeBranchRecordCount,
    conversationFilePath: params.conversationFilePath,
    lastRecordUuid: params.lastRecordUuid,
  };
}

/**
 * Lightweight projection kept across idle `activeBranchRecords` trims so
 * `recordChatCompression` and `recordRewind` stay identical to an untrimmed
 * branch without pinning full `ChatRecord` payloads in memory.
 */
export class ChatRecordingIdleTrimState {
  private compressions: TrackedCompressionEntry[] = [];
  private hookLifecycleExecutions: TrackedHookLifecycleEntry[] = [];

  get lastChatCompressionChain():
    | Pick<
        ChatCompressionRecordPayload,
        'summaryPrefixLength' | 'compressedHistory'
      >
    | undefined {
    const entry = this.compressions.at(-1);
    if (!entry) return undefined;
    return {
      ...(entry.summaryPrefixLength !== undefined
        ? { summaryPrefixLength: entry.summaryPrefixLength }
        : {}),
      compressedHistory: [...entry.compressedPrefix],
    };
  }

  recordAppended(record: ChatRecord, currentTurnCount: number): void {
    if (record.subtype === 'chat_compression' && record.systemPayload) {
      const payload = record.systemPayload as ChatCompressionRecordPayload;
      const compressedHistory = Array.isArray(payload.compressedHistory)
        ? payload.compressedHistory
        : [];
      const summaryPrefixLength = payload.summaryPrefixLength ?? 0;
      this.compressions.push({
        uuid: record.uuid,
        turnCount: currentTurnCount,
        ...(payload.summaryPrefixLength !== undefined
          ? { summaryPrefixLength: payload.summaryPrefixLength }
          : {}),
        compressedPrefix: compressedHistory.slice(0, summaryPrefixLength),
        trimmedBeforeBase: false,
      });
    } else if (record.subtype === 'ui_telemetry') {
      const event = (
        record.systemPayload as UiTelemetryRecordPayload | undefined
      )?.uiEvent;
      if (event?.['event.name'] === 'hook_lifecycle') {
        this.hookLifecycleExecutions.push({
          promptId: event.promptId,
          executionId: event.executionId,
        });
      }
    }
  }

  syncWithActiveBranch(activeBranchRecords: readonly ChatRecord[]): void {
    if (this.compressions.length === 0) return;
    const survivingUuids = new Set(activeBranchRecords.map((r) => r.uuid));
    this.compressions = this.compressions.filter(
      (entry) => entry.trimmedBeforeBase || survivingUuids.has(entry.uuid),
    );
  }

  markBranchTrimmed(): void {
    for (const entry of this.compressions) {
      entry.trimmedBeforeBase = true;
    }
  }

  collectAndPruneRewoundHooks(
    targetTurnIndex: number,
    removedPromptIds: ReadonlySet<string | undefined>,
  ): string[] {
    this.compressions = this.compressions.filter(
      (entry) => entry.turnCount <= targetTurnIndex,
    );
    const invalidated: string[] = [];
    const remaining: TrackedHookLifecycleEntry[] = [];
    for (const entry of this.hookLifecycleExecutions) {
      if (removedPromptIds.has(entry.promptId)) {
        invalidated.push(entry.executionId);
      } else {
        remaining.push(entry);
      }
    }
    this.hookLifecycleExecutions = remaining;
    return invalidated;
  }

  resetFromRestoredRecords(
    records: readonly ChatRecord[],
    turnCount: number,
    sessionId?: string,
  ): void {
    this.compressions = [];
    this.hookLifecycleExecutions = [];
    let runningTurns = 0;
    for (const record of records) {
      // Count turns on the same scale `collectSessionTurnState` uses: only
      // records that produce a turn parent are turns. Counting every
      // non-sidechain user record (mid-turn notes, notifications, agent
      // mentions, ...) would push a restored compression past its real turn and
      // let the next rewind prune it.
      if (
        record.type === 'user' &&
        getSessionTurnRecordHint(record, sessionId ?? record.sessionId ?? '')
          .turnParentUuid !== undefined
      ) {
        runningTurns = Math.min(runningTurns + 1, turnCount);
      }
      this.recordAppended(record, runningTurns);
    }
  }

  clear(): void {
    this.compressions = [];
    this.hookLifecycleExecutions = [];
  }
}
