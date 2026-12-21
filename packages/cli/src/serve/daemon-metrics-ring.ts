/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseTurnTimingMeta,
  type TurnTimingMetaSummary,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';

/**
 * One time-bucketed sample of daemon activity, sized for bottleneck analysis:
 * load, throughput, latency, resource pressure, and token burn are all stamped
 * on the SAME timeline so an operator can line up "10 tasks running at once"
 * against event-loop lag, queue wait, memory, and API latency to see *where*
 * the daemon is actually spending / stalling.
 *
 * Each bucket covers the window `(t - intervalMs, t]`. Fields fall into two
 * kinds:
 *  - **window aggregates** (`requests`, `tokensIn`, the `*P95Ms`/`*P50Ms`
 *    percentiles, `promptsCompleted`, `pipe*Bytes`, `rateLimitRejected`,
 *    `llmApiErrors`, `llmApiRetries`): summarize everything that happened
 *    *during* the window.
 *  - **gauges** (`activeSessions`, `activePrompts`, `queuedPrompts`,
 *    `cpuPercent`, `rssBytes`, `heapUsedBytes`, `eventLoopLagP99Ms`, the
 *    `*Connections`): the instantaneous reading at seal time `t`.
 * Windowing server-side means the client never diffs cumulative counters — it
 * plots the series verbatim.
 */
export interface DaemonMetricsBucket {
  /** Epoch ms at which this bucket was sealed (window end). */
  t: number;

  // —— Load / concurrency (gauge @ seal) ——
  /** Active sessions at seal time. */
  activeSessions: number;
  /** In-flight prompts at seal time — the count of tasks running concurrently. */
  activePrompts: number;
  /** Prompts queued (accepted but not yet dispatched) across all sessions at
   *  seal time — the backpressure depth complementing prompt queue-wait. */
  queuedPrompts: number;

  // —— HTTP throughput / latency (window aggregate) ——
  /** HTTP requests completed in this window. */
  requests: number;
  /** Subset of `requests` that returned a 4xx/5xx status. */
  errors: number;
  /** Median HTTP request duration over the window (ms); 0 when idle. */
  latencyP50Ms: number;
  /** p95 HTTP request duration over the window (ms); 0 when idle. */
  latencyP95Ms: number;

  // —— Prompt (task) latency (window aggregate) ——
  /** Prompts that finished in this window (task throughput). */
  promptsCompleted: number;
  /** p95 time prompts spent waiting in the per-session FIFO queue (ms); 0 when
   *  none finished. A rising queue-wait under load is the backpressure signal. */
  promptQueueWaitP95Ms: number;
  /** p95 end-to-end prompt duration, dispatch→completion (ms); 0 when none. */
  promptDurationP95Ms: number;

  // —— Model / LLM latency (window aggregate) ——
  /** Median per-round LLM API round-trip over the window (ms); 0 when none.
   *  This is daemon→model time (from the token frame's `_meta.durationMs`), NOT
   *  the client→daemon HTTP `latency*` above — it separates "model is slow"
   *  from "we are slow". */
  llmApiP50Ms: number;
  /** p95 per-round LLM API round-trip over the window (ms); 0 when none. */
  llmApiP95Ms: number;
  /** Model API errors in this window (one per failed model API attempt) — the
   *  provider-side failures, distinct from the client→daemon HTTP `errors`
   *  above. Rides the per-round token frame's `_meta`. */
  llmApiErrors: number;
  /** Automatic backoff retries in this window (one per retried attempt). A
   *  rising retry count is the early-warning signal that the model endpoint is
   *  throttling/flapping before it turns into hard `llmApiErrors`. */
  llmApiRetries: number;

  // —— Resource pressure (gauge @ seal) ——
  /** Process CPU utilization over the window, percent of total capacity across
   *  all cores, clamped to [0,100]. Complements memory as the other half of "how
   *  much did it cost"; event-loop lag is only an indirect saturation signal. */
  cpuPercent: number;
  /** Resident set size at seal time (bytes). */
  rssBytes: number;
  /** V8 heap used at seal time (bytes). */
  heapUsedBytes: number;
  /** Event-loop lag p99 over the window (ms) — the CPU-saturation / blocking
   *  signal. Sampled from a window-scoped histogram the host resets each seal,
   *  so it reflects *this* interval, not a since-start average. */
  eventLoopLagP99Ms: number;

