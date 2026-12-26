/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { extractBareModelId } from '../../utils/modelEncoding';

export interface SessionUsageTokens {
  readonly prompt: number;
  readonly candidates: number;
  readonly total: number;
  readonly cached: number;
  readonly thoughts: number;
}

export interface SessionUsageGeneration {
  /** Requests with a recorded time to first token; the TTFT sum's population. */
  readonly timedRequests: number;
  readonly totalTtftMs: number;
  readonly totalGenerationDurationMs: number;
  readonly totalThroughputOutputTokens: number;
  /**
   * Population of the generation-window sum when it differs from the TTFT
   * population (Managed counts windows above a minimum duration). Absent
   * backends average the generation sum over `timedRequests`.
   */
  readonly generationWindowCount?: number;
  readonly totalTimedGenerationDurationMs?: number;
  readonly totalOutputSpeedTokens?: number;
  readonly totalOutputSpeedDurationMs?: number;
}

export interface SessionUsageTimingSample {
  /** Event time, epoch ms. */
  readonly at: number;
  readonly ttftMs: number;
  /** From the first to the last visible output. */
  readonly generationMs: number;
  readonly outputTokens: number;
  /** Subagent that issued the request; absent for the main conversation. */
  readonly source?: string;
}

export interface SessionUsageFailures {
  /** Count per HTTP status code, else error type, else `unknown`. */
  readonly byKind: Record<string, number>;
  /** Most recent failures, oldest first. */
  readonly recent: Array<{
    readonly executionId?: string;
    readonly at: number;
    readonly kind: string;
    readonly source?: string;
  }>;
  /** True when `byKind` is a lower bound and may omit unmatched failures. */
  readonly truncated?: boolean;
}

export interface SessionUsageModelMetrics {
  readonly api: {
    readonly totalRequests: number;
    readonly totalErrors: number;
    readonly totalLatencyMs: number;
  };
  readonly tokens: SessionUsageTokens;
  readonly generation?: SessionUsageGeneration;
  /** Display name; the record key is shown when absent (daemon behavior). */
  readonly label?: string;
  /**
   * True when this model bucket never reported cached token counts, so the row
   * omits a fabricated `0.0%` cache rate and is excluded from the session hit
   * rate denominator.
   */
  readonly cacheHitUnknown?: boolean;
  /** Timed, non-internal responses, oldest first; absent when unrecorded. */
  readonly timingSamples?: SessionUsageTimingSample[];
  /** Failed API calls; absent until the first failure. */
  readonly failures?: SessionUsageFailures;
}

export interface SessionUsageStatsSnapshot {
  readonly sessionId: string;
  readonly promptCount: number;
  readonly models: Readonly<Record<string, SessionUsageModelMetrics>>;
  /**
   * True when the backend does not report cached token counts for any request,
   * so the bar omits the cache-hit segment instead of showing `0%`.
   */
  readonly cacheHitUnknown?: boolean;
  /**
   * True when the backend cannot provide usage for this session at all
   * (unsupported or never recorded). Distinct from a foreign-session
   * mismatch: the panel renders its unavailable state, not "no API calls".
   */
  readonly unavailable?: boolean;
}

export interface SessionUsageToolMetrics {
  readonly count: number;
  readonly success: number;
  readonly fail: number;
  readonly durationMs: number;
  /** Display name; the record key is shown when absent (daemon behavior). */
  readonly label?: string;
  /** Measured parts of the raw duration, in milliseconds. */
  readonly timing?: {
    readonly attributedMs: number;
    readonly overlapMs: number;
  };
}

/** One subagent invocation's token consumption, with readable labels. */
export interface SessionUsageSource {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly tokens: SessionUsageTokens;
}

