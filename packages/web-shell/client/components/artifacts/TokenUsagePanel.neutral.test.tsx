// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TokenUsagePanel } from './TokenUsagePanel';
import type { SessionUsagePanelSnapshot } from './tokenUsageTotals';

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
  language: 'en' | 'zh-CN' = 'en',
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

function section(
  container: HTMLElement,
  name: 'hero' | 'tokens' | 'time' | 'performance' | 'tools' | 'speed',
): HTMLElement {
  return container.querySelector<HTMLElement>(
    `[data-testid="token-usage-${name}"]`,
  )!;
}

function rows(scope: Element): Element[] {
  return Array.from(scope.querySelectorAll('[data-share-color], [data-tool]'))
    .filter((node) => node.matches('details, div'))
    .filter(
      (node) => node.parentElement?.closest('[data-share-color]') == null,
    );
}

function rowCells(row: Element): Array<string | null> {
  const head = row.querySelector(':scope > summary, :scope > div')!;
  const [, name, value, share] = Array.from(head.children);
  return [
    name!.children[0]!.textContent,
    name!.children[1]?.textContent ?? null,
    value!.textContent,
    share!.textContent,
  ];
}

function rowDetails(row: Element): Array<[string, string]> {
  return Array.from(row.querySelectorAll('dl > div')).map((item) => [
    item.querySelector('dt')?.textContent ?? '',
    item.querySelector('dd')?.textContent ?? '',
  ]);
}

function legend(scope: Element): string[] {
  return Array.from(scope.querySelectorAll(':scope > div > ul > li')).map(
    (item) => item.textContent ?? '',
  );
}

function modelStats(card: Element): Array<[string, string]> {
  return Array.from(
    card.querySelectorAll(':scope > dl:first-of-type > div'),
  ).map((row) => [
    row.querySelector('dt')?.textContent ?? '',
    row.querySelector('dd')?.textContent ?? '',
  ]);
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
    // Without the tool legend the API share would claim tools take 0% of a
    // total that no longer includes them; the legend drops the percent.
    expect(legend(time)).toEqual(['API time · 4.4s']);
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
    // Session hit rate uses only the bucket that reported cache counts (40K / 100K = 40.0%).
    expect(section(container, 'hero').textContent).toContain('Cache hit40.0%');
    const tokens = section(container, 'tokens');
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
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')!.textContent,
    ).toBe('Usage is unavailable for this session.');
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

  it('propagates cacheHitUnknown into By-agent token details instead of reporting 0 cached', async () => {
    const container = await renderLoaded({
      sessionId: 's-1',
      promptCount: 1,
      cacheHitUnknown: true,
      models: {
        m: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 500 },
          tokens: {
            prompt: 1000,
            candidates: 200,
            total: 1200,
            cached: 0,
            thoughts: 0,
          },
        },
      },
      sources: [
        {
          id: 'sub-1',
          name: 'explore',
          type: 'explore',
          tokens: {
            prompt: 300,
            candidates: 50,
            total: 350,
            cached: 0,
            thoughts: 0,
          },
        },
      ],
    });
    const tokens = section(container, 'tokens');
    const byAgent = [...tokens.querySelectorAll('button')].find(
      (b) => b.textContent === 'By agent',
    )!;
    await act(async () => {
      byAgent.click();
    });
    expect(tokens.textContent).toContain('CacheUnavailable');
    expect(tokens.textContent).not.toContain('Cached0');
    expect(tokens.textContent).not.toContain('0.0%');
  });
});