  // —— IPC / transport (window aggregate + gauges) ——
  /** Bytes received from the ACP child over the stdio pipe in this window. */
  pipeInBytes: number;
  /** Bytes sent to the ACP child over the stdio pipe in this window. */
  pipeOutBytes: number;
  /** Active REST/SSE streams at seal time. */
  sseConnections: number;
  /** Active ACP WebSocket streams at seal time. */
  wsConnections: number;
  /** Active ACP connections at seal time. */
  acpConnections: number;
  /** Rate-limited (429) rejections in this window across all tiers. */
  rateLimitRejected: number;

  // —— Token burn (window aggregate) ——
  /** Input (prompt) tokens attributed to model turns in this window. */
  tokensIn: number;
  /** Output (completion) tokens attributed to model turns in this window. */
  tokensOut: number;

  // —— ACP child processes (gauge @ seal; self-reported over ACP) ——
  /** Aggregate ACP child process CPU utilization across all managed workspace
   *  runtimes at seal time, percent of total capacity across all cores
   *  (clamped [0,100]) — where the real LLM/tool work runs (the daemon itself
   *  mostly just forwards). 0 when no child / not reported. */
  childCpuPercent: number;
  /** Aggregate ACP child process resident set size across all managed
   *  workspace runtimes at seal time (bytes); 0 when none. */
  childRssBytes: number;
}

/** Instantaneous gauges the host reads and hands to {@link DaemonMetricsRing.sample}. */
export interface DaemonMetricsGauges {
  cpuPercent: number;
  rssBytes: number;
  heapUsedBytes: number;
  activeSessions: number;
  activePrompts: number;
  queuedPrompts: number;
  eventLoopLagP99Ms: number;
  sseConnections: number;
  wsConnections: number;
  acpConnections: number;
  /** Per-window rate-limit rejections (host diffs the since-start counter). */
  rateLimitRejected: number;
  /** Aggregate ACP child process CPU % across managed runtimes; 0 when none. */
  childCpuPercent: number;
  /** Aggregate ACP child process RSS bytes across managed runtimes; 0 when none. */
  childRssBytes: number;
}

export interface DaemonMetricsRingOptions {
  /** Max buckets retained; the oldest is evicted once full. */
  capacity: number;
}

// Cap the per-window sample used for percentiles so a burst in a single
// interval can't grow an unbounded array. Far more than a loopback daemon sees
// in one window, and keeps the per-seal sort cheap; the plain counters
// (`requests`, `promptsCompleted`, tokens, pipe bytes) still accrue exactly
// past the cap.
const MAX_SAMPLES_PER_WINDOW = 4096;

/** Host sampler cadence the recent-route retention policy is sized against. */
const RECENT_ROUTE_SAMPLE_MS = 5_000;

/** Recent bucket count aggregated for slow-route diagnostics (~60 s at 5 s). */
const RECENT_ROUTE_WINDOW_BUCKETS = 12;

/**
 * Wall-clock horizon for the same window. Bucket count alone is not a time
 * bound: when the host sampler stalls (machine sleep, event-loop stall) no
 * buckets are sealed, so pre-gap traffic would still be reported as a "last
 * ~60 s" hotspot minutes later and mis-attribute an observation-gap warning.
 */
const RECENT_ROUTE_WINDOW_MS =
  RECENT_ROUTE_WINDOW_BUCKETS * RECENT_ROUTE_SAMPLE_MS;

/** Cap on distinct route templates tracked per 5 s window (above daemon route cardinality). */
export const MAX_ROUTES_PER_WINDOW = 256;

/** Default threshold (ms) for flagging a route as slow in diagnostics. */
export const DEFAULT_SLOW_ROUTE_MIN_MS = 250;

/** Default maximum number of slow routes returned in a snapshot. */
export const DEFAULT_SLOW_ROUTE_LIMIT = 5;

