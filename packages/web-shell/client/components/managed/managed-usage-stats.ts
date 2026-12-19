/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionUsageHistory,
  SessionUsageModelMetrics,
  SessionUsagePanelSnapshot,
  SessionUsageStatsSnapshot,
  SessionUsageTimingSample,
  SessionUsageTokens,
} from '../artifacts/tokenUsageTotals';
import type { ManagedDiagnosticStats } from './managed-agent-provider';

type ManagedModelBucket = NonNullable<
  ManagedDiagnosticStats['statistics']
>['totals'];
type ManagedRecentCall = NonNullable<
  ManagedDiagnosticStats['statistics']
>['recent'][number];
type ManagedFailureEvent = NonNullable<
  ManagedDiagnosticStats['recentFailures']
>[number];

interface ManagedSampleLike {
  readonly source: 'main' | 'hook' | 'compression';
  readonly modelKey: string;
  readonly at: number;
  readonly outcome: 'success' | 'error' | 'cancelled' | 'interrupted';
  readonly ttftMs: number | null;
  readonly generationMs: number | null;
  readonly outputTokens: number | null;
  readonly failureKind: 'http' | 'transport' | 'timeout' | 'other' | null;
  readonly statusCode: number | null;
}

function resolvePromptCount(stats: ManagedDiagnosticStats): number {
  const count = stats.promptCount;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? count
    : 0;
}

function normalizeFailureKindLabel(kind: string): string {
  const httpMatch = /^http_(\d{3})$/.exec(kind);
  return httpMatch ? httpMatch[1]! : kind;
}

function resolveRecentSampleWindow(
  stats: ManagedDiagnosticStats,
  statistics: NonNullable<ManagedDiagnosticStats['statistics']>,
): {
  samples: readonly ManagedSampleLike[];
  truncated: boolean;
} {
  if (Array.isArray(stats.recentSamples) && stats.recentSamples.length > 0) {
    return {
      samples: stats.recentSamples,
      truncated: stats.recentSamplesTruncated ?? statistics.samplesTruncated,
    };
  }
  return {
    samples: statistics.recent,
    truncated: statistics.samplesTruncated,
  };
}

/**
 * `usageKnown` counts the requests that reported each field, not tokens. Equal
 * prompt and cache counts bound the two populations to the same size, the
 * strongest evidence this envelope carries: the core producer reads both fields
 * off one usage payload, so equal counts there mean the same requests. Zero
 * counts mean nothing was measured and there is no rate to certify; a
 * usage-less failure beside measured requests keeps the counts equal.
 */
function bucketCacheKnown(bucket: ManagedModelBucket): boolean {
  return (
    bucket.usageKnown.prompt > 0 &&
    bucket.usageKnown.cached === bucket.usageKnown.prompt
  );
}

function hasIncompleteCacheCoverage(
  statistics: NonNullable<ManagedDiagnosticStats['statistics']>,
): boolean {
  if (!bucketCacheKnown(statistics.totals)) return true;
  const buckets = [
    ...statistics.models.map((model) => model.metrics),
    ...(statistics.overflow.requests.total > 0 ? [statistics.overflow] : []),
  ];
  return buckets.some((b) => b.tokens.prompt > 0 && !bucketCacheKnown(b));
}

