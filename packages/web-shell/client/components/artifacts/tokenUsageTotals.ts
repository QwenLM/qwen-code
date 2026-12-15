/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
    readonly at: number;
    readonly kind: string;
    readonly source?: string;
  }>;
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
    readonly tools: number;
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
