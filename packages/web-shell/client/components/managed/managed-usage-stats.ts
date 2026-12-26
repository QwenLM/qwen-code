/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionUsageModelMetrics,
  SessionUsagePanelSnapshot,
  SessionUsageSource,
  SessionUsageStatsSnapshot,
  SessionUsageTimingSample,
  SessionUsageTokens,
  SessionUsageToolMetrics,
} from '../artifacts/tokenUsageTotals';
import { isInternalTelemetryPromptId } from './managed-agent-provider';
import type {
  ManagedDiagnosticActivityStats,
  ManagedDiagnosticStats,
  ManagedSessionModelTelemetry,
} from './managed-agent-provider';

type ManagedModelBucket = NonNullable<
  ManagedDiagnosticStats['statistics']
>['totals'];
type ManagedRecentCall = NonNullable<
  ManagedDiagnosticStats['statistics']
>['recent'][number];
type ManagedActivityMetrics = NonNullable<
  ManagedDiagnosticActivityStats['statistics']
>['tools'];
type ManagedActivityRollup = NonNullable<
  ManagedDiagnosticActivityStats['rollup']
>;
type ManagedToolRollup = ManagedActivityRollup['tools'][number];
type ManagedStatsRollup = NonNullable<ManagedDiagnosticStats['rollup']>;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const TOOL_PREFIX_RE = /^(?:hosted|builtin|mcp):\s*/;
const MCP_PREFIX_RE = /^mcp:\s*/;
const NESTED_WRAPPER_NAMES = new Set([
  'agent',
  'task',
  'workflow',
  'advisor',
  'exec',
]);
// Exact SHA-256 keys emitted by ManagedActivityDiagnostics.contribution for
// ["hosted"|"builtin", null, "agent"|"workflow"]. Real server wrapper buckets
// use these hashes while MCP tools named "agent"/"workflow" hash
// ["mcp", serverId, name] and cannot collide with them.
const KNOWN_WRAPPER_BUCKET_KEYS = new Map<string, 'agent' | 'workflow'>([
  ['97cb5adb62b75f31553cba3e064ea13b130bc333d53a60f5d9eefd05cb62ae73', 'agent'],
  ['e9114370936c73a7a11e2bbfad31a1556cc0e6f461d7cc64a5d6dba3f2540976', 'agent'],
  [
    'e20ce39dd93a6027e8646241f3b75e98d2a668d462be7ac8b800dfcc8243b6af',
    'workflow',
  ],
  [
    'a2078d0c203ab4beabd8375ff3b6c0873affcb9c8cf500acf3de39f3dabf2c12',
    'workflow',
  ],
]);
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUsableAvailability(
  availability: string | undefined,
): availability is 'available' | 'partial' {
  return availability === 'available' || availability === 'partial';
}

function parseSafeCounter(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      return undefined;
    }
    return value > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : value;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return undefined;
  }
  try {
    const parsed = BigInt(value);
    return parsed > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(parsed);
  } catch {
    return undefined;
  }
}

function saturatingAdd(a: number, b: number): number {
  if (a >= Number.MAX_SAFE_INTEGER - b) return Number.MAX_SAFE_INTEGER;
  return a + b;
}

