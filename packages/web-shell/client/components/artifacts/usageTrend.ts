/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionStatsModelMetrics } from '@qwen-code/web-shell/daemon-react-sdk';
import { tokensPerSecond } from './tokenUsageTotals';

type TimingSample = NonNullable<
  DaemonSessionStatsModelMetrics['timingSamples']
>[number];
type Failure = NonNullable<
  DaemonSessionStatsModelMetrics['failures']
>['recent'][number];
export interface TrendSeries {
  key: string;
  label: string;
  color: string;
  samples: TimingSample[];
  failures: Failure[];
  timed?: number;
  errors?: number;
  legacySpeed: boolean;
}

export const ranges = { '5m': 300000, '15m': 900000, '1h': 3600000, All: 0 };
export const binCount = 30;
export const TIMING_SAMPLE_CAP = 200;
export const FAILURE_SAMPLE_CAP = 50;
export type Metric = 'effective' | 'generation' | 'ttft';

export function formatTrendClock(at: number, span: number, language: string) {
  return new Intl.DateTimeFormat(language, {
    ...(span >= 86400000 ? { month: 'numeric', day: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...(span < 60000 ? { fractionalSecondDigits: 3 } : {}),
  }).format(at);
}

export function formatChange(change: number | undefined): string {
  if (change === undefined) return '—';
  const fixed = Math.abs(change) < 0.05 ? '0.0' : change.toFixed(1);
  return `${fixed !== '0.0' && change > 0 ? '+' : ''}${fixed}%`;
}

export function sampleSpeed(sample: TimingSample, legacy = false) {
  if (legacy && sample.generationMs < 100) return undefined;
  return tokensPerSecond(
    sample.outputTokens,
    sample.generationMs + (legacy ? 0 : sample.ttftMs),
  );
}

export function quantile(values: number[], q: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * q;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low);
}

type Observation = TimingSample & { legacy: boolean };

function measure(samples: Observation[], metric: Metric) {
  const values: number[] = [];
  let total = 0;
  let duration = 0;
  for (const sample of samples) {
    if (metric === 'ttft') {
      values.push(sample.ttftMs / 1000);
      total += sample.ttftMs / 1000;
      duration++;
    } else {
      const ms =
        sample.generationMs + (metric === 'effective' ? sample.ttftMs : 0);
      if (
        sample.legacy &&
        (metric === 'effective' || sample.generationMs < 100)
      )
        continue;
      const rate = tokensPerSecond(sample.outputTokens, ms);
      if (rate === undefined) continue;
      values.push(rate);
      total += sample.outputTokens;
      duration += ms / 1000;
    }
  }
  return { values, value: duration ? total / duration : undefined };
}

function summarize(samples: Observation[]) {
  return {
    effective: measure(samples, 'effective'),
    generation: measure(samples, 'generation'),
    ttft: measure(samples, 'ttft'),
  };
}

export function usageTrend(
  series: TrendSeries[],
  hidden: ReadonlySet<string>,
  range: keyof typeof ranges,
) {
  const times = series.flatMap((s) =>
    [...s.samples, ...s.failures].map((p) => p.at),
  );
  const end = Math.max(...times);
  const span =
    ranges[range] || Math.max(binCount, end - Math.min(...times) + 1);
  const start = end - span;
  const bin = (at: number) =>
    Math.max(
      0,
      Math.min(binCount - 1, Math.ceil(((at - start) * binCount) / span) - 1),
    );
  const selected = series.filter((s) => !hidden.has(s.key));
  const visible = selected.length ? selected : series;
  const limited = visible.some((s) =>
    s.timed === undefined
      ? s.samples.length >= TIMING_SAMPLE_CAP
      : s.timed > s.samples.length,
  );
  const failuresLimited = visible.some((s) =>
    s.errors === undefined
      ? s.failures.length >= FAILURE_SAMPLE_CAP
      : s.errors > s.failures.length,
  );
  const previous: Observation[] = [];
  const current: Observation[] = [];
  const models = visible.map((s) => {
    const groups = Array.from({ length: binCount }, (): Observation[] => []);
    for (const timing of s.samples) {
      const sample = { ...timing, legacy: s.legacySpeed };
      if (sample.at > start) {
        groups[bin(sample.at)]!.push(sample);
        current.push(sample);
      } else if (sample.at > start - span) previous.push(sample);
    }
    const failures = s.failures
      .filter((f) => f.at > start)
      .map((f) => ({ ...f, index: bin(f.at) }));
    return {
      ...s,
      failures,
      bins: groups.map((samples) => ({
        samples,
        ...summarize(samples),
      })),
    };
  });
  const legacy = current.some((sample) => sample.legacy);
  const previousLegacy = previous.some((sample) => sample.legacy);
  const now = summarize(current);
  const before = summarize(previous);
  function summary(metric: Metric) {
    const { value, values } = now[metric];
    const prior = before[metric];
    const change =
      range !== 'All' &&
      !limited &&
      (metric !== 'effective' || (!legacy && !previousLegacy)) &&
      values.length >= 2 &&
      prior.values.length >= 2 &&
      prior.value &&
      value !== undefined
        ? (value / prior.value - 1) * 100
        : undefined;
    const spark = models[0]!.bins.map(
      (_, i) =>
        measure(
          models.flatMap((m) => m.bins[i]!.samples),
          metric,
        ).value,
    );
    return {
      metric,
      value,
      count: values.length,
      change,
      spark,
      p50: values.length >= 2 ? quantile(values, 0.5) : undefined,
      p95: values.length >= 2 ? quantile(values, 0.95) : undefined,
    };
  }
  const summaries = {
    effective: summary('effective'),
    generation: summary('generation'),
    ttft: summary('ttft'),
  };
  return {
    models,
    start,
    end,
    span,
    limited,
    failuresLimited,
    legacy,
    summary: (metric: Metric) => summaries[metric],
  };
}
