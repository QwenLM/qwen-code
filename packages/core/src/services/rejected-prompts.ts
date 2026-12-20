/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { ChatRecord } from './chatRecordingService.js';
import { isApiHistoryCompressionCandidate } from './session-api-history.js';

/** Retain the boundary even when transcript recording is disabled. */
export class RejectedPromptCuts {
  private readonly cuts = new Map<
    string,
    { index: number; previous?: Content }
  >();

  remember(promptId: string, history: readonly Content[]): void {
    this.cuts.set(promptId, {
      index: history.length,
      previous: history.at(-1),
    });
  }

  resolve(promptId: string, history: readonly Content[]): number | undefined {
    const cut = this.cuts.get(promptId);
    if (!cut || history[cut.index - 1] !== cut.previous) return undefined;
    return cut.index;
  }

  truncate(keepCount: number): void {
    for (const [id, cut] of this.cuts) {
      if (cut.index > keepCount) this.cuts.delete(id);
    }
  }

  clear(): void {
    this.cuts.clear();
  }
}

export function fromRecords(records: readonly ChatRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (isApiHistoryCompressionCandidate(record)) ids.clear();
    if (
      record.type === 'system' &&
      record.subtype === 'input_rejected' &&
      record.promptId
    ) {
      ids.add(record.promptId);
    }
  }
  return ids;
}

export function uniqueTurnIndex(
  ids: ReadonlyArray<string | undefined>,
  promptId: string,
): number {
  const index = ids.indexOf(promptId);
  return index === ids.lastIndexOf(promptId) ? index : -1;
}

/** null means a rejected tail. Missing or ambiguous boundaries return undefined. */
export function successor(
  promptId: string,
  turns: ReadonlyArray<string | undefined>,
  rejected: ReadonlySet<string>,
): string | null | undefined {
  if (!rejected.has(promptId)) return undefined;
  const index = uniqueTurnIndex(turns, promptId);
  if (index < 0) return undefined;
  for (let i = index + 1; i < turns.length; i++) {
    const id = turns[i];
    if (!id || uniqueTurnIndex(turns, id) !== i) return undefined;
    if (!rejected.has(id)) return id;
  }
  return null;
}