function stripToolPrefix(rawName: string): string {
  const stripped = rawName.replace(TOOL_PREFIX_RE, '').trim();
  return stripped || rawName.trim();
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
  recent: readonly ManagedRecentCall[],
  matches: (modelKey: string) => boolean,
  samplesTruncated: boolean,
):
  | { totalOutputSpeedTokens: number; totalOutputSpeedDurationMs: number }
  | undefined {
  const { timing } = bucket;
  if (
    typeof timing.totalOutputSpeedTokens === 'number' &&
    typeof timing.totalOutputSpeedDurationMs === 'number'
  ) {
    return {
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
    ...(typeof bucket.timing.totalTimedGenerationMs === 'number'
      ? { totalTimedGenerationDurationMs: bucket.timing.totalTimedGenerationMs }
      : {}),
    ...(effective ?? {}),
  };
}

function resolvePromptCount(stats: ManagedDiagnosticStats): number {
  return typeof stats.promptCount === 'number' &&
    Number.isSafeInteger(stats.promptCount) &&
    stats.promptCount >= 0
    ? stats.promptCount
    : 0;
}

/**
 * Projects a Managed session's diagnostic statistics envelope onto the
 * backend-neutral snapshot consumed by {@link ComposerUsageStats}.
 *
 * Fails closed when statistics are unsupported, unrecorded, or carry no known
 * token counts. Uses `statistics.totals` so truncated or omitted per-model
 * breakdowns still report complete session totals, exposes the server's
 * authoritative `promptCount` when present, and marks `cacheHitUnknown` when
 * cache counts are absent or only cover part of the session's input tokens
 * (matching {@link TokenUsagePanel}).
 */
export function managedDiagnosticStatsToUsageSnapshot(
  stats: ManagedDiagnosticStats,
): SessionUsageStatsSnapshot {
  const promptCount = resolvePromptCount(stats);
  const empty: SessionUsageStatsSnapshot = {
    sessionId: stats.sessionId,
    promptCount,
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
  const models = projectModelBuckets(statistics);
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
    promptCount,
    cacheHitUnknown,
    models,
  };
}

/** Caller-resolved display names for the synthetic aggregate rows. */
export interface ManagedUsagePanelLabels {
  aggregate?: string;
  overflow?: string;
  otherTools?: string;
}

/** Optional companions merged into the Managed Usage & Time panel snapshot. */
export interface ManagedUsagePanelOptions {
  readonly activityStats?: ManagedDiagnosticActivityStats | null;
  readonly includeChildren?: boolean;
  readonly modelTelemetry?: ManagedSessionModelTelemetry | null;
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
      executionId: call.executionId,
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

function projectModelBuckets(
  statistics: NonNullable<ManagedDiagnosticStats['statistics']>,
  labels?: ManagedUsagePanelLabels,
): Record<string, SessionUsageModelMetrics> {
  const models: Record<string, SessionUsageModelMetrics> = {};
  if (statistics.models.length === 0) return models;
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
  return models;
}

interface CandidateToolEntry {
  rawKey: string;
  displayName: string;
  preferRawKey: boolean;
  isOther?: boolean;
  metrics: SessionUsageToolMetrics;
}

interface ProjectedToolTiming {
  readonly tools: NonNullable<SessionUsagePanelSnapshot['tools']>;
  readonly toolTimingScope: 'execution_only';
  readonly toolTimingPartial?: true;
}

function nextUniqueKey(
  record: Record<string, SessionUsageToolMetrics>,
  base: string,
): string {
  let candidate = base;
  if (!candidate || UNSAFE_RECORD_KEYS.has(candidate)) {
    candidate = `tool:${candidate || 'unknown'}`;
  }
  if (!Object.prototype.hasOwnProperty.call(record, candidate)) {
    return candidate;
  }
  let suffix = 2;
  while (
    Object.prototype.hasOwnProperty.call(record, `${candidate}#${suffix}`)
  ) {
    suffix += 1;
  }
  return `${candidate}#${suffix}`;
}

function buildToolMap(
  candidates: readonly CandidateToolEntry[],
): Record<string, SessionUsageToolMetrics> {
  const byName: Record<string, SessionUsageToolMetrics> = {};
  const displayCounts = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.isOther || candidate.preferRawKey || !candidate.displayName) {
      continue;
    }
    displayCounts.set(
      candidate.displayName,
      (displayCounts.get(candidate.displayName) ?? 0) + 1,
    );
  }
  for (const candidate of candidates) {
    if (candidate.isOther) {
      const otherKey = !Object.prototype.hasOwnProperty.call(byName, 'other')
        ? 'other'
        : nextUniqueKey(byName, 'otherTools');
      byName[otherKey] = {
        ...candidate.metrics,
        label: candidate.displayName,
      };
      continue;
    }
    const canUseDisplayKey =
      candidate.displayName.length > 0 &&
      !candidate.preferRawKey &&
      displayCounts.get(candidate.displayName) === 1 &&
      !UNSAFE_RECORD_KEYS.has(candidate.displayName) &&
      !Object.prototype.hasOwnProperty.call(byName, candidate.displayName);
    if (canUseDisplayKey) {
      byName[candidate.displayName] = candidate.metrics;
      continue;
    }
    const rawBase = candidate.rawKey.trim() || candidate.displayName || 'tool';
    const guardedBase =
      candidate.preferRawKey && NESTED_WRAPPER_NAMES.has(rawBase)
        ? `mcp:${rawBase}`
        : rawBase;
    const key = nextUniqueKey(byName, guardedBase);
    byName[key] = {
      ...candidate.metrics,
      ...(candidate.displayName ? { label: candidate.displayName } : {}),
    };
  }
  return byName;
}

