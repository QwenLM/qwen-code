// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type Language } from '../../i18n';
import { TokenUsagePanel } from './TokenUsagePanel';
import type { SessionUsagePanelSnapshot } from './tokenUsageTotals';
import {
  legend,
  modelStats,
  rowCells,
  rowDetails,
  rows,
  section,
} from './token-usage-panel.test-helpers';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
  window.localStorage.clear();
});

function neutralFixture(): SessionUsagePanelSnapshot {
  return {
    sessionId: 's-1',
    promptCount: 3,
    models: {
      'qwen-plus::hybrid': {
        api: { totalRequests: 4, totalErrors: 1, totalLatencyMs: 3_200 },
        tokens: {
          prompt: 900_000,
          candidates: 300_000,
          total: 1_200_000,
          cached: 300_000,
          thoughts: 30_000,
        },
      },
      'qwen-max::auto': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1_200 },
        tokens: {
          prompt: 100_000,
          candidates: 50_000,
          total: 150_000,
          cached: 0,
          thoughts: 10_000,
        },
      },
    },
  };
}

async function renderLoaded(
  stats: SessionUsagePanelSnapshot,
  language: Language = 'en',
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <TokenUsagePanel
          sessionActions={{ getStats: vi.fn().mockResolvedValue(stats) }}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {});
  return container;
}