/** Minute- and turn-level usage history; omitted when unrecorded. */
export interface SessionUsageHistory {
  readonly truncated: boolean;
  readonly minutes: ReadonlyArray<{
    readonly startMs: number;
    readonly requests: number;
    readonly errors: number;
    readonly durationMs: number;
    readonly cacheInput: number;
    readonly cached: number;
    readonly contextTokens?: number;
    readonly retry: number;
    readonly compression: number;
    readonly modelChange: number;
  }>;
  readonly turns: ReadonlyArray<{
    readonly turnId: string;
    readonly daemonPromptId?: string;
    readonly startMs: number;
    readonly requests: number;
    readonly errors: number;
    /** Undefined when the backend does not collect tool spans (rendered as —). */
    readonly tools?: number;
    readonly slowestMs: number;
  }>;
}

/** One recorded execution interval in Unix ms; omitted when unrecorded. */
export interface SessionUsageExecutionSpan {
  readonly id: string;
  readonly kind: 'model' | 'tool' | 'agent' | 'wait';
  readonly startMs: number;
  readonly endMs: number;
  readonly agentId?: string;
  readonly label?: string;
  readonly turnId?: string;
}

/**
 * The full panel snapshot: the composer's neutral totals plus the optional
 * tool-time and subagent boards. Backends that cannot report a board omit it
 * and the panel renders an unavailable state instead of fabricating zeros.
 */
export interface SessionUsagePanelSnapshot extends SessionUsageStatsSnapshot {
  readonly workspaceCwd?: string;
  readonly tools?: {
    readonly totalCalls: number;
    readonly totalFail: number;
    readonly totalDurationMs: number;
    readonly byName?: Readonly<Record<string, SessionUsageToolMetrics>>;
  };
  /**
   * Scope of reported tool durations. Omitted for Daemon (whose durations
   * include approval waits). `'execution_only'` marks backends that measure
   * tool execution segments without approval wait time.
   */
  readonly toolTimingScope?: 'execution_only';
  /**
   * True when reported tool durations cover only part of the session's tool
   * executions (unmeasured calls, partial collection, omitted children, or
   * truncated subtree rollup).
   */
  readonly toolTimingPartial?: boolean;
  readonly sources?: ReadonlyArray<SessionUsageSource>;
  readonly usageHistory?: SessionUsageHistory;
  readonly executionSpans?: ReadonlyArray<SessionUsageExecutionSpan>;
  readonly executionSpansTruncated?: boolean;
  /** The backend trimmed its recent-observation window; samples are a tail. */
  readonly timingSamplesTruncated?: boolean;
  /** Observations retained in the trimmed window, for the trend's disclosure. */
  readonly timingWindowSize?: number;
  /**
   * True when `generation.timedRequests` covers a wider population than the
   * plotted `timingSamples` (e.g. Managed includes non-main and failed calls in
   * `ttftCount`), so the trend summary counts the plotted samples instead.
   */
  readonly trendUsesSampleCount?: boolean;
}

/** The narrow statistics read both backends satisfy; no daemon protocol. */
export interface UsageStatsReader {
  getStats(): Promise<SessionUsagePanelSnapshot>;
}

/**
 * Whether these totals come from a backend without full-request output speed.
 * Its sums and samples only support the rate over the generation window.
 */
export function isLegacySpeed(
  generation: SessionUsageGeneration | undefined,
): boolean {
  return generation?.totalOutputSpeedDurationMs === undefined;
}

/**
 * Output tokens per second over `durationMs`; undefined without output tokens
 * (no usage reported) or time.
 */
export function tokensPerSecond(
  outputTokenCount: number,
  durationMs: number,
): number | undefined {
  return outputTokenCount > 0 && durationMs > 0
    ? outputTokenCount / (durationMs / 1000)
    : undefined;
}

/** Prompt-side tokens; `prompt` already includes the cached part. */
export function inputTokens(tokens: SessionUsageTokens): number {
  return tokens.prompt > 0 ? tokens.prompt : tokens.cached;
}

export function totalTokens(tokens: SessionUsageTokens): number {
  const input = inputTokens(tokens);
  return tokens.total > 0
    ? Math.max(tokens.total, input + tokens.candidates)
    : input + tokens.candidates + tokens.thoughts;
}

export function outputTokens(tokens: SessionUsageTokens): number {
  return Math.max(0, totalTokens(tokens) - inputTokens(tokens));
}