function finalizeToolProjection(
  candidates: readonly CandidateToolEntry[],
  totalMeasuredSamples: number,
  partial: boolean,
): ProjectedToolTiming | undefined {
  if (totalMeasuredSamples <= 0 || candidates.length === 0) {
    return undefined;
  }
  const byName = buildToolMap(candidates);
  let totalCalls = 0;
  let totalFail = 0;
  let totalDurationMs = 0;
  for (const entry of Object.values(byName)) {
    totalCalls = saturatingAdd(totalCalls, entry.count);
    totalFail = saturatingAdd(totalFail, entry.fail);
    totalDurationMs = saturatingAdd(totalDurationMs, entry.durationMs);
  }
  return {
    tools: {
      totalCalls,
      totalFail,
      totalDurationMs,
      byName,
    },
    toolTimingScope: 'execution_only',
    ...(partial ? { toolTimingPartial: true } : {}),
  };
}

function projectActivityRollup(
  rollup: ManagedActivityRollup,
  labels?: ManagedUsagePanelLabels,
): ProjectedToolTiming | undefined {
  if (
    rollup.scope !== 'subtree' ||
    !isUsableAvailability(rollup.availability)
  ) {
    return undefined;
  }
  const candidates: CandidateToolEntry[] = [];
  let totalMeasuredSamples = 0;
  let partial =
    rollup.availability === 'partial' ||
    rollup.truncated === true ||
    rollup.childSessionsOmitted > 0 ||
    (Array.isArray(rollup.coverageReasons) &&
      rollup.coverageReasons.length > 0);

  const addRollupTool = (item: ManagedToolRollup, isOther: boolean) => {
    const count = parseSafeCounter(item.count);
    if (count === undefined) {
      partial = true;
      return;
    }
    if (count === 0) return;
    const success = parseSafeCounter(item.success);
    const fail = parseSafeCounter(item.fail);
    if (success === undefined || fail === undefined) {
      partial = true;
    }
    const durationMs = parseSafeCounter(item.durationMs);
    const measuredCount = parseSafeCounter(item.measuredCount);
    const attributedMs = parseSafeCounter(item.attributedMs);
    const overlapMs = parseSafeCounter(item.overlapMs);
    const timingValid =
      durationMs !== undefined &&
      measuredCount !== undefined &&
      attributedMs !== undefined &&
      overlapMs !== undefined;
    if (!timingValid || item.timingComplete !== true) {
      partial = true;
    }
    const safeSuccess = Math.min(success ?? 0, count);
    const safeFail = Math.min(fail ?? 0, count);
    let metrics: SessionUsageToolMetrics;
    if (timingValid) {
      const safeOverlap = Math.min(overlapMs, durationMs);
      const safeAttributed = Math.min(attributedMs, durationMs - safeOverlap);
      totalMeasuredSamples = saturatingAdd(totalMeasuredSamples, measuredCount);
      metrics = {
        count,
        success: safeSuccess,
        fail: safeFail,
        durationMs,
        timing: {
          attributedMs: safeAttributed,
          overlapMs: safeOverlap,
        },
      };
    } else {
      metrics = {
        count,
        success: safeSuccess,
        fail: safeFail,
        durationMs: 0,
      };
    }
    if (isOther) {
      candidates.push({
        rawKey: 'other',
        displayName: labels?.otherTools ?? 'Other tools',
        preferRawKey: false,
        isOther: true,
        metrics,
      });
      return;
    }
    const rawName = typeof item.name === 'string' ? item.name : '';
    const rawKey = typeof item.key === 'string' ? item.key : '';
    const displayName = stripToolPrefix(rawName || rawKey);
    const isKnownWrapperKey =
      rawKey === `hosted:${displayName}` ||
      rawKey === `builtin:${displayName}` ||
      KNOWN_WRAPPER_BUCKET_KEYS.get(rawKey.toLowerCase()) === displayName;
    candidates.push({
      rawKey,
      displayName,
      preferRawKey: NESTED_WRAPPER_NAMES.has(displayName) && !isKnownWrapperKey,
      metrics,
    });
  };

  if (Array.isArray(rollup.tools)) {
    for (const item of rollup.tools) {
      if (item && typeof item === 'object') addRollupTool(item, false);
    }
  }
  if (rollup.otherTools && typeof rollup.otherTools === 'object') {
    addRollupTool(rollup.otherTools, true);
  }
  return finalizeToolProjection(candidates, totalMeasuredSamples, partial);
}

