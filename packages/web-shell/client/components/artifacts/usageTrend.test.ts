/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  FAILURE_SAMPLE_CAP,
  formatChange,
  formatTrendClock,
  TIMING_SAMPLE_CAP,
  usageTrend,
  type TrendSeries,
} from './usageTrend';

const sample = (at: number, generationMs = 1000, outputTokens = 20) => ({
  at,
  generationMs,
  outputTokens,
  ttftMs: 1000,
});
const model: TrendSeries = {
  key: 'm',
  label: 'm',
  color: '0',
  errors: 0,
  legacySpeed: false,
  failures: [],
  samples: [
    sample(600000),
    sample(0, 1000, 900),
    sample(300000),
    sample(1000),
    sample(599999, 3000, 100),
  ],
};
const trend = (override: Partial<TrendSeries> = {}) =>
  usageTrend([{ ...model, ...override }], new Set(), '5m');

describe('usage trends', () => {
  it('uses adjacent right-closed windows and totals, not a mean of rates', () => {
    const view = trend();
    expect(view.summary('effective')).toMatchObject({
      count: 2,
      value: 20,
      change: 100,
      p50: 17.5,
      p95: 24.25,
    });
    expect(view.summary('generation')).toMatchObject({ value: 30, change: 50 });
    expect(view.summary('ttft')).toMatchObject({ value: 1, change: 0 });
    expect(view.models[0]!.bins[29]!.effective.value).toBe(20);
    expect(view.summary('generation').spark.slice(0, 29)).toEqual(
      Array(29).fill(undefined),
    );
  });
  it('does not compare incomplete history or All', () => {
    expect(trend({ timed: 6 }).summary('effective').change).toBeUndefined();
    const fullTimings = [
      ...model.samples,
      ...Array.from({ length: TIMING_SAMPLE_CAP - model.samples.length }, () =>
        sample(0),
      ),
    ];
    const cappedUnknown = trend({ samples: fullTimings });
    expect(cappedUnknown.limited).toBe(true);
    expect(cappedUnknown.summary('effective').change).toBeUndefined();
    const exactCap = trend({
      samples: fullTimings,
      timed: TIMING_SAMPLE_CAP,
    });
    expect(exactCap.limited).toBe(false);
    expect(exactCap.summary('effective').change).toBe(100);
    const overCap = trend({
      samples: fullTimings,
      timed: TIMING_SAMPLE_CAP + 1,
    });
    expect(overCap.limited).toBe(true);
    const fullFailures = Array.from({ length: FAILURE_SAMPLE_CAP }, () => ({
      at: 600000,
      kind: '429',
    }));
    expect(
      trend({ failures: fullFailures, errors: FAILURE_SAMPLE_CAP })
        .failuresLimited,
    ).toBe(false);
    expect(
      trend({ failures: fullFailures, errors: FAILURE_SAMPLE_CAP + 1 })
        .failuresLimited,
    ).toBe(true);
    const events = trend({ failures: fullFailures, errors: undefined });
    expect(events.failuresLimited).toBe(true);
    expect(events.summary('effective').change).toBe(100);
    const all = usageTrend([model], new Set(), 'All');
    expect(all.summary('effective').count).toBe(5);
    expect(all.summary('effective').change).toBeUndefined();
  });
  it('keeps missing output out of both rate denominators and guards legacy windows', () => {
    const samples = [sample(1, 99), sample(2, 100), sample(3, 500, 0)];
    const legacy = trend({ legacySpeed: true, samples });
    expect(legacy.summary('effective').value).toBeUndefined();
    expect(legacy.summary('generation')).toMatchObject({
      count: 1,
      value: 200,
      p50: undefined,
      p95: undefined,
      change: undefined,
    });
    expect(legacy.summary('ttft').count).toBe(3);
    expect(trend({ samples }).summary('generation').value).toBeCloseTo(
      40 / 0.199,
    );
  });
  it('applies the legacy minimum only to the corresponding model', () => {
    const modern = { ...model, samples: [sample(600000, 50)] };
    const old = {
      ...model,
      key: 'old',
      legacySpeed: true,
      samples: [sample(600000, 50)],
    };
    const mixed = usageTrend([modern, old], new Set(), '5m');
    expect(mixed.legacy).toBe(true);
    expect(mixed.summary('generation')).toMatchObject({ count: 1, value: 400 });
    expect(mixed.models[0]!.bins[29]!.generation.value).toBe(400);
    expect(mixed.models[1]!.bins[29]!.generation.value).toBeUndefined();
    const previousOnly = usageTrend(
      [model, { ...old, samples: [sample(300000)] }],
      new Set(),
      '5m',
    );
    expect(previousOnly.legacy).toBe(false);
    expect(previousOnly.summary('effective').value).toBe(20);
    expect(previousOnly.summary('effective').change).toBeUndefined();
    expect(usageTrend([modern, old], new Set(['old']), '5m').legacy).toBe(
      false,
    );
  });
  it('keeps the clock when filtering and supports failures without timings', () => {
    const failed = {
      ...model,
      key: 'failed',
      samples: [],
      errors: 1,
      failures: [{ at: 1000000, kind: 'timeout' }],
    };
    const view = usageTrend([model, failed], new Set(['failed']), '5m');
    expect(view.end).toBe(1000000);
    expect(view.summary('ttft').value).toBeUndefined();
    expect(trend(failed).models[0]!.failures[0]!.index).toBe(29);
    const single = usageTrend([failed], new Set(), 'All');
    expect(single.span / single.models[0]!.bins.length).toBeGreaterThanOrEqual(
      1,
    );
    expect(single.models[0]!.failures[0]!.index).toBe(29);
  });
  it('clamps near-boundary fractional timestamps into valid bins', () => {
    const view = usageTrend(
      [{ ...model, samples: [sample(1e-320), sample(300000)] }],
      new Set(),
      '5m',
    );
    expect(view.models[0]!.bins[0]!.samples).toHaveLength(1);
    expect(view.models[0]!.bins[29]!.samples).toHaveLength(1);
  });
  it('formats near-zero percentage deltas without a sign', () => {
    const cases: Array<[number | undefined, string]> = [
      [undefined, '—'],
      [0, '0.0%'],
      [-0, '0.0%'],
      [-0.01, '0.0%'],
      [0.01, '0.0%'],
      [-0.049, '0.0%'],
      [0.049, '0.0%'],
      [-0.05, '-0.1%'],
      [0.05, '+0.1%'],
      [18.5, '+18.5%'],
      [-23.1, '-23.1%'],
    ];
    for (const [input, expected] of cases) {
      expect(formatChange(input)).toBe(expected);
    }
  });
  it('formats trend clocks with app locale and h23 midnight', () => {
    const midnight = new Date(2026, 11, 12, 0, 5, 9).getTime();
    for (const lang of ['en', 'ja', 'ar', 'ru', 'zh-TW']) {
      expect(formatTrendClock(midnight, 300000, lang)).toContain(':05:09');
      expect(formatTrendClock(midnight, 300000, lang)).not.toContain('24:');
    }
    expect(formatTrendClock(midnight, 86400000, 'en')).toContain('12/12');
    expect(formatTrendClock(midnight, 30000, 'en')).toBe('00:05:09.000');
  });
});