/** One aggregated hotspot row for Daemon Status overload diagnostics. */
export interface DaemonSlowRouteSummary {
  /** Normalized low-cardinality HTTP route template. */
  route: string;
  /** Completed requests for this route in the recent window. */
  count: number;
  /** Slowest single request duration in the recent window (ms). */
  maxMs: number;
  /** Mean request duration in the recent window (ms). */
  avgMs: number;
  /** Completed requests at or above the slow threshold (250 ms) in the recent window. */
  slowCount: number;
  /** Epoch ms when this route last completed a request in the recent window. */
  lastSeenAtMs: number;
}

interface RouteWindowAccumulator {
  count: number;
  totalMs: number;
  maxMs: number;
  slowCount: number;
  lastSeenAtMs: number;
}

/** Rolling turn critical-path and milestone aggregate over retained windows. */
export interface DaemonTurnTimingSummary {
  samples: number;
  completeSamples: number;
  incompleteSamples: number;
  durationP50Ms: number;
  durationP95Ms: number;
  avgMs: {
    sampling: number;
    retryBackoff: number;
    compaction: number;
    autoReview: number;
    userWait: number;
    tools: number;
    overhead: number;
    unknown: number;
  };
  milestonesP95Ms: {
    ttft: number;
    firstVisibleText: number;
    firstToolStart: number;
  };
  incompleteReasons: Record<string, number>;
}

interface TurnTimingWindowAccumulator {
  samples: number;
  completeSamples: number;
  incompleteSamples: number;
  durations: number[];
  ttft: number[];
  firstVisibleText: number[];
  firstToolStart: number[];
  samplingTotalMs: number;
  retryBackoffTotalMs: number;
  compactionTotalMs: number;
  autoReviewTotalMs: number;
  userWaitTotalMs: number;
  toolsTotalMs: number;
  overheadTotalMs: number;
  unknownTotalMs: number;
  incompleteReasons: Map<string, number>;
}

function createTurnTimingWindow(): TurnTimingWindowAccumulator {
  return {
    samples: 0,
    completeSamples: 0,
    incompleteSamples: 0,
    durations: [],
    ttft: [],
    firstVisibleText: [],
    firstToolStart: [],
    samplingTotalMs: 0,
    retryBackoffTotalMs: 0,
    compactionTotalMs: 0,
    autoReviewTotalMs: 0,
    userWaitTotalMs: 0,
    toolsTotalMs: 0,
    overheadTotalMs: 0,
    unknownTotalMs: 0,
    incompleteReasons: new Map(),
  };
}

/**
 * Fixed-size ring of {@link DaemonMetricsBucket}. Accumulates event-driven
 * activity (requests, prompt/LLM latencies, tokens, pipe bytes) into an open
 * window; {@link sample} folds in the gauges and seals the window into a bucket
 * on a fixed cadence driven by the daemon host. Pure data structure — no
 * Node/timer deps — so it unit-tests directly and the host owns the clock and
 * the gauge reads. Lives in the daemon process, so history survives dialog
 * open/close and browser reload.
 */
export class DaemonMetricsRing {
  private readonly capacity: number;
  private readonly buckets: DaemonMetricsBucket[] = [];
  private readonly recentRouteWindows: Array<
    Map<string, RouteWindowAccumulator>
  > = [];
  private readonly turnTimingWindows: TurnTimingWindowAccumulator[] = [];
  private curTurnTiming: TurnTimingWindowAccumulator = createTurnTimingWindow();
  private curRequests = 0;
  private curErrors = 0;
  private readonly curDurations: number[] = [];
  private curRoutes = new Map<string, RouteWindowAccumulator>();
  private curPromptsCompleted = 0;
  private readonly curQueueWaits: number[] = [];
  private readonly curPromptDurations: number[] = [];
  private readonly curLlmDurations: number[] = [];
  private curLlmApiErrors = 0;
  private curLlmApiRetries = 0;
  private curPipeInBytes = 0;
  private curPipeOutBytes = 0;
  private curTokensIn = 0;
  private curTokensOut = 0;