function projectActivitySelf(
  activityStats: ManagedDiagnosticActivityStats,
  labels: ManagedUsagePanelLabels | undefined,
  forcePartial: boolean,
): ProjectedToolTiming | undefined {
  if (
    !isUsableAvailability(activityStats.availability) ||
    !activityStats.statistics
  ) {
    return undefined;
  }
  const { statistics } = activityStats;
  const candidates: CandidateToolEntry[] = [];
  let totalMeasuredSamples = 0;
  let summedRequested = 0;
  let partial =
    forcePartial ||
    activityStats.availability === 'partial' ||
    (Array.isArray(activityStats.coverageReasons) &&
      activityStats.coverageReasons.length > 0);

  const addSelfBucket = (
    rawKey: string,
    rawName: string,
    metricsInput: ManagedActivityMetrics | undefined,
    isOther: boolean,
  ) => {
    if (!metricsInput || typeof metricsInput !== 'object') return;
    const count = parseSafeCounter(metricsInput.requested);
    if (count === undefined) {
      partial = true;
      return;
    }
    if (count === 0) return;
    summedRequested = saturatingAdd(summedRequested, count);
    const ok = parseSafeCounter(metricsInput.execution?.success);
    const err = parseSafeCounter(metricsInput.execution?.error);
    const cancelled = parseSafeCounter(metricsInput.execution?.cancelled);
    const running = parseSafeCounter(metricsInput.execution?.running);
    const unknown = parseSafeCounter(metricsInput.execution?.unknown);
    const denied = parseSafeCounter(metricsInput.admission?.denied);
    const invalid = parseSafeCounter(metricsInput.admission?.invalid);
    if (
      ok === undefined ||
      err === undefined ||
      cancelled === undefined ||
      running === undefined ||
      unknown === undefined ||
      denied === undefined ||
      invalid === undefined
    ) {
      partial = true;
    }
    const safeOk = ok ?? 0;
    const safeErr = err ?? 0;
    const safeCancelled = cancelled ?? 0;
    const safeRunning = running ?? 0;
    const safeUnknown = unknown ?? 0;
    const safeDenied = denied ?? 0;
    const safeInvalid = invalid ?? 0;
    const success = Math.min(count, safeOk);
    const fail = Math.min(
      count,
      saturatingAdd(
        saturatingAdd(safeErr, safeCancelled),
        saturatingAdd(safeDenied, safeInvalid),
      ),
    );
    const expectedTimed = saturatingAdd(
      saturatingAdd(safeOk, saturatingAdd(safeErr, safeCancelled)),
      saturatingAdd(safeUnknown, safeRunning),
    );
    let toolMetrics: SessionUsageToolMetrics;
    if (metricsInput.timing && typeof metricsInput.timing === 'object') {
      const durationMs = parseSafeCounter(
        metricsInput.timing.executionDurationMs,
      );
      const samples = parseSafeCounter(
        metricsInput.timing.executionDurationSamples,
      );
      const attributedMs =
        metricsInput.timing.attributedMs !== undefined
          ? parseSafeCounter(metricsInput.timing.attributedMs)
          : durationMs;
      const overlapMs =
        metricsInput.timing.overlapMs !== undefined
          ? parseSafeCounter(metricsInput.timing.overlapMs)
          : 0;
      if (
        durationMs === undefined ||
        samples === undefined ||
        attributedMs === undefined ||
        overlapMs === undefined
      ) {
        partial = true;
        toolMetrics = { count, success, fail, durationMs: 0 };
      } else {
        const safeOverlap = Math.min(overlapMs, durationMs);
        const safeAttributed = Math.min(attributedMs, durationMs - safeOverlap);
        totalMeasuredSamples = saturatingAdd(totalMeasuredSamples, samples);
        if (samples < expectedTimed) {
          partial = true;
        }
        toolMetrics = {
          count,
          success,
          fail,
          durationMs,
          timing: {
            attributedMs: safeAttributed,
            overlapMs: safeOverlap,
          },
        };
      }
    } else {
      if (expectedTimed > 0) {
        partial = true;
      }
      toolMetrics = { count, success, fail, durationMs: 0 };
    }
    if (isOther) {
      candidates.push({
        rawKey: 'other',
        displayName: labels?.otherTools ?? 'Other tools',
        preferRawKey: false,
        isOther: true,
        metrics: toolMetrics,
      });
      return;
    }
    const isMcp = MCP_PREFIX_RE.test(rawName) || rawKey.startsWith('mcp:');
    const displayName = stripToolPrefix(rawName || rawKey);
    candidates.push({
      rawKey,
      displayName,
      preferRawKey: isMcp && NESTED_WRAPPER_NAMES.has(displayName),
      metrics: toolMetrics,
    });
  };

  if (Array.isArray(statistics.toolBuckets)) {
    for (const bucket of statistics.toolBuckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      addSelfBucket(
        typeof bucket.key === 'string' ? bucket.key : '',
        typeof bucket.name === 'string' ? bucket.name : '',
        bucket.metrics,
        false,
      );
    }
  }
  addSelfBucket('other', 'other', statistics.otherTools, true);

  const totalToolsRequested = parseSafeCounter(statistics.tools?.requested);
  if (
    totalToolsRequested !== undefined &&
    totalToolsRequested > summedRequested
  ) {
    partial = true;
  }

  return finalizeToolProjection(candidates, totalMeasuredSamples, partial);
}