/** Compact token counts: 1,390,000 → "1.39M", 199,076 → "199.1K". */
export function formatCompact(n: number): string {
  if (n >= 999_995_000) return trimZeros((n / 1_000_000_000).toFixed(2)) + 'B';
  if (n >= 999_950) return trimZeros((n / 1_000_000).toFixed(2)) + 'M';
  if (n >= 1_000) return trimZeros((n / 1_000).toFixed(1)) + 'K';
  return String(n);
}

/** Whole numbers from 10 tok/s up, one decimal below. */
export function formatSpeed(speed: number): string {
  const rounded = speed.toFixed(1);
  return Number(rounded) >= 10 ? String(Math.round(speed)) : rounded;
}

function trimZeros(value: string): string {
  return value.replace(/\.?0+$/, '');
}

/**
 * Token-weighted output tokens per second over the timed requests' time from
 * sending each request to its last visible output, TTFT included. Older
 * daemons do not send that time; their sums only support their own rate over
 * the generation window.
 */
export function outputSpeed(
  generation: SessionUsageGeneration | undefined,
  legacy: boolean,
): number | undefined {
  if (!generation) return undefined;
  return legacy
    ? tokensPerSecond(
        generation.totalThroughputOutputTokens,
        generation.totalGenerationDurationMs,
      )
    : tokensPerSecond(
        generation.totalOutputSpeedTokens ?? 0,
        generation.totalOutputSpeedDurationMs ?? 0,
      );
}

/** Recent main-conversation timed requests included in the headline speed. */
export const RECENT_SPEED_SAMPLE_COUNT = 10;

export const LEGACY_MIN_GENERATION_WINDOW_MS = 100;

export interface OutputSpeedReading {
  /** Headline output speed (tok/s). */
  speed: number;
  /** Pure generation-window speed (tok/s, excluding TTFT) over the same recent window. */
  generationSpeed?: number;
  /** Session-wide cumulative average speed (tok/s) across all models. */
  sessionAverageSpeed?: number;
  /** Average time to first token (ms) over the same population as `speed`. */
  firstTokenMs?: number;
  /** Display label of the model that produced `speed`, when scoped to one model. */
  modelLabel?: string;
  /** Number of recent main-conversation samples in the window. */
  sampleCount?: number;
  /** True when computed from recent main-conversation timingSamples. */
  isRecent: boolean;
  /** True when computed from generation-only timing (excludes TTFT). */
  legacy: boolean;
}

interface ActiveModelBucket {
  key: string;
  label: string;
  metrics: SessionUsageModelMetrics;
  legacy: boolean;
}

function normalizeModelCandidates(currentModel: string | undefined): string[] {
  const trimmed = currentModel?.trim();
  if (!trimmed) return [];
  const base = extractBareModelId(trimmed).trim();
  return base && base !== trimmed ? [trimmed, base] : [trimmed];
}

function matchActiveModels(
  entries: ActiveModelBucket[],
  currentModel: string | undefined,
): ActiveModelBucket[] {
  const candidates = normalizeModelCandidates(currentModel);
  if (candidates.length === 0) return [];
  for (const candidate of candidates) {
    const exact = entries.filter(
      (entry) => entry.key === candidate || entry.label === candidate,
    );
    if (exact.length > 0) return exact;
  }
  const base = candidates[candidates.length - 1]!;
  return entries.filter((entry) => entry.key.startsWith(`${base}::`));
}

function validMainSamples(
  samples: readonly SessionUsageTimingSample[] | undefined,
  legacy: boolean,
): SessionUsageTimingSample[] {
  if (!samples || samples.length === 0) return [];
  return samples.filter((sample) => {
    if (sample.source || sample.outputTokens <= 0) return false;
    if (legacy) return sample.generationMs >= LEGACY_MIN_GENERATION_WINDOW_MS;
    return sample.ttftMs + sample.generationMs > 0;
  });
}