  constructor(options: DaemonMetricsRingOptions) {
    this.capacity = Math.max(1, Math.floor(options.capacity));
  }

  /** Fold one completed HTTP request into the open window. */
  recordRequest(
    durationMs: number,
    statusCode: number,
    route?: string,
    nowMs = Date.now(),
  ): void {
    this.curRequests += 1;
    if (statusCode >= 400) this.curErrors += 1;
    pushCapped(this.curDurations, durationMs);
    if (route && Number.isFinite(durationMs) && durationMs >= 0) {
      const isSlow = durationMs >= DEFAULT_SLOW_ROUTE_MIN_MS;
      let acc = this.curRoutes.get(route);
      // A sampler stall leaves the open window spanning the gap. Drop the
      // stale entry before folding, or the pre-gap peak would be merged into
      // post-gap traffic and still surface as a recent hotspot.
      if (acc && nowMs - acc.lastSeenAtMs > RECENT_ROUTE_WINDOW_MS) {
        this.curRoutes.delete(route);
        acc = undefined;
      }
      if (!acc) {
        if (this.curRoutes.size >= MAX_ROUTES_PER_WINDOW && isSlow) {
          // Pathological backstop (cap 256 sits above the daemon's ~155 route
          // templates): evict the fastest fast-only entry first; if all slots
          // are already slow, evict the smallest-peak entry only when the
          // incoming completion is slower (retaining the highest peaks; a
          // completion slower than no resident peak is dropped).
          let fastEvictKey: string | undefined;
          let fastEvictMaxMs = Infinity;
          let slowEvictKey: string | undefined;
          let slowEvictMaxMs = Infinity;
          for (const [k, stats] of this.curRoutes) {
            if (stats.slowCount === 0) {
              if (stats.maxMs < fastEvictMaxMs) {
                fastEvictKey = k;
                fastEvictMaxMs = stats.maxMs;
              }
            } else if (stats.maxMs < slowEvictMaxMs) {
              slowEvictKey = k;
              slowEvictMaxMs = stats.maxMs;
            }
          }
          if (fastEvictKey !== undefined) {
            this.curRoutes.delete(fastEvictKey);
          } else if (
            slowEvictKey !== undefined &&
            durationMs > slowEvictMaxMs
          ) {
            this.curRoutes.delete(slowEvictKey);
          }
        }
        if (this.curRoutes.size < MAX_ROUTES_PER_WINDOW) {
          acc = {
            count: 0,
            totalMs: 0,
            maxMs: 0,
            slowCount: 0,
            lastSeenAtMs: 0,
          };
          this.curRoutes.set(route, acc);
        }
      }
      if (acc) {
        acc.count += 1;
        acc.totalMs += durationMs;
        if (durationMs > acc.maxMs) acc.maxMs = durationMs;
        if (isSlow) acc.slowCount += 1;
        if (nowMs > acc.lastSeenAtMs) acc.lastSeenAtMs = nowMs;
      }
    }
  }

  /** Fold one prompt's queue wait (dispatched from the per-session FIFO). */
  recordPromptQueueWait(durationMs: number): void {
    pushCapped(this.curQueueWaits, durationMs);
  }

  /** Fold one finished prompt's end-to-end duration (also counts throughput). */
  recordPromptDuration(durationMs: number): void {
    this.curPromptsCompleted += 1;
    pushCapped(this.curPromptDurations, durationMs);
  }

  /** Fold one model round's LLM API round-trip time (from the token frame). */
  recordLlmDuration(durationMs: number): void {
    pushCapped(this.curLlmDurations, durationMs);
  }

  /**
   * Fold one model round's per-round model-API-error and automatic-retry
   * increments (from the same token frame) into the open window. Both are
   * plain counters — a burst in one window accrues exactly, past the sample
   * cap that only bounds the percentile arrays. Non-finite / negative inputs
   * are ignored so a malformed frame cannot poison the totals.
   */
  recordApiActivity(errors: number, retries: number): void {
    if (Number.isFinite(errors) && errors > 0) this.curLlmApiErrors += errors;
    if (Number.isFinite(retries) && retries > 0) {
      this.curLlmApiRetries += retries;
    }
  }

