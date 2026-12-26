/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { UsageHistory, type UsageHistorySnapshot } from './usage-history.js';
import {
  isAuxiliaryTimingPromptId,
  isInternalPromptId,
} from '../utils/internalPromptIds.js';

export const LEGACY_MIN_THROUGHPUT_WINDOW_MS = 100;
export const DEFAULT_TIMING_SAMPLE_CAP = 200;
export const DEFAULT_FAILURE_SAMPLE_CAP = 50;
export const DEFAULT_ATTEMPT_WINDOW_CAP = 500;

export type OtelLlmRequestSource =
  | 'main'
  | 'compression'
  | 'hook'
  | 'subagent'
  | 'other';

export type OtelLlmRequestOutcome =
  | 'success'
  | 'error'
  | 'cancelled'
  | 'interrupted';

export interface OtelLlmRequestRecord {
  readonly v: 1;
  readonly executionId: string;
  readonly sessionId: string;
  readonly promptId?: string;
  readonly source: OtelLlmRequestSource;
  readonly subagentName?: string;
  readonly model: string;
  readonly modelKey?: string;
  readonly startedAt: number;
  readonly at: number;
  readonly durationMs: number;
  readonly ttftMs?: number;
  readonly generationMs?: number;
  readonly firstVisibleOffsetMs?: number;
  readonly timingExcluded?: boolean;
  readonly outcome: OtelLlmRequestOutcome;
  readonly attempt?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly candidatesTokens?: number;
  readonly cachedTokens?: number;
  readonly thoughtsTokens?: number;
  readonly errorStatusCode?: number;
  readonly errorType?: string;
  readonly failureReason?: string;
}

export interface RequestGenerationTotals {
  timedRequests: number;
  totalTtftMs: number;
  totalTimedGenerationDurationMs: number;
  totalGenerationDurationMs: number;
  totalThroughputOutputTokens: number;
  totalOutputSpeedTokens: number;
  totalOutputSpeedDurationMs: number;
}

export interface AggregatedTimingSample {
  at: number;
  ttftMs: number;
  generationMs: number;
  outputTokens: number;
  source?: string;
}

export interface AggregatedFailureSample {
  executionId: string;
  at: number;
  kind: string;
  source?: string;
}

export interface AggregatedModelFailures {
  byKind: Record<string, number>;
  recent: AggregatedFailureSample[];
}

export interface PerRequestTelemetryAggregate {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly recordCount: number;
  readonly truncated: boolean;
  readonly attempts: readonly OtelLlmRequestRecord[];
  readonly timingSamplesByModel: Record<string, AggregatedTimingSample[]>;
  readonly timingSamplesTruncated: boolean;
  readonly failuresByModel: Record<string, AggregatedModelFailures>;
  readonly generationByModel: Record<string, RequestGenerationTotals>;
  readonly usageHistory: UsageHistorySnapshot;
}

export interface AggregatePerRequestTelemetryOptions {
  readonly sessionId?: string;
  readonly truncated?: boolean;
  readonly maxTimingSamples?: number;
  readonly maxFailureSamples?: number;
  readonly maxAttempts?: number;
  readonly turnIdByPromptId?: ReadonlyMap<string, string>;
}

/**
 * Stable per-model key matching `ManagedModelStatistics` (`models[].key`).
 */
export function managedModelTelemetryKey(model: string): string {
  return createHash('sha256').update(model).digest('hex');
}

export function createEmptyRequestGenerationTotals(): RequestGenerationTotals {
  return {
    timedRequests: 0,
    totalTtftMs: 0,
    totalTimedGenerationDurationMs: 0,
    totalGenerationDurationMs: 0,
    totalThroughputOutputTokens: 0,
    totalOutputSpeedTokens: 0,
    totalOutputSpeedDurationMs: 0,
  };
}

export function accumulateGenerationTiming(
  generation: RequestGenerationTotals,
  sample: {
    ttftMs: number;
    generationMs: number;
    throughputOutputTokens: number;
    outputSpeedTokens: number;
  },
): void {
  generation.timedRequests++;
  generation.totalTtftMs += sample.ttftMs;
  generation.totalTimedGenerationDurationMs += sample.generationMs;
  if (sample.generationMs >= LEGACY_MIN_THROUGHPUT_WINDOW_MS) {
    generation.totalGenerationDurationMs += sample.generationMs;
    generation.totalThroughputOutputTokens += sample.throughputOutputTokens;
  }
  if (sample.outputSpeedTokens > 0) {
    generation.totalOutputSpeedTokens += sample.outputSpeedTokens;
    generation.totalOutputSpeedDurationMs +=
      sample.ttftMs + sample.generationMs;
  }
}

