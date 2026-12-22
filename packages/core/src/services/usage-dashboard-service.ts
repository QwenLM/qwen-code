/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  aggregateUsage,
  dedupBySessionId,
  deduplicateIdentifiedRootHistory,
  getTimeRangeBounds,
  getTranscriptScope,
  hasOmittedExecutionIds,
  hasRequestExecutionIds,
  hasValidIdentifiedConsumption,
  identifiedConsumptionKey,
  loadPersistedUsageHistory,
  loadUsageHistoryWithLive,
  projectKeysFromRecords,
  withTranscriptScope,
  type TimeRange,
  type TranscriptScope,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  canonicalizeWorktreePersistedRecords,
  hasProjectOrWorktreeTranscriptInRoot,
  worktreeAncestorProjects,
} from './usage-worktree-paths.js';
import {
  clearTokenUsageCache,
  copyLedgerMonths,
  getTokenUsageExecutionRecords,
  getTokenUsageSessionIds,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  loadTokenUsageDailyByModel,
  mergeTokenUsageExecutionIds,
  mergeTokenUsageSessionIds,
  pruneCompletedMonthCache,
  subtractTokenUsageFromDailyByModel,
  type TokenUsageCompletedMonthCache,
  type TokenUsageDailyByModel,
  type TokenUsageDayModelTotals,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import { outputTokenCount } from '../telemetry/gen-ai-usage.js';
import fs from 'node:fs';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { Storage } from '../config/storage.js';
import { SessionService } from './sessionService.js';
import { outputIncludesThoughts } from '../telemetry/gen-ai-usage.js';
import {
  MODEL_FAILURE_REASON_UNKNOWN,
  type ModelFailureReason,
} from '../telemetry/constants.js';
import { aggregateHourly, type UsageHourly } from './usage-hourly.js';
import {
  loadApiErrorLedgerAcrossRoots,
  loadApiErrorLedgerSince,
  type ApiErrorLedgerRecord,
} from './usage-error-ledger.js';
import {
  filterActiveQuotaWindows,
  loadActiveQuotaWindows,
  loadActiveQuotaWindowsAcrossRoots,
  type UsageQuotaWindow,
} from './quota-window-tracker.js';

export type { UsageHourly } from './usage-hourly.js';
export type { ApiErrorLedgerRecord } from './usage-error-ledger.js';
export type {
  UsageQuotaWindow,
  UsageQuotaWindowSource,
  UsageQuotaWindowStatus,
} from './quota-window-tracker.js';

const debugLogger = createDebugLogger('USAGE_DASHBOARD');

const transcriptScopesByLedger = new WeakMap<
  TokenUsageDailyByModel,
  TranscriptScope
>();

export function setLedgerTranscriptScope(
  ledgerDaily: TokenUsageDailyByModel,
  scope: TranscriptScope | undefined,
): void {
  if (scope) transcriptScopesByLedger.set(ledgerDaily, scope);
  else transcriptScopesByLedger.delete(ledgerDaily);
}

const scopedProjectKeys = new WeakMap<
  TokenUsageDailyByModel,
  ReadonlyMap<string, ReadonlySet<string>>
>();

function uniqueProject(
  record: UsageSummaryRecord,
  projectKeys?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean | undefined {
  const projects = projectKeys?.get(record.sessionId);
  if (!projects) return undefined;
  return projects.size === 1 && projects.has(record.project);
}

/** Trailing window for the heatmap, ~6 months. */
const DEFAULT_HEATMAP_DAYS = 183;
/** Cap on the per-day series length (guards a wide `range` like `all`). */
const MAX_DAILY_DAYS = 92;
const RECENT_DAILY_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/**
 * Trailing days of per-request ledger loaded for the dashboard. Matches the
 * route's `heatmapDays` clamp, so one load covers every window a caller can ask
 * for and the cached sources stay range-independent.
 */
const LEDGER_WINDOW_DAYS = 366;

/**
 * Flattened totals for the selected range, powering the usage-dashboard hero +
 * breakdown tiles. All token counts are summed across every model in the range.
 */
export interface UsageDashboardTotals {
  totalTokens: number;
  inputTokens: number;
  /** Output tokens with reasoning counted once, so input + output = total. */
  outputTokens: number;
  cachedTokens: number;
  /** Raw reasoning count; most providers already include it in outputTokens. */
  thoughtsTokens: number;
  requests: number;
  sessions: number;
  toolCalls: number;
  linesAdded: number;
  linesRemoved: number;
  /** cachedTokens / inputTokens as a 0..1 fraction (0 when there is no input). */
  cacheReadRate: number;
}

/** One model's share of the range's token spend, for the model-share list. */
export interface UsageModelShare {
  model: string;
  totalTokens: number;
  /** cachedTokens / inputTokens, 0..1. */
  cacheReadRate: number;
  /** totalTokens / range total, 0..1. */
  share: number;
}

/** One skill's invocation count over the range, for the skill-calls table. */
export interface UsageSkillCall {
  name: string;
  count: number;
}

/** One day's tokens plus distinct active sessions recorded on that day. */
export interface UsageDailyPoint {
  date: string;
  tokens: number;
  /** Distinct `sessionId`s from ended non-supplement records and ledger rows on this day. */
  sessions: number;
}

/** One heatmap cell: total tokens (drives intensity) + that day's cache rate. */
export interface UsageHeatmapDay {
  tokens: number;
  /** cachedTokens / inputTokens for that day, 0..1. */
  cacheReadRate: number;
}

/** One failure-reason bucket over the selected range. */
export interface UsageDashboardErrorReason {
  reason: ModelFailureReason;
  count: number;
  /** Fraction of failed requests in [0, 1]. */
  share: number;
}

/** One day's failure count and failure rate across the selected range. */
export interface UsageDashboardErrorDay {
  date: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1] (0 when requests is 0). */
  errorRate: number;
}

/** Per-model failure breakdown over the selected range. */
export interface UsageDashboardErrorModel {
  model: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1]. */
  errorRate: number;
  topReason: ModelFailureReason;
}

/** Aggregated model request failure metrics for the selected range. */
export interface UsageDashboardErrors {
  totalRequests: number;
  totalFailed: number;
  /** totalFailed / totalRequests in [0, 1]. */
  errorRate: number;
  byReason: UsageDashboardErrorReason[];
  daily: UsageDashboardErrorDay[];
  byModel: UsageDashboardErrorModel[];
}

export interface UsageDashboard {
  generatedAt: string;
  /** The range these totals cover; the heatmap below is always ~6 months. */
  range: TimeRange;
  /** Explicit local day selected instead of the default today. */
  date?: string;
  hourly?: UsageHourly;
  summary: UsageDashboardTotals;
  /** Per-model token share for the range, sorted by tokens desc. */
  models: UsageModelShare[];
  /** Skill invocations for the range, sorted by count desc. */
  skills: UsageSkillCall[];
  /** Per-day tokens + sessions across the range window (continuous axis). */
  daily: UsageDailyPoint[];
  /** Last 30 local days in ascending order, always ending today. */
  recentDaily?: UsageDailyPoint[];
  /** Per-day cells keyed by local `YYYY-MM-DD`, trailing `heatmapDays`. */
  heatmap: Record<string, UsageHeatmapDay>;
  heatmapDays: number;
  /** Aggregated model failure breakdown for the selected range. */
  errors?: UsageDashboardErrors;
  /** Active observed rate-limit / quota windows, omitted when none are active. */
  quotaWindows?: UsageQuotaWindow[];
}

export interface LoadUsageDashboardOptions {
  /** Aggregation window for the summary totals. Defaults to `today`. */
  range?: TimeRange;
  /** Validated local YYYY-MM-DD for a single-day (`today`) query. */
  date?: string;
  /** Trailing days covered by the heatmap. Defaults to ~6 months. */
  heatmapDays?: number;
}

/**
 * A model's token total: the reported total, or the component sum for records
 * that predate it. Shared so every usage surface applies the same fallback.
 */
export function modelTokens(m: {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
}): number {
  return m.totalTokens || m.inputTokens + m.outputTokens + m.thoughtsTokens;
}

/** The local calendar day an epoch-ms instant falls on, as `YYYY-MM-DD`. */
export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Local day -> model -> counters. Every token-bearing output derives from it. */
export type UsageDayModelTable = TokenUsageDailyByModel;

function isActiveSessionRecord(
  record: UsageSummaryRecord,
  activeSessionRecord?: UsageSummaryRecord,
): boolean {
  if (!activeSessionRecord) return false;
  if (record === activeSessionRecord) return true;
  const ids = activeSessionRecord.requestExecutionIds;
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    record.sessionId === activeSessionRecord.sessionId &&
    record.project === activeSessionRecord.project &&
    record.requestExecutionIds?.length === ids.length &&
    ids.every((id) => record.requestExecutionIds?.includes(id))
  );
}

const ROOT_ASSIGNMENT_STAT_CONCURRENCY = 16;

function boundedChoiceSums(
  choiceGroups: ReadonlyArray<readonly number[]>,
  initialSum: number,
  maxSum: number,
  maxStates: number,
  stopAtTarget?: number,
): Set<number> {
  let reachable = new Set<number>([initialSum]);
  for (const choices of choiceGroups) {
    const next = new Set<number>();
    // Iterate choices outside reachable states so the primary branch (e.g. +0
    // for optional terms) preserves every existing state before spending budget
    // on newly added sums.
    for (const choice of choices) {
      for (const current of reachable) {
        const candidate = current + choice;
        if (stopAtTarget !== undefined && candidate === stopAtTarget) {
          return new Set<number>([stopAtTarget]);
        }
        if (candidate <= maxSum && next.size < maxStates) {
          next.add(candidate);
        }
      }
    }
    reachable = next;
    if (reachable.size === 0) break;
  }
  return reachable;
}

function canFormSubsetSum(values: readonly number[], target: number): boolean {
  if (target === 0) return true;
  if (target < 0 || values.length === 0) return false;
  let sum = 0;
  for (const value of values) sum += value;
  if (target > sum) return false;
  if (target === sum) return true;
  if (values.length > 64) return false;
  const choiceGroups = values
    .filter((value) => value > 0 && value <= target)
    .map((value) => [0, value] as const);
  return boundedChoiceSums(choiceGroups, 0, target, 4096, target).has(target);
}