  /** Fold one ACP-child pipe message's payload size into the open window. */
  recordPipe(direction: 'inbound' | 'outbound', bytes: number): void {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    if (direction === 'inbound') this.curPipeInBytes += bytes;
    else this.curPipeOutBytes += bytes;
  }

  /** Fold one model turn's token usage into the open window. */
  recordTokens(inputTokens: number, outputTokens: number): void {
    if (Number.isFinite(inputTokens) && inputTokens > 0) {
      this.curTokensIn += inputTokens;
    }
    if (Number.isFinite(outputTokens) && outputTokens > 0) {
      this.curTokensOut += outputTokens;
    }
  }

  /** Fold one finalized turn's critical-path summary into the open window. */
  recordTurnTiming(raw: TurnTimingMetaSummary): void {
    const parsed = parseTurnTimingMeta(raw);
    if (!parsed) return;
    const acc = this.curTurnTiming;
    acc.samples += 1;
    pushCapped(acc.durations, parsed.durationMs);
    if (parsed.milestones?.ttftMs !== undefined) {
      pushCapped(acc.ttft, parsed.milestones.ttftMs);
    }
    if (parsed.milestones?.firstVisibleTextMs !== undefined) {
      pushCapped(acc.firstVisibleText, parsed.milestones.firstVisibleTextMs);
    }
    if (parsed.milestones?.firstToolStartMs !== undefined) {
      pushCapped(acc.firstToolStart, parsed.milestones.firstToolStartMs);
    }
    if (parsed.status === 'complete' && parsed.durations) {
      acc.completeSamples += 1;
      acc.samplingTotalMs += parsed.durations.samplingMs;
      acc.retryBackoffTotalMs += parsed.durations.retryBackoffMs;
      acc.compactionTotalMs += parsed.durations.compactionMs;
      acc.autoReviewTotalMs += parsed.durations.autoReviewMs;
      acc.userWaitTotalMs += parsed.durations.userWaitMs;
      acc.toolsTotalMs += parsed.durations.toolsMs;
      acc.overheadTotalMs += parsed.durations.overheadMs;
      acc.unknownTotalMs += parsed.durations.unknownMs;
    } else {
      acc.incompleteSamples += 1;
      for (const reason of parsed.incompleteReasons ?? []) {
        acc.incompleteReasons.set(
          reason,
          (acc.incompleteReasons.get(reason) ?? 0) + 1,
        );
      }
    }
  }