describe('TokenUsagePanel neutral backend contract', () => {
  it('renders API-only time and an unavailable note without tool stats', async () => {
    const container = await renderLoaded(neutralFixture());
    expect(section(container, 'hero').textContent).toBe(
      'Total tokens1.35MCache hit30.0%API time4.4s',
    );
    const time = section(container, 'time');
    expect(
      time.querySelector('[data-testid="token-usage-tool-time-unavailable"]')
        ?.textContent,
    ).toBe('Tool time is unavailable from this backend.');
    // Without the bar, the legend row is omitted so the open board does not
    // announce the same API-time composition label twice.
    expect(legend(time)).toEqual([]);
    const timeBody = time.querySelector(':scope > div')!;
    expect(timeBody.textContent?.match(/API time · 4\.4s/g)).toHaveLength(1);
    // The collapsed board keeps an accessible summary even without the bar.
    expect(
      time.querySelector('summary [role="img"]')?.getAttribute('aria-label'),
    ).toBe('API time · 4.4s');
    expect(time.textContent).not.toContain(
      'Tool durations include time spent waiting for approval.',
    );
    expect(
      container.querySelector('[data-testid="token-usage-tools"]'),
    ).toBeNull();
    expect(rows(time).map((row) => rowCells(row)[0])).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
  });

  it('marks unknown cache usage unavailable across hero, legend and details', async () => {
    const stats = neutralFixture();
    const models = Object.fromEntries(
      Object.entries(stats.models).map(([key, metrics]) => [
        key,
        { ...metrics, tokens: { ...metrics.tokens, cached: 0 } },
      ]),
    );
    const container = await renderLoaded({
      ...stats,
      models,
      cacheHitUnknown: true,
    });
    expect(section(container, 'hero').textContent).toBe(
      'Total tokens1.35MCache hitUnavailableAPI time4.4s',
    );
    const tokens = section(container, 'tokens');
    // Accessible name must omit the fabricated "cache rate: 0.0%".
    const bar = tokens.querySelector('summary [role="img"]')!;
    expect(bar.getAttribute('aria-label')).toBe('Input 1M · Output 350K');
    // Input stays proportional under its own kind instead of letting output
    // fill 100% of the track.
    const inputPart = bar.querySelector<HTMLElement>('[data-kind="input"]');
    const outputPart = bar.querySelector<HTMLElement>('[data-kind="output"]');
    expect(inputPart?.style.flexGrow).toBe('1000000');
    expect(outputPart?.style.flexGrow).toBe('350000');
    expect(legend(tokens)).toContain('Cache: Unavailable');
    // The zeroed cache must not reappear as a fabricated uncached figure.
    expect(
      legend(tokens).some((entry) => entry.startsWith('Uncached input')),
    ).toBe(false);
    expect(tokens.querySelectorAll('[data-kind="uncached"]')).toHaveLength(0);
    const [first] = rows(tokens);
    expect(rowCells(first!)[1]).toBeNull();
    await act(async () => {
      (first as HTMLDetailsElement).open = true;
    });
    expect(rowDetails(first!)).toContainEqual(['Input', '900K']);
    expect(rowDetails(first!)).toContainEqual(['Cache', 'Unavailable']);
  });

  it('keeps an input bar segment when unknown cache has zero output', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      cacheHitUnknown: true,
      models: {
        m: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 500 },
          tokens: {
            prompt: 900_000,
            candidates: 0,
            total: 900_000,
            cached: 0,
            thoughts: 0,
          },
        },
      },
    });
    const bar = section(container, 'tokens').querySelector(
      'summary [role="img"]',
    )!;
    expect(bar.querySelectorAll('[data-kind="input"]')).toHaveLength(1);
    expect(bar.querySelectorAll('[data-kind="output"]')).toHaveLength(0);
  });

  it('excludes per-model unknown cache rows from cache captions and session hit rate', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      cacheHitUnknown: false,
      models: {
        known: {
          label: 'model-known',
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100_000,
            candidates: 10_000,
            total: 110_000,
            cached: 40_000,
            thoughts: 0,
          },
        },
        unknown: {
          label: 'model-unknown',
          cacheHitUnknown: true,
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100_000,
            candidates: 5_000,
            total: 105_000,
            cached: 0,
            thoughts: 0,
          },
        },
      },
    });
    // Partial cache coverage must not print the known-only subset rate as an
    // unqualified whole-session rate beside the full 200K input total.
    expect(section(container, 'hero').textContent).toContain(
      'Cache hitUnavailable',
    );
    const tokens = section(container, 'tokens');
    const bar = tokens.querySelector('summary [role="img"]')!;
    expect(bar.getAttribute('aria-label')).toBe(
      'Input 200K (40K cached of 100K measured, 40.0%; 100K cache unavailable) · Output 15K',
    );
    expect(legend(tokens)).toContain('Cache: 40K (40.0% of 100K)');
    expect(legend(tokens)).toContain('Uncached input: 60K');
    expect(legend(tokens)).toContain('Input (cache unavailable): 100K');
    expect(
      tokens.querySelectorAll('summary [role="img"] [data-kind="input"]'),
    ).toHaveLength(1);
    const [knownRow, unknownRow] = rows(tokens);
    expect(rowCells(knownRow!)[0]).toBe('model-known');
    expect(rowCells(knownRow!)[1]).toBe('cache 40.0%');
    expect(rowCells(unknownRow!)[0]).toBe('model-unknown');
    expect(rowCells(unknownRow!)[1]).toBeNull();
    await act(async () => {
      (unknownRow as HTMLDetailsElement).open = true;
    });
    expect(rowDetails(unknownRow!)).toContainEqual(['Input', '100K']);
    expect(rowDetails(unknownRow!)).toContainEqual(['Cache', 'Unavailable']);
  });

  it('shows the model display label while keeping the key as title', async () => {
    const stats = neutralFixture();
    const container = await renderLoaded({
      ...stats,
      models: {
        ...stats.models,
        'qwen-plus::hybrid': {
          ...stats.models['qwen-plus::hybrid']!,
          label: 'Qwen Plus',
        },
      },
    });
    const [first] = rows(section(container, 'tokens'));
    expect(rowCells(first!)[0]).toBe('Qwen Plus');
    expect(first!.getAttribute('title')).toBe('qwen-plus::hybrid');
  });

  it('polls at the provided interval instead of the daemon cadence', async () => {
    vi.useFakeTimers();
    const getStats = vi.fn().mockResolvedValue(neutralFixture());
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TokenUsagePanel
            sessionActions={{ getStats }}
            sessionId="s-1"
            pollIntervalMs={5_000}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
  });

  it('averages TTFT and generation over their own populations', async () => {
    const stats: SessionUsagePanelSnapshot = {
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 5_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 5,
            totalTtftMs: 1_000,
            generationWindowCount: 2,
            totalGenerationDurationMs: 400,
            totalThroughputOutputTokens: 100,
          },
        },
      },
    };
    const container = await renderLoaded(stats);
    expect(section(container, 'hero').textContent).toContain(
      'First token200ms',
    );
    const [card] = Array.from(container.querySelectorAll('[data-color]'));
    const statsRows = modelStats(card!);
    expect(statsRows).toContainEqual(['First token', '200ms']);
    expect(statsRows).toContainEqual(['Generation', '200ms']);
  });

  it('keeps the generation average when no request recorded a first token', async () => {
    const stats: SessionUsagePanelSnapshot = {
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 1_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 0,
            totalTtftMs: 0,
            generationWindowCount: 2,
            totalGenerationDurationMs: 400,
            totalThroughputOutputTokens: 100,
          },
        },
      },
    };
    const container = await renderLoaded(stats);
    expect(section(container, 'hero').textContent).not.toContain('First token');
    const [card] = Array.from(container.querySelectorAll('[data-color]'));
    const statsRows = modelStats(card!);
    expect(statsRows).not.toContainEqual(['First token', '0s']);
    expect(statsRows).toContainEqual(['Generation', '200ms']);
  });

  it('renders the unavailable state for backends that never measured usage', async () => {
    const container = await renderLoaded({
      ...neutralFixture(),
      unavailable: true,
    });
    const panel = container.querySelector('[data-testid="token-usage-panel"]')!;
    expect(panel.textContent).toContain('3 turns');
    expect(panel.textContent).toContain(
      'Usage is unavailable for this session.',
    );
  });

  it('discloses a trimmed observation window and counts plotted samples without daemon cap banners', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 0,
      models: {
        m: {
          api: { totalRequests: 60, totalErrors: 3, totalLatencyMs: 60_000 },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 5,
            totalTtftMs: 750,
            generationWindowCount: 5,
            totalGenerationDurationMs: 4_000,
            totalThroughputOutputTokens: 400,
          },
          timingSamples: [
            { at: 1, ttftMs: 100, generationMs: 900, outputTokens: 90 },
            { at: 2, ttftMs: 200, generationMs: 800, outputTokens: 80 },
          ],
        },
      },
      trendUsesSampleCount: true,
      timingSamplesTruncated: true,
      timingWindowSize: 20,
    });
    const speed = section(container, 'speed');
    const summary = speed.querySelector('summary')!;
    expect(summary.textContent).toContain('2 timed requests');
    expect(summary.textContent).not.toContain('5 timed requests');
    expect(summary.textContent).toContain('showing the last 20 observations');
    // Daemon's hardcoded 200-sample / 50-failure cap banners must not misfire
    // when a backend counts plotted samples separately from its broader totals.
    expect(speed.textContent).not.toContain('Timing history may be incomplete');
    expect(speed.textContent).not.toContain(
      'Failure history may be incomplete',
    );
  });

  it('keeps the failure-cap disclosure from api.totalErrors alone', async () => {
    // Daemon-shaped snapshot: no trendUsesSampleCount, and the retained
    // failure window is shorter than the session's error count. byKind is
    // empty so only api.totalErrors can raise the disclosure.
    const container = await renderLoaded({
      sessionId: 's-daemon',
      promptCount: 1,
      models: {
        m: {
          api: {
            totalRequests: 60,
            totalErrors: 12,
            totalLatencyMs: 60_000,
          },
          tokens: {
            prompt: 1_000,
            candidates: 100,
            total: 1_100,
            cached: 0,
            thoughts: 0,
          },
          timingSamples: [
            { at: 1, ttftMs: 100, generationMs: 400, outputTokens: 10 },
          ],
          failures: { byKind: {}, recent: [{ at: 1, kind: '500' }] },
        },
      },
    });
    expect(section(container, 'speed').textContent).toContain(
      'Failure history may be incomplete (50/model).',
    );
  });

  it('inflects Russian trendWindow counts via ruPlural for 1, 3, and 5 observations', async () => {
    const make = (windowSize: number): SessionUsagePanelSnapshot => ({
      sessionId: 's-ru',
      promptCount: 1,
      models: {
        m: {
          api: {
            totalRequests: windowSize,
            totalErrors: 0,
            totalLatencyMs: 500,
          },
          tokens: {
            prompt: 100,
            candidates: 10,
            total: 110,
            cached: 0,
            thoughts: 0,
          },
          timingSamples: [
            { at: 1, ttftMs: 100, generationMs: 400, outputTokens: 10 },
          ],
        },
      },
      trendUsesSampleCount: true,
      timingSamplesTruncated: true,
      timingWindowSize: windowSize,
    });
    const one = await renderLoaded(make(1), 'ru');
    expect(
      section(one, 'speed').querySelector('summary')?.textContent,
    ).toContain('показаны последние 1 наблюдение');
    const three = await renderLoaded(make(3), 'ru');
    expect(
      section(three, 'speed').querySelector('summary')?.textContent,
    ).toContain('показаны последние 3 наблюдения');
    const five = await renderLoaded(make(5), 'ru');
    expect(
      section(five, 'speed').querySelector('summary')?.textContent,
    ).toContain('показаны последние 5 наблюдений');
  });

  it('replaces the approval-wait note when toolTimingScope is execution_only and discloses partial timing', async () => {
    const base: SessionUsagePanelSnapshot = {
      ...neutralFixture(),
      tools: {
        totalCalls: 3,
        totalFail: 0,
        totalDurationMs: 1_200,
        byName: {
          read_file: {
            count: 2,
            success: 2,
            fail: 0,
            durationMs: 800,
            timing: { attributedMs: 800, overlapMs: 0 },
          },
          'mcp:srv:query': {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 400,
            label: 'query',
            timing: { attributedMs: 400, overlapMs: 0 },
          },
        },
      },
      toolTimingScope: 'execution_only',
    };

    const complete = await renderLoaded(base, 'en');
    const completeTime = section(complete, 'time');
    expect(
      completeTime.querySelector(
        '[data-testid="token-usage-tool-timing-scope"]',
      )?.textContent,
    ).toBe(
      'Tool durations measure execution time only and exclude approval waits.',
    );
    expect(completeTime.textContent).not.toContain(
      'Tool durations include time spent waiting for approval.',
    );
    expect(
      completeTime.querySelector(
        '[data-testid="token-usage-tool-timing-partial"]',
      ),
    ).toBeNull();
    const queryRow = rows(completeTime).find(
      (row) => row.getAttribute('title') === 'mcp:srv:query',
    )!;
    expect(rowCells(queryRow)[0]).toBe('query');
    const toolsQueryRow = rows(section(complete, 'tools')).find(
      (row) => row.getAttribute('title') === 'mcp:srv:query',
    )!;
    expect(rowCells(toolsQueryRow)[0]).toBe('query');

    const partial = await renderLoaded(
      { ...base, toolTimingPartial: true },
      'zh-CN',
    );
    const partialTime = section(partial, 'time');
    expect(
      partialTime.querySelector('[data-testid="token-usage-tool-timing-scope"]')
        ?.textContent,
    ).toBe('工具耗时仅统计执行阶段，不含等待审批的时间。');
    expect(
      partialTime.querySelector(
        '[data-testid="token-usage-tool-timing-partial"]',
      )?.textContent,
    ).toBe('工具耗时仅覆盖部分已记录的工具执行。');

    const daemonLike = await renderLoaded({
      ...neutralFixture(),
      tools: base.tools,
    });
    const daemonTime = section(daemonLike, 'time');
    expect(daemonTime.textContent).toContain(
      'Tool durations include time spent waiting for approval.',
    );
    expect(
      daemonTime.querySelector('[data-testid="token-usage-tool-timing-scope"]'),
    ).toBeNull();
    expect(
      daemonTime.querySelector(
        '[data-testid="token-usage-tool-timing-partial"]',
      ),
    ).toBeNull();
  });

  it('uses timing.attributedMs for execution-only overflow buckets with unallocated wrapper time', async () => {
    const container = await renderLoaded({
      ...neutralFixture(),
      tools: {
        totalCalls: 2,
        totalFail: 0,
        totalDurationMs: 6_000,
        byName: {
          other: {
            count: 2,
            success: 2,
            fail: 0,
            durationMs: 6_000,
            label: 'Other tools',
            timing: { attributedMs: 1_000, overlapMs: 0 },
          },
        },
      },
      toolTimingScope: 'execution_only',
      toolTimingPartial: true,
    });
    const time = section(container, 'time');
    // API 4.4s + attributed 1.0s = 5.4s (not 4.4s + 6.0s = 10.4s)
    expect(section(container, 'hero').textContent).toContain(
      'Attributed time5.4s',
    );
    const excluded = time.querySelector(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.textContent).toContain('Unallocated: 5.0s');
  });

  it('uses label as title for opaque 64-hex (and suffixed) tool keys while keeping non-hash keys as title in both Time and Tools sections', async () => {
    const hexKey = 'a'.repeat(64);
    const suffixedHexKey = `${'b'.repeat(64)}#2`;
    const container = await renderLoaded({
      ...neutralFixture(),
      tools: {
        totalCalls: 3,
        totalFail: 0,
        totalDurationMs: 900,
        byName: {
          [hexKey]: {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 400,
            label: 'query',
          },
          [suffixedHexKey]: {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 300,
            label: 'lookup',
          },
          'mcp:srv:query': {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 200,
            label: 'query',
          },
        },
      },
      toolTimingScope: 'execution_only',
    });

    for (const sectionId of ['time', 'tools'] as const) {
      const sectionRows = rows(section(container, sectionId));
      const titles = sectionRows.map((row) => row.getAttribute('title'));
      expect(titles).not.toContain(hexKey);
      expect(titles).not.toContain(suffixedHexKey);
      const queryRow = sectionRows.find(
        (row) => row.getAttribute('title') === 'query',
      );
      expect(queryRow).toBeDefined();
      expect(rowCells(queryRow!)[0]).toBe('query');
      const lookupRow = sectionRows.find(
        (row) => row.getAttribute('title') === 'lookup',
      );
      expect(lookupRow).toBeDefined();
      expect(rowCells(lookupRow!)[0]).toBe('lookup');
      const nonHashRow = sectionRows.find(
        (row) => row.getAttribute('title') === 'mcp:srv:query',
      );
      expect(nonHashRow).toBeDefined();
      expect(rowCells(nonHashRow!)[0]).toBe('query');
    }
  });

  it('pauses automatic polling after unavailable stats and re-probes on session switch', async () => {
    vi.useFakeTimers();
    const getStats = vi.fn().mockResolvedValue({
      sessionId: 's-1',
      unavailable: true,
      promptCount: 0,
      models: {},
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderPanel = (sessionId: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <TokenUsagePanel
              sessionActions={{ getStats }}
              sessionId={sessionId}
              pollIntervalMs={2_000}
            />
          </I18nProvider>,
        );
      });
    };

    renderPanel('s-1');
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      'Usage is unavailable for this session.',
    );

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats).toHaveBeenCalledTimes(1);

    getStats.mockResolvedValueOnce({
      ...neutralFixture(),
      sessionId: 's-2',
    });
    renderPanel('s-2');
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(section(container, 'hero').textContent).toContain('1.35M');
  });
});