function partialLiveModelUsage(
  record: UsageSummaryRecord,
  model: string,
  metrics: UsageSummaryRecord['models'][string],
  ledgerDaily?: TokenUsageDailyByModel,
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageSummaryRecord['models'][string] | undefined {
  const expectedIds = successfulRequestIds(record, record);
  const errors = metrics.errors ?? 0;
  const totalLatencyMs = metrics.totalLatencyMs ?? 0;
  if (
    !expectedIds?.length ||
    !Number.isFinite(metrics.requests) ||
    !Number.isFinite(metrics.inputTokens) ||
    !Number.isFinite(metrics.outputTokens) ||
    !Number.isFinite(metrics.cachedTokens) ||
    !Number.isFinite(metrics.thoughtsTokens) ||
    !Number.isFinite(metrics.totalTokens) ||
    !Number.isFinite(errors) ||
    !Number.isFinite(totalLatencyMs) ||
    metrics.requests < 0 ||
    metrics.inputTokens < 0 ||
    metrics.outputTokens < 0 ||
    metrics.cachedTokens < 0 ||
    metrics.thoughtsTokens < 0 ||
    metrics.totalTokens < 0 ||
    errors < 0 ||
    totalLatencyMs < 0
  ) {
    return undefined;
  }
  if (new Set(expectedIds).size !== expectedIds.length) return undefined;
  const tables = [
    ...(scopedEvidenceDaily ? [scopedEvidenceDaily] : []),
    ...(ledgerDaily ? [ledgerDaily] : []),
    ...(runtimeScopes?.map((scope) => scope.ledgerDaily) ?? []),
  ].filter(isCompleteLedgerExecutionEvidence);
  const claimed = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
    latency: 0,
  };
  const cacheOnlyInputs: number[] = [];
  let cacheOnlyInputSum = 0;
  const synthesizedTotals: number[] = [];
  const claimedRows: TokenUsageRecord[] = [];
  let claimedExtraThoughts = 0;
  let allOutputIncludesThoughts = true;
  for (const id of expectedIds) {
    const responses = new Map<string, TokenUsageRecord>();
    for (const table of tables) {
      for (const day of table.keys()) {
        const bucket = getLedgerBucketEvidence(table, day, model);
        const fingerprints = bucket.fingerprints.get(record.sessionId)?.get(id);
        const row = bucket.rows.get(record.sessionId)?.get(id);
        if (!row) continue;
        if (fingerprints?.size !== 1) return undefined;
        responses.set(fingerprints.values().next().value!, row);
      }
    }
    if (responses.size === 0) continue;
    if (responses.size > 1) return undefined;
    const row = [...responses.values()][0]!;
    if (row.model !== model) continue;
    // Live metrics keep raw candidates output and thoughts separately; deduct
    // raw row fields rather than normalized display output.
    claimedRows.push(row);
    claimed.requests += 1;
    claimed.inputTokens += row.inputTokens;
    claimed.outputTokens += row.outputTokens;
    claimed.cachedTokens += row.cachedTokens;
    claimed.thoughtsTokens += row.thoughtsTokens;
    claimed.totalTokens += row.totalTokens;
    claimed.latency += row.apiDurationMs ?? 0;
    if (outputIncludesThoughts(row.authType)) {
      claimedExtraThoughts += row.thoughtsTokens;
    } else {
      allOutputIncludesThoughts = false;
    }
    if (row.cachedTokens > 0 && row.inputTokens === row.cachedTokens) {
      cacheOnlyInputs.push(row.cachedTokens);
      cacheOnlyInputSum += row.cachedTokens;
    }
    const providerCoherent =
      row.inputTokens +
      row.outputTokens +
      (outputIncludesThoughts(row.authType) ? 0 : row.thoughtsTokens);
    if (row.totalTokens === providerCoherent) {
      synthesizedTotals.push(row.totalTokens);
    }
  }
  const successfulCount = metrics.requests - errors;
  if (
    claimed.requests === 0 ||
    claimed.requests > successfulCount ||
    claimed.outputTokens > metrics.outputTokens ||
    claimed.cachedTokens > metrics.cachedTokens ||
    claimed.thoughtsTokens > metrics.thoughtsTokens ||
    claimed.latency > totalLatencyMs
  ) {
    return undefined;
  }
  const remRequests = metrics.requests - claimed.requests;
  const remSuccesses = successfulCount - claimed.requests;
  const remOutput = metrics.outputTokens - claimed.outputTokens;
  const remThoughts = metrics.thoughtsTokens - claimed.thoughtsTokens;
  const remCached = metrics.cachedTokens - claimed.cachedTokens;
  if (remSuccesses === 0) {
    if (!tokensCanMatchEquivalentResponses(metrics, claimedRows)) {
      return undefined;
    }
    return {
      ...metrics,
      requests: remRequests,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 0,
      totalLatencyMs: remRequests === 0 ? 0 : totalLatencyMs - claimed.latency,
    };
  }
  if (
    metrics.totalTokens === 0 &&
    synthesizedTotals.length !== claimed.requests
  ) {
    return undefined;
  }

  const nonCacheOnlyInput = claimed.inputTokens - cacheOnlyInputSum;
  if (nonCacheOnlyInput > metrics.inputTokens) return undefined;
  const directRem = metrics.totalTokens - claimed.totalTokens;
  const componentFallbackTotal =
    metrics.inputTokens + metrics.outputTokens + metrics.thoughtsTokens;

  // Build candidate deducted inputs: full claimed, non-cache-only, and when
  // cache-only rows are few, any reachable subset sum <= metrics.inputTokens.
  const candidateInputSet = new Set<number>();
  if (claimed.inputTokens <= metrics.inputTokens) {
    candidateInputSet.add(claimed.inputTokens);
  }
  candidateInputSet.add(nonCacheOnlyInput);
  if (cacheOnlyInputs.length > 1 && cacheOnlyInputs.length <= 16) {
    const choiceGroups = cacheOnlyInputs.map((value) => [0, value] as const);
    for (const sum of boundedChoiceSums(
      choiceGroups,
      nonCacheOnlyInput,
      metrics.inputTokens,
      256,
    )) {
      candidateInputSet.add(sum);
    }
  }
  // For a single unpersisted successful response, 0 < remInput < remCached is impossible.
  const candidateInputs = [...candidateInputSet].filter((candidateInput) => {
    const remInput = metrics.inputTokens - candidateInput;
    return !(remSuccesses === 1 && remInput > 0 && remInput < remCached);
  });
  if (candidateInputs.length === 0) return undefined;

  const remBounds = (remInput: number) => {
    const effectiveSingleInput =
      remSuccesses === 1 && remInput === 0 && remCached > 0
        ? remCached
        : remInput;
    const remMin = effectiveSingleInput + remOutput;
    const remExpectedMax = allOutputIncludesThoughts
      ? remMin
      : remMin + remThoughts;
    const remNoExtraMax =
      remSuccesses === 1
        ? remMin + remThoughts
        : remInput + remCached + remOutput + remThoughts;
    return { remMin, remExpectedMax, remNoExtraMax };
  };

  // Pass 1: tight provider-consistent match (no extra thoughts slack on OpenAI).
  // Pass 2: full coherent band [remMin, remNoExtraMax] (no dead zone) or exact
  //         componentFallbackTotal algebraic match when all totals were omitted.
  const matchStrictTotal = (
    candidateInput: number,
    tightOnly: boolean,
  ): number | undefined => {
    const remInput = metrics.inputTokens - candidateInput;
    const { remMin, remExpectedMax, remNoExtraMax } = remBounds(remInput);
    if (metrics.totalTokens === 0) return 0;
    if (tightOnly) {
      return directRem >= remMin && directRem <= remExpectedMax
        ? directRem
        : undefined;
    }
    if (directRem >= remMin && directRem <= remNoExtraMax) {
      return directRem;
    }
    const inputDelta = claimed.inputTokens - candidateInput;
    if (
      synthesizedTotals.length === claimed.requests &&
      metrics.totalTokens === componentFallbackTotal &&
      directRem ===
        remInput + remOutput + remThoughts + claimedExtraThoughts - inputDelta
    ) {
      return remExpectedMax;
    }
    return undefined;
  };

  // Pass 3: persisted rows omitted total_token_count (0 in live metrics).
  const matchOmittedTotal = (candidateInput: number): number | undefined => {
    if (synthesizedTotals.length === 0 || metrics.totalTokens === 0) {
      return undefined;
    }
    const remInput = metrics.inputTokens - candidateInput;
    const { remMin, remNoExtraMax } = remBounds(remInput);
    const remWithCacheMin =
      remSuccesses === 1 ? remMin : remInput + remCached + remOutput;
    const candidates = [
      ...new Set([
        remMin - directRem,
        remMin + remThoughts - directRem,
        remWithCacheMin - directRem,
        remNoExtraMax - directRem,
      ]),
    ];
    const matchedOmitted = candidates.find(
      (target) => target > 0 && canFormSubsetSum(synthesizedTotals, target),
    );
    return matchedOmitted !== undefined
      ? directRem + matchedOmitted
      : undefined;
  };

  let deductedInput: number | undefined;
  let remTotal: number | undefined;
  for (const candidateInput of candidateInputs) {
    const resolved = matchStrictTotal(candidateInput, true);
    if (resolved !== undefined) {
      deductedInput = candidateInput;
      remTotal = resolved;
      break;
    }
  }
  if (deductedInput === undefined) {
    for (const candidateInput of candidateInputs) {
      const resolved = matchStrictTotal(candidateInput, false);
      if (resolved !== undefined) {
        deductedInput = candidateInput;
        remTotal = resolved;
        break;
      }
    }
  }
  if (deductedInput === undefined) {
    for (const candidateInput of candidateInputs) {
      const resolved = matchOmittedTotal(candidateInput);
      if (resolved !== undefined) {
        deductedInput = candidateInput;
        remTotal = resolved;
        break;
      }
    }
  }
  // Pass 4: direct fallback only for unpersisted omitted total (directRem === 0)
  // or unpersisted extra total (directRem > remNoExtraMax); never 0 < directRem < remMin.
  if (deductedInput === undefined) {
    const eligible = candidateInputs.filter((candidateInput) => {
      const remInput = metrics.inputTokens - candidateInput;
      const { remNoExtraMax } = remBounds(remInput);
      return directRem === 0 || directRem > remNoExtraMax;
    });
    if (eligible.length === 1) {
      deductedInput = eligible[0]!;
      remTotal = directRem;
    } else if (eligible.length > 1 && eligible.includes(claimed.inputTokens)) {
      deductedInput = claimed.inputTokens;
      remTotal = directRem;
    }
  }
  if (deductedInput === undefined || remTotal === undefined) {
    return undefined;
  }
  const remInput = metrics.inputTokens - deductedInput;
  return {
    ...metrics,
    requests: remRequests,
    inputTokens: remInput,
    outputTokens: remOutput,
    cachedTokens: remCached,
    thoughtsTokens: remThoughts,
    totalTokens: remTotal,
    totalLatencyMs: totalLatencyMs - claimed.latency,
  };
}

function successfulRequestIds(
  record: UsageSummaryRecord,
  activeSessionRecord?: UsageSummaryRecord,
): readonly string[] | undefined {
  const direct = record.successfulRequestExecutionIds;
  if (direct !== undefined) {
    if (
      !Array.isArray(direct) ||
      !direct.every((id) => typeof id === 'string' && id.length > 0) ||
      !Array.isArray(record.requestExecutionIds) ||
      !record.requestExecutionIds.every(
        (id) => typeof id === 'string' && id.length > 0,
      )
    ) {
      return undefined;
    }
    const requestIds = new Set(record.requestExecutionIds);
    return direct.every((id) => requestIds.has(id)) ? direct : undefined;
  }
  if (
    !isActiveSessionRecord(record, activeSessionRecord) ||
    !Array.isArray(record.requestExecutionIds) ||
    !record.requestExecutionIds.every(
      (id) => typeof id === 'string' && id.length > 0,
    ) ||
    !Object.values(record.models).every((model) => (model?.errors ?? 0) === 0)
  ) {
    return undefined;
  }
  return record.requestExecutionIds;
}