  /**
   * Seal the open window into a bucket stamped at `now` (folding in the
   * gauges), append it, evict the oldest past capacity, then reset the
   * accumulators for the next window.
   */
  sample(now: number, gauges: DaemonMetricsGauges): void {
    // Gauges come from host getters (process.memoryUsage(), the event-loop
    // histogram, bridge counters); sanitize each so a NaN/±Infinity from an
    // unexpected state (e.g. a histogram percentile queried right after reset)
    // serializes as 0 rather than JSON `null`, which would gap the chart. The
    // window aggregates below are already finite: percentile() returns 0 for an
    // empty sample and the counters only accumulate finite values.
    this.buckets.push({
      t: now,
      activeSessions: finiteGauge(gauges.activeSessions),
      activePrompts: finiteGauge(gauges.activePrompts),
      queuedPrompts: finiteGauge(gauges.queuedPrompts),
      requests: this.curRequests,
      errors: this.curErrors,
      latencyP50Ms: percentile(this.curDurations, 0.5),
      latencyP95Ms: percentile(this.curDurations, 0.95),
      promptsCompleted: this.curPromptsCompleted,
      promptQueueWaitP95Ms: percentile(this.curQueueWaits, 0.95),
      promptDurationP95Ms: percentile(this.curPromptDurations, 0.95),
      llmApiP50Ms: percentile(this.curLlmDurations, 0.5),
      llmApiP95Ms: percentile(this.curLlmDurations, 0.95),
      llmApiErrors: this.curLlmApiErrors,
      llmApiRetries: this.curLlmApiRetries,
      cpuPercent: finiteGauge(gauges.cpuPercent),
      rssBytes: finiteGauge(gauges.rssBytes),
      heapUsedBytes: finiteGauge(gauges.heapUsedBytes),
      eventLoopLagP99Ms: finiteGauge(gauges.eventLoopLagP99Ms),
      pipeInBytes: this.curPipeInBytes,
      pipeOutBytes: this.curPipeOutBytes,
      sseConnections: finiteGauge(gauges.sseConnections),
      wsConnections: finiteGauge(gauges.wsConnections),
      acpConnections: finiteGauge(gauges.acpConnections),
      rateLimitRejected: finiteGauge(gauges.rateLimitRejected),
      tokensIn: this.curTokensIn,
      tokensOut: this.curTokensOut,
      childCpuPercent: finiteGauge(gauges.childCpuPercent),
      childRssBytes: finiteGauge(gauges.childRssBytes),
    });
    if (this.buckets.length > this.capacity) {
      this.buckets.splice(0, this.buckets.length - this.capacity);
    }
    this.recentRouteWindows.push(this.curRoutes);
    if (this.recentRouteWindows.length > RECENT_ROUTE_WINDOW_BUCKETS) {
      this.recentRouteWindows.shift();
    }
    this.turnTimingWindows.push(this.curTurnTiming);
    if (this.turnTimingWindows.length > this.capacity) {
      this.turnTimingWindows.splice(
        0,
        this.turnTimingWindows.length - this.capacity,
      );
    }
    this.curTurnTiming = createTurnTimingWindow();
    this.curRequests = 0;
    this.curErrors = 0;
    this.curDurations.length = 0;
    this.curRoutes = new Map();
    this.curPromptsCompleted = 0;
    this.curQueueWaits.length = 0;
    this.curPromptDurations.length = 0;
    this.curLlmDurations.length = 0;
    this.curLlmApiErrors = 0;
    this.curLlmApiRetries = 0;
    this.curPipeInBytes = 0;
    this.curPipeOutBytes = 0;
    this.curTokensIn = 0;
    this.curTokensOut = 0;
  }

  /** Oldest→newest copy of the retained buckets (safe to serialize). */
  snapshot(): DaemonMetricsBucket[] {
    return this.buckets.slice();
  }

  /**
   * Top slow normalized routes observed over the recent rolling window (~60 s)
   * plus the current open window. Only routes whose peak request latency meets
   * `minMaxMs` (default 250 ms) are included, sorted slowest first. Retention is
   * bounded by both bucket count and elapsed wall-clock time against `nowMs`.
   */
  slowRoutesSnapshot(options?: {
    minMaxMs?: number;
    limit?: number;
    nowMs?: number;
  }): DaemonSlowRouteSummary[] {
    const minMaxMs = options?.minMaxMs ?? DEFAULT_SLOW_ROUTE_MIN_MS;
    const limit = Math.max(1, options?.limit ?? DEFAULT_SLOW_ROUTE_LIMIT);
    const nowMs = options?.nowMs ?? Date.now();
    const merged = new Map<string, RouteWindowAccumulator>();
    const addWindow = (win: Map<string, RouteWindowAccumulator>) => {
      for (const [route, stats] of win) {
        // Applies to the open window too, so a request recorded before a long
        // gap expires even if no seal has happened since.
        if (nowMs - stats.lastSeenAtMs > RECENT_ROUTE_WINDOW_MS) continue;
        const cur = merged.get(route);
        if (!cur) {
          merged.set(route, { ...stats });
        } else {
          cur.count += stats.count;
          cur.totalMs += stats.totalMs;
          if (stats.maxMs > cur.maxMs) cur.maxMs = stats.maxMs;
          cur.slowCount += stats.slowCount;
          if (stats.lastSeenAtMs > cur.lastSeenAtMs) {
            cur.lastSeenAtMs = stats.lastSeenAtMs;
          }
        }
      }
    };
    for (const win of this.recentRouteWindows) {
      addWindow(win);
    }
    addWindow(this.curRoutes);

    const rows: DaemonSlowRouteSummary[] = [];
    for (const [route, stats] of merged) {
      if (stats.maxMs < minMaxMs) continue;
      rows.push({
        route,
        count: stats.count,
        maxMs: Math.round(stats.maxMs),
        avgMs: stats.count > 0 ? Math.round(stats.totalMs / stats.count) : 0,
        slowCount: stats.slowCount,
        lastSeenAtMs: stats.lastSeenAtMs,
      });
    }
    rows.sort(
      (a, b) =>
        b.maxMs - a.maxMs ||
        b.slowCount - a.slowCount ||
        b.count - a.count ||
        a.route.localeCompare(b.route),
    );
    return rows.slice(0, limit);
  }

