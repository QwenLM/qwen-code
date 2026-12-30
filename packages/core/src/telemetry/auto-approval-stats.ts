/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoApprovalSnapshot } from '../permissions/auto-approval.js';

export type AutoApprovalClassifierStage = 'fast' | 'thinking' | 'main';

export interface AutoApprovalStatsRecord {
  toolCallId: string;
  snapshot: AutoApprovalSnapshot;
}

export interface AutoApprovalTokenTotals {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AutoApprovalStats {
  reviewCount: number;
  fastPathCount: number;
  noModelCount: number;
  classifierStageCounts: Record<AutoApprovalClassifierStage, number>;
  approvedCount: number;
  reviewingCount: number;
  blockedCount: number;
  fallbackCount: number;
  cancelledCount: number;
  unavailableCount: number;
  incompleteCount: number;
  totalDurationMs: number;
  tokens?: AutoApprovalTokenTotals;
}

const FAST_PATH_BY_SOURCE: Record<AutoApprovalSnapshot['source'], boolean> = {
  classifier: false,
  fallback: false,
  policy: false,
  'allow-rule': false,
  'fast-path:non-shell': true,
  'fast-path:shell': true,
  'blocked:destructive-command': false,
};
const RESULTS = new Set<AutoApprovalSnapshot['result']>([
  'reviewing',
  'approved',
  'blocked',
  'fallback',
  'cancelled',
]);
const STAGES = new Set<AutoApprovalClassifierStage>([
  'fast',
  'thinking',
  'main',
]);
const STAGE_STATUSES = new Set<
  AutoApprovalSnapshot['stages'][number]['status']
>(['running', 'completed', 'unavailable', 'cancelled']);

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidStage(stage: AutoApprovalSnapshot['stages'][number]): boolean {
  return (
    STAGES.has(stage.stage) &&
    typeof stage.model === 'string' &&
    STAGE_STATUSES.has(stage.status) &&
    isSafeNonNegativeInteger(stage.startedAt) &&
    (stage.durationMs === undefined ||
      isSafeNonNegativeInteger(stage.durationMs)) &&
    (stage.inputTokens === undefined ||
      isSafeNonNegativeInteger(stage.inputTokens)) &&
    (stage.outputTokens === undefined ||
      isSafeNonNegativeInteger(stage.outputTokens)) &&
    (stage.totalTokens === undefined ||
      isSafeNonNegativeInteger(stage.totalTokens))
  );
}

function cloneSnapshot(
  snapshot: AutoApprovalSnapshot,
): AutoApprovalSnapshot | undefined {
  if (
    typeof snapshot.id !== 'string' ||
    snapshot.id.trim().length === 0 ||
    typeof snapshot.source !== 'string' ||
    !Object.hasOwn(FAST_PATH_BY_SOURCE, snapshot.source) ||
    !RESULTS.has(snapshot.result) ||
    !Array.isArray(snapshot.stages) ||
    !snapshot.stages.every(isValidStage) ||
    (snapshot.durationMs !== undefined &&
      !isSafeNonNegativeInteger(snapshot.durationMs))
  ) {
    return undefined;
  }
  return {
    ...snapshot,
    stages: snapshot.stages.map((stage) => ({ ...stage })),
  };
}

function isTerminal(snapshot: AutoApprovalSnapshot): boolean {
  return snapshot.result !== 'reviewing';
}

export function createEmptyAutoApprovalStats(): AutoApprovalStats {
  return {
    reviewCount: 0,
    fastPathCount: 0,
    noModelCount: 0,
    classifierStageCounts: {
      fast: 0,
      thinking: 0,
      main: 0,
    },
    approvedCount: 0,
    reviewingCount: 0,
    blockedCount: 0,
    fallbackCount: 0,
    cancelledCount: 0,
    unavailableCount: 0,
    incompleteCount: 0,
    totalDurationMs: 0,
  };
}

export function aggregateAutoApprovalStats(
  records: readonly AutoApprovalStatsRecord[],
): AutoApprovalStats {
  const stats = createEmptyAutoApprovalStats();
  const tokenSums: AutoApprovalTokenTotals = {};
  const tokenSeen: Record<keyof AutoApprovalTokenTotals, boolean> = {
    inputTokens: false,
    outputTokens: false,
    totalTokens: false,
  };

  for (const { snapshot } of records) {
    stats.reviewCount++;
    if (FAST_PATH_BY_SOURCE[snapshot.source]) stats.fastPathCount++;
    if (snapshot.stages.length === 0) stats.noModelCount++;
    if (snapshot.result === 'approved') stats.approvedCount++;
    if (snapshot.result === 'reviewing') stats.reviewingCount++;
    if (snapshot.result === 'blocked') stats.blockedCount++;
    if (snapshot.result === 'fallback') stats.fallbackCount++;
    if (snapshot.result === 'cancelled') stats.cancelledCount++;
    if (snapshot.durationMs !== undefined)
      stats.totalDurationMs += snapshot.durationMs;

    let incomplete = snapshot.result === 'reviewing';
    let unavailable =
      snapshot.reasonCode === 'classifier_unavailable' ||
      snapshot.reasonCode === 'consecutive_unavailable';
    for (const stage of snapshot.stages) {
      stats.classifierStageCounts[stage.stage]++;
      if (stage.status === 'running') incomplete = true;
      if (stage.status === 'unavailable') unavailable = true;
      for (const key of [
        'inputTokens',
        'outputTokens',
        'totalTokens',
      ] as const) {
        const value = stage[key];
        if (value !== undefined) {
          tokenSeen[key] = true;
          tokenSums[key] = (tokenSums[key] ?? 0) + value;
        }
      }
    }
    if (incomplete) stats.incompleteCount++;
    if (unavailable) stats.unavailableCount++;
  }

  const tokens = Object.fromEntries(
    (Object.keys(tokenSums) as Array<keyof AutoApprovalTokenTotals>)
      .filter((key) => tokenSeen[key])
      .map((key) => [key, tokenSums[key]]),
  ) as AutoApprovalTokenTotals;
  if (Object.keys(tokens).length) stats.tokens = tokens;
  return stats;
}

export class AutoApprovalStatsStore {
  #records = new Map<string, Map<string, AutoApprovalSnapshot>>();

  record(toolCallId: string, snapshot: AutoApprovalSnapshot): boolean {
    if (toolCallId.trim().length === 0) return false;
    const cloned = cloneSnapshot(snapshot);
    if (!cloned) return false;
    const reviews = this.#records.get(toolCallId) ?? new Map();
    const existing = reviews.get(cloned.id);
    if (existing && isTerminal(existing) && !isTerminal(cloned)) return false;
    reviews.set(cloned.id, cloned);
    this.#records.set(toolCallId, reviews);
    return true;
  }

  records(): AutoApprovalStatsRecord[] {
    return Array.from(this.#records.entries()).flatMap(
      ([toolCallId, reviews]) =>
        Array.from(reviews.values(), (snapshot) => ({
          toolCallId,
          snapshot: {
            ...snapshot,
            stages: snapshot.stages.map((stage) => ({ ...stage })),
          },
        })),
    );
  }

  restore(records: readonly AutoApprovalStatsRecord[]): void {
    this.#records.clear();
    for (const { toolCallId, snapshot } of records)
      this.record(toolCallId, snapshot);
  }

  stats(): AutoApprovalStats {
    return aggregateAutoApprovalStats(this.records());
  }
}