function canMatchPerRowTotal(
  rows: readonly TokenUsageRecord[],
  targetTotal: number,
  inputDelta: number,
): boolean {
  let ledgerTotal = 0;
  let allCoherent = true;
  let maxExtraThoughts = 0;
  const perRowChoices: Array<readonly number[]> = [];
  for (const row of rows) {
    ledgerTotal += row.totalTokens;
    const extraThoughts = outputIncludesThoughts(row.authType)
      ? row.thoughtsTokens
      : 0;
    const providerCoherent =
      row.inputTokens +
      row.outputTokens +
      (outputIncludesThoughts(row.authType) ? 0 : row.thoughtsTokens);
    if (row.totalTokens !== providerCoherent) {
      allCoherent = false;
      perRowChoices.push([row.totalTokens]);
      continue;
    }
    maxExtraThoughts += extraThoughts;
    perRowChoices.push(row.totalTokens === 0 ? [0] : [row.totalTokens, 0]);
  }
  if (targetTotal === ledgerTotal) return true;
  if (allCoherent) {
    if (
      targetTotal === 0 ||
      targetTotal === ledgerTotal + maxExtraThoughts - inputDelta
    ) {
      return true;
    }
  }
  if (rows.length > 64) return false;
  return boundedChoiceSums(perRowChoices, 0, targetTotal, 4096).has(
    targetTotal,
  );
}

function tokensCanMatchEquivalentResponses(
  metrics: UsageSummaryRecord['models'][string],
  rows: readonly TokenUsageRecord[],
): boolean {
  const ledger = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
  };
  const cacheOnlyInputs: number[] = [];
  for (const row of rows) {
    ledger.inputTokens += row.inputTokens;
    ledger.outputTokens += row.outputTokens;
    ledger.cachedTokens += row.cachedTokens;
    ledger.thoughtsTokens += row.thoughtsTokens;
    ledger.totalTokens += row.totalTokens;
    if (row.cachedTokens > 0 && row.inputTokens === row.cachedTokens) {
      cacheOnlyInputs.push(row.cachedTokens);
    }
  }
  if (
    ledger.outputTokens !== metrics.outputTokens ||
    ledger.cachedTokens !== metrics.cachedTokens ||
    ledger.thoughtsTokens !== metrics.thoughtsTokens
  ) {
    return false;
  }
  const inputDelta = ledger.inputTokens - metrics.inputTokens;
  if (!canFormSubsetSum(cacheOnlyInputs, inputDelta)) {
    return false;
  }
  return canMatchPerRowTotal(rows, metrics.totalTokens, inputDelta);
}

function identifiedLedgerModels(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  allowRebuild = false,
  activeSessionRecord?: UsageSummaryRecord,
): ReadonlySet<string> | undefined {
  const successfulIds = successfulRequestIds(record, activeSessionRecord);
  if (
    record.runScoped !== true &&
    !(allowRebuild && record.transcriptRebuild === true)
  )
    return undefined;
  if (!successfulIds?.length || !identifiedConsumptionKey(record)) {
    return undefined;
  }
  const expectedIds = new Set(successfulIds);
  if (expectedIds.size !== successfulIds.length) return undefined;

  let expectedSuccesses = 0;
  for (const metrics of Object.values(record.models)) {
    const successes = metrics.requests - (metrics.errors ?? 0);
    if (successes < 0) return undefined;
    expectedSuccesses += successes;
  }
  if (expectedSuccesses !== expectedIds.size) return undefined;

  const candidateFingerprints = new Map(
    [...expectedIds].map((id) => [id, new Set<string>()] as const),
  );
  const matchedByModel = new Map<string, Set<string>>();
  const matchedRowsByModel = new Map<string, Map<string, TokenUsageRecord>>();
  for (const day of sortedLedgerDays ?? [...ledgerDaily.keys()].sort()) {
    for (const model of ledgerDaily.get(day)?.keys() ?? []) {
      if (!Object.hasOwn(record.models, model)) continue;
      const sessionIds = getLedgerSessionIds(ledgerDaily, day, model);
      if (!sessionIds?.has(record.sessionId)) continue;
      const evidence = getLedgerBucketEvidence(ledgerDaily, day, model);
      const byExecution = evidence.fingerprints.get(record.sessionId);
      if (!byExecution) continue;
      const rowsByExecution = evidence.rows.get(record.sessionId);
      const matchedRows =
        matchedRowsByModel.get(model) ?? new Map<string, TokenUsageRecord>();
      matchedRowsByModel.set(model, matchedRows);
      for (const id of candidateFingerprints.keys()) {
        const fingerprints = byExecution.get(id);
        if (fingerprints && fingerprints.size > 0) {
          const row = rowsByExecution?.get(id);
          if (row) matchedRows.set(id, row);
          for (const fingerprint of fingerprints) {
            candidateFingerprints.get(id)!.add(fingerprint);
          }
          const matched = matchedByModel.get(model) ?? new Set<string>();
          matched.add(id);
          matchedByModel.set(model, matched);
        }
      }
    }
  }
  for (const fingerprints of candidateFingerprints.values()) {
    if (fingerprints.size !== 1) return undefined;
  }

  for (const [model, metrics] of Object.entries(record.models)) {
    const successes = metrics.requests - (metrics.errors ?? 0);
    if ((matchedByModel.get(model)?.size ?? 0) !== successes) {
      return undefined;
    }
    if (
      !tokensCanMatchEquivalentResponses(metrics, [
        ...(matchedRowsByModel.get(model)?.values() ?? []),
      ])
    ) {
      return undefined;
    }
  }
  return new Set(matchedByModel.keys());
}

function hasScopedExecutionEvidence(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel,
  model: string,
  scopedEvidenceDaily: TokenUsageDailyByModel | undefined,
  sortedLedgerDays?: readonly string[],
  scopedLedgerDays?: readonly string[],
): boolean {
  for (const table of [ledgerDaily, scopedEvidenceDaily]) {
    if (!table || !isCompleteLedgerExecutionEvidence(table)) continue;
    const days =
      table === scopedEvidenceDaily
        ? (scopedLedgerDays ?? sortedLedgerDays ?? [...table.keys()].sort())
        : (sortedLedgerDays ?? [...table.keys()].sort());
    for (const day of days) {
      const byExecution = getLedgerIdentityEvidence(table, day, model).get(
        record.sessionId,
      );
      if (byExecution && byExecution.size > 0) return true;
    }
  }
  return false;
}