  /**
   * Aggregated turn critical-path breakdown and milestone p95s across all
   * retained windows plus the current open window.
   */
  turnTimingSnapshot(): DaemonTurnTimingSummary {
    let samples = 0;
    let completeSamples = 0;
    let incompleteSamples = 0;
    const durations: number[] = [];
    const ttft: number[] = [];
    const firstVisibleText: number[] = [];
    const firstToolStart: number[] = [];
    let samplingTotalMs = 0;
    let retryBackoffTotalMs = 0;
    let compactionTotalMs = 0;
    let autoReviewTotalMs = 0;
    let userWaitTotalMs = 0;
    let toolsTotalMs = 0;
    let overheadTotalMs = 0;
    let unknownTotalMs = 0;
    const incompleteReasons: Record<string, number> = {};

    const fold = (win: TurnTimingWindowAccumulator) => {
      samples += win.samples;
      completeSamples += win.completeSamples;
      incompleteSamples += win.incompleteSamples;
      for (const v of win.durations) durations.push(v);
      for (const v of win.ttft) ttft.push(v);
      for (const v of win.firstVisibleText) firstVisibleText.push(v);
      for (const v of win.firstToolStart) firstToolStart.push(v);
      samplingTotalMs += win.samplingTotalMs;
      retryBackoffTotalMs += win.retryBackoffTotalMs;
      compactionTotalMs += win.compactionTotalMs;
      autoReviewTotalMs += win.autoReviewTotalMs;
      userWaitTotalMs += win.userWaitTotalMs;
      toolsTotalMs += win.toolsTotalMs;
      overheadTotalMs += win.overheadTotalMs;
      unknownTotalMs += win.unknownTotalMs;
      for (const [reason, count] of win.incompleteReasons) {
        incompleteReasons[reason] = (incompleteReasons[reason] ?? 0) + count;
      }
    };

    for (const win of this.turnTimingWindows) {
      fold(win);
    }
    fold(this.curTurnTiming);

    const mean = (total: number): number =>
      completeSamples > 0 ? Math.round(total / completeSamples) : 0;

    return {
      samples,
      completeSamples,
      incompleteSamples,
      durationP50Ms: percentile(durations, 0.5),
      durationP95Ms: percentile(durations, 0.95),
      avgMs: {
        sampling: mean(samplingTotalMs),
        retryBackoff: mean(retryBackoffTotalMs),
        compaction: mean(compactionTotalMs),
        autoReview: mean(autoReviewTotalMs),
        userWait: mean(userWaitTotalMs),
        tools: mean(toolsTotalMs),
        overhead: mean(overheadTotalMs),
        unknown: mean(unknownTotalMs),
      },
      milestonesP95Ms: {
        ttft: percentile(ttft, 0.95),
        firstVisibleText: percentile(firstVisibleText, 0.95),
        firstToolStart: percentile(firstToolStart, 0.95),
      },
      incompleteReasons,
    };
  }
}

/** Coerce a host-supplied gauge to a finite number (NaN/±Infinity → 0) so a
 *  bad reading serializes as 0 rather than JSON null and never gaps the chart. */
