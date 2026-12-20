/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildTimeline } from './buildTimeline';
import type { Trajectory } from './types';

interface RankedCall {
  key: string;
  label: string;
  value: number;
}

export interface TrajectorySummary {
  requestActiveMs?: number;
  toolActiveMs?: number;
  longest: RankedCall[];
  mostTokens: RankedCall[];
  turnCount: number;
  requestCount: number;
  toolCount: number;
  requestFailures: number;
  toolFailures: number;
  mainRequestMs?: number;
  elapsedMs?: number;
  activeMs?: number;
  plottedCount: number;
  missingStartCount: number;
  missingTimingCount: number;
  /**
   * Main-session requests that reported usage; absent when none did. Each side
   * sums only the requests that reported it, so `inputReports`/`outputReports`
   * say how many that was. `complete` counts the ones reporting both, which is
   * the only population the token ranking draws from.
   */
  tokens?: {
    input: number;
    output: number;
    cached?: number;
    reports: number;
    inputReports: number;
    outputReports: number;
    complete: number;
  };
}

export function summarizeTrajectory(trajectory: Trajectory): TrajectorySummary {
  const summary: TrajectorySummary = {
    longest: [],
    mostTokens: [],
    turnCount: trajectory.turns.length,
    requestCount: 0,
    toolCount: 0,
    requestFailures: 0,
    toolFailures: 0,
    plottedCount: 0,
    missingStartCount: 0,
    missingTimingCount: 0,
  };
  for (const [index, row] of trajectory.rows.entries()) {
    if (row.kind === 'phase') {
      if (
        Number.isFinite(row.timing.startedAt) &&
        row.timing.startedAt > 0 &&
        Number.isFinite(row.timing.durationMs) &&
        row.timing.durationMs >= 0
      ) {
        summary.plottedCount++;
      }
      continue;
    }
    if (row.kind !== 'request' && row.kind !== 'tool') continue;
    const name = row.kind === 'request' ? row.model : row.block.toolName;
    const id =
      row.kind === 'request' && row.requestIndex !== undefined
        ? `#${row.requestIndex}`
        : `↳ ${index + 1}`;
    const call = { key: row.key, label: `${id} ${name ?? ''}`.trim() };
    if (row.timing)
      summary.longest.push({ ...call, value: row.timing.durationMs });
    if (row.kind === 'request') {
      summary.requestCount++;
      if (row.status === 'error') summary.requestFailures++;
      if (row.depth === 0) {
        summary.mainRequestMs =
          (summary.mainRequestMs ?? 0) + row.timing.durationMs;
        if (row.usage) {
          const tokens = (summary.tokens ??= {
            input: 0,
            output: 0,
            reports: 0,
            inputReports: 0,
            outputReports: 0,
            complete: 0,
          });
          tokens.reports++;
          if (row.usage.cachedTokens !== undefined) {
            tokens.cached = (tokens.cached ?? 0) + row.usage.cachedTokens;
          }
          const noInput =
            row.missingUsage === 'input' || row.missingUsage === 'both';
          const noOutput =
            row.missingUsage === 'output' || row.missingUsage === 'both';
          if (!noInput) {
            tokens.input += row.usage.inputTokens;
            tokens.inputReports++;
          }
          if (!noOutput) {
            tokens.output += row.usage.outputTokens;
            tokens.outputReports++;
          }
          // A half-reported round cannot be compared with a whole one: its
          // zero side is an absence, not a measurement.
          if (!noInput && !noOutput) {
            tokens.complete++;
            summary.mostTokens.push({
              ...call,
              value: row.usage.inputTokens + row.usage.outputTokens,
            });
          }
        }
      }
    } else {
      summary.toolCount++;
      const status = row.toolStatus ?? row.block.status;
      if (status === 'error' || status === 'failed') summary.toolFailures++;
      if (row.timing === undefined) {
        summary.missingTimingCount++;
        continue;
      }
    }
    if (row.timing?.startedAt === undefined) summary.missingStartCount++;
    else summary.plottedCount++;
  }
  const timeline = buildTimeline(trajectory, { mode: 'clock' });
  if (timeline) {
    summary.elapsedMs = timeline.total;
    summary.activeMs = timeline.activeMs;
    const until = { requestActiveMs: 0, toolActiveMs: 0 };
    for (const span of timeline.spans) {
      if (span.row.kind !== 'request' && span.row.kind !== 'tool') continue;
      const field = span.lane === 1 ? 'toolActiveMs' : 'requestActiveMs';
      const start = Math.max(span.start, until[field]);
      summary[field] = (summary[field] ?? 0) + Math.max(0, span.end - start);
      until[field] = Math.max(until[field], span.end);
    }
  }
  for (const ranking of [summary.longest, summary.mostTokens]) {
    ranking.sort((a, b) => b.value - a.value);
    ranking.splice(5);
  }
  return summary;
}

export interface TrajectorySummarySupplement {
  readonly mainRequestMs?: number;
  readonly requestCount?: number;
  readonly requestFailures?: number;
  readonly tokens?: NonNullable<TrajectorySummary['tokens']>;
}

export function applyTrajectorySummarySupplement(
  base: TrajectorySummary,
  supplement: TrajectorySummarySupplement | undefined,
  enabled: boolean,
): TrajectorySummary {
  if (!enabled || !supplement) return base;
  const useAggregateRequests =
    supplement.requestCount !== undefined &&
    supplement.requestCount > base.requestCount;
  let tokens = base.tokens;
  if (supplement.tokens !== undefined) {
    if (base.tokens === undefined) {
      tokens = supplement.tokens;
    } else {
      const useSupInput =
        supplement.tokens.inputReports > base.tokens.inputReports;
      const useSupOutput =
        supplement.tokens.outputReports > base.tokens.outputReports;
      const useSupCached =
        supplement.tokens.cached !== undefined &&
        (base.tokens.cached === undefined ||
          (useSupInput && supplement.tokens.cached >= base.tokens.cached));
      const cached = useSupCached
        ? supplement.tokens.cached
        : base.tokens.cached;
      tokens = {
        input: useSupInput ? supplement.tokens.input : base.tokens.input,
        output: useSupOutput ? supplement.tokens.output : base.tokens.output,
        ...(cached !== undefined ? { cached } : {}),
        reports: Math.max(base.tokens.reports, supplement.tokens.reports),
        inputReports: useSupInput
          ? supplement.tokens.inputReports
          : base.tokens.inputReports,
        outputReports: useSupOutput
          ? supplement.tokens.outputReports
          : base.tokens.outputReports,
        complete:
          useSupInput || useSupOutput
            ? Math.max(base.tokens.complete, supplement.tokens.complete)
            : base.tokens.complete,
      };
    }
  }
  return {
    ...base,
    ...(useAggregateRequests
      ? {
          requestCount: supplement.requestCount!,
          ...(supplement.mainRequestMs !== undefined
            ? { mainRequestMs: supplement.mainRequestMs }
            : {}),
          ...(supplement.requestFailures !== undefined
            ? { requestFailures: supplement.requestFailures }
            : {}),
        }
      : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}