function projectActivityTools(
  sessionId: string,
  activityStats: ManagedDiagnosticActivityStats | null | undefined,
  labels: ManagedUsagePanelLabels | undefined,
  includeChildren: boolean,
  modelRollupHasGaps: boolean,
): ProjectedToolTiming | undefined {
  if (
    !activityStats ||
    typeof activityStats !== 'object' ||
    activityStats.schemaVersion !== 1 ||
    activityStats.sessionId !== sessionId
  ) {
    return undefined;
  }
  if (includeChildren && activityStats.rollup) {
    const projectedRollup = projectActivityRollup(activityStats.rollup, labels);
    if (projectedRollup) {
      return projectedRollup;
    }
  }
  return projectActivitySelf(activityStats, labels, modelRollupHasGaps);
}

function projectRollupSources(
  rollup: ManagedStatsRollup,
): SessionUsageSource[] | undefined {
  if (!Array.isArray(rollup.sources) || rollup.sources.length === 0) {
    return undefined;
  }
  const sources: SessionUsageSource[] = [];
  for (const source of rollup.sources) {
    if (!isUsableAvailability(source.availability)) continue;
    sources.push({
      id: source.id,
      type: source.type,
      name: source.name,
      tokens: {
        prompt: source.tokens.prompt,
        candidates: source.tokens.candidates,
        total: source.tokens.total,
        cached: source.usageKnown.cached > 0 ? source.tokens.cached : 0,
        thoughts: source.tokens.thoughts,
      },
    });
  }
  return sources.length > 0 ? sources : undefined;
}

/**
 * Projects a Managed session's diagnostic statistics onto the full panel
 * snapshot consumed by {@link TokenUsagePanel}: per-model rows when the
 * breakdown is present, an aggregate row otherwise, real trend samples and
 * failure kinds from the recent window, plus optional execution-only tool
 * timing and subtree rollup data when available. Absent, failed, foreign, or
 * unmeasured activity stats fail closed to `tools: undefined` so the panel
 * renders tool time as unavailable instead of fabricating zeros.
 */
