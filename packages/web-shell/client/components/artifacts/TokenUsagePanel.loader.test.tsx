// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TokenUsagePanel } from './TokenUsagePanel';
import type { SessionUsageStatsDetailSnapshot } from './tokenUsageTypes';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const snapshot: SessionUsageStatsDetailSnapshot = {
  sessionId: 's1',
  promptCount: 0,
  cacheHitUnknown: true,
  models: {
    model: {
      api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 2500 },
      tokens: {
        prompt: 100,
        candidates: 10,
        total: 110,
        cached: 0,
        thoughts: 0,
        thoughtsUnknown: true,
      },
      generation: {
        timedRequests: 2,
        generationCount: 1,
        totalTtftMs: 1000,
        totalGenerationDurationMs: 1500,
        totalThroughputOutputTokens: 10,
      },
    },
  },
  tools: {
    totalCalls: 5,
    totalSuccess: 3,
    totalFail: 2,
    totalDurationMs: 4500,
    timingIncomplete: true,
    byName: {
      read: {
        count: 2,
        success: 2,
        fail: 0,
        durationMs: 1500,
        measuredCount: 1,
        timing: { attributedMs: 1500, overlapMs: 0 },
      },
      agent: {
        count: 2,
        success: 1,
        fail: 1,
        durationMs: 3000,
        measuredCount: 1,
        timing: { attributedMs: 500, overlapMs: 1500 },
      },
      legacy: {
        count: 1,
        success: 0,
        fail: 1,
        durationMs: 0,
        measuredCount: 0,
      },
    },
  },
  notices: ['Partial data'],
  toolTimeNote: 'executionOnly',
};

function mount(
  loadStats: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<SessionUsageStatsDetailSnapshot>,
) {
  const container = document.createElement('div');
  const root = createRoot(container);
  async function render(
    sessionId: string,
    running = false,
    refreshSignal = '1',
  ) {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TokenUsagePanel
            sessionId={sessionId}
            loadStats={loadStats}
            running={running}
            refreshSignal={refreshSignal}
          />
        </I18nProvider>,
      ),
    );
  }
  return { container, render, close: () => act(() => root.unmount()) };
}

afterEach(() => vi.useRealTimers());

