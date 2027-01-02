/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { ManagedSessionEvent } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionEventOutline } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-event-log.js';
import type {
  ChatRecord,
  ChatCompressionRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  getRecordRewindId,
  isApiHistoryCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';

/**
 * Settlement comes from the journal. Only an interruption with committed model
 * work keeps its instruction; a bare abandoned input must not be replayed.
 */
export function excludedHostedPrompts(
  events: ReadonlyArray<ManagedSessionEvent | ManagedSessionEventOutline>,
  records: readonly ChatRecord[],
): Set<string> {
  const committedWork = new Set(
    records
      .filter(
        (entry) => entry.type === 'assistant' || entry.type === 'tool_result',
      )
      .map((entry) => entry.daemonPromptId),
  );
  const excluded = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'turn.settled') continue;
    const turnId = event.payload['turnId'];
    if (typeof turnId !== 'string') continue;
    if (
      event.payload['outcome'] === 'error' ||
      (event.payload['outcome'] === 'cancelled' &&
        (event.payload['stopReason'] !== 'harness_interruption' ||
          !committedWork.has(turnId)))
    )
      excluded.add(turnId);
  }
  return excluded;
}

export function isExcludedHostedRecord(
  record: ChatRecord,
  excludedPromptIds: ReadonlySet<string>,
): boolean {
  return (
    record.daemonPromptId !== undefined &&
    excludedPromptIds.has(record.daemonPromptId)
  );
}

/** Model-only copies: rewind ids in older snapshots are not journal turn ids. */
export function normalizeHostedTurnRecords(
  records: readonly ChatRecord[],
  excludedPromptIds?: ReadonlySet<string>,
): ChatRecord[] {
  const owners = new Map(
    records
      .filter((record) => record.daemonPromptId !== undefined)
      .map((record) => [getRecordRewindId(record), record.daemonPromptId!]),
  );
  const snapshotIndex = records.findLastIndex(isApiHistoryCompressionCandidate);
  const snapshot = records[snapshotIndex]?.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  const snapshotIds = snapshot?.promptIds?.map(
    (id) => owners.get(id ?? '') ?? id,
  );
  const firstExcludedRecord = records.findIndex(
    (record) =>
      record.daemonPromptId !== undefined &&
      excludedPromptIds?.has(record.daemonPromptId),
  );
  const knownOwners = new Set(snapshotIds);
  // Older snapshots did not mark wake-only groups. If their boundary is lost,
  // replay raw records rather than guessing where an excluded group ends.
  const unmarkedTail =
    Array.isArray(snapshot?.compressedHistory) &&
    snapshot.compressedHistory.some(
      (_, index) =>
        index >= (snapshot.summaryPrefixLength ?? 0) &&
        snapshotIds?.[index] == null,
    );
  const restoreRaw =
    unmarkedTail &&
    firstExcludedRecord >= 0 &&
    records
      .slice(firstExcludedRecord, snapshotIndex)
      .some(
        (record) =>
          record.message &&
          record.daemonPromptId !== undefined &&
          !knownOwners.has(record.daemonPromptId),
      );
  return records.flatMap((record) => {
    if (isApiHistoryCompressionCandidate(record)) {
      if (restoreRaw) return [];
      const payload = record.systemPayload as ChatCompressionRecordPayload;
      return [
        {
          ...record,
          systemPayload: {
            ...payload,
            promptIds: payload.promptIds?.map(
              (id) => owners.get(id ?? '') ?? id,
            ),
          },
        },
      ];
    }
    if (!record.message || record.daemonPromptId === undefined) return [record];
    const message = { ...record.message };
    markApiHistoryPrompt(message, record.daemonPromptId);
    return [
      {
        ...record,
        message,
        ...(record.type === 'user' && !record.subtype
          ? { promptId: record.daemonPromptId }
          : {}),
      },
    ];
  });
}

export function filterHostedTurnHistory(
  history: Content[],
  excludedPromptIds: ReadonlySet<string> | undefined,
): Content[] {
  let excluded = false;
  return history.filter((entry) => {
    const promptId = getApiHistoryPromptId(entry);
    // Legacy snapshots mark prompts alone. Their unmarked tool rounds and
    // queued guidance belong to that boundary until the next marked group.
    if (promptId !== undefined)
      excluded = excludedPromptIds?.has(promptId) ?? false;
    return !excluded;
  });
}

export function canProjectHostedHistoryFromCompaction(
  events: ReadonlyArray<ManagedSessionEvent | ManagedSessionEventOutline>,
  summaryRecord: ChatRecord,
  compactionSequence: number,
): boolean {
  const knownPromptIds = new Set<string>();
  const acceptedBefore = new Set<string>();
  const settledTurns = new Set<string>();
  let anyExcluded = false;
  for (const event of events) {
    if (event.kind === 'input.accepted') {
      const inputId = event.payload['inputId'];
      const turnId = event.payload['turnId'];
      if (typeof inputId === 'string') knownPromptIds.add(inputId);
      if (typeof turnId === 'string') {
        knownPromptIds.add(turnId);
        if (event.sequence < compactionSequence) acceptedBefore.add(turnId);
      }
    } else if (event.kind === 'turn.settled') {
      const turnId = event.payload['turnId'];
      if (typeof turnId === 'string') {
        knownPromptIds.add(turnId);
        settledTurns.add(turnId);
      }
      const outcome = event.payload['outcome'];
      if (outcome === 'error') {
        anyExcluded = true;
      } else if (outcome === 'cancelled') {
        if (event.payload['stopReason'] === 'harness_interruption') {
          return false;
        }
        anyExcluded = true;
      }
    }
  }
  for (const turnId of acceptedBefore) {
    if (!settledTurns.has(turnId)) return false;
  }
  const snapshot = summaryRecord.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  if (
    Array.isArray(snapshot?.promptIds) &&
    snapshot.promptIds.some(
      (id) => typeof id === 'string' && !knownPromptIds.has(id),
    )
  ) {
    return false;
  }
  const unmarkedTail =
    Array.isArray(snapshot?.compressedHistory) &&
    snapshot.compressedHistory.some(
      (_, index) =>
        index >= (snapshot.summaryPrefixLength ?? 0) &&
        snapshot.promptIds?.[index] == null,
    );
  return !(unmarkedTail && anyExcluded);
}

export function lastManagedProjectedRecordUuid(
  events: ReadonlyArray<ManagedSessionEvent | ManagedSessionEventOutline>,
  throughSequence: number,
): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.sequence > throughSequence) continue;
    if (event.kind === 'message.committed') {
      const id = event.payload['messageId'];
      if (typeof id === 'string' && id.length > 0) return id;
    } else if (event.kind === 'checkpoint.committed') {
      const stateRef = event.payload['stateRef'] as
        | { kind?: unknown }
        | undefined;
      if (stateRef?.kind === 'managed-branch-checkpoint') {
        const id = event.payload['checkpointId'];
        if (typeof id === 'string' && id.length > 0) return id;
      }
    }
  }
  return null;
}

export function consumedHostedModelRounds(
  records: readonly ChatRecord[],
  promptId: string,
): number {
  const rounds = records.filter(
    (entry) =>
      entry.daemonPromptId === promptId &&
      entry.type === 'assistant' &&
      !entry.clientInitiatedSkills,
  );
  // Stop-hook continuation rounds commit no record, so counting records
  // alone under-counts; the batch carries the live round. Unstamped records
  // predate the stamp.
  const round = rounds.at(-1)?.hostedModelRound;
  return round === undefined ? rounds.length : round + 1;
}