function finiteGauge(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Append a finite, non-negative duration up to the per-window cap. */
function pushCapped(target: number[], value: number): void {
  if (
    Number.isFinite(value) &&
    value >= 0 &&
    target.length < MAX_SAMPLES_PER_WINDOW
  ) {
    target.push(value);
  }
}

/**
 * Nearest-rank percentile over an UNSORTED sample (sorts a copy). Returns 0 for
 * an empty sample so an idle window reads as a clean zero rather than NaN.
 */
function percentile(samples: readonly number[], q: number): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const rank = Math.ceil(q * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

export interface DaemonPipeDirectionStats {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

export interface DaemonPromptQueueWaitStats {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number | null;
}

export function createDaemonPerfCounters(): {
  pipeStats: {
    inbound: DaemonPipeDirectionStats;
    outbound: DaemonPipeDirectionStats;
  };
  promptQueueWaitStats: DaemonPromptQueueWaitStats;
} {
  return {
    pipeStats: {
      inbound: { count: 0, totalBytes: 0, maxBytes: 0 },
      outbound: { count: 0, totalBytes: 0, maxBytes: 0 },
    },
    promptQueueWaitStats: { count: 0, totalMs: 0, maxMs: 0, lastMs: null },
  };
}

export function buildDaemonPerfSnapshot<TEventLoop, TPipe>(
  eventLoop: TEventLoop,
  promptQueueWait: DaemonPromptQueueWaitStats,
  pipe: { inbound: TPipe; outbound: TPipe },
): {
  eventLoop: TEventLoop;
  promptQueueWait: {
    count: number;
    meanMs: number;
    maxMs: number;
    lastMs: number | null;
  };
  pipe: { inbound: TPipe; outbound: TPipe };
} {
  return {
    eventLoop,
    promptQueueWait: {
      count: promptQueueWait.count,
      meanMs:
        promptQueueWait.count === 0
          ? 0
          : promptQueueWait.totalMs / promptQueueWait.count,
      maxMs: promptQueueWait.maxMs,
      lastMs: promptQueueWait.lastMs,
    },
    pipe: {
      inbound: { ...pipe.inbound },
      outbound: { ...pipe.outbound },
    },
  };
}

export interface ChildResourceSnapshotLike {
  readonly rssBytes: number;
  readonly cpuPercent: number;
}

export interface ChildResourceBridgeLike {
  readonly liveChannelCount?: number;
  isChannelLive?(): boolean;
  getChildResourceSnapshot?(): ChildResourceSnapshotLike | undefined;
}

/**
 * Deduplicate managed workspace runtimes by bridge identity so metrics and
 * memory snapshots never double-count a shared bridge or its live children.
 */
export function dedupeManagedRuntimesByBridge<
  T extends { readonly bridge: object },
>(runtimes: readonly T[]): T[] {
  const seenBridges = new Set<object>();
  const unique: T[] = [];
  for (const runtime of runtimes) {
    if (seenBridges.has(runtime.bridge)) continue;
    seenBridges.add(runtime.bridge);
    unique.push(runtime);
  }
  return unique;
}

/**
 * Aggregate cached ACP child CPU and RSS across every managed workspace
 * runtime using the same `listManaged()` process-holding set and live-channel
 * gate as `runtime.memory.children`, deduplicated by bridge instance.
 */
export function aggregateManagedChildResources(
  runtimes: ReadonlyArray<{ readonly bridge: ChildResourceBridgeLike }>,
): { childCpuPercent: number; childRssBytes: number } {
  let childCpuPercent = 0;
  let childRssBytes = 0;
  for (const runtime of dedupeManagedRuntimesByBridge(runtimes)) {
    const bridge = runtime.bridge;
    const liveChildren =
      bridge.liveChannelCount ??
      (bridge.isChannelLive ? (bridge.isChannelLive() ? 1 : 0) : 1);
    if (liveChildren <= 0) continue;
    const snapshot = bridge.getChildResourceSnapshot?.();
    if (!snapshot) continue;
    if (Number.isFinite(snapshot.rssBytes) && snapshot.rssBytes > 0) {
      childRssBytes += snapshot.rssBytes;
    }
    if (Number.isFinite(snapshot.cpuPercent) && snapshot.cpuPercent > 0) {
      childCpuPercent += snapshot.cpuPercent;
    }
  }
  return {
    childCpuPercent: Math.min(100, childCpuPercent),
    childRssBytes,
  };
}