function computeRecentWindowReading(
  samples: readonly SessionUsageTimingSample[],
  legacy: boolean,
  modelLabel: string | undefined,
  sessionAverageSpeed: number | undefined,
): OutputSpeedReading | undefined {
  if (samples.length === 0) return undefined;
  const recent = [...samples]
    .sort((a, b) => a.at - b.at)
    .slice(-RECENT_SPEED_SAMPLE_COUNT);
  let outputSum = 0;
  let durationMs = 0;
  let genOutputSum = 0;
  let genDurationMs = 0;
  let ttftSumMs = 0;
  for (const sample of recent) {
    outputSum += sample.outputTokens;
    ttftSumMs += sample.ttftMs;
    durationMs += legacy
      ? sample.generationMs
      : sample.ttftMs + sample.generationMs;
    if (
      !legacy &&
      sample.generationMs >= LEGACY_MIN_GENERATION_WINDOW_MS &&
      sample.outputTokens > 0
    ) {
      genOutputSum += sample.outputTokens;
      genDurationMs += sample.generationMs;
    }
  }
  const speed = tokensPerSecond(outputSum, durationMs);
  if (speed === undefined) return undefined;
  const generationSpeed = !legacy
    ? tokensPerSecond(genOutputSum, genDurationMs)
    : undefined;
  return {
    speed,
    ...(generationSpeed !== undefined ? { generationSpeed } : {}),
    ...(sessionAverageSpeed !== undefined ? { sessionAverageSpeed } : {}),
    firstTokenMs: ttftSumMs / recent.length,
    ...(modelLabel ? { modelLabel } : {}),
    sampleCount: recent.length,
    isRecent: true,
    legacy,
  };
}

function combinedModelGenerationSpeed(
  buckets: ActiveModelBucket[],
): { speed: number; legacy: boolean; firstTokenMs?: number } | undefined {
  let legacy = false;
  let timedRequests = 0;
  let totalTtftMs = 0;
  let totalGenerationDurationMs = 0;
  let totalThroughputOutputTokens = 0;
  let totalOutputSpeedTokens = 0;
  let totalOutputSpeedDurationMs = 0;
  for (const bucket of buckets) {
    const g = bucket.metrics.generation;
    if (!g) continue;
    if (bucket.legacy) legacy = true;
    timedRequests += g.timedRequests;
    totalTtftMs += g.totalTtftMs;
    totalGenerationDurationMs += g.totalGenerationDurationMs;
    totalThroughputOutputTokens += g.totalThroughputOutputTokens;
    totalOutputSpeedTokens += g.totalOutputSpeedTokens ?? 0;
    totalOutputSpeedDurationMs += g.totalOutputSpeedDurationMs ?? 0;
  }
  if (timedRequests <= 0) return undefined;
  const speed = outputSpeed(
    {
      timedRequests,
      totalTtftMs,
      totalGenerationDurationMs,
      totalThroughputOutputTokens,
      totalOutputSpeedTokens,
      totalOutputSpeedDurationMs,
    },
    legacy,
  );
  return speed !== undefined
    ? { speed, legacy, firstTokenMs: totalTtftMs / timedRequests }
    : undefined;
}

/**
 * Resolves the headline output speed shared by ComposerUsageStats and
 * TokenUsagePanel:
 *   1. Recent main-conversation samples (last 10) for the active model.
 *   2. Cumulative generation speed for the active model when no samples exist.
 *   3. Recent main-conversation samples for the most recently active main model.
 *   4. Session-wide cumulative output speed fallback.
 */