describe('TokenUsagePanel loader', () => {
  it('shows measured averages and unallocated wall time without claiming missing cache or timing data', async () => {
    const { container, render, close } = mount(async () => snapshot);
    await render('s1');
    expect(container.querySelector('[role=status]')?.textContent).toBe(
      'Partial data',
    );
    expect(container.textContent).not.toMatch(/cache|reasoning|NaN|Infinity/i);
    expect(
      container
        .querySelector('[data-testid=token-usage-tokens] [role=img]')
        ?.getAttribute('aria-label'),
    ).toBe('Input: 100 · Total output: 10');
    expect(container.textContent).toContain(
      'Tool execution time excludes approval',
    );
    expect(container.textContent).toContain('Unallocated: 1.0s');
    expect(container.textContent).toContain('Overlap: 1.5s');
    expect(container.textContent).toContain(
      'agent · 2.0s average per full call',
    );
    expect(container.textContent).toContain('read · avg 1.5s');
    const tools = container.querySelector('[data-testid=token-usage-tools]')!;
    expect(tools.querySelector('[title=legacy]')?.textContent).not.toContain(
      'avg',
    );
    expect(tools.querySelector('[title=read]')?.textContent).toContain(
      'avg 1.5s',
    );
    expect(tools.querySelector('[title=agent]')?.textContent).toContain(
      'avg 2.0s',
    );
    expect(
      container.querySelector('[data-testid=token-usage-performance]')
        ?.textContent,
    ).toContain('Generation1.5s');
    close();
  });
  it('does not assign a total-only report entirely to output', async () => {
    const model = snapshot.models.model!;
    const { container, render, close } = mount(async () => ({
      ...snapshot,
      models: {
        model: {
          ...model,
          tokens: {
            ...model.tokens,
            splitUnknown: true,
            prompt: 0,
            candidates: 0,
          },
        },
      },
    }));
    await render('s1');
    expect(
      container.querySelector('[data-testid=token-usage-hero]')?.textContent,
    ).toContain('Total tokens110');
    expect(
      container.querySelector('[data-testid=token-usage-tokens]')?.textContent,
    ).not.toMatch(/Input|output/i);
    close();
  });
  it.each([150, 250, 300])(
    'shows agent shares only when source counts add up to %i',
    async (total) => {
      const model = snapshot.models.model!;
      const tokens = { ...model.tokens, candidates: 0, splitUnknown: true };
      const { container, render, close } = mount(async () => ({
        ...snapshot,
        models: { model: { ...model, tokens: { ...tokens, total } } },
        mainTokens: { ...tokens, prompt: 0, total: 150 },
        sources: [
          {
            id: 'child',
            name: 'Research',
            type: 'child_agent',
            tokens: { ...tokens, total: 100 },
          },
        ],
      }));
      await render('s1');
      const section = container.querySelector(
        '[data-testid=token-usage-tokens]',
      )!;
      await act(async () =>
        section
          .querySelector<HTMLButtonElement>('button[aria-pressed=false]')!
          .click(),
      );
      const main = section.querySelector('[data-main-agent]')!.textContent;
      const child = section.querySelector(
        '[data-source-id=child]',
      )!.textContent;
      expect(main).toContain('150');
      expect(child).toContain('100');
      if (total === 250) {
        expect(main).toContain('60.0%');
        expect(child).toContain('40.0%');
      } else expect(section.textContent).not.toContain('%');
      close();
    },
  );
  it('keeps tool duration without API time or shares when models are unavailable', async () => {
    const { container, render, close } = mount(async () => ({
      ...snapshot,
      models: {},
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        totalDurationMs: 1500,
        byName: {
          read: {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 1500,
            measuredCount: 1,
            timing: { attributedMs: 1500, overlapMs: 0 },
          },
        },
      },
    }));
    await render('s1');
    const time = container.querySelector('[data-testid=token-usage-time]')!;
    expect(time.querySelector('summary')?.textContent).toContain('1.5s');
    expect(time.querySelector('[title=read]')?.textContent).toContain('1.5s');
    expect(time.textContent).not.toMatch(/API|%/);
    expect(time.querySelector('[role=img]')).toBeNull();
    expect(
      container.querySelector('[data-testid=token-usage-hero]')?.textContent,
    ).not.toContain('Total time');
    close();
  });
  it('retains excluded wrapper time without claiming zero measured time', async () => {
    const { container, render, close } = mount(async () => ({
      ...snapshot,
      models: {},
      tools: {
        totalCalls: 1,
        totalSuccess: 0,
        totalFail: 1,
        totalDurationMs: 1500,
        timingIncomplete: true,
        byName: {
          agent: {
            count: 1,
            success: 0,
            fail: 1,
            durationMs: 1500,
            measuredCount: 0,
            timing: { attributedMs: 0, overlapMs: 0 },
          },
        },
      },
    }));
    await render('s1');
    const time = container.querySelector('[data-testid=token-usage-time]')!;
    expect(time.textContent).toContain('Unallocated: 1.5s');
    expect(time.querySelector('summary')?.textContent).not.toMatch(/0s|%/);
    close();
  });
  it('does not show zero tool time when there is no activity data', async () => {
    const { container, render, close } = mount(async () => ({
      ...snapshot,
      tools: {
        ...snapshot.tools,
        byName: undefined,
        totalDurationMs: 0,
        totalCalls: 0,
      },
    }));
    await render('s1');
    const time = container.querySelector('[data-testid=token-usage-time]')!;
    expect(time.querySelector('summary')?.textContent).toContain('API · 2.5s');
    expect(time.textContent).not.toMatch(/Tools|%/);
    expect(time.querySelector('[role=img]')).toBeNull();
    expect(
      container.querySelector('[data-testid=token-usage-tools]'),
    ).toBeNull();
    close();
  });
  it('aborts stale reads and ignores late results, polls while running and reloads on idle revisions', async () => {
    vi.useFakeTimers();
    let resolve!: (value: SessionUsageStatsDetailSnapshot) => void;
    const pending = new Promise<SessionUsageStatsDetailSnapshot>((done) => {
      resolve = done;
    });
    const loader = vi.fn((sessionId: string, _signal?: AbortSignal) =>
      sessionId === 's1'
        ? pending
        : Promise.resolve({ ...snapshot, sessionId }),
    );
    const { container, render, close } = mount(loader);
    await render('s1');
    await render('s2');
    expect(loader.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => resolve({ ...snapshot, notices: ['Stale data'] }));
    expect(container.textContent).toContain('Partial data');
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(loader).toHaveBeenCalledTimes(2);
    await render('s2', false, '2');
    expect(loader).toHaveBeenCalledTimes(3);
    await render('s2', true);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(loader).toHaveBeenCalledTimes(5);
    loader.mockImplementationOnce(() => new Promise(() => {}));
    await render('s1');
    close();
    expect(loader.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
  });
});