export function managedDiagnosticStatsToPanelSnapshot(
  stats: ManagedDiagnosticStats,
  labels?: ManagedUsagePanelLabels,
  options?: ManagedUsagePanelOptions,
): SessionUsagePanelSnapshot {
  const promptCount = resolvePromptCount(stats);
  const empty: SessionUsagePanelSnapshot = {
    sessionId: stats.sessionId,
    promptCount,
    models: {},
  };
  const includeChildren = options?.includeChildren === true;
  const usableModelRollup =
    includeChildren &&
    stats.rollup?.scope === 'subtree' &&
    isUsableAvailability(stats.rollup.availability) &&
    stats.rollup.statistics != null
      ? stats.rollup
      : undefined;
  const statistics = usableModelRollup
    ? usableModelRollup.statistics
    : isUsableAvailability(stats.availability)
      ? stats.statistics
      : null;
  if (!statistics) {
    return { ...empty, unavailable: true };
  }
  const totals = statistics.totals;
  if (totals.requests.total <= 0) {
    return empty;
  }
  const sources = usableModelRollup
    ? projectRollupSources(usableModelRollup)
    : undefined;
  const modelRollupHasGaps =
    usableModelRollup !== undefined &&
    (usableModelRollup.childSessionsIncluded > 0 ||
      usableModelRollup.childSessionsOmitted > 0 ||
      usableModelRollup.truncated === true ||
      usableModelRollup.availability === 'partial' ||
      (Array.isArray(usableModelRollup.coverageReasons) &&
        usableModelRollup.coverageReasons.length > 0));
  const allowActivityRollup =
    includeChildren &&
    (stats.rollup === undefined || usableModelRollup !== undefined);
  const toolTiming = projectActivityTools(
    stats.sessionId,
    options?.activityStats,
    labels,
    allowActivityRollup,
    modelRollupHasGaps,
  );
  const isMultiChildSubtree =
    usableModelRollup !== undefined &&
    usableModelRollup.childSessionsIncluded > 0;
  const usableModelTelemetry =
    !isMultiChildSubtree &&
    options?.modelTelemetry != null &&
    options.modelTelemetry.schemaVersion === 1 &&
    options.modelTelemetry.sessionId === stats.sessionId &&
    options.modelTelemetry.recordCount > 0
      ? options.modelTelemetry
      : undefined;

  // A longer recent window must not reintroduce auxiliary requests into the trend.
  const excludedTimingIds = new Set(
    usableModelTelemetry?.attempts
      .filter(
        ({ timingExcluded, promptId }) =>
          timingExcluded ||
          isInternalTelemetryPromptId(promptId) ||
          promptId?.startsWith('generation:') ||
          promptId?.startsWith('compress-'),
      )
      .map(({ executionId }) => executionId),
  );
  const recent = excludedTimingIds.size
    ? statistics.recent.filter(
        (call) =>
          call.outcome !== 'success' ||
          !excludedTimingIds.has(call.executionId),
      )
    : statistics.recent;
  const models = projectModelBuckets({ ...statistics, recent }, labels);
  if (statistics.models.length === 0) {
    models.totals = {
      ...bucketMetrics(totals, recent, () => true, statistics.samplesTruncated),
      ...(labels?.aggregate ? { label: labels.aggregate } : {}),
    };
  }

  const lookupOwn = <T>(
    record: Readonly<Record<string, T>>,
    key: string,
  ): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

  const sumFailureCounts = (byKind: Readonly<Record<string, number>>): number =>
    Object.values(byKind).reduce(
      (sum, count) => sum + (Number.isFinite(count) && count > 0 ? count : 0),
      0,
    );

  const mergeFailureTelemetry = (
    base: SessionUsageModelMetrics['failures'] | undefined,
    incomingByKind: Readonly<Record<string, number>>,
    incomingRecent: ReadonlyArray<{
      executionId?: string;
      at: number;
      kind: string;
      source?: string;
    }>,
  ): SessionUsageModelMetrics['failures'] | undefined => {
    const baseTotal = base ? sumFailureCounts(base.byKind) : 0;
    const incomingTotal = sumFailureCounts(incomingByKind);
    if (incomingTotal === 0 && incomingRecent.length === 0) {
      return undefined;
    }
    const baseIsWinner = !(incomingTotal >= baseTotal && incomingTotal > 0);
    const byKind: Record<string, number> = Object.assign(
      Object.create(null) as Record<string, number>,
      baseIsWinner ? (base?.byKind ?? {}) : incomingByKind,
    );
    const winnerTotal = baseIsWinner ? baseTotal : incomingTotal;
    const winnerRecent = baseIsWinner ? (base?.recent ?? []) : incomingRecent;
    const loserRecent = baseIsWinner ? incomingRecent : (base?.recent ?? []);
    const winnerExecutionIds = new Set(
      winnerRecent
        .map((item) => item.executionId)
        .filter((id): id is string => Boolean(id)),
    );
    // Only supplement from the losing side's recent samples when the winning
    // side's recent window covers its entire cumulative total; otherwise a
    // truncated winner window (e.g. snapshot recent capped at 20 vs cumulative
    // byKind) cannot prove an older loser failure was not already counted.
    const windowCoversWinner =
      winnerTotal === 0 || winnerExecutionIds.size >= winnerTotal;
    const unmatchedLoserIds = new Set<string>();
    if (windowCoversWinner) {
      for (const item of loserRecent) {
        if (
          !item.executionId ||
          winnerExecutionIds.has(item.executionId) ||
          unmatchedLoserIds.has(item.executionId)
        ) {
          continue;
        }
        unmatchedLoserIds.add(item.executionId);
        byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
      }
    }
    const loserTotal = baseIsWinner ? incomingTotal : baseTotal;
    const loserIds = new Set(
      loserRecent
        .map((item) => item.executionId)
        .filter((id): id is string => Boolean(id)),
    );
    const loserMatchedCount = Array.from(loserIds).filter((id) =>
      winnerExecutionIds.has(id),
    ).length;
    // byKind stays winner-only for unaccounted failures, so flag it as a lower
    // bound whenever recent can surface loser failures byKind does not explain.
    const byKindComplete =
      (loserTotal === 0 && loserRecent.length === 0) ||
      ((winnerTotal === 0 || winnerExecutionIds.size === winnerTotal) &&
        loserRecent.length === loserIds.size &&
        loserMatchedCount + unmatchedLoserIds.size >= loserTotal);
    const recentByKey = new Map<
      string,
      {
        executionId?: string;
        at: number;
        kind: string;
        source?: string;
      }
    >();
    const putRecent = (item: {
      executionId?: string;
      at: number;
      kind: string;
      source?: string;
    }) => {
      const key = item.executionId
        ? `exec:${item.executionId}`
        : `sample:${item.at}|${item.kind}|${item.source ?? ''}`;
      recentByKey.set(key, { ...item });
    };
    for (const item of base?.recent ?? []) putRecent(item);
    for (const item of incomingRecent) putRecent(item);
    const recent = Array.from(recentByKey.values())
      .sort((left, right) => left.at - right.at)
      .slice(-50);
    return {
      byKind,
      recent,
      ...(byKindComplete ? {} : { truncated: true }),
    };
  };

  let enrichedTimingFromTelemetry = false;
  let mergedTotalsTimingTruncated = false;
  if (usableModelTelemetry) {
    const modelEntries = Object.entries(models);
    for (const [modelKey, modelRow] of modelEntries) {
      let nextTimingSamples: SessionUsageTimingSample[] | undefined;
      let nextFailures: SessionUsageModelMetrics['failures'] | undefined;

      if (modelKey === 'totals') {
        const allMergedSamples = Object.values(
          usableModelTelemetry.timingSamplesByModel,
        )
          .flat()
          .sort((a, b) => a.at - b.at);
        const mergedSamples = allMergedSamples.slice(-200);
        if (
          mergedSamples.length > 0 &&
          mergedSamples.length >= (modelRow.timingSamples?.length ?? 0)
        ) {
          nextTimingSamples = mergedSamples.map((sample) => ({ ...sample }));
          enrichedTimingFromTelemetry = true;
          if (allMergedSamples.length > mergedSamples.length) {
            mergedTotalsTimingTruncated = true;
          }
        }
        const mergedByKind: Record<string, number> = Object.create(null);
        const mergedRecent: Array<{
          executionId?: string;
          at: number;
          kind: string;
          source?: string;
        }> = [];
        for (const failure of Object.values(
          usableModelTelemetry.failuresByModel,
        )) {
          for (const [kind, count] of Object.entries(failure.byKind)) {
            mergedByKind[kind] = (mergedByKind[kind] ?? 0) + count;
          }
          for (const item of failure.recent) {
            mergedRecent.push({ ...item });
          }
        }
        mergedRecent.sort((a, b) => a.at - b.at);
        nextFailures = mergeFailureTelemetry(
          modelRow.failures,
          mergedByKind,
          mergedRecent,
        );
      } else {
        const samples =
          lookupOwn(usableModelTelemetry.timingSamplesByModel, modelKey) ??
          (modelRow.label
            ? lookupOwn(
                usableModelTelemetry.timingSamplesByModel,
                modelRow.label,
              )
            : undefined);
        if (
          samples &&
          samples.length > 0 &&
          samples.length >= (modelRow.timingSamples?.length ?? 0)
        ) {
          nextTimingSamples = samples.map((sample) => ({ ...sample }));
          enrichedTimingFromTelemetry = true;
        }

        const failures =
          lookupOwn(usableModelTelemetry.failuresByModel, modelKey) ??
          (modelRow.label
            ? lookupOwn(usableModelTelemetry.failuresByModel, modelRow.label)
            : undefined);
        if (failures) {
          nextFailures = mergeFailureTelemetry(
            modelRow.failures,
            failures.byKind,
            failures.recent,
          );
        }
      }

      if (nextTimingSamples !== undefined || nextFailures !== undefined) {
        models[modelKey] = {
          ...modelRow,
          ...(nextTimingSamples !== undefined
            ? { timingSamples: nextTimingSamples }
            : {}),
          ...(nextFailures !== undefined ? { failures: nextFailures } : {}),
        };
      }
    }
  }

  const telemetryUsageHistoryRaw = usableModelTelemetry?.usageHistory;
  const telemetryUsageHistory =
    telemetryUsageHistoryRaw &&
    Array.isArray(telemetryUsageHistoryRaw.minutes) &&
    Array.isArray(telemetryUsageHistoryRaw.turns) &&
    (telemetryUsageHistoryRaw.minutes.length > 0 ||
      telemetryUsageHistoryRaw.turns.length > 0)
      ? telemetryUsageHistoryRaw
      : undefined;

  const telemetryCoversAllRequests =
    usableModelTelemetry !== undefined &&
    usableModelTelemetry.recordCount >= totals.requests.total;
  const adoptedTimingSampleCount = Object.values(models).reduce(
    (sum, row) =>
      sum + (row.api.totalRequests > 0 ? (row.timingSamples?.length ?? 0) : 0),
    0,
  );
  let timingTruncationFields: {
    timingSamplesTruncated?: true;
    timingWindowSize?: number;
  } = {};
  if (enrichedTimingFromTelemetry && usableModelTelemetry) {
    if (
      usableModelTelemetry.timingSamplesTruncated ||
      mergedTotalsTimingTruncated ||
      !telemetryCoversAllRequests
    ) {
      timingTruncationFields = {
        timingSamplesTruncated: true,
        timingWindowSize:
          adoptedTimingSampleCount > 0
            ? adoptedTimingSampleCount
            : statistics.recent.length,
      };
    }
  } else if (statistics.samplesTruncated) {
    timingTruncationFields = {
      timingSamplesTruncated: true,
      timingWindowSize: statistics.recent.length,
    };
  }

  return {
    sessionId: stats.sessionId,
    promptCount,
    // Session-wide "nothing reported cache" marker, including a session whose
    // requests all failed without usage. Partial coverage rides the per-bucket
    // flags instead, so a mixed session keeps its measured-denominator bar.
    cacheHitUnknown: totals.usageKnown.cached <= 0,
    trendUsesSampleCount: true,
    models,
    ...(sources ? { sources } : {}),
    ...(toolTiming ?? {}),
    ...(telemetryUsageHistory ? { usageHistory: telemetryUsageHistory } : {}),
    ...timingTruncationFields,
  };
}
