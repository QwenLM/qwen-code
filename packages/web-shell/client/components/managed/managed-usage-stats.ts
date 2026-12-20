/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionUsageHistory,
  SessionUsageModelMetrics,
  SessionUsagePanelSnapshot,
  SessionUsageSource,
  SessionUsageStatsSnapshot,
  SessionUsageTimingSample,
  SessionUsageTokens,
  SessionUsageToolMetrics,
} from '../artifacts/tokenUsageTotals';
import type {
  ManagedDiagnosticActivityStats,
  ManagedDiagnosticStats,
} from './managed-agent-provider';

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
 * `promptCount` when recorded, and marks `cacheHitUnknown` when cache counts
 * are absent or only cover part of the session's input tokens (matching
 * {@link TokenUsagePanel}).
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
  const models = projectModelBuckets(
    statistics,
    sampleWindow,
    undefined,
    stats.recentFailures,
    stats.failuresByKind,
  );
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
  otherTools?: string;
}

/** Optional companions merged into the Managed Usage & Time panel snapshot. */
export interface ManagedUsagePanelOptions {
  readonly activityStats?: ManagedDiagnosticActivityStats | null;
  readonly includeChildren?: boolean;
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
  statistics: NonNullable<ManagedDiagnosticStats['statistics']>,
  sampleWindow: {
    samples: readonly ManagedSampleLike[];
    truncated: boolean;
  },
  labels?: ManagedUsagePanelLabels,
  persistedFailures?: readonly ManagedFailureEvent[],
  sessionFailuresByKind?: Readonly<Record<string, number>>,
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
        persistedFailures,
        singleActiveModel ? sessionFailuresByKind : undefined,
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
        persistedFailures,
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
      retry:
        typeof minute.retryCount === 'number'
          ? minute.retryCount
          : minute.retry
            ? 1
            : 0,
      compression:
        typeof minute.compressionCount === 'number'
          ? minute.compressionCount
          : minute.compression
            ? 1
            : 0,
      modelChange:
        typeof minute.modelChangeCount === 'number'
          ? minute.modelChangeCount
          : minute.modelChange
            ? 1
            : 0,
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
 * failure kinds from the persisted attempt window (or the recent window),
 * minute/turn usage history when recorded, plus optional execution-only tool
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
    promptCount: 0,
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
    return { ...empty, promptCount };
  }
  // Only when the subtree rollup actually folded in child sessions does its
  // request population diverge from the self-only attempt window, failure tail
  // and usage history; zero-child sessions still return a subtree rollup.
  const rollupHasChildren =
    usableModelRollup !== undefined &&
    usableModelRollup.childSessionsIncluded > 0;
  const sampleWindow = rollupHasChildren
    ? { samples: statistics.recent, truncated: statistics.samplesTruncated }
    : resolveRecentSampleWindow(stats, statistics);
  const persistedFailures = rollupHasChildren
    ? undefined
    : stats.recentFailures;
  const failuresByKind = rollupHasChildren ? undefined : stats.failuresByKind;
  const models = projectModelBuckets(
    statistics,
    sampleWindow,
    labels,
    persistedFailures,
    failuresByKind,
  );
  if (statistics.models.length === 0) {
    models.totals = {
      ...bucketMetrics(
        totals,
        sampleWindow.samples,
        () => true,
        sampleWindow.truncated,
        persistedFailures,
        failuresByKind,
      ),
      ...(labels?.aggregate ? { label: labels.aggregate } : {}),
    };
  }
  const usageHistory = rollupHasChildren
    ? undefined
    : projectUsageHistory(stats.usageHistory);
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
    ...(sources ? { sources } : {}),
    ...(toolTiming ?? {}),
    ...(sampleWindow.truncated
      ? {
          timingSamplesTruncated: true,
          timingWindowSize: sampleWindow.samples.length,
        }
      : {}),
  };
}