function ledgerCoversModel(
  record: UsageSummaryRecord,
  model: string,
  ledgerDaily: TokenUsageDailyByModel | undefined,
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  scopedLedgerDays?: readonly string[],
  activeSessionRecord?: UsageSummaryRecord,
  runtimeScopes?: readonly UsageDashboardSources[],
  sessionServices?: Map<string, SessionService>,
): boolean {
  if (!ledgerDaily) return false;
  const hasCompleteEvidence =
    isCompleteLedgerExecutionEvidence(ledgerDaily) &&
    (!scopedEvidenceDaily ||
      isCompleteLedgerExecutionEvidence(scopedEvidenceDaily));
  const scope = transcriptScopesByLedger.get(ledgerDaily);
  const scopedModels =
    scopedEvidenceDaily &&
    isCompleteLedgerExecutionEvidence(scopedEvidenceDaily) &&
    (isActiveSessionRecord(record, activeSessionRecord) ||
      uniqueProject(record, scopedProjectKeys.get(scopedEvidenceDaily)) ===
        true)
      ? identifiedLedgerModels(
          record,
          scopedEvidenceDaily,
          scopedLedgerDays ??
            sortedLedgerDays ??
            [
              ...new Set([
                ...ledgerDaily.keys(),
                ...scopedEvidenceDaily.keys(),
              ]),
            ].sort(),
          true,
          activeSessionRecord,
        )
      : undefined;
  const identifiedModels =
    isCompleteLedgerExecutionEvidence(ledgerDaily) &&
    (isActiveSessionRecord(record, activeSessionRecord) ||
      uniqueProject(record, scope?.projectKeysBySession) !== false)
      ? identifiedLedgerModels(
          record,
          ledgerDaily,
          sortedLedgerDays,
          transcriptScopesByLedger.has(ledgerDaily),
          activeSessionRecord,
        )
      : undefined;
  if (scopedModels?.has(model)) return true;
  if (identifiedModels) return identifiedModels.has(model);
  const completeRuntimeScopes = runtimeScopes?.filter((s) =>
    isCompleteLedgerExecutionEvidence(s.ledgerDaily),
  );
  if (completeRuntimeScopes && completeRuntimeScopes.length > 0) {
    const successfulIds = new Set(
      successfulRequestIds(record, activeSessionRecord) ?? [],
    );
    const responseFingerprints = new Map<string, Set<string>>();
    for (const scope of completeRuntimeScopes) {
      for (const day of scope.ledgerDaily.keys()) {
        for (const row of getTokenUsageExecutionRecords(
          scope.ledgerDaily,
          day,
          model,
        ) ?? []) {
          if (
            row.sessionId !== record.sessionId ||
            !row.executionId ||
            !successfulIds.has(row.executionId)
          ) {
            continue;
          }
          const fingerprints =
            responseFingerprints.get(row.executionId) ?? new Set<string>();
          fingerprints.add(scopedLedgerFingerprint(row)!);
          responseFingerprints.set(row.executionId, fingerprints);
        }
      }
    }
    if (
      [...responseFingerprints.values()].some(
        (fingerprints) => fingerprints.size > 1,
      )
    ) {
      return false;
    }
    for (const scope of completeRuntimeScopes) {
      if (
        !isActiveSessionRecord(record, activeSessionRecord) &&
        uniqueProject(
          record,
          getTranscriptScope(scope.records)?.projectKeysBySession,
        ) === false
      ) {
        continue;
      }
      const models = identifiedLedgerModels(
        record,
        scope.ledgerDaily,
        [
          ...new Set([
            ...(sortedLedgerDays ?? [...ledgerDaily.keys()]),
            ...scope.ledgerDaily.keys(),
          ]),
        ].sort(),
        true,
        activeSessionRecord,
      );
      if (models?.has(model)) return true;
    }
  }
  if (isActiveSessionRecord(record, activeSessionRecord)) {
    if (successfulRequestIds(record, activeSessionRecord) === undefined) {
      return false;
    }
    if (Array.isArray(record.requestExecutionIds)) {
      const persistedIds = new Set<string>();
      for (const table of [
        ...(scopedEvidenceDaily ? [scopedEvidenceDaily] : []),
        ledgerDaily,
        ...(runtimeScopes?.map((scope) => scope.ledgerDaily) ?? []),
      ]) {
        if (!isCompleteLedgerExecutionEvidence(table)) continue;
        for (const [day, models] of table) {
          for (const model of models.keys()) {
            for (const row of getTokenUsageExecutionRecords(
              table,
              day,
              model,
            ) ?? []) {
              if (row.sessionId === record.sessionId && row.executionId) {
                persistedIds.add(row.executionId);
              }
            }
          }
        }
      }
      if (
        record.requestExecutionIds.some(
          (id) =>
            typeof id === 'string' && id.length > 0 && !persistedIds.has(id),
        )
      ) {
        return false;
      }
    }
  }
  const startDay = localDateKey(record.startTime);
  const endDay = localDateKey(record.timestamp);

  // Raw legacy tables without scope retain their compatibility fallback.
  if (
    (hasCompleteEvidence ||
      (completeRuntimeScopes !== undefined &&
        completeRuntimeScopes.length > 0)) &&
    (record.runScoped === true || record.transcriptRebuild === true) &&
    record.models[model]?.requests > 0 &&
    record.successfulRequestExecutionIds !== undefined &&
    transcriptScopesByLedger.has(ledgerDaily) &&
    (hasScopedExecutionEvidence(
      record,
      ledgerDaily,
      model,
      scopedEvidenceDaily,
      sortedLedgerDays,
      scopedLedgerDays,
    ) ||
      completeRuntimeScopes?.some((scope) =>
        hasScopedExecutionEvidence(
          record,
          scope.ledgerDaily,
          model,
          undefined,
          [
            ...new Set([
              ...(sortedLedgerDays ?? [...ledgerDaily.keys()]),
              ...scope.ledgerDaily.keys(),
            ]),
          ].sort(),
        ),
      ))
  ) {
    return false;
  }

  for (const day of sortedLedgerDays ?? [...ledgerDaily.keys()].sort()) {
    if (day > endDay) return false;
    if (day < startDay || !ledgerDaily.get(day)?.has(model)) continue;
    if (
      hasRequestExecutionIds(record) &&
      getTokenUsageUnidentifiedSessionIds(ledgerDaily, day, model)?.has(
        record.sessionId,
      )
    ) {
      return false;
    }
    const sessionIds = getLedgerSessionIds(ledgerDaily, day, model);
    if (sessionIds && !sessionIds.has(record.sessionId)) continue;
    if (scope) {
      const projects = scope.projectKeysBySession?.get(record.sessionId);
      if (
        !isActiveSessionRecord(record, activeSessionRecord) &&
        projects &&
        (projects.size !== 1 || !projects.has(record.project))
      ) {
        return false;
      }
      const transcripts = scope.pathsBySessionId.get(record.sessionId);
      if (transcripts && transcripts.size > 1) return false;
      if (record.runScoped === true || record.transcriptRebuild === true) {
        try {
          const matchesProjectTranscript = (project: string): boolean => {
            const serviceKey = `${scope.root}\0${project}`;
            let sessionService = sessionServices?.get(serviceKey);
            if (!sessionService) {
              sessionService = new SessionService(project, {
                runtimeBaseDir: scope.root,
              });
              sessionServices?.set(serviceKey, sessionService);
            }
            const activePath = sessionService.getSessionTranscriptPath(
              record.sessionId,
            );
            if (transcripts?.has(activePath)) return true;
            const archivedPath = path.join(
              sessionService.getChatsDirForArchiveState('archived'),
              `${record.sessionId}.jsonl`,
            );
            return transcripts?.has(archivedPath) === true;
          };
          if (
            transcripts?.size !== 1 ||
            (!matchesProjectTranscript(record.project) &&
              !worktreeAncestorProjects(record.project).some(
                matchesProjectTranscript,
              ))
          ) {
            return false;
          }
        } catch {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * Whether every positive-count model in a record has ledger coverage in its
 * span. A full-window comparison must not treat a different model's ledger as
 * coverage for this record. Where session evidence is available, the match
 * must also refer to this session rather than another runtime's activity.
 * `sortedLedgerDays` lets callers processing many records share one sort.
 */
export function recordTouchesLedgerDays(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel | undefined,
  sortedLedgerDays?: readonly string[],
  activeSessionRecord?: UsageSummaryRecord,
): boolean {
  if (!record.models) return false;
  const models = Object.entries(record.models).filter(
    ([, model]) =>
      model.requests > 0 ||
      model.inputTokens > 0 ||
      model.outputTokens > 0 ||
      model.cachedTokens > 0 ||
      model.thoughtsTokens > 0 ||
      model.totalTokens > 0 ||
      (model.totalLatencyMs ?? 0) > 0,
  );
  return (
    models.length > 0 &&
    models.every(([model]) =>
      ledgerCoversModel(
        record,
        model,
        ledgerDaily,
        undefined,
        sortedLedgerDays,
        undefined,
        activeSessionRecord,
      ),
    )
  );
}

/**
 * The shared accounting table for every cross-session usage surface: session
 * records bucketed by the day the session ended, with covered model/session
 * entries replaced by the ledger's counters rather than replacing entire days.
 *
 * A model from one run is omitted only where it is actually covered by the
 * ledger, so the shared request is not added twice. Uncovered models and
 * sessions remain, including when only part of a record has coverage. Ledger
 * days are then summed with the remaining record rows rather than replacing an
 * entire day and deleting those genuine unmatched costs.
 */
export function buildUsageDayTable(
  records: UsageSummaryRecord[],
  ledgerDaily?: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  activeSessionRecord?: UsageSummaryRecord,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageDayModelTable {
  const table: UsageDayModelTable = new Map();
  const sessionServices = new Map<string, SessionService>();
  // The caller may share this sorted array with other record span checks.
  const ledgerDays =
    sortedLedgerDays ?? (ledgerDaily ? [...ledgerDaily.keys()].sort() : []);
  const scopedLedgerDays = scopedEvidenceDaily
    ? [...new Set([...ledgerDays, ...scopedEvidenceDaily.keys()])].sort()
    : ledgerDays;
  for (const r of records) {
    if (!r.models) continue;
    const day = localDateKey(r.timestamp);
    for (const [model, m] of Object.entries(r.models)) {
      if (
        ledgerCoversModel(
          r,
          model,
          ledgerDaily,
          scopedEvidenceDaily,
          ledgerDays,
          scopedLedgerDays,
          activeSessionRecord,
          runtimeScopes,
          sessionServices,
        )
      )
        continue;
      const remaining = isActiveSessionRecord(r, activeSessionRecord)
        ? (partialLiveModelUsage(
            r,
            model,
            m,
            ledgerDaily,
            scopedEvidenceDaily,
            runtimeScopes,
          ) ?? m)
        : m;
      if (
        remaining.requests === 0 &&
        remaining.inputTokens === 0 &&
        remaining.outputTokens === 0 &&
        remaining.cachedTokens === 0 &&
        remaining.thoughtsTokens === 0 &&
        remaining.totalTokens === 0 &&
        (remaining.totalLatencyMs ?? 0) === 0
      ) {
        continue;
      }
      let byModel = table.get(day);
      if (!byModel) {
        byModel = new Map();
        table.set(day, byModel);
      }
      const totals = byModel.get(model) ?? emptyDayModelTotals();
      totals.requests += remaining.requests;
      totals.inputTokens += remaining.inputTokens;
      totals.outputTokens += remaining.outputTokens;
      totals.cachedTokens += remaining.cachedTokens;
      totals.thoughtsTokens += remaining.thoughtsTokens;
      totals.totalTokens += modelTokens(remaining);
      totals.apiDurationMs += remaining.totalLatencyMs ?? 0;
      byModel.set(model, totals);
    }
  }
  if (ledgerDaily) {
    for (const [day, byModel] of ledgerDaily) {
      const targetModels = table.get(day) ?? new Map();
      table.set(day, targetModels);
      for (const [model, totals] of byModel) {
        const existing = targetModels.get(model);
        if (!existing) {
          targetModels.set(model, { ...totals });
          continue;
        }
        existing.requests += totals.requests;
        existing.inputTokens += totals.inputTokens;
        existing.outputTokens += totals.outputTokens;
        existing.cachedTokens += totals.cachedTokens;
        existing.thoughtsTokens += totals.thoughtsTokens;
        existing.totalTokens += totals.totalTokens;
        existing.apiDurationMs += totals.apiDurationMs;
      }
    }
  }
  for (const record of records) {
    if (!record.models) continue;
    const day = localDateKey(record.timestamp);
    for (const [model, metrics] of Object.entries(record.models)) {
      if (
        !metrics.errors ||
        !ledgerCoversModel(
          record,
          model,
          ledgerDaily,
          scopedEvidenceDaily,
          ledgerDays,
          scopedLedgerDays,
          activeSessionRecord,
          runtimeScopes,
          sessionServices,
        )
      ) {
        continue;
      }
      let byModel = table.get(day);
      if (!byModel) {
        byModel = new Map();
        table.set(day, byModel);
      }
      const totals = byModel.get(model) ?? emptyDayModelTotals();
      totals.requests += metrics.errors;
      // Failure latency has session-record granularity, like duration.
      totals.apiDurationMs += metrics.errorLatencyMs ?? 0;
      byModel.set(model, totals);
    }
  }
  return table;
}

function emptyDayModelTotals(): TokenUsageDayModelTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
    apiDurationMs: 0,
  };
}

function mergeUsageDayModelTables(
  destination: UsageDayModelTable,
  source: UsageDayModelTable,
): void {
  for (const [day, models] of source) {
    const targetModels = destination.get(day) ?? new Map();
    destination.set(day, targetModels);
    for (const [model, totals] of models) {
      const existing = targetModels.get(model);
      if (!existing) {
        targetModels.set(model, { ...totals });
        continue;
      }
      existing.requests += totals.requests;
      existing.inputTokens += totals.inputTokens;
      existing.outputTokens += totals.outputTokens;
      existing.cachedTokens += totals.cachedTokens;
      existing.thoughtsTokens += totals.thoughtsTokens;
      existing.totalTokens += totals.totalTokens;
      existing.apiDurationMs += totals.apiDurationMs;
    }
  }
}

/**
 * Per-model counters summed over the local days in `[startKey, endKey]`. Day
 * buckets cannot be split by hour, so a window selects whole local days.
 */
export function sumUsageWindowByModel(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Map<string, TokenUsageDayModelTotals> {
  const models = new Map<string, TokenUsageDayModelTotals>();
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    for (const [model, m] of byModel) {
      const totals = models.get(model) ?? emptyDayModelTotals();
      totals.requests += m.requests;
      totals.inputTokens += m.inputTokens;
      totals.outputTokens += m.outputTokens;
      totals.cachedTokens += m.cachedTokens;
      totals.thoughtsTokens += m.thoughtsTokens;
      totals.totalTokens += m.totalTokens;
      totals.apiDurationMs += m.apiDurationMs;
      models.set(model, totals);
    }
  }
  return models;
}

function dayTokens(byModel: Map<string, TokenUsageDayModelTotals>): {
  tokens: number;
  input: number;
  cached: number;
} {
  let tokens = 0;
  let input = 0;
  let cached = 0;
  for (const m of byModel.values()) {
    tokens += modelTokens(m);
    input += m.inputTokens;
    cached += m.cachedTokens;
  }
  return { tokens, input, cached };
}

/** Clamp a cached-token share to the 0..1 range promised by the dashboard contract. */
function clampCacheReadRate(rate: number): number {
  return Math.max(0, Math.min(1, rate));
}

function buildHeatmap(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Record<string, UsageHeatmapDay> {
  const heatmap: Record<string, UsageHeatmapDay> = {};
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    const { tokens, input, cached } = dayTokens(byModel);
    heatmap[day] = {
      tokens,
      cacheReadRate: input > 0 ? clampCacheReadRate(cached / input) : 0,
    };
  }
  return heatmap;
}

/** Records whose end day falls in the inclusive local-day window. */
export function filterUsageRecordsByLocalDay(
  records: UsageSummaryRecord[],
  startKey: string,
  endKey: string,
): UsageSummaryRecord[] {
  return records.filter((r) => {
    const day = localDateKey(r.timestamp);
    return day >= startKey && day <= endKey;
  });
}

/**
 * Counts distinct active `sessionId`s across `[startKey, endKey]` by taking
 * the union of non-supplement run records ending in the window and every
 * session recorded in the per-request ledger on days in the window.
 */
export function countActiveSessions(
  records: readonly UsageSummaryRecord[],
  startKey: string,
  endKey: string,
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
  endMs?: number,
): number {
  const sessions = new Set<string>();
  for (const r of records) {
    if (
      r.transcriptSupplement === true ||
      !Number.isFinite(r.timestamp) ||
      (endMs !== undefined && r.timestamp > endMs)
    ) {
      continue;
    }
    const key = localDateKey(r.timestamp);
    if (key < startKey || key > endKey) continue;
    if (r.sessionId) sessions.add(r.sessionId);
  }
  const ledgerSources = runtimeScopes
    ? runtimeScopes.map((scope) => scope.ledgerDaily)
    : ledgerDaily
      ? [ledgerDaily]
      : [];
  for (const ledger of ledgerSources) {
    for (const [day, models] of ledger) {
      if (day < startKey || day > endKey) continue;
      for (const model of models.keys()) {
        const ids = getLedgerSessionIds(ledger, day, model);
        if (!ids) continue;
        for (const id of ids) {
          if (id) sessions.add(id);
        }
      }
    }
  }
  return sessions.size;
}

/**
 * Per-day tokens + active-session counts on a continuous day axis (zero-filled).
 * Each day counts distinct `sessionId`s from ended non-supplement records on
 * that day unioned with ledger-recorded sessions on that day.
 */
function buildDaily(
  table: UsageDayModelTable,
  records: UsageSummaryRecord[],
  startMs: number,
  endMs: number,
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageDailyPoint[] {
  const startKey = localDateKey(startMs);
  const endKey = localDateKey(endMs);
  const sessionsByDay = new Map<string, Set<string>>();
  const addSession = (day: string, sessionId: string) => {
    if (!sessionId || day < startKey || day > endKey) return;
    let bucket = sessionsByDay.get(day);
    if (!bucket) {
      bucket = new Set<string>();
      sessionsByDay.set(day, bucket);
    }
    bucket.add(sessionId);
  };
  for (const r of records) {
    if (
      !Number.isFinite(r.timestamp) ||
      r.timestamp > endMs ||
      r.transcriptSupplement === true
    ) {
      continue;
    }
    addSession(localDateKey(r.timestamp), r.sessionId);
  }
  const ledgerSources = runtimeScopes
    ? runtimeScopes.map((scope) => scope.ledgerDaily)
    : ledgerDaily
      ? [ledgerDaily]
      : [];
  for (const ledger of ledgerSources) {
    for (const [day, models] of ledger) {
      if (day < startKey || day > endKey) continue;
      for (const model of models.keys()) {
        const ids = getLedgerSessionIds(ledger, day, model);
        if (!ids) continue;
        for (const id of ids) addSession(day, id);
      }
    }
  }
  const out: UsageDailyPoint[] = [];
  let cursor = startOfLocalDay(startMs);
  const last = startOfLocalDay(endMs).getTime();
  // Advance by calendar day (DST-safe) rather than fixed ms steps.
  while (cursor.getTime() <= last) {
    const key = localDateKey(cursor.getTime());
    const byModel = table.get(key);
    out.push({
      date: key,
      tokens: byModel ? dayTokens(byModel).tokens : 0,
      sessions: sessionsByDay.get(key)?.size ?? 0,
    });
    cursor = shiftLocalDays(cursor, 1);
  }
  return out;
}

function shiftLocalDays(base: Date, deltaDays: number): Date {
  return new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + deltaDays,
  );
}

function incrementMapCount<K>(
  map: Map<K, number>,
  key: K,
  delta: number,
): void {
  if (delta <= 0) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

function buildUsageDashboardErrors(params: {
  windowRecords: readonly UsageSummaryRecord[];
  errorRecords?: readonly ApiErrorLedgerRecord[];
  table: UsageDayModelTable;
  windowModels: ReadonlyMap<string, TokenUsageDayModelTotals>;
  dailyDates: readonly string[];
  rangeStartKey: string;
  rangeEndKey: string;
  baseRequests: number;
}): UsageDashboardErrors {
  const {
    windowRecords,
    errorRecords,
    table,
    windowModels,
    dailyDates,
    rangeStartKey,
    rangeEndKey,
    baseRequests,
  } = params;

  const ledgerByDayModel = new Map<string, number>();
  const recordByDayModel = new Map<string, number>();
  const reasonCounts = new Map<ModelFailureReason, number>();
  const modelReasons = new Map<string, Map<ModelFailureReason, number>>();

  const addModelReason = (
    model: string,
    reason: ModelFailureReason,
    count: number,
  ) => {
    if (count <= 0) return;
    incrementMapCount(reasonCounts, reason, count);
    let reasons = modelReasons.get(model);
    if (!reasons) {
      reasons = new Map();
      modelReasons.set(model, reasons);
    }
    incrementMapCount(reasons, reason, count);
  };

  if (errorRecords) {
    for (const entry of errorRecords) {
      if (entry.localDate < rangeStartKey || entry.localDate > rangeEndKey) {
        continue;
      }
      const key = `${entry.localDate}\0${entry.model}`;
      incrementMapCount(ledgerByDayModel, key, 1);
      addModelReason(entry.model, entry.failureReason, 1);
    }
  }

  for (const record of windowRecords) {
    if (!record.models) continue;
    const day = localDateKey(record.timestamp);
    for (const [model, metrics] of Object.entries(record.models)) {
      const count = metrics.errors ?? 0;
      if (count <= 0) continue;
      const key = `${day}\0${model}`;
      incrementMapCount(recordByDayModel, key, count);
    }
  }

  const allDayModelKeys = new Set<string>([
    ...ledgerByDayModel.keys(),
    ...recordByDayModel.keys(),
  ]);
  const failedByDay = new Map<string, number>();
  const failedByModel = new Map<string, number>();
  const uncountedByDay = new Map<string, number>();
  const uncountedByModel = new Map<string, number>();
  let totalFailed = 0;
  let totalUncounted = 0;

  for (const key of allDayModelKeys) {
    const sep = key.indexOf('\0');
    const day = key.slice(0, sep);
    const model = key.slice(sep + 1);
    const ledgerCount = ledgerByDayModel.get(key) ?? 0;
    const recordCount = recordByDayModel.get(key) ?? 0;
    const effectiveFailed = Math.max(ledgerCount, recordCount);

    // Reconcile historical session records that predate the API error ledger
    // without double-counting errors already captured in the ledger.
    if (recordCount > ledgerCount) {
      addModelReason(
        model,
        MODEL_FAILURE_REASON_UNKNOWN,
        recordCount - ledgerCount,
      );
    } else if (ledgerCount > recordCount) {
      const extra = ledgerCount - recordCount;
      incrementMapCount(uncountedByDay, day, extra);
      incrementMapCount(uncountedByModel, model, extra);
      totalUncounted += extra;
    }

    incrementMapCount(failedByDay, day, effectiveFailed);
    incrementMapCount(failedByModel, model, effectiveFailed);
    totalFailed += effectiveFailed;
  }

  const totalRequests = Math.max(totalFailed, baseRequests + totalUncounted);
  const errorRate = totalRequests > 0 ? totalFailed / totalRequests : 0;

  const byReason: UsageDashboardErrorReason[] = [...reasonCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => ({
      reason,
      count,
      share: totalFailed > 0 ? count / totalFailed : 0,
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  const daily: UsageDashboardErrorDay[] = dailyDates.map((date) => {
    let dayBaseRequests = 0;
    const dayModels = table.get(date);
    if (dayModels) {
      for (const totals of dayModels.values()) {
        dayBaseRequests += totals.requests;
      }
    }
    const failed = failedByDay.get(date) ?? 0;
    const dayRequests = Math.max(
      failed,
      dayBaseRequests + (uncountedByDay.get(date) ?? 0),
    );
    return {
      date,
      failed,
      requests: dayRequests,
      errorRate: dayRequests > 0 ? failed / dayRequests : 0,
    };
  });

  const byModel: UsageDashboardErrorModel[] = [...failedByModel.entries()]
    .filter(([, failed]) => failed > 0)
    .map(([model, failed]) => {
      const modelRequests = Math.max(
        failed,
        (windowModels.get(model)?.requests ?? 0) +
          (uncountedByModel.get(model) ?? 0),
      );
      const reasons = modelReasons.get(model);
      let topReason: ModelFailureReason = MODEL_FAILURE_REASON_UNKNOWN;
      let topCount = -1;
      if (reasons) {
        for (const [reason, count] of reasons.entries()) {
          if (
            count > topCount ||
            (count === topCount && reason.localeCompare(topReason) < 0)
          ) {
            topReason = reason;
            topCount = count;
          }
        }
      }
      return {
        model,
        failed,
        requests: modelRequests,
        errorRate: modelRequests > 0 ? failed / modelRequests : 0,
        topReason,
      };
    })
    .sort(
      (a, b) =>
        b.failed - a.failed ||
        b.errorRate - a.errorRate ||
        a.model.localeCompare(b.model),
    );

  return {
    totalRequests,
    totalFailed,
    errorRate,
    byReason,
    daily,
    byModel,
  };
}

/**
 * Build the dashboard from already-loaded usage records (pure — no I/O). Split
 * out from {@link loadUsageDashboard} so a caller can load the history once and
 * cheaply re-aggregate across ranges (the Today/7D/30D toggle) rather than
 * re-reading the whole history per range.
 */
export function buildUsageDashboard(
  records: UsageSummaryRecord[],
  options: LoadUsageDashboardOptions = {},
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
  nowDate = new Date(),
  errorRecords?: readonly ApiErrorLedgerRecord[],
  quotaWindows?: readonly UsageQuotaWindow[],
): UsageDashboard {
  const range: TimeRange = options.range ?? 'today';
  const heatmapDays =
    options.heatmapDays && options.heatmapDays > 0
      ? Math.floor(options.heatmapDays)
      : DEFAULT_HEATMAP_DAYS;

  const now = nowDate.getTime();
  const endedRecords = records.filter(
    (record) => record.transcriptSupplement === true || record.timestamp <= now,
  );
  const todayKey = localDateKey(now);
  const rangeStart = getTimeRangeBounds(range, nowDate).start;
  const rangeStartKey = options.date ?? localDateKey(rangeStart.getTime());
  const rangeEndKey = options.date ?? todayKey;
  // These fields only exist on session records, but they use the same whole-day
  // window as the token table rather than a rolling millisecond cut-off.
  const windowRecords = filterUsageRecordsByLocalDay(
    endedRecords,
    rangeStartKey,
    rangeEndKey,
  );
  const report = aggregateUsage(windowRecords, 'all');

  const table: UsageDayModelTable = new Map();
  if (runtimeScopes) {
    const scopedEvidenceDaily = scopedLedgerEvidence(runtimeScopes);
    for (const scope of runtimeScopes) {
      mergeUsageDayModelTables(
        table,
        buildUsageDayTable(
          scope.records,
          scope.ledgerDaily,
          undefined,
          scopedEvidenceDaily,
          undefined,
          runtimeScopes,
        ),
      );
    }
  } else {
    mergeUsageDayModelTables(table, buildUsageDayTable(records, ledgerDaily));
  }
  const windowModels = sumUsageWindowByModel(table, rangeStartKey, rangeEndKey);
  let requests = 0;
  for (const m of windowModels.values()) requests += m.requests;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let thoughtsTokens = 0;
  let totalTokens = 0;
  for (const m of windowModels.values()) {
    inputTokens += m.inputTokens;
    // Providers disagree on whether the output count already carries reasoning,
    // and a usage record has no auth type to consult. The reported total settles
    // it: `outputTokenCount` accepts a total inside the band both conventions
    // allow, so adding thoughtsTokens here would bill reasoning twice.
    outputTokens += outputTokenCount(
      {
        input: m.inputTokens,
        output: m.outputTokens,
        thoughts: m.thoughtsTokens,
        total: m.totalTokens,
      },
      undefined,
    );
    cachedTokens += m.cachedTokens;
    thoughtsTokens += m.thoughtsTokens;
    totalTokens += modelTokens(m);
  }

  const summary: UsageDashboardTotals = {
    totalTokens,
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtsTokens,
    requests,
    sessions: countActiveSessions(
      windowRecords,
      rangeStartKey,
      rangeEndKey,
      ledgerDaily,
      runtimeScopes,
      now,
    ),
    toolCalls: report.tools.totalCalls,
    linesAdded: report.files.linesAdded,
    linesRemoved: report.files.linesRemoved,
    cacheReadRate:
      inputTokens > 0 ? clampCacheReadRate(cachedTokens / inputTokens) : 0,
  };

  const models: UsageModelShare[] = [...windowModels]
    .map(([model, m]) => ({
      model,
      totalTokens: modelTokens(m),
      cacheReadRate:
        m.inputTokens > 0
          ? clampCacheReadRate(m.cachedTokens / m.inputTokens)
          : 0,
      share: totalTokens > 0 ? modelTokens(m) / totalTokens : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const skills: UsageSkillCall[] = report.skills.topSkills.map((s) => ({
    name: s.name,
    count: s.count,
  }));

  const dailyStart = Math.max(
    rangeStart.getTime(),
    shiftLocalDays(nowDate, -(MAX_DAILY_DAYS - 1)).getTime(),
  );
  const recentStart = shiftLocalDays(nowDate, -(RECENT_DAILY_DAYS - 1));
  const series = buildDaily(
    table,
    records,
    Math.min(dailyStart, recentStart.getTime()),
    now,
    ledgerDaily,
    runtimeScopes,
  );
  const recentDaily = series.slice(-RECENT_DAILY_DAYS);
  const daily = options.date
    ? [{ date: options.date, tokens: totalTokens, sessions: summary.sessions }]
    : series.filter((point) => point.date >= rangeStartKey);

  // The heatmap covers the trailing `heatmapDays` (~12 months in the UI),
  // independent of `range`.
  const heatmap = buildHeatmap(
    table,
    localDateKey(shiftLocalDays(nowDate, -(heatmapDays - 1)).getTime()),
    todayKey,
  );

  const errors = buildUsageDashboardErrors({
    windowRecords,
    errorRecords,
    table,
    windowModels,
    dailyDates: daily.map((point) => point.date),
    rangeStartKey,
    rangeEndKey,
    baseRequests: requests,
  });
  const activeQuotaWindows = filterActiveQuotaWindows(quotaWindows, now);

  debugLogger.debug(
    `built dashboard range=${range} records=${records.length} ledgerDays=${ledgerDaily?.size ?? 0} models=${models.length} skills=${skills.length} dailyPoints=${daily.length} errors=${errors.totalFailed} quotaWindows=${activeQuotaWindows.length}`,
  );

  return {
    generatedAt: new Date(now).toISOString(),
    range,
    ...(options.date && { date: options.date }),
    summary,
    models,
    skills,
    daily,
    recentDaily,
    heatmap,
    heatmapDays,
    errors,
    ...(activeQuotaWindows.length > 0
      ? { quotaWindows: activeQuotaWindows }
      : {}),
  };
}

/** The sources the dashboard aggregates, loaded once and cached together. */
export interface UsageDashboardSources {
  records: UsageSummaryRecord[];
  ledgerDaily: TokenUsageDailyByModel;
  runtimeScopes?: readonly UsageDashboardSources[];
  errorRecords?: ApiErrorLedgerRecord[];
  quotaWindows?: UsageQuotaWindow[];
}

/**
 * Loads the ledger for a window, degrading to an empty table when it cannot be
 * read. The loader itself rethrows every non-ENOENT error so a half-read month
 * can never pass as a complete one; the decision to keep the surface usable
 * belongs here, at the composition point. An unreadable ledger then leaves the
 * record-derived attribution in place — the pre-ledger behavior — instead of
 * blanking tiles whose own source loaded fine.
 */
export async function loadLedgerOrEmpty(
  sinceLocalDate: string,
  completedMonthCache?: TokenUsageCompletedMonthCache,
): Promise<TokenUsageDailyByModel> {
  try {
    return await loadTokenUsageDailyByModel(
      sinceLocalDate,
      completedMonthCache,
    );
  } catch (error) {
    debugLogger.warn(
      `usage ledger unreadable, falling back to session-record attribution: ${error}`,
    );
    const empty: TokenUsageDailyByModel = new Map();
    unreadableLedgers.add(empty);
    return empty;
  }
}

const unreadableLedgers = new WeakSet<TokenUsageDailyByModel>();

function collectLedgerRequiredExecutionIdSessions(
  ledgers: Iterable<TokenUsageDailyByModel>,
): Set<string> {
  const required = new Set<string>();
  for (const ledger of ledgers) {
    if (!isCompleteLedgerExecutionEvidence(ledger)) continue;
    for (const [day, models] of ledger) {
      for (const model of models.keys()) {
        const sessionIds = getTokenUsageSessionIds(ledger, day, model);
        if (sessionIds) {
          for (const sid of sessionIds) {
            if (sid) required.add(sid);
          }
        }
      }
    }
  }
  return required;
}

const MIN_COMPLETED_MONTH_CACHE_FILES = 512;
const MAX_COMPLETED_MONTH_CACHE_FILES = 2048;
const MONTHS_PER_ROOT_CACHE_BUDGET = 14;
const dashboardCompletedMonthCache: TokenUsageCompletedMonthCache = new Map();

function trimDashboardCompletedMonthCache(rootCount: number): void {
  const limit = Math.min(
    MAX_COMPLETED_MONTH_CACHE_FILES,
    Math.max(
      MIN_COMPLETED_MONTH_CACHE_FILES,
      rootCount * MONTHS_PER_ROOT_CACHE_BUDGET,
    ),
  );
  pruneCompletedMonthCache(dashboardCompletedMonthCache, limit);
}

/** Test-only: clear cached completed-month ledger aggregates between cases. */
export function _resetDashboardCompletedMonthCacheForTest(): void {
  clearTokenUsageCache(dashboardCompletedMonthCache);
}

export interface LoadUsageDashboardSourcesOptions {
  /**
   * Persist dirty usage-summary disk cache snapshots asynchronously in a
   * serialized per-root queue instead of awaiting disk serialization on the
   * request critical path.
   */
  persistCacheInBackground?: boolean;
}

/**
 * Load both dashboard sources: the session history (for sessions, tool calls,
 * changed lines and skills) and the per-request ledger's per-day counters (for
 * everything token-bearing). Read-only. The session history can be I/O heavy on
 * large histories, so callers should cache the pair and re-run
 * {@link buildUsageDashboard} per range. With an explicit root list, only those
 * known roots are read; an empty list retains the independent global history
 * instead of mixing a coincidental ambient ledger into it. Without the list,
 * the current runtime root is used.
 */
export async function loadUsageDashboardSources(
  ledgerRuntimeBaseDirs?: readonly string[],
  options?: LoadUsageDashboardSourcesOptions,
): Promise<UsageDashboardSources> {
  const readAt = Date.now();
  const sinceLocalDate = localDateKey(readAt - LEDGER_WINDOW_DAYS * MS_PER_DAY);
  const completedMonthCache = dashboardCompletedMonthCache;
  const persistCacheInBackground = options?.persistCacheInBackground ?? false;
  if (!ledgerRuntimeBaseDirs) {
    let ledgerDaily: TokenUsageDailyByModel;
    try {
      ledgerDaily = await loadLedgerOrEmpty(
        sinceLocalDate,
        completedMonthCache,
      );
    } finally {
      trimDashboardCompletedMonthCache(1);
    }
    const requiredExecutionIdSessions =
      collectLedgerRequiredExecutionIdSessions([ledgerDaily]);
    const readDate = new Date(readAt);
    const [records, errorRecords, quotaWindows] = await Promise.all([
      loadUsageHistoryWithLive({
        readAt,
        omitUnneededExecutionIds: true,
        requiredExecutionIdSessions,
        persistCacheInBackground,
      }),
      loadApiErrorLedgerSince(sinceLocalDate, readDate),
      loadActiveQuotaWindows(readDate),
    ]);
    setLedgerTranscriptScope(ledgerDaily, getTranscriptScope(records));
    return { records, ledgerDaily, errorRecords, quotaWindows };
  }

  const ledgerRoots = [
    ...new Set(ledgerRuntimeBaseDirs.map((dir) => path.resolve(dir))),
  ];
  const globalRoot = path.resolve(Storage.getGlobalQwenDir());
  const canonicalize = async (root: string) => {
    let canonical: string;
    try {
      canonical = await fs.promises.realpath(root);
    } catch (error) {
      // Unresolved roots retain their per-root failure and fallback behaviour.
      debugLogger.warn(
        `loadUsageDashboardSources: cannot canonicalize ${root}: ${error}`,
      );
      return { root, key: root };
    }
    const stats = await fs.promises
      .stat(canonical, { bigint: true })
      .catch(() => undefined);
    return {
      root: canonical,
      key: stats?.ino ? `dev-ino:${stats.dev}:${stats.ino}` : canonical,
    };
  };
  const rootsByInput = new Map<string, string>();
  const rootsByIdentity = new Map<string, string>();
  const resolvedRoots = await Promise.all(
    [...new Set([...ledgerRoots, globalRoot])].map(async (input) => ({
      input,
      ...(await canonicalize(input)),
    })),
  );
  for (const { input, root, key } of resolvedRoots) {
    const representative = rootsByIdentity.get(key) ?? root;
    rootsByInput.set(input, representative);
    rootsByIdentity.set(key, representative);
  }
  const historyRoots = [...new Set(rootsByInput.values())];
  const uniqueLedgerRoots = new Set(
    ledgerRoots.map((root) => rootsByInput.get(root)!),
  );
  const canonicalGlobalRoot = rootsByInput.get(globalRoot)!;
  const persisted = await loadPersistedUsageHistory();
  const recordsByRoot = new Map(
    historyRoots.map((root) => [root, [] as UsageSummaryRecord[]]),
  );
  if (historyRoots.length === 1) {
    // Only one history root exists (canonicalGlobalRoot), so every persisted
    // record resolves to it without stat-ing non-worktree transcript paths.
    recordsByRoot
      .get(canonicalGlobalRoot)!
      .push(
        ...(await canonicalizeWorktreePersistedRecords(
          persisted,
          canonicalGlobalRoot,
        )),
      );
  } else {
    const candidatesByRecording = new Map<string, Set<string>>();
    const uniqueRecordings: Array<{
      key: string;
      sessionId: string;
      project: string;
    }> = [];
    for (const record of persisted) {
      const key = `${record.sessionId}\0${record.project}`;
      if (!candidatesByRecording.has(key)) {
        candidatesByRecording.set(key, new Set());
        uniqueRecordings.push({
          key,
          sessionId: record.sessionId,
          project: record.project,
        });
      }
    }
    let nextRecordingIndex = 0;
    const workerCount = Math.min(
      ROOT_ASSIGNMENT_STAT_CONCURRENCY,
      uniqueRecordings.length,
    );
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextRecordingIndex < uniqueRecordings.length) {
          const recording = uniqueRecordings[nextRecordingIndex++]!;
          const candidates = candidatesByRecording.get(recording.key)!;
          for (const root of historyRoots) {
            if (
              await hasProjectOrWorktreeTranscriptInRoot(
                recording.sessionId,
                recording.project,
                root,
              )
            ) {
              candidates.add(root);
              if (candidates.size > 1) break;
            }
          }
        }
      }),
    );
    for (const record of persisted) {
      const key = `${record.sessionId}\0${record.project}`;
      const candidates = candidatesByRecording.get(key)!;
      const owner =
        candidates.size === 1 ? [...candidates][0]! : canonicalGlobalRoot;
      recordsByRoot.get(owner)!.push(record);
    }
    await Promise.all(
      historyRoots.map(async (root) => {
        const normalized = await canonicalizeWorktreePersistedRecords(
          recordsByRoot.get(root)!,
          root,
        );
        recordsByRoot.set(root, normalized);
      }),
    );
  }

  const ledgerDailyByRoot = new Map<string, TokenUsageDailyByModel>();
  try {
    await Promise.all(
      historyRoots.map(async (root) => {
        const ledgerDaily = uniqueLedgerRoots.has(root)
          ? await Storage.runWithResolvedRuntimeBaseDir(root, () =>
              loadLedgerOrEmpty(sinceLocalDate, completedMonthCache),
            )
          : new Map();
        ledgerDailyByRoot.set(root, ledgerDaily);
      }),
    );
  } finally {
    trimDashboardCompletedMonthCache(Math.max(1, uniqueLedgerRoots.size));
  }
  const requiredExecutionIdSessions = collectLedgerRequiredExecutionIdSessions(
    ledgerDailyByRoot.values(),
  );

  const futureBackedByRoot = new Map<string, UsageSummaryRecord[]>();
  const loadRootScope = async (
    root: string,
    requiredSessions: ReadonlySet<string>,
  ): Promise<UsageDashboardSources> => {
    const futureRecords = recordsByRoot
      .get(root)!
      .filter(
        (record) =>
          record.transcriptSupplement !== true &&
          record.runScoped === true &&
          Number.isFinite(record.timestamp) &&
          record.timestamp > readAt,
      );
    const futureConflicts = identityConflicts(futureRecords);
    futureBackedByRoot.set(root, [
      ...dedupBySessionId(futureRecords.filter((r) => !futureConflicts.has(r))),
      ...futureConflicts,
    ]);
    const futureSessionKeys = new Set(
      futureBackedByRoot
        .get(root)!
        .map((record) => `${record.sessionId}\0${record.project}`),
    );
    const endedDurableRecords = recordsByRoot
      .get(root)!
      .filter(
        (record) =>
          (record.transcriptSupplement === true ||
            !Number.isFinite(record.timestamp) ||
            record.runScoped !== true ||
            record.timestamp <= readAt) &&
          !(
            Number.isFinite(record.timestamp) &&
            record.timestamp > readAt &&
            record.transcriptRebuild !== true &&
            futureSessionKeys.has(`${record.sessionId}\0${record.project}`) &&
            !hasValidIdentifiedConsumption(record)
          ),
      );
    const rebuiltRecords = await loadUsageHistoryWithLive({
      qwenHomeDir: root,
      persistedRecords: recordsByRoot.get(root),
      persistedRecordsCanonicalized: true,
      includePersistedRecords: false,
      hasPersistedHistory: persisted.length > 0,
      readAt,
      omitUnneededExecutionIds: true,
      requiredExecutionIdSessions: requiredSessions,
      persistCacheInBackground,
    });
    const ledgerDaily = ledgerDailyByRoot.get(root)!;
    const inputRecords = [...rebuiltRecords, ...endedDurableRecords];
    const conflicts = identityConflicts(inputRecords);
    const records = dedupBySessionId(
      inputRecords.filter((record) => !conflicts.has(record)),
    );
    // Ordinary rebuild reduction still applies unless presence/absence or
    // consumption conflicts require the strict per-response proof below.
    records.push(...conflicts);
    const scope = getTranscriptScope(rebuiltRecords);
    if (scope) {
      withTranscriptScope(records, {
        ...scope,
        projectKeysBySession: projectKeysFromRecords(
          records,
          scope.projectKeysBySession,
        ),
      });
    }
    // A bound root without a usable replay summary is unknown, not a
    // wildcard: legacy coverage must not borrow another project's ledger.
    setLedgerTranscriptScope(ledgerDaily, {
      root,
      pathsBySessionId:
        getTranscriptScope(records)?.pathsBySessionId ?? new Map(),
      projectKeysBySession: getTranscriptScope(records)?.projectKeysBySession,
    });
    return { records, ledgerDaily };
  };

  let runtimeScopes = await Promise.all(
    historyRoots.map((root) =>
      loadRootScope(root, requiredExecutionIdSessions),
    ),
  );
  if (historyRoots.length > 1) {
    const rootsBySessionId = new Map<string, Set<number>>();
    const omittedRootsBySessionId = new Map<string, Set<number>>();
    for (let rootIndex = 0; rootIndex < runtimeScopes.length; rootIndex++) {
      for (const record of runtimeScopes[rootIndex]!.records) {
        if (!record.sessionId) continue;
        const roots = rootsBySessionId.get(record.sessionId) ?? new Set();
        roots.add(rootIndex);
        rootsBySessionId.set(record.sessionId, roots);
        if (hasOmittedExecutionIds(record)) {
          const omitted =
            omittedRootsBySessionId.get(record.sessionId) ?? new Set();
          omitted.add(rootIndex);
          omittedRootsBySessionId.set(record.sessionId, omitted);
        }
      }
      for (const record of futureBackedByRoot.get(historyRoots[rootIndex]!) ??
        []) {
        if (!record.sessionId) continue;
        const roots = rootsBySessionId.get(record.sessionId) ?? new Set();
        roots.add(rootIndex);
        rootsBySessionId.set(record.sessionId, roots);
      }
    }
    const collidingSessions = new Set<string>();
    const rootsToRefresh = new Set<number>();
    for (const [sid, roots] of rootsBySessionId) {
      const omitted = omittedRootsBySessionId.get(sid);
      if (roots.size > 1 && omitted && omitted.size > 0) {
        collidingSessions.add(sid);
        for (const rootIndex of omitted) rootsToRefresh.add(rootIndex);
      }
    }
    if (rootsToRefresh.size > 0) {
      const hydratedRequired = new Set([
        ...requiredExecutionIdSessions,
        ...collidingSessions,
      ]);
      runtimeScopes = await Promise.all(
        runtimeScopes.map((scope, rootIndex) =>
          rootsToRefresh.has(rootIndex)
            ? loadRootScope(historyRoots[rootIndex]!, hydratedRequired)
            : Promise.resolve(scope),
        ),
      );
    }
  }
  const deduplicatedScopes = deduplicateScopedLedgers(runtimeScopes);
  const ledgerDaily: TokenUsageDailyByModel = new Map();
  if (runtimeScopes.some((scope) => unreadableLedgers.has(scope.ledgerDaily))) {
    unreadableLedgers.add(ledgerDaily);
  }
  for (const scope of deduplicatedScopes) {
    mergeTokenUsageSessionIds(ledgerDaily, scope.ledgerDaily);
    mergeLedgerExecutionEvidence(ledgerDaily, scope.ledgerDaily);
    mergeUsageDayModelTables(ledgerDaily, scope.ledgerDaily);
  }
  for (const scope of deduplicatedScopes) {
    const root =
      transcriptScopesByLedger.get(scope.ledgerDaily)?.root ??
      canonicalGlobalRoot;
    const present = new Set(scope.records);
    let appended = false;
    for (const record of futureBackedByRoot.get(root)!) {
      if (present.has(record)) continue;
      scope.records.push(record);
      present.add(record);
      appended = true;
    }
    if (appended) {
      const conflicts = identityConflicts(scope.records);
      const records = dedupBySessionId(
        scope.records.filter((record) => !conflicts.has(record)),
      );
      scope.records.splice(0, scope.records.length, ...records, ...conflicts);
    }
  }
  const globalFirst = deduplicatedScopes
    .map((scope, index) => ({ scope, index }))
    .sort(
      (left, right) =>
        Number(historyRoots[right.index] === canonicalGlobalRoot) -
        Number(historyRoots[left.index] === canonicalGlobalRoot),
    )
    .map(({ scope }) => scope.records);
  deduplicateIdentifiedRootHistory(globalFirst);
  const trustedRoots = [...uniqueLedgerRoots];
  const readDate = new Date(readAt);
  const [errorRecords, quotaWindows] = await Promise.all([
    loadApiErrorLedgerAcrossRoots(trustedRoots, sinceLocalDate, readDate),
    loadActiveQuotaWindowsAcrossRoots(trustedRoots, readDate),
  ]);
  return {
    records: deduplicatedScopes.flatMap((scope) => scope.records),
    ledgerDaily,
    runtimeScopes: deduplicatedScopes,
    errorRecords,
    quotaWindows,
  };
}

export async function loadUsageHourly(
  sources: UsageDashboardSources,
  dashboard: UsageDashboard,
): Promise<UsageHourly> {
  const result = await aggregateHourly(
    sources,
    dashboard,
    localDateKey,
    scopedLedgerFingerprint,
  );
  if (unreadableLedgers.has(sources.ledgerDaily)) result.partial = true;
  return result;
}

function scopedLedgerFingerprint(record: TokenUsageRecord): string | undefined {
  const counts = [
    record.inputTokens,
    record.outputTokens,
    record.cachedTokens,
    record.thoughtsTokens,
    record.totalTokens,
    record.apiDurationMs,
  ];
  if (
    !record.executionId ||
    !Number.isFinite(Date.parse(record.timestamp)) ||
    counts.some((value) => !Number.isSafeInteger(value) || value < 0)
  ) {
    return undefined;
  }
  return JSON.stringify([
    record.sessionId,
    record.localDate,
    record.model,
    record.executionId,
    record.authType,
    record.source,
    record.timestamp,
    ...counts,
  ]);
}

type LedgerIdentityEvidence = ReadonlyMap<
  string,
  ReadonlyMap<string, ReadonlySet<string>>
>;

interface LedgerBucketEvidence {
  fingerprints: LedgerIdentityEvidence;
  rows: ReadonlyMap<string, ReadonlyMap<string, TokenUsageRecord>>;
}

const emptyLedgerBucketEvidence: LedgerBucketEvidence = {
  fingerprints: new Map(),
  rows: new Map(),
};
const ledgerEvidenceByBucket = new WeakMap<
  TokenUsageDailyByModel,
  Map<string, LedgerBucketEvidence>
>();

function mergeLedgerExecutionEvidence(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
): void {
  // A loaded table is a page-local snapshot; every merge into it invalidates
  // its derived row/fingerprint views. Reloads and month snapshots use new keys.
  ledgerEvidenceByBucket.delete(destination);
  mergeTokenUsageExecutionIds(destination, source);
}

function getLedgerBucketEvidence(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): LedgerBucketEvidence {
  if (!isCompleteLedgerExecutionEvidence(ledgerDaily)) {
    return emptyLedgerBucketEvidence;
  }
  let cached = ledgerEvidenceByBucket.get(ledgerDaily);
  if (!cached) {
    cached = new Map();
    ledgerEvidenceByBucket.set(ledgerDaily, cached);
  }
  const bucket = `${day}\0${model}`;
  const known = cached.get(bucket);
  if (known) return known;

  const fingerprintsBySession = new Map<string, Map<string, Set<string>>>();
  const rowsBySession = new Map<string, Map<string, TokenUsageRecord>>();
  for (const record of getTokenUsageExecutionRecords(ledgerDaily, day, model) ??
    []) {
    if (!record.executionId) continue;
    const rowsByExecution = rowsBySession.get(record.sessionId) ?? new Map();
    rowsByExecution.set(record.executionId, record);
    rowsBySession.set(record.sessionId, rowsByExecution);

    const fingerprint = scopedLedgerFingerprint(record);
    if (!fingerprint) continue;
    const byExecution =
      fingerprintsBySession.get(record.sessionId) ?? new Map();
    const fingerprints = byExecution.get(record.executionId) ?? new Set();
    fingerprints.add(fingerprint);
    byExecution.set(record.executionId, fingerprints);
    fingerprintsBySession.set(record.sessionId, byExecution);
  }
  const evidence = {
    fingerprints: fingerprintsBySession,
    rows: rowsBySession,
  };
  cached.set(bucket, evidence);
  return evidence;
}

function getLedgerIdentityEvidence(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): LedgerIdentityEvidence {
  return getLedgerBucketEvidence(ledgerDaily, day, model).fingerprints;
}

const ledgerSessionCoverageOverrides = new WeakMap<
  TokenUsageDailyByModel,
  Map<string, ReadonlySet<string>>
>();

function getLedgerSessionIds(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): ReadonlySet<string> | undefined {
  return (
    ledgerSessionCoverageOverrides.get(ledgerDaily)?.get(`${day}\0${model}`) ??
    getTokenUsageSessionIds(ledgerDaily, day, model)
  );
}

function deduplicateScopedLedgers(
  scopes: UsageDashboardSources[],
): UsageDashboardSources[] {
  const seen = new Set<string>();
  return scopes.map((scope) => {
    const deduplicated: TokenUsageDailyByModel = new Map();
    mergeLedgerExecutionEvidence(deduplicated, scope.ledgerDaily);
    copyLedgerMonths(scope.ledgerDaily, deduplicated);
    for (const [day, models] of scope.ledgerDaily) {
      const dayModels = new Map<string, TokenUsageDayModelTotals>();
      deduplicated.set(day, dayModels);
      for (const [model, totals] of models) {
        dayModels.set(model, { ...totals });
        let removedCopy = false;
        let survivingRequests = 0;
        const survivingSessions = new Set<string>();
        // A complete row proves a copy; the random ledger row id does not make
        // two responses distinct. Different evidence remains conservatively kept.
        for (const record of getTokenUsageExecutionRecords(
          scope.ledgerDaily,
          day,
          model,
        ) ?? []) {
          const fingerprint = scopedLedgerFingerprint(record);
          if (fingerprint !== undefined && seen.has(fingerprint)) {
            subtractTokenUsageFromDailyByModel(deduplicated, record);
            removedCopy = true;
            continue;
          }
          survivingRequests++;
          survivingSessions.add(record.sessionId);
          if (fingerprint !== undefined) seen.add(fingerprint);
        }
        const remaining = dayModels.get(model)!;
        if (removedCopy && remaining.requests === survivingRequests) {
          // Equal request counts prove that no unidentified legacy row still
          // needs the original, broader session metadata.
          let overrides = ledgerSessionCoverageOverrides.get(deduplicated);
          if (!overrides) {
            overrides = new Map();
            ledgerSessionCoverageOverrides.set(deduplicated, overrides);
          }
          overrides.set(`${day}\0${model}`, survivingSessions);
        }
      }
    }
    mergeTokenUsageSessionIds(deduplicated, scope.ledgerDaily);
    setLedgerTranscriptScope(
      deduplicated,
      transcriptScopesByLedger.get(scope.ledgerDaily),
    );
    return { ...scope, ledgerDaily: deduplicated };
  });
}

function scopedLedgerEvidence(
  scopes: readonly UsageDashboardSources[],
): TokenUsageDailyByModel {
  const evidence: TokenUsageDailyByModel = new Map();
  for (const scope of scopes) {
    for (const [day, models] of scope.ledgerDaily) {
      const evidenceModels = evidence.get(day) ?? new Map();
      evidence.set(day, evidenceModels);
      for (const model of models.keys()) {
        const existing = evidenceModels.get(model);
        if (existing) continue;
        evidenceModels.set(model, {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 0,
          apiDurationMs: 0,
        });
      }
    }
    mergeTokenUsageSessionIds(evidence, scope.ledgerDaily);
    mergeLedgerExecutionEvidence(evidence, scope.ledgerDaily);
  }
  const projectKeysBySession = new Map<string, Set<string>>();
  for (const scope of scopes) {
    const keys = projectKeysFromRecords(
      scope.records,
      getTranscriptScope(scope.records)?.projectKeysBySession,
    );
    for (const [sessionId, projects] of keys) {
      const merged = projectKeysBySession.get(sessionId) ?? new Set<string>();
      for (const project of projects) merged.add(project);
      projectKeysBySession.set(sessionId, merged);
    }
  }
  scopedProjectKeys.set(evidence, projectKeysBySession);
  return evidence;
}

function identityConflicts(
  inputRecords: readonly UsageSummaryRecord[],
): ReadonlySet<UsageSummaryRecord> {
  const conflicts = new Set<UsageSummaryRecord>();
  const prebuckets = new Map<string, UsageSummaryRecord[]>();
  for (const record of inputRecords) {
    if (record.transcriptSupplement === true) continue;
    const hasIds =
      (record.requestExecutionIds?.length ?? 0) > 0 ||
      (record.successfulRequestExecutionIds?.length ?? 0) > 0;
    const valid = hasIds ? hasValidIdentifiedConsumption(record) : false;
    if (hasIds && !valid) {
      conflicts.add(record);
    }
    const ids = record.requestExecutionIds;
    if (
      !Array.isArray(ids) ||
      (!valid && !ids.every((id) => typeof id === 'string' && id.length > 0))
    ) {
      continue;
    }
    const prekey = `${record.sessionId}\0${record.project}\0${ids.length}`;
    const bucket = prebuckets.get(prekey);
    if (bucket) bucket.push(record);
    else prebuckets.set(prekey, [record]);
  }
  const candidates = new Map<string, UsageSummaryRecord[]>();
  for (const bucket of prebuckets.values()) {
    if (bucket.length < 2) continue;
    for (const record of bucket) {
      const key = JSON.stringify([
        record.sessionId,
        record.project,
        [...record.requestExecutionIds!].sort(),
      ]);
      const group = candidates.get(key);
      if (group) group.push(record);
      else candidates.set(key, [record]);
    }
  }
  for (const records of candidates.values()) {
    if (records.length < 2) continue;
    if (new Set(records.map(identifiedConsumptionKey)).size > 1) {
      for (const record of records) conflicts.add(record);
    }
  }
  return conflicts;
}

/**
 * Read-only snapshot of local token usage for the daemon usage-dashboard API.
 * Loads the global cross-project history (`~/.qwen`) via
 * {@link loadUsageHistoryWithLive} — the persisted `usage_record.jsonl` unioned
 * with a replay of recent transcripts — so the session-granular tiles include
 * daemon / Web Shell and in-progress sessions that the persisted file never
 * captures, and the per-request ledger so token totals land on the day each
 * response actually happened.
 */
export async function loadUsageDashboard(
  options: LoadUsageDashboardOptions = {},
): Promise<UsageDashboard> {
  const { records, ledgerDaily, errorRecords, quotaWindows } =
    await loadUsageDashboardSources();
  return buildUsageDashboard(
    records,
    options,
    ledgerDaily,
    undefined,
    new Date(),
    errorRecords,
    quotaWindows,
  );
}
