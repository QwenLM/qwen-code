/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatOutputSpeedSource,
  formatOutputSpeedTooltip,
  RECENT_SPEED_SAMPLE_COUNT,
  resolvePrimaryOutputSpeed,
  summarizeSessionUsage,
  type SessionUsageModelMetrics,
  type SessionUsageStatsSnapshot,
  type SessionUsageTimingSample,
} from './tokenUsageTotals';
import {
  TOKEN_USAGE_MESSAGES_AR,
  TOKEN_USAGE_MESSAGES_EN,
  TOKEN_USAGE_MESSAGES_JA,
  TOKEN_USAGE_MESSAGES_RU,
  TOKEN_USAGE_MESSAGES_ZH,
} from './token-usage-messages';
import { ZH_TW } from '../../i18n-zh-tw';

function makeSample(
  index: number,
  overrides: Partial<SessionUsageTimingSample> = {},
): SessionUsageTimingSample {
  return {
    at: 1_700_000_000_000 + index * 1_000,
    ttftMs: 1_000,
    generationMs: 1_000,
    outputTokens: 100,
    ...overrides,
  };
}

function makeSnapshot(
  models: SessionUsageStatsSnapshot['models'],
): SessionUsageStatsSnapshot {
  return {
    sessionId: 's-1',
    promptCount: 4,
    models,
  };
}

function modelWith(
  overrides: Partial<SessionUsageModelMetrics> = {},
): SessionUsageModelMetrics {
  return {
    api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 2_000 },
    tokens: {
      prompt: 1_000,
      candidates: 100,
      total: 1_100,
      cached: 0,
      thoughts: 0,
    },
    generation: {
      timedRequests: 1,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 1_000,
      totalThroughputOutputTokens: 100,
      totalTimedGenerationDurationMs: 1_000,
      totalOutputSpeedTokens: 100,
      totalOutputSpeedDurationMs: 2_000,
    },
    ...overrides,
  };
}

function catalogTranslator(
  catalog: Record<
    string,
    string | ((vars?: Record<string, string | number>) => string)
  >,
) {
  return (key: string, vars?: Record<string, string | number>): string => {
    const entry = catalog[key];
    if (typeof entry === 'function') return entry(vars);
    if (typeof entry === 'string') return entry;
    throw new Error(`Missing i18n key: ${key}`);
  };
}