export function classifyRequestFailureKind(
  statusCode: number | string | undefined,
  errorType: string | undefined,
): string {
  return statusCode !== undefined && statusCode !== ''
    ? String(statusCode)
    : errorType || 'unknown';
}

function pushCapped<T>(list: T[], item: T, cap: number): boolean {
  list.push(item);
  if (list.length > cap) {
    list.shift();
    return true;
  }
  return false;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeRecordUsage(
  record: OtelLlmRequestRecord,
): GenerateContentResponseUsageMetadata | undefined {
  const hasOutputTokens = isNonNegativeSafeInt(record.outputTokens);
  const candidatesTokens = isNonNegativeSafeInt(record.candidatesTokens)
    ? record.candidatesTokens
    : hasOutputTokens
      ? record.outputTokens
      : undefined;
  if (
    !isNonNegativeSafeInt(record.inputTokens) &&
    candidatesTokens === undefined &&
    !isNonNegativeSafeInt(record.cachedTokens) &&
    !isNonNegativeSafeInt(record.thoughtsTokens)
  ) {
    return undefined;
  }
  return {
    ...(isNonNegativeSafeInt(record.inputTokens)
      ? { promptTokenCount: record.inputTokens }
      : {}),
    ...(candidatesTokens !== undefined
      ? { candidatesTokenCount: candidatesTokens }
      : {}),
    ...(isNonNegativeSafeInt(record.cachedTokens)
      ? { cachedContentTokenCount: record.cachedTokens }
      : {}),
    ...(isNonNegativeSafeInt(record.thoughtsTokens)
      ? { thoughtsTokenCount: record.thoughtsTokens }
      : {}),
  };
}

function deduplicateAndSortRecords(
  records: readonly OtelLlmRequestRecord[],
): OtelLlmRequestRecord[] {
  const byExecutionId = new Map<string, OtelLlmRequestRecord>();
  for (const record of records) {
    if (!record.executionId) continue;
    byExecutionId.set(record.executionId, record);
  }
  return Array.from(byExecutionId.values()).sort(
    (left, right) =>
      left.startedAt - right.startedAt ||
      left.at - right.at ||
      left.executionId.localeCompare(right.executionId),
  );
}

/**
 * Pure stateless aggregator over normalized `qwen-code.llm_request` OTel records.
 * Reuses the exact same `UsageHistory`, generation timing, and failure-kind rules
 * as Local Daemon (`uiTelemetry.ts` / `usage-history.ts`).
 */
export function aggregatePerRequestTelemetry(
  records: readonly OtelLlmRequestRecord[],
  options: AggregatePerRequestTelemetryOptions = {},
): PerRequestTelemetryAggregate {
  const maxTimingSamples =
    options.maxTimingSamples ?? DEFAULT_TIMING_SAMPLE_CAP;
  const maxFailureSamples =
    options.maxFailureSamples ?? DEFAULT_FAILURE_SAMPLE_CAP;
  const maxAttempts = options.maxAttempts ?? DEFAULT_ATTEMPT_WINDOW_CAP;

  const sorted = deduplicateAndSortRecords(records);
  const completed = sorted.filter(
    (record) => record.outcome === 'success' || record.outcome === 'error',
  );
  const sessionId = options.sessionId ?? sorted[0]?.sessionId ?? '';
  const history = new UsageHistory(undefined, sessionId);
  if (options.truncated) {
    history.markTruncated();
  }

  const timingSamplesByModel: Record<string, AggregatedTimingSample[]> =
    Object.create(null);
  const failuresByModel: Record<string, AggregatedModelFailures> =
    Object.create(null);
  const generationByModel: Record<string, RequestGenerationTotals> =
    Object.create(null);

  let timingSamplesTruncated = Boolean(options.truncated);
  let lastMainModel: string | undefined;
  const resolvePublicTurnId = (promptId: string): string =>
    options.turnIdByPromptId?.get(promptId) ?? promptId;
  const mainTurnIds = new Set<string>();
  for (const record of completed) {
    if (
      record.source === 'main' &&
      record.promptId &&
      !isInternalPromptId(record.promptId)
    ) {
      mainTurnIds.add(resolvePublicTurnId(record.promptId));
    }
  }
  const seenTurns = new Set<string>();
  const seenCompressions = new Set<string>();

  for (const record of completed) {
    const modelKey = record.modelKey ?? managedModelTelemetryKey(record.model);
    const isRetry = (record.attempt ?? 1) > 1;
    const isInternalPrompt = isInternalPromptId(record.promptId);
    const isAuxiliaryTimingPrompt = isAuxiliaryTimingPromptId(record.promptId);

    if (!isInternalPrompt) {
      const candidateTurnId = record.promptId
        ? resolvePublicTurnId(record.promptId)
        : undefined;
      const publicTurnId =
        candidateTurnId && mainTurnIds.has(candidateTurnId)
          ? candidateTurnId
          : undefined;
      if (publicTurnId && !seenTurns.has(publicTurnId)) {
        seenTurns.add(publicTurnId);
        history.beginTurn(publicTurnId, publicTurnId, record.startedAt);
      }

      if (record.source === 'main' && record.model) {
        if (lastMainModel !== undefined && lastMainModel !== modelKey) {
          history.mark('modelChange', record.at);
        }
        lastMainModel = modelKey;
      }

      if (isRetry) {
        history.mark('retry', record.at);
      }

      history.request(
        record.startedAt,
        record.durationMs,
        publicTurnId ?? '',
        record.outcome === 'error',
        normalizeRecordUsage(record),
        record.source === 'subagent' ? record.subagentName : undefined,
        record.model,
      );
    }

    if (record.source === 'compression' && record.outcome === 'success') {
      const compressionKey = record.promptId ?? record.executionId;
      if (!seenCompressions.has(compressionKey)) {
        seenCompressions.add(compressionKey);
        history.mark('compression', record.at);
      }
    }

    if (record.outcome === 'error') {
      const kind = classifyRequestFailureKind(
        record.errorStatusCode,
        record.errorType ?? record.failureReason,
      );
      const modelFailures = (failuresByModel[modelKey] ??= {
        byKind: Object.create(null) as Record<string, number>,
        recent: [],
      });
      modelFailures.byKind[kind] = (modelFailures.byKind[kind] ?? 0) + 1;
      pushCapped(
        modelFailures.recent,
        {
          executionId: record.executionId,
          at: record.at,
          kind,
          ...(record.subagentName ? { source: record.subagentName } : {}),
        },
        maxFailureSamples,
      );
      continue;
    }

    if (
      record.outcome === 'success' &&
      !isAuxiliaryTimingPrompt &&
      record.timingExcluded !== true &&
      isNonNegativeFinite(record.ttftMs) &&
      isNonNegativeFinite(record.generationMs)
    ) {
      const outputTokens = isNonNegativeSafeInt(record.outputTokens)
        ? record.outputTokens
        : 0;
      // Match daemon ApiResponseEvent.output_token_count (candidatesTokenCount ?? 0),
      // which never substitutes normalized output for missing raw candidates.
      const throughputOutputTokens = isNonNegativeSafeInt(
        record.candidatesTokens,
      )
        ? record.candidatesTokens
        : 0;
      const generation = (generationByModel[modelKey] ??=
        createEmptyRequestGenerationTotals());
      accumulateGenerationTiming(generation, {
        ttftMs: record.ttftMs,
        generationMs: record.generationMs,
        throughputOutputTokens,
        outputSpeedTokens: outputTokens,
      });
      const samples = (timingSamplesByModel[modelKey] ??= []);
      if (
        pushCapped(
          samples,
          {
            at: record.at,
            ttftMs: record.ttftMs,
            generationMs: record.generationMs,
            outputTokens,
            ...(record.subagentName ? { source: record.subagentName } : {}),
          },
          maxTimingSamples,
        )
      ) {
        timingSamplesTruncated = true;
      }
    }
  }

  const attemptsTruncated = sorted.length > maxAttempts;
  const attempts = attemptsTruncated ? sorted.slice(-maxAttempts) : sorted;

  const rawHistorySnapshot = history.snapshot().usageHistory;
  const historySnapshot: UsageHistorySnapshot = {
    ...rawHistorySnapshot,
    turns: rawHistorySnapshot.turns.map(({ tools: _tools, ...turn }) => turn),
  };
  const truncated =
    Boolean(options.truncated) ||
    attemptsTruncated ||
    historySnapshot.truncated;

  return {
    schemaVersion: 1,
    sessionId,
    recordCount: sorted.length,
    truncated,
    attempts,
    timingSamplesByModel,
    timingSamplesTruncated,
    failuresByModel,
    generationByModel,
    usageHistory: historySnapshot,
  };
}