function bucketOutputSpeedWindow(
  bucket: ManagedModelBucket,
  recent: readonly ManagedSampleLike[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
):
  | {
      totalTimedGenerationDurationMs?: number;
      totalOutputSpeedTokens: number;
      totalOutputSpeedDurationMs: number;
    }
  | undefined {
  const { timing } = bucket;
  if (
    typeof timing.totalOutputSpeedTokens === 'number' &&
    typeof timing.totalOutputSpeedDurationMs === 'number'
  ) {
    return {
      ...(typeof timing.totalTimedGenerationMs === 'number'
        ? { totalTimedGenerationDurationMs: timing.totalTimedGenerationMs }
        : {}),
      totalOutputSpeedTokens: timing.totalOutputSpeedTokens,
      totalOutputSpeedDurationMs: timing.totalOutputSpeedDurationMs,
    };
  }
  if (timing.ttftCount === 0 && timing.generationCount === 0) {
    return { totalOutputSpeedTokens: 0, totalOutputSpeedDurationMs: 0 };
  }
  if (!samplesTruncated && timing.ttftCount > 0) {
    const matched = recent.filter((call) => matches(call.modelKey));
    const matchedTtftCount = matched.filter(
      (call) => call.ttftMs !== null && call.ttftMs >= 0,
    ).length;
    if (matchedTtftCount >= timing.ttftCount) {
      let totalOutputSpeedTokens = 0;
      let totalOutputSpeedDurationMs = 0;
      for (const call of matched) {
        if (
          call.ttftMs !== null &&
          call.ttftMs >= 0 &&
          call.generationMs !== null &&
          call.generationMs >= 0 &&
          call.outputTokens !== null &&
          call.outputTokens > 0
        ) {
          totalOutputSpeedTokens += call.outputTokens;
          totalOutputSpeedDurationMs += call.ttftMs + call.generationMs;
        }
      }
      return { totalOutputSpeedTokens, totalOutputSpeedDurationMs };
    }
  }
  // When every TTFT-timed request in the bucket also recorded a generation
  // window, both sums span the same request population and their sum equals
  // the Daemon effective-speed denominator (TTFT + generation).
  if (
    timing.ttftCount > 0 &&
    timing.ttftCount === timing.generationCount &&
    timing.throughputOutputTokens > 0 &&
    timing.totalGenerationMs > 0
  ) {
    return {
      totalOutputSpeedTokens: timing.throughputOutputTokens,
      totalOutputSpeedDurationMs: timing.totalTtftMs + timing.totalGenerationMs,
    };
  }
  return undefined;
}

export function managedBucketOutputSpeed(
  bucket: ManagedModelBucket,
  recent: readonly ManagedRecentCall[] = [],
  matches: (modelKey: string) => boolean = () => true,
  samplesTruncated = false,
): number | undefined {
  const effective = bucketOutputSpeedWindow(
    bucket,
    recent,
    matches,
    samplesTruncated,
  );
  if (effective !== undefined) {
    return effective.totalOutputSpeedDurationMs > 0
      ? (effective.totalOutputSpeedTokens * 1000) /
          effective.totalOutputSpeedDurationMs
      : undefined;
  }
  return bucket.timing.totalGenerationMs > 0
    ? (bucket.timing.throughputOutputTokens * 1000) /
        bucket.timing.totalGenerationMs
    : undefined;
}

function bucketGenerationMetrics(
  bucket: ManagedModelBucket,
  recent: readonly ManagedSampleLike[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
): NonNullable<SessionUsageModelMetrics['generation']> {
  const effective = bucketOutputSpeedWindow(
    bucket,
    recent,
    matches,
    samplesTruncated,
  );
  return {
    timedRequests: bucket.timing.ttftCount,
    generationWindowCount: bucket.timing.generationCount,
    totalTtftMs: bucket.timing.totalTtftMs,
    totalGenerationDurationMs: bucket.timing.totalGenerationMs,
    totalThroughputOutputTokens: bucket.timing.throughputOutputTokens,
    ...(effective ?? {}),
  };
}

/**
 * Projects a Managed session's diagnostic statistics envelope onto the
 * backend-neutral snapshot consumed by {@link ComposerUsageStats}.
 *
 * Fails closed when statistics are unsupported, unrecorded, or carry no known
 * token counts. Uses `statistics.totals` so truncated or omitted per-model
 * breakdowns still report complete session totals, carries authoritative
 * `promptCount` when reported by the control plane, and marks
 * `cacheHitUnknown` when cache counts are absent or only cover part of the
 * session's input tokens (matching {@link TokenUsagePanel}).
 */
export function managedDiagnosticStatsToUsageSnapshot(
  stats: ManagedDiagnosticStats,
): SessionUsageStatsSnapshot {
  const promptCount = resolvePromptCount(stats);
  const empty: SessionUsageStatsSnapshot = {
    sessionId: stats.sessionId,
    promptCount: 0,
    models: {},
  };
  if (
    stats.availability === 'unsupported' ||
    stats.availability === 'not_recorded' ||
    !stats.statistics
  ) {
    return empty;
  }
  const statistics = stats.statistics;
  const totals = statistics.totals;
  const hasKnownTokens =
    totals.usageKnown.total > 0 ||
    totals.usageKnown.prompt > 0 ||
    totals.usageKnown.candidates > 0;
  if (totals.requests.total <= 0 || !hasKnownTokens) {
    return { ...empty, promptCount };
  }
  const cacheHitUnknown = hasIncompleteCacheCoverage(statistics);
  const sampleWindow = resolveRecentSampleWindow(stats, statistics);
  const models = projectModelBuckets(stats, statistics, sampleWindow);
  if (Object.keys(models).length === 0) {
    models.totals = bucketMetrics(
      totals,
      sampleWindow.samples,
      () => true,
      sampleWindow.truncated,
      stats.recentFailures,
      stats.failuresByKind,
    );
  }
  return {
    sessionId: stats.sessionId,
    promptCount,
    cacheHitUnknown,
    models,
  };
}

/** Caller-resolved display names for the synthetic aggregate rows. */
export interface ManagedUsagePanelLabels {
  aggregate?: string;
  overflow?: string;
}

function bucketTokens(bucket: ManagedModelBucket): SessionUsageTokens {
  return {
    prompt: bucket.tokens.prompt,
    candidates: bucket.tokens.candidates,
    total: bucket.tokens.total,
    cached: bucket.usageKnown.cached > 0 ? bucket.tokens.cached : 0,
    thoughts: bucket.tokens.thoughts,
  };
}

function timedSamples(
  recent: readonly ManagedSampleLike[],
  matches: (modelKey: string) => boolean,
): SessionUsageTimingSample[] {
  return recent
    .filter(
      (call) =>
        call.source === 'main' &&
        call.outcome === 'success' &&
        call.ttftMs !== null &&
        call.generationMs !== null &&
        call.outputTokens !== null &&
        matches(call.modelKey),
    )
    .map((call) => ({
      at: call.at,
      ttftMs: call.ttftMs!,
      generationMs: call.generationMs!,
      outputTokens: call.outputTokens!,
    }))
    .sort((a, b) => a.at - b.at);
}

function bucketFailures(
  bucket: ManagedModelBucket,
  recent: readonly ManagedSampleLike[],
  matches: (modelKey: string) => boolean,
  persistedFailures?: readonly ManagedFailureEvent[],
  sessionFailuresByKind?: Readonly<Record<string, number>>,
): SessionUsageModelMetrics['failures'] {
  const byKind: Record<string, number> = {};
  for (const [kind, count] of Object.entries(bucket.failures)) {
    if (count > 0) byKind[kind] = count;
  }
  const hasPersistedFailures =
    Array.isArray(persistedFailures) && persistedFailures.length > 0;
  const recentFailures = hasPersistedFailures
    ? persistedFailures
        .filter((item) => matches(item.modelKey))
        .map((item) => ({
          at: item.at,
          kind: normalizeFailureKindLabel(item.kind),
          ...(item.source !== 'main' ? { source: item.source } : {}),
        }))
        .sort((a, b) => a.at - b.at)
    : recent
        .filter((call) => call.outcome === 'error' && matches(call.modelKey))
        .map((call) => ({
          at: call.at,
          kind:
            call.statusCode !== null
              ? String(call.statusCode)
              : (call.failureKind ?? 'unknown'),
        }))
        .sort((a, b) => a.at - b.at);

  // Refine the coarse `http` bucket with exact status codes when every recorded
  // HTTP failure for this bucket is accounted for in the fine-grained window.
  if (sessionFailuresByKind && Object.keys(sessionFailuresByKind).length > 0) {
    let fineHttpTotal = 0;
    const fineHttp: Record<string, number> = {};
    for (const [rawKind, count] of Object.entries(sessionFailuresByKind)) {
      if (count <= 0) continue;
      const httpMatch = /^http_(\d{3})$/.exec(rawKind);
      if (httpMatch) {
        fineHttp[httpMatch[1]!] = (fineHttp[httpMatch[1]!] ?? 0) + count;
        fineHttpTotal += count;
      }
    }
    if (
      byKind.http !== undefined &&
      fineHttpTotal > 0 &&
      fineHttpTotal === byKind.http
    ) {
      delete byKind.http;
      for (const [code, count] of Object.entries(fineHttp)) {
        byKind[code] = (byKind[code] ?? 0) + count;
      }
    }
  } else if (hasPersistedFailures && byKind.http !== undefined) {
    let fineHttpTotal = 0;
    const fineHttp: Record<string, number> = {};
    for (const item of persistedFailures) {
      if (!matches(item.modelKey)) continue;
      if (item.outcome === 'error' && item.statusCode !== null) {
        const code = String(item.statusCode);
        fineHttp[code] = (fineHttp[code] ?? 0) + 1;
        fineHttpTotal += 1;
      }
    }
    if (fineHttpTotal > 0 && fineHttpTotal === byKind.http) {
      delete byKind.http;
      for (const [code, count] of Object.entries(fineHttp)) {
        byKind[code] = (byKind[code] ?? 0) + count;
      }
    }
  }

  if (Object.keys(byKind).length === 0 && recentFailures.length === 0) {
    return undefined;
  }
  return { byKind, recent: recentFailures };
}

function bucketMetrics(
  bucket: ManagedModelBucket,
  recent: readonly ManagedSampleLike[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
  persistedFailures?: readonly ManagedFailureEvent[],
  sessionFailuresByKind?: Readonly<Record<string, number>>,
): SessionUsageModelMetrics {
  const samples = timedSamples(recent, matches);
  const failures = bucketFailures(
    bucket,
    recent,
    matches,
    persistedFailures,
    sessionFailuresByKind,
  );
  return {
    api: {
      totalRequests: bucket.requests.total,
      // requests.total is the saturated sum of success + error + cancelled +
      // interrupted; counting only requests.error would certify cancelled and
      // interrupted calls as successes.
      totalErrors: Math.max(0, bucket.requests.total - bucket.requests.success),
      totalLatencyMs: bucket.latencyMs,
    },
    tokens: bucketTokens(bucket),
    ...(bucketCacheKnown(bucket) ? {} : { cacheHitUnknown: true }),
    generation: bucketGenerationMetrics(
      bucket,
      recent,
      matches,
      samplesTruncated,
    ),
    ...(samples.length > 0 ? { timingSamples: samples } : {}),
    ...(failures ? { failures } : {}),
  };
}

function projectModelBuckets(
  stats: ManagedDiagnosticStats,
  statistics: NonNullable<ManagedDiagnosticStats['statistics']>,
  sampleWindow: {
    samples: readonly ManagedSampleLike[];
    truncated: boolean;
  },
  labels?: ManagedUsagePanelLabels,
): Record<string, SessionUsageModelMetrics> {
  const models: Record<string, SessionUsageModelMetrics> = {};
  if (statistics.models.length === 0) return models;
  const activeModels = statistics.models.filter(
    (model) => model.metrics.requests.total > 0,
  );
  const singleActiveModel =
    activeModels.length === 1 && statistics.overflow.requests.total <= 0;
  const keys = new Set(statistics.models.map((model) => model.key));
  for (const model of activeModels) {
    models[model.key] = {
      ...bucketMetrics(
        model.metrics,
        sampleWindow.samples,
        (key) => key === model.key,
        sampleWindow.truncated,
        stats.recentFailures,
        singleActiveModel ? stats.failuresByKind : undefined,
      ),
      label: model.name
        ? model.nameTruncated
          ? `${model.name}…`
          : model.name
        : model.key.slice(0, 12),
    };
  }
  if (statistics.overflow.requests.total > 0) {
    models.overflow = {
      ...bucketMetrics(
        statistics.overflow,
        sampleWindow.samples,
        (key) => !keys.has(key),
        sampleWindow.truncated,
        stats.recentFailures,
        undefined,
      ),
      ...(labels?.overflow ? { label: labels.overflow } : {}),
    };
  }
  return models;
}

function projectUsageHistory(
  raw: ManagedDiagnosticStats['usageHistory'],
): SessionUsageHistory | undefined {
  if (!raw || (raw.minutes.length === 0 && raw.turns.length === 0)) {
    return undefined;
  }
  return {
    truncated: raw.truncated,
    minutes: raw.minutes.map((minute) => ({
      startMs: minute.startMs,
      requests: minute.requests,
      errors: minute.errors,
      durationMs: minute.durationMs,
      cacheInput: minute.cacheInput,
      cached: minute.cached,
      ...(minute.contextTokens !== null
        ? { contextTokens: minute.contextTokens }
        : {}),
      retry: minute.retry ? 1 : 0,
      compression: minute.compression ? 1 : 0,
      modelChange: minute.modelChange ? 1 : 0,
    })),
    turns: raw.turns.map((turn) => ({
      turnId: turn.turnId,
      startMs: turn.startMs,
      requests: turn.requests,
      errors: turn.errors,
      slowestMs: turn.slowestMs,
    })),
  };
}

/**
 * Projects a Managed session's diagnostic statistics onto the full panel
 * snapshot consumed by {@link TokenUsagePanel}: per-model rows when the
 * breakdown is present, an aggregate row otherwise, real trend samples and
 * failure kinds from the persisted attempt window, and minute/turn usage
 * history when recorded. Tool time and subagent attribution are not part of
 * the statistics envelope and stay omitted so the panel renders them
 * unavailable instead of fabricating zeros. Unsupported or unrecorded
 * statistics carry the unavailable marker; a session that recorded requests
 * but never reported tokens keeps its request and failure counts with zero
 * tokens instead of claiming "no API calls".
 */
export function managedDiagnosticStatsToPanelSnapshot(
  stats: ManagedDiagnosticStats,
  labels?: ManagedUsagePanelLabels,
): SessionUsagePanelSnapshot {
  const promptCount = resolvePromptCount(stats);
  const empty: SessionUsagePanelSnapshot = {
    sessionId: stats.sessionId,
    promptCount: 0,
    models: {},
  };
  if (
    stats.availability === 'unsupported' ||
    stats.availability === 'not_recorded' ||
    !stats.statistics
  ) {
    return { ...empty, unavailable: true };
  }
  const statistics = stats.statistics;
  const totals = statistics.totals;
  if (totals.requests.total <= 0) {
    return { ...empty, promptCount };
  }
  const sampleWindow = resolveRecentSampleWindow(stats, statistics);
  const models = projectModelBuckets(stats, statistics, sampleWindow, labels);
  if (statistics.models.length === 0) {
    models.totals = {
      ...bucketMetrics(
        totals,
        sampleWindow.samples,
        () => true,
        sampleWindow.truncated,
        stats.recentFailures,
        stats.failuresByKind,
      ),
      ...(labels?.aggregate ? { label: labels.aggregate } : {}),
    };
  }
  const usageHistory = projectUsageHistory(stats.usageHistory);
  return {
    sessionId: stats.sessionId,
    promptCount,
    // Session-wide "nothing reported cache" marker, including a session whose
    // requests all failed without usage. Partial coverage rides the per-bucket
    // flags instead, so a mixed session keeps its measured-denominator bar.
    cacheHitUnknown: totals.usageKnown.cached <= 0,
    trendUsesSampleCount: true,
    models,
    ...(usageHistory ? { usageHistory } : {}),
    ...(sampleWindow.truncated
      ? {
          timingSamplesTruncated: true,
          timingWindowSize: sampleWindow.samples.length,
        }
      : {}),
  };
}