describe('resolvePrimaryOutputSpeed', () => {
  it('scopes headline speed to the active model recent 10 main requests and excludes subagents', () => {
    const slowOldSamples = Array.from({ length: 12 }, (_, i) =>
      makeSample(i, {
        // First 2 samples are extreme stalls that must age out of the 10-sample window.
        ttftMs: i < 2 ? 300_000 : 1_000,
        generationMs: 1_000,
        outputTokens: 100,
      }),
    );
    const fastMainSamples = Array.from({ length: 5 }, (_, i) =>
      makeSample(20 + i, {
        ttftMs: 500,
        generationMs: 500,
        outputTokens: 200,
      }),
    );
    const fastSamplesWithSubagent: SessionUsageTimingSample[] = [
      ...fastMainSamples,
      // Slow subagent sample must not affect main-conversation speed.
      makeSample(30, {
        ttftMs: 20_000,
        generationMs: 5_000,
        outputTokens: 50,
        source: 'general-purpose',
      }),
    ];
    const snapshot = makeSnapshot({
      'qwen4-max': {
        api: { totalRequests: 200, totalErrors: 0, totalLatencyMs: 900_000 },
        tokens: {
          prompt: 1_000_000,
          candidates: 100_000,
          total: 1_100_000,
          cached: 900_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 200,
          totalTtftMs: 1_000_000,
          totalGenerationDurationMs: 1_000_000,
          totalThroughputOutputTokens: 100_000,
          totalTimedGenerationDurationMs: 1_000_000,
          totalOutputSpeedTokens: 100_000,
          totalOutputSpeedDurationMs: 2_000_000, // 50 tok/s lifetime
        },
        timingSamples: slowOldSamples,
      },
      'deepseek-flash': {
        api: { totalRequests: 6, totalErrors: 0, totalLatencyMs: 30_000 },
        tokens: {
          prompt: 200_000,
          candidates: 10_000,
          total: 210_000,
          cached: 100_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 6,
          totalTtftMs: 22_500,
          totalGenerationDurationMs: 7_500,
          totalThroughputOutputTokens: 1_050,
          totalTimedGenerationDurationMs: 7_500,
          totalOutputSpeedTokens: 1_050,
          totalOutputSpeedDurationMs: 30_000,
        },
        timingSamples: fastSamplesWithSubagent,
      },
      'qwen3.8-flash': {
        api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 20_000 },
        tokens: {
          prompt: 50_000,
          candidates: 2_000,
          total: 52_000,
          cached: 0,
          thoughts: 0,
        },
        generation: {
          timedRequests: 10,
          totalTtftMs: 10_000,
          totalGenerationDurationMs: 10_000,
          totalThroughputOutputTokens: 2_000,
          totalTimedGenerationDurationMs: 10_000,
          totalOutputSpeedTokens: 2_000,
          totalOutputSpeedDurationMs: 20_000,
        },
        // Newer timestamp, but background memory extractor only.
        timingSamples: [
          makeSample(100, {
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 200,
            source: 'managed-auto-memory-extractor',
          }),
        ],
      },
    });
    const totals = summarizeSessionUsage(snapshot);

    // Provider-qualified active model id (`deepseek-flash(anthropic)`) matches `deepseek-flash`.
    const fast = resolvePrimaryOutputSpeed(
      snapshot,
      totals,
      'deepseek-flash(anthropic)',
    );
    expect(fast).toBeDefined();
    expect(fast!.isRecent).toBe(true);
    expect(fast!.legacy).toBe(false);
    expect(fast!.modelLabel).toBe('deepseek-flash');
    expect(fast!.sampleCount).toBe(5);
    // 5 main samples: 200 tok over (500 + 500) ms = 200 tok/s; pure gen = 400 tok/s.
    expect(fast!.speed).toBeCloseTo(200, 5);
    expect(fast!.generationSpeed).toBeCloseTo(400, 5);
    // Session average across all 3 models is ~50.3 tok/s.
    expect(fast!.sessionAverageSpeed).toBeCloseTo(
      103_050 / (2_050_000 / 1000),
      5,
    );

    // Switching active model to qwen4-max uses its last 10 main samples (ignoring the 2 aged-out 300s stalls).
    const slow = resolvePrimaryOutputSpeed(snapshot, totals, 'qwen4-max');
    expect(slow!.isRecent).toBe(true);
    expect(slow!.sampleCount).toBe(RECENT_SPEED_SAMPLE_COUNT);
    expect(slow!.speed).toBeCloseTo(50, 5);
    expect(slow!.generationSpeed).toBeCloseTo(100, 5);

    // Switching to a brand-new unused model falls back to the latest *main* model (`deepseek-flash`),
    // NOT the newer background-only `qwen3.8-flash`.
    const unused = resolvePrimaryOutputSpeed(snapshot, totals, 'brand-new');
    expect(unused!.modelLabel).toBe('deepseek-flash');
    expect(unused!.speed).toBeCloseTo(200, 5);
  });

  it('matches profile-suffixed keys (::) and excludes <100ms bursts from pure generationSpeed', () => {
    const snapshot = makeSnapshot({
      'qwen-plus::hybrid': {
        api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 5_000 },
        tokens: {
          prompt: 10_000,
          candidates: 600,
          total: 10_600,
          cached: 0,
          thoughts: 0,
        },
        generation: {
          timedRequests: 2,
          totalTtftMs: 4_000,
          totalGenerationDurationMs: 1_000,
          totalThroughputOutputTokens: 200,
          totalTimedGenerationDurationMs: 1_000,
          totalOutputSpeedTokens: 600,
          totalOutputSpeedDurationMs: 5_000,
        },
        timingSamples: [
          makeSample(1, {
            ttftMs: 2_000,
            generationMs: 1_000,
            outputTokens: 200,
          }),
          // Single-chunk burst (gen=0ms): included in effective speed, excluded from generationSpeed.
          makeSample(2, { ttftMs: 2_000, generationMs: 0, outputTokens: 400 }),
        ],
      },
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(snapshot, totals, 'qwen-plus');
    expect(reading!.isRecent).toBe(true);
    expect(reading!.speed).toBeCloseTo(600 / 5, 5); // 120 tok/s
    expect(reading!.generationSpeed).toBeCloseTo(200 / 1, 5); // 200 tok/s, not 600/1
  });

  it('keeps legacy generation-only semantics when totalOutputSpeedDurationMs is absent', () => {
    const snapshot = makeSnapshot({
      'managed-model': {
        label: 'Managed Model',
        api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 3_000 },
        tokens: {
          prompt: 10_000,
          candidates: 300,
          total: 10_300,
          cached: 0,
          thoughts: 0,
        },
        generation: {
          timedRequests: 2,
          totalTtftMs: 2_000,
          totalGenerationDurationMs: 1_000,
          totalThroughputOutputTokens: 200,
        },
        timingSamples: [
          makeSample(1, {
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 200,
          }),
          makeSample(2, { ttftMs: 1_000, generationMs: 40, outputTokens: 100 }),
        ],
      },
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(
      snapshot,
      totals,
      'Managed Model',
    );
    expect(reading!.legacy).toBe(true);
    expect(reading!.isRecent).toBe(true);
    expect(reading!.sampleCount).toBe(1);
    expect(reading!.speed).toBeCloseTo(200, 5);
    expect(reading!.generationSpeed).toBeUndefined();
  });

  it('falls back to cumulative outputSpeed when timingSamples are absent', () => {
    const snapshot = makeSnapshot({
      'qwen-plus': {
        api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 20_000 },
        tokens: {
          prompt: 100_000,
          candidates: 10_000,
          total: 110_000,
          cached: 0,
          thoughts: 0,
        },
        generation: {
          timedRequests: 10,
          totalTtftMs: 50_000,
          totalGenerationDurationMs: 50_000,
          totalThroughputOutputTokens: 10_000,
          totalTimedGenerationDurationMs: 50_000,
          totalOutputSpeedTokens: 10_000,
          totalOutputSpeedDurationMs: 100_000,
        },
      },
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(snapshot, totals);
    expect(reading).toEqual({
      speed: 100,
      sessionAverageSpeed: 100,
      firstTokenMs: 5_000,
      isRecent: false,
      legacy: false,
    });
  });

  it('uses exactly the newest 10 main samples in timestamp order and drops zero-output samples', () => {
    const samples = Array.from({ length: 12 }, (_, idx) => {
      // Newest first in storage; resolvePrimaryOutputSpeed must sort by `at`.
      const i = 11 - idx;
      const fast = i >= 5;
      return makeSample(i, {
        ttftMs: 0,
        generationMs: 1_000,
        outputTokens: fast ? 200 : 50,
      });
    });
    samples.push(
      makeSample(99, { ttftMs: 5_000, generationMs: 1_000, outputTokens: 0 }),
    );
    const snapshot = makeSnapshot({
      'qwen4-max': modelWith({
        timingSamples: samples,
        generation: {
          timedRequests: 12,
          totalTtftMs: 0,
          totalGenerationDurationMs: 12_000,
          totalThroughputOutputTokens: 2_000,
          totalTimedGenerationDurationMs: 12_000,
          totalOutputSpeedTokens: 2_000,
          totalOutputSpeedDurationMs: 12_000,
        },
      }),
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(snapshot, totals, 'qwen4-max');
    expect(RECENT_SPEED_SAMPLE_COUNT).toBe(10);
    expect(reading?.sampleCount).toBe(10);
    // Sorted newest ten = 3 slow (50 tok/s) + 7 fast (200 tok/s) => 155 tok/s.
    // Arrival order gives 125; a five-sample window gives 200.
    expect(reading?.speed).toBeCloseTo(155, 5);
  });

  it('matches profile keys and provider suffixes and enforces the 100ms pure-generation floor', () => {
    const snapshot = makeSnapshot({
      'qwen-plus::hybrid': modelWith({
        label: 'Hybrid',
        timingSamples: [
          makeSample(0, { ttftMs: 1_000, generationMs: 50, outputTokens: 100 }),
          makeSample(1, {
            ttftMs: 1_000,
            generationMs: 500,
            outputTokens: 100,
          }),
          makeSample(2, {
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 0,
          }),
          makeSample(3, {
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
            source: 'explorer',
          }),
        ],
        generation: {
          timedRequests: 4,
          totalTtftMs: 4_000,
          totalGenerationDurationMs: 2_550,
          totalThroughputOutputTokens: 200,
          totalTimedGenerationDurationMs: 2_550,
          totalOutputSpeedTokens: 200,
          totalOutputSpeedDurationMs: 4_550,
        },
      }),
      'other-model': modelWith({
        label: 'other-model',
        timingSamples: Array.from({ length: 5 }, (_, i) =>
          makeSample(100 + i, {
            ttftMs: 0,
            generationMs: 1_000,
            outputTokens: 900,
          }),
        ),
      }),
    });
    const totals = summarizeSessionUsage(snapshot);
    // `qwen-plus(openai)` must resolve the `qwen-plus::hybrid` bucket; without
    // profile/prefix matching the newer `other-model` samples win (900 tok/s).
    const viaSuffix = resolvePrimaryOutputSpeed(
      snapshot,
      totals,
      'qwen-plus(openai)',
    );
    expect(viaSuffix?.modelLabel).toBe('Hybrid');
    expect(viaSuffix?.sampleCount).toBe(2);
    expect(viaSuffix?.speed).toBeCloseTo(200 / 2.55, 5);
    expect(viaSuffix?.generationSpeed).toBeCloseTo(200, 5);
    expect(viaSuffix?.firstTokenMs).toBe(1_000);

    const viaProfile = resolvePrimaryOutputSpeed(snapshot, totals, 'qwen-plus');
    expect(viaProfile?.modelLabel).toBe('Hybrid');
    expect(viaProfile?.speed).toBeCloseTo(200 / 2.55, 5);
  });

  it('matches a provider-suffixed active model by bucket label before fallback', () => {
    const snapshot = makeSnapshot({
      'key-a': modelWith({
        label: 'model-a',
        timingSamples: [
          makeSample(0, { ttftMs: 500, generationMs: 500, outputTokens: 50 }),
        ],
      }),
      'key-b': modelWith({
        label: 'model-b',
        timingSamples: Array.from({ length: 5 }, (_, i) =>
          makeSample(100 + i, {
            ttftMs: 500,
            generationMs: 500,
            outputTokens: 900,
          }),
        ),
      }),
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(
      snapshot,
      totals,
      'model-a(openai)',
    );
    expect(reading?.modelLabel).toBe('model-a');
    expect(reading?.speed).toBeCloseTo(50, 5);
  });

  it('falls back to the matched model cumulative rate before the latest active model', () => {
    const snapshot = makeSnapshot({
      'key-a': modelWith({
        label: 'model-a',
        timingSamples: undefined,
        generation: {
          timedRequests: 2,
          totalTtftMs: 1_000,
          totalGenerationDurationMs: 1_000,
          totalThroughputOutputTokens: 1_000,
          totalTimedGenerationDurationMs: 1_000,
          totalOutputSpeedTokens: 1_000,
          totalOutputSpeedDurationMs: 2_000,
        },
      }),
      'key-b': modelWith({
        label: 'model-b',
        timingSamples: Array.from({ length: 5 }, (_, i) =>
          makeSample(100 + i, {
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 10,
          }),
        ),
      }),
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(
      snapshot,
      totals,
      'model-a(openai)',
    );
    expect(reading).toMatchObject({
      modelLabel: 'model-a',
      isRecent: false,
      legacy: false,
    });
    expect(reading?.speed).toBeCloseTo(500, 5);
    expect(reading?.firstTokenMs).toBeCloseTo(500, 5);
  });

  it('omits the internal totals label from fallback readings and tooltips', () => {
    const snapshot = makeSnapshot({
      totals: modelWith({
        timingSamples: [
          makeSample(0, { ttftMs: 500, generationMs: 500, outputTokens: 200 }),
        ],
      }),
    });
    const totals = summarizeSessionUsage(snapshot);
    const reading = resolvePrimaryOutputSpeed(snapshot, totals);
    expect(reading?.isRecent).toBe(true);
    expect(reading?.modelLabel).toBeUndefined();
    const tooltip = formatOutputSpeedTooltip(
      reading,
      (rate) => String(Math.round(rate)),
      catalogTranslator(TOKEN_USAGE_MESSAGES_EN),
    );
    expect(tooltip).toContain('Recent 1 main request');
    expect(tooltip).not.toContain('totals');
  });
});

describe('formatOutputSpeedTooltip localization', () => {
  const reading = {
    speed: 200,
    generationSpeed: 320,
    sessionAverageSpeed: 65,
    modelLabel: 'deepseek-flash',
    sampleCount: 5,
    isRecent: true,
    legacy: false,
  };
  const legacyReading = {
    speed: 150,
    sessionAverageSpeed: 120,
    modelLabel: 'managed-a',
    sampleCount: 1,
    isRecent: true,
    legacy: true,
  };
  const fmt = (rate: number) => String(Math.round(rate));

  it.each([
    [
      'en',
      TOKEN_USAGE_MESSAGES_EN,
      'deepseek-flash · Recent 5 main requests (incl. TTFT): 200 tok/s · Generation 320 tok/s · Session avg 65 tok/s',
      'managed-a · Recent 1 main request (generation only): 150 tok/s · Session avg 120 tok/s',
      'deepseek-flash · Model cumulative (incl. TTFT): 200 tok/s · Generation 320 tok/s · Session avg 65 tok/s',
    ],
    [
      'zh-CN',
      TOKEN_USAGE_MESSAGES_ZH,
      'deepseek-flash · 最近 5 次主对话有效速度（含首 token）：200 tok/s · 纯生成 320 tok/s · 会话均值 65 tok/s',
      'managed-a · 最近 1 次主对话生成速度（不含首 token）：150 tok/s · 会话均值 120 tok/s',
      'deepseek-flash · 该模型累计有效速度（含首 token）：200 tok/s · 纯生成 320 tok/s · 会话均值 65 tok/s',
    ],
    [
      'zh-TW',
      ZH_TW,
      'deepseek-flash · 最近 5 次主對話有效速度（含首 token）：200 tok/s · 純生成 320 tok/s · 會話均值 65 tok/s',
      'managed-a · 最近 1 次主對話生成速度（不含首 token）：150 tok/s · 會話均值 120 tok/s',
      'deepseek-flash · 該模型累計有效速度（含首 token）：200 tok/s · 純生成 320 tok/s · 會話均值 65 tok/s',
    ],
    [
      'ru',
      TOKEN_USAGE_MESSAGES_RU,
      'deepseek-flash · Последние 5 основных запросов (с учётом TTFT): 200 ток/с · Генерация 320 ток/с · Среднее за сессию 65 ток/с',
      'managed-a · Последний 1 основной запрос (только генерация): 150 ток/с · Среднее за сессию 120 ток/с',
      'deepseek-flash · Накопленная скорость модели (с учётом TTFT): 200 ток/с · Генерация 320 ток/с · Среднее за сессию 65 ток/с',
    ],
    [
      'ar',
      TOKEN_USAGE_MESSAGES_AR,
      'deepseek-flash · آخر 5 طلبات رئيسية (شامل أول رمز): 200 رمز/ث · التوليد 320 رمز/ث · متوسط الجلسة 65 رمز/ث',
      'managed-a · آخر 1 طلب رئيسي (التوليد فقط): 150 رمز/ث · متوسط الجلسة 120 رمز/ث',
      'deepseek-flash · السرعة التراكمية للنموذج (شامل أول رمز): 200 رمز/ث · التوليد 320 رمز/ث · متوسط الجلسة 65 رمز/ث',
    ],
    [
      'ja',
      TOKEN_USAGE_MESSAGES_JA,
      'deepseek-flash · 最近 5 メインリクエスト (TTFT を含む): 200tok/s · 生成 320tok/s · セッション平均 65tok/s',
      'managed-a · 最近 1 メインリクエスト (生成のみ): 150tok/s · セッション平均 120tok/s',
      'deepseek-flash · モデル累計 (TTFT を含む): 200tok/s · 生成 320tok/s · セッション平均 65tok/s',
    ],
  ])(
    'formats recent effective and legacy tooltips in %s',
    (
      _locale,
      catalog,
      expectedEffective,
      expectedLegacy,
      expectedCumulative,
    ) => {
      const t = catalogTranslator(catalog);
      expect(formatOutputSpeedTooltip(reading, fmt, t)).toBe(expectedEffective);
      expect(formatOutputSpeedTooltip(legacyReading, fmt, t)).toBe(
        expectedLegacy,
      );
      expect(
        formatOutputSpeedTooltip({ ...reading, isRecent: false }, fmt, t),
      ).toBe(expectedCumulative);
      expect(
        formatOutputSpeedTooltip(
          {
            speed: 10,
            sessionAverageSpeed: 10,
            isRecent: false,
            legacy: false,
          },
          fmt,
          t,
        ),
      ).toBeUndefined();
    },
  );

  it('describes every speed source without repeating its rate', () => {
    const t = catalogTranslator(TOKEN_USAGE_MESSAGES_EN);
    expect(formatOutputSpeedSource(reading, t)).toBe(
      'deepseek-flash · Recent 5 main requests (incl. TTFT)',
    );
    expect(formatOutputSpeedSource(legacyReading, t)).toBe(
      'managed-a · Recent 1 main request (generation only)',
    );
    expect(formatOutputSpeedSource({ ...reading, isRecent: false }, t)).toBe(
      'deepseek-flash · Model cumulative (incl. TTFT)',
    );
    expect(
      formatOutputSpeedSource({ ...reading, isRecent: false, legacy: true }, t),
    ).toBe('deepseek-flash · Model cumulative (generation only)');
    expect(
      formatOutputSpeedSource({ speed: 10, isRecent: false, legacy: false }, t),
    ).toBe('Session avg');
    expect(
      formatOutputSpeedSource({ speed: 10, isRecent: false, legacy: true }, t),
    ).toBe('Session avg (generation only)');
  });

  it('inflects Russian and Arabic recent-request phrases for counts 1, 2 and 5', () => {
    const tRu = catalogTranslator(TOKEN_USAGE_MESSAGES_RU);
    const tAr = catalogTranslator(TOKEN_USAGE_MESSAGES_AR);
    expect(
      formatOutputSpeedTooltip({ ...reading, sampleCount: 1 }, fmt, tRu),
    ).toContain('Последний 1 основной запрос');
    expect(
      formatOutputSpeedTooltip({ ...reading, sampleCount: 2 }, fmt, tRu),
    ).toContain('Последние 2 основных запроса');
    expect(
      formatOutputSpeedTooltip({ ...reading, sampleCount: 1 }, fmt, tAr),
    ).toContain('آخر 1 طلب رئيسي');
    expect(
      formatOutputSpeedTooltip({ ...reading, sampleCount: 2 }, fmt, tAr),
    ).toContain('آخر طلبين رئيسيين');
  });
});