export function resolvePrimaryOutputSpeed(
  status: SessionUsageStatsSnapshot,
  totals: SessionUsageTotals,
  currentModel?: string,
): OutputSpeedReading | undefined {
  const sessionAverageSpeed = outputSpeed(
    totals.generation,
    totals.legacySpeed,
  );
  const activeEntries: ActiveModelBucket[] = Object.entries(status.models)
    .filter(([, metrics]) => metrics.api.totalRequests > 0)
    .map(([key, metrics]) => ({
      key,
      label: metrics.label ?? key,
      metrics,
      legacy: metrics.generation
        ? isLegacySpeed(metrics.generation)
        : totals.legacySpeed,
    }));

  const matched = matchActiveModels(activeEntries, currentModel);
  if (matched.length > 0) {
    const matchedLegacy = matched.some((entry) => entry.legacy);
    const matchedSamples = matched.flatMap((entry) =>
      validMainSamples(entry.metrics.timingSamples, matchedLegacy),
    );
    const label =
      matched.length === 1
        ? matched[0]!.label
        : (normalizeModelCandidates(currentModel).at(-1) ?? matched[0]!.label);
    const recentReading = computeRecentWindowReading(
      matchedSamples,
      matchedLegacy,
      label,
      sessionAverageSpeed,
    );
    if (recentReading) return recentReading;

    const cumulative = combinedModelGenerationSpeed(matched);
    if (cumulative) {
      return {
        speed: cumulative.speed,
        ...(sessionAverageSpeed !== undefined ? { sessionAverageSpeed } : {}),
        ...(cumulative.firstTokenMs !== undefined
          ? { firstTokenMs: cumulative.firstTokenMs }
          : {}),
        modelLabel: label,
        isRecent: false,
        legacy: cumulative.legacy,
      };
    }
  }

  const latestMainModel = activeEntries
    .map((entry) => {
      const samples = validMainSamples(
        entry.metrics.timingSamples,
        entry.legacy,
      );
      if (samples.length === 0) return undefined;
      const latestAt = samples.reduce(
        (max, sample) => (sample.at > max ? sample.at : max),
        samples[0]!.at,
      );
      return { entry, samples, latestAt };
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
    .sort(
      (a, b) =>
        b.latestAt - a.latestAt ||
        totalTokens(b.entry.metrics.tokens) -
          totalTokens(a.entry.metrics.tokens) ||
        a.entry.key.localeCompare(b.entry.key),
    )[0];

  if (latestMainModel) {
    const syntheticBucket =
      latestMainModel.entry.label === latestMainModel.entry.key &&
      (latestMainModel.entry.key === 'totals' ||
        latestMainModel.entry.key === 'overflow');
    const recentReading = computeRecentWindowReading(
      latestMainModel.samples,
      latestMainModel.entry.legacy,
      syntheticBucket ? undefined : latestMainModel.entry.label,
      sessionAverageSpeed,
    );
    if (recentReading) return recentReading;
  }

  if (sessionAverageSpeed === undefined) return undefined;
  return {
    speed: sessionAverageSpeed,
    sessionAverageSpeed,
    ...(totals.generation.timedRequests > 0
      ? {
          firstTokenMs:
            totals.generation.totalTtftMs / totals.generation.timedRequests,
        }
      : {}),
    isRecent: false,
    legacy: totals.legacySpeed,
  };
}

function trimSpeedSource(value: string): string {
  return value.replace(/[\s:：·,،]+$/u, '');
}

export function formatOutputSpeedSource(
  reading: OutputSpeedReading | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (!reading) return undefined;
  if (!reading.isRecent && !reading.modelLabel) {
    const source = t(
      reading.legacy
        ? 'tokenUsage.bar.speedSessionAvgGeneration'
        : 'tokenUsage.bar.speedSessionAvg',
      { speed: '' },
    );
    return trimSpeedSource(source) || undefined;
  }
  const source = reading.isRecent
    ? t(
        reading.legacy
          ? 'tokenUsage.bar.speedRecentGeneration'
          : 'tokenUsage.bar.speedRecentEffective',
        {
          model: reading.modelLabel ?? '',
          count: reading.sampleCount ?? 0,
          speed: '',
        },
      )
    : t(
        reading.legacy
          ? 'tokenUsage.bar.speedModelGeneration'
          : 'tokenUsage.bar.speedModelEffective',
        {
          model: reading.modelLabel ?? '',
          speed: '',
        },
      );
  return trimSpeedSource(source) || undefined;
}

export function formatOutputSpeedTooltip(
  reading: OutputSpeedReading | undefined,
  formatRate: (rate: number) => string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (!reading) return undefined;
  if (!reading.isRecent && !reading.modelLabel) return undefined;
  const formattedSpeed = t('tokenUsage.tokensPerSecond', {
    rate: formatRate(reading.speed),
  });
  const headline = reading.isRecent
    ? t(
        reading.legacy
          ? 'tokenUsage.bar.speedRecentGeneration'
          : 'tokenUsage.bar.speedRecentEffective',
        {
          model: reading.modelLabel ?? '',
          count: reading.sampleCount ?? 0,
          speed: formattedSpeed,
        },
      )
    : t(
        reading.legacy
          ? 'tokenUsage.bar.speedModelGeneration'
          : 'tokenUsage.bar.speedModelEffective',
        {
          model: reading.modelLabel ?? '',
          speed: formattedSpeed,
        },
      );
  const extras: string[] = [];
  if (!reading.legacy && reading.generationSpeed !== undefined) {
    extras.push(
      t('tokenUsage.bar.speedGenDetail', {
        speed: t('tokenUsage.tokensPerSecond', {
          rate: formatRate(reading.generationSpeed),
        }),
      }),
    );
  }
  if (reading.sessionAverageSpeed !== undefined) {
    extras.push(
      t('tokenUsage.bar.speedSessionAvg', {
        speed: t('tokenUsage.tokensPerSecond', {
          rate: formatRate(reading.sessionAverageSpeed),
        }),
      }),
    );
  }
  return extras.length > 0 ? `${headline} · ${extras.join(' · ')}` : headline;
}

export interface SessionUsageTotals {
  prompt: number;
  /** Prompt tokens across models that actually reported cached counts. */
  cachedKnownPrompt: number;
  /** True when at least one active model bucket did not report cache counts. */
  hasUnknownCacheBucket: boolean;
  cached: number;
  output: number;
  thoughts: number;
  total: number;
  requests: number;
  failed: number;
  generation: {
    timedRequests: number;
    totalTtftMs: number;
    totalGenerationDurationMs: number;
    totalThroughputOutputTokens: number;
    totalTimedGenerationDurationMs: number;
    totalOutputSpeedTokens: number;
    totalOutputSpeedDurationMs: number;
  };
  /** The backend predates or omits the full-request speed fields. */
  legacySpeed: boolean;
}

/** Session-wide sums over every model that served a request. */
export function summarizeSessionUsage(
  status: SessionUsageStatsSnapshot,
): SessionUsageTotals {
  const totals: SessionUsageTotals = {
    prompt: 0,
    cachedKnownPrompt: 0,
    hasUnknownCacheBucket: false,
    cached: 0,
    output: 0,
    thoughts: 0,
    total: 0,
    requests: 0,
    failed: 0,
    generation: {
      timedRequests: 0,
      totalTtftMs: 0,
      totalGenerationDurationMs: 0,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    },
    legacySpeed: false,
  };
  for (const metrics of Object.values(status.models)) {
    if (metrics.api.totalRequests <= 0) continue;
    const modelPrompt = inputTokens(metrics.tokens);
    totals.prompt += modelPrompt;
    if (metrics.cacheHitUnknown) {
      totals.hasUnknownCacheBucket = true;
    } else {
      totals.cachedKnownPrompt += modelPrompt;
      totals.cached += metrics.tokens.cached;
    }
    totals.output += outputTokens(metrics.tokens);
    totals.thoughts += metrics.tokens.thoughts;
    totals.total += totalTokens(metrics.tokens);
    totals.requests += metrics.api.totalRequests;
    totals.failed += metrics.api.totalErrors;
    const g = metrics.generation;
    if (g) {
      // Every model comes from the same daemon, so one tells which rule applies.
      if (isLegacySpeed(g)) totals.legacySpeed = true;
      totals.generation.timedRequests += g.timedRequests;
      totals.generation.totalTtftMs += g.totalTtftMs;
      totals.generation.totalGenerationDurationMs +=
        g.totalGenerationDurationMs;
      totals.generation.totalThroughputOutputTokens +=
        g.totalThroughputOutputTokens;
      totals.generation.totalTimedGenerationDurationMs +=
        g.totalTimedGenerationDurationMs ?? 0;
      totals.generation.totalOutputSpeedTokens += g.totalOutputSpeedTokens ?? 0;
      totals.generation.totalOutputSpeedDurationMs +=
        g.totalOutputSpeedDurationMs ?? 0;
    }
  }
  return totals;
}
