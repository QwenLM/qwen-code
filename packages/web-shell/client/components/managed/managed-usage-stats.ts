/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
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
  recent: readonly ManagedRecentCall[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
):
  | { totalOutputSpeedTokens: number; totalOutputSpeedDurationMs: number }
  | undefined {
  const { timing } = bucket;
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
  recent: readonly ManagedRecentCall[],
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
 * breakdowns still report complete session totals, leaves `promptCount` at `0`
 * (Managed tracks LLM requests rather than user turns), and marks
 * `cacheHitUnknown` when cache counts are absent or only cover part of the
 * session's input tokens (matching {@link TokenUsagePanel}).
 */
export function managedDiagnosticStatsToUsageSnapshot(
  stats: ManagedDiagnosticStats,
): SessionUsageStatsSnapshot {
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
    return empty;
  }
  const cacheHitUnknown = hasIncompleteCacheCoverage(statistics);
  const models: Record<string, SessionUsageModelMetrics> = {};
  if (statistics.models.length > 0) {
    const keys = new Set(statistics.models.map((model) => model.key));
    for (const model of statistics.models) {
      if (model.metrics.requests.total <= 0) continue;
      models[model.key] = {
        ...bucketMetrics(
          model.metrics,
          statistics.recent,
          (key) => key === model.key,
          statistics.samplesTruncated,
        ),
        label: model.name
          ? model.nameTruncated
            ? `${model.name}…`
            : model.name
          : model.key.slice(0, 12),
      };
    }
    if (statistics.overflow.requests.total > 0) {
      models.overflow = bucketMetrics(
        statistics.overflow,
        statistics.recent,
        (key) => !keys.has(key),
        statistics.samplesTruncated,
      );
    }
  }
  if (Object.keys(models).length === 0) {
    models.totals = bucketMetrics(
      totals,
      statistics.recent,
      () => true,
      statistics.samplesTruncated,
    );
  }
  return {
    sessionId: stats.sessionId,
    promptCount: 0,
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
  recent: ManagedRecentCall[],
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
  recent: ManagedRecentCall[],
  matches: (modelKey: string) => boolean,
): SessionUsageModelMetrics['failures'] {
  const byKind: Record<string, number> = {};
  for (const [kind, count] of Object.entries(bucket.failures)) {
    if (count > 0) byKind[kind] = count;
  }
  const recentFailures = recent
    .filter((call) => call.outcome === 'error' && matches(call.modelKey))
    .map((call) => ({
      at: call.at,
      kind:
        call.statusCode !== null
          ? String(call.statusCode)
          : (call.failureKind ?? 'unknown'),
    }))
    .sort((a, b) => a.at - b.at);
  if (Object.keys(byKind).length === 0 && recentFailures.length === 0) {
    return undefined;
  }
  return { byKind, recent: recentFailures };
}

function bucketMetrics(
  bucket: ManagedModelBucket,
  recent: ManagedRecentCall[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
): SessionUsageModelMetrics {
  const samples = timedSamples(recent, matches);
  const failures = bucketFailures(bucket, recent, matches);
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

/**
 * Projects a Managed session's diagnostic statistics onto the full panel
 * snapshot consumed by {@link TokenUsagePanel}: per-model rows when the
 * breakdown is present, an aggregate row otherwise, real trend samples and
 * failure kinds from the recent window. Tool time and subagent attribution
 * are not part of the statistics envelope and stay omitted so the panel
 * renders them unavailable instead of fabricating zeros. Unsupported or
 * unrecorded statistics carry the unavailable marker; a session that recorded
 * requests but never reported tokens keeps its request and failure counts
 * with zero tokens instead of claiming "no API calls".
 */
export function managedDiagnosticStatsToPanelSnapshot(
  stats: ManagedDiagnosticStats,
  labels?: ManagedUsagePanelLabels,
): SessionUsagePanelSnapshot {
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
    return empty;
  }
  const models: Record<string, SessionUsageModelMetrics> = {};
  if (statistics.models.length > 0) {
    const keys = new Set(statistics.models.map((model) => model.key));
    for (const model of statistics.models) {
      if (model.metrics.requests.total <= 0) continue;
      models[model.key] = {
        ...bucketMetrics(
          model.metrics,
          statistics.recent,
          (key) => key === model.key,
          statistics.samplesTruncated,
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
          statistics.recent,
          (key) => !keys.has(key),
          statistics.samplesTruncated,
        ),
        ...(labels?.overflow ? { label: labels.overflow } : {}),
      };
    }
  } else {
    models.totals = {
      ...bucketMetrics(
        totals,
        statistics.recent,
        () => true,
        statistics.samplesTruncated,
      ),
      ...(labels?.aggregate ? { label: labels.aggregate } : {}),
    };
  }
  return {
    sessionId: stats.sessionId,
    promptCount: 0,
    // Session-wide "nothing reported cache" marker, including a session whose
    // requests all failed without usage. Partial coverage rides the per-bucket
    // flags instead, so a mixed session keeps its measured-denominator bar.
    cacheHitUnknown: totals.usageKnown.cached <= 0,
    trendUsesSampleCount: true,
    models,
    ...(statistics.samplesTruncated
      ? {
          timingSamplesTruncated: true,
          timingWindowSize: statistics.recent.length,
        }
      : {}),
  };
}
