// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import {
  ComposerUsageStats,
  formatCacheHitPercent,
  formatSpeed,
} from './ComposerUsageStats';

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
});

function stats(
  overrides: Partial<DaemonSessionStatsStatus> = {},
): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/ws',
    sessionStartTimeMs: 1_000,
    durationMs: 60_000,
    promptCount: 2,
    models: {
      'qwen-plus': {
        api: { totalRequests: 30, totalErrors: 0, totalLatencyMs: 3_200 },
        tokens: {
          prompt: 4_000_000,
          candidates: 150_000,
          total: 4_150_000,
          cached: 3_684_000,
          thoughts: 20_000,
        },
        generation: {
          timedRequests: 30,
          totalTtftMs: 30_000,
          totalGenerationDurationMs: 4_000,
          totalThroughputOutputTokens: 100_000,
          totalTimedGenerationDurationMs: 4_000,
          totalOutputSpeedTokens: 130_000,
          totalOutputSpeedDurationMs: 5_000_000,
        },
      },
      'qwen-max': {
        api: { totalRequests: 5, totalErrors: 0, totalLatencyMs: 1_200 },
        tokens: {
          prompt: 200_000,
          candidates: 10_000,
          total: 210_000,
          cached: 180_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 5,
          totalTtftMs: 5_000,
          totalGenerationDurationMs: 1_000,
          totalThroughputOutputTokens: 10_000,
          totalTimedGenerationDurationMs: 1_000,
          totalOutputSpeedTokens: 10_000,
          totalOutputSpeedDurationMs: 380_000,
        },
      },
      // A model with no request is not part of the session's usage.
      unused: {
        api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
        tokens: {
          prompt: 9_999_999,
          candidates: 0,
          total: 9_999_999,
          cached: 0,
          thoughts: 0,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferredStats() {
  let resolve!: (value: DaemonSessionStatsStatus) => void;
  const promise = new Promise<DaemonSessionStatsStatus>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

/** Two models: qwen4-max is newest at 50 tok/s, deepseek-flash at 200 tok/s. */
function modelSpeedStats(
  overrides: Partial<DaemonSessionStatsStatus> = {},
): DaemonSessionStatsStatus {
  const base = stats();
  return stats({
    models: {
      'qwen4-max': {
        ...base.models['qwen-plus'],
        timingSamples: [
          {
            at: 5_000,
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
          },
        ],
      },
      'deepseek-flash': {
        ...base.models['qwen-max'],
        timingSamples: [
          { at: 2_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
        ],
      },
    },
    ...overrides,
  });
}

function unmountLast() {
  const entry = mounted.pop()!;
  act(() => entry.root.unmount());
  entry.container.remove();
}

function render(
  props: Partial<Parameters<typeof ComposerUsageStats>[0]> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const loadStats =
    props.loadStats ?? vi.fn(async (id: string) => stats({ sessionId: id }));
  const update = (next: Partial<Parameters<typeof ComposerUsageStats>[0]>) =>
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ComposerUsageStats
            sessionId="s-1"
            running={false}
            loadStats={loadStats}
            {...props}
            {...next}
          />
        </I18nProvider>,
      );
    });
  update({});
  return { container, loadStats, update };
}

describe('formatCacheHitPercent', () => {
  it('rounds to a whole percent and never shows 100 for a partial hit', () => {
    expect(formatCacheHitPercent(92, 100)).toBe('92');
    expect(formatCacheHitPercent(9_996, 10_000)).toBe('99.96');
    expect(formatCacheHitPercent(10_000, 10_000)).toBe('100');
    expect(formatCacheHitPercent(12_000, 10_000)).toBe('100');
    expect(formatCacheHitPercent(0, 10_000)).toBe('0');
    expect(formatCacheHitPercent(5, 0)).toBeUndefined();
  });
});

describe('formatSpeed', () => {
  it('drops decimals from 10 tok/s up', () => {
    expect(formatSpeed(26.4)).toBe('26');
    expect(formatSpeed(9.46)).toBe('9.5');
    expect(formatSpeed(9.94)).toBe('9.9');
    expect(formatSpeed(9.96)).toBe('10');
    expect(formatSpeed(10.46)).toBe('10');
  });
});

describe('ComposerUsageStats', () => {
  it('shows turns, output speed, total tokens and cache hit for the session', async () => {
    const { container } = render();
    await flush();
    const button = container.querySelector('button')!;
    // 140,000 tok over 5,380 s; 3,864,000 of 4,200,000 input tokens cached.
    expect(button.textContent).toBe(
      '2 turns·26 tok/s · 4.36M tok·92% cache hit',
    );
    expect(button.getAttribute('title')).toBe(
      'Total 4.36M · Input 4.2M (cache 3.86M) · Output 160K',
    );
  });

  it('localizes the reading', async () => {
    const { container } = render({}, 'zh-CN');
    await flush();
    expect(container.textContent).toBe(
      '2 轮·26 tok/s · 4.36M tok·缓存命中 92%',
    );
    expect(container.querySelector('button')!.getAttribute('title')).toBe(
      '总计 4.36M · 输入 4.2M（缓存 3.86M） · 输出 160K',
    );
  });

  it('uses the singular label for a single turn', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ promptCount: 1 })),
    });
    await flush();
    expect(container.textContent).toContain('1 turn·');
    expect(container.textContent).not.toContain('1 turns');
  });

  it('omits zero turns while still showing recorded usage', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ promptCount: 0 })),
    });
    await flush();
    expect(container.textContent).toContain('4.36M tok');
    expect(container.textContent).not.toContain('turn');
  });

  it('renders nothing before the session has used tokens', async () => {
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          promptCount: 0,
          models: {},
        }),
      ),
    });
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('leaves out the speed when no request was timed', async () => {
    const base = stats();
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          models: {
            'qwen-plus': {
              ...base.models['qwen-plus'],
              generation: undefined,
            },
          },
        }),
      ),
    });
    await flush();
    expect(container.textContent).not.toContain('tok/s');
    expect(container.textContent).toContain('2 turns');
  });

  it('uses the generation-window rate from a daemon without full-request speed', async () => {
    const base = stats();
    const { container } = render({
      loadStats: vi.fn(async () =>
        stats({
          models: {
            'qwen-plus': {
              ...base.models['qwen-plus'],
              generation: {
                timedRequests: 30,
                totalTtftMs: 30_000,
                totalGenerationDurationMs: 4_000_000,
                totalThroughputOutputTokens: 100_000,
              },
            },
          },
        }),
      ),
    });
    await flush();
    expect(container.textContent).toContain('25 tok/s');
  });

  it('ignores a reading that belongs to another session', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => stats({ sessionId: 'other' })),
    });
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('keeps the last reading when a refresh fails', async () => {
    vi.useFakeTimers();
    let fail = false;
    const loadStats = vi.fn(async (id: string) => {
      if (fail) throw new Error('offline');
      return stats({ sessionId: id });
    });
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');
    fail = true;
    update({ refreshSignal: 1 });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('2 turns');
  });

  it('keeps the bar visible while a refresh is in flight and applies the new reading when it arrives', async () => {
    vi.useFakeTimers();
    const fresh = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 's-1' }))
      .mockReturnValueOnce(fresh.promise);
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');

    update({ refreshSignal: 1 });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('2 turns');

    fresh.resolve(stats({ sessionId: 's-1', promptCount: 4 }));
    await flush();
    expect(container.textContent).toContain('4 turns');
  });

  it('shows the cached session reading while inactive and refreshes once active', async () => {
    const second = deferredStats();
    const refreshed = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 's-1' }))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(refreshed.promise);
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');

    update({ sessionId: 's-2' });
    await flush();
    second.resolve(stats({ sessionId: 's-2', promptCount: 5 }));
    await flush();
    expect(container.textContent).toContain('5 turns');

    update({ sessionId: 's-1', active: false });
    expect(container.textContent).toContain('2 turns');
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);

    update({ active: true, refreshSignal: 1 });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('2 turns');

    refreshed.resolve(stats({ sessionId: 's-1', promptCount: 4 }));
    await flush();
    expect(container.textContent).toContain('4 turns');
  });

  it('uses the cached reading model speed while connecting instead of the outgoing model', async () => {
    const multiModel = modelSpeedStats();
    const pending = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(multiModel)
      .mockReturnValueOnce(pending.promise);
    const { container, update } = render({
      loadStats,
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.textContent).toContain('200 tok/s');

    update({
      sessionId: 's-2',
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-2',
    });
    await flush();
    expect(container.innerHTML).toBe('');

    // The attribution still names s-2 while s-1's cached reading paints.
    update({
      sessionId: 's-1',
      active: false,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-2',
    });
    expect(container.textContent).toContain('200 tok/s');
    expect(container.textContent).not.toContain('50 tok/s');
  });

  it('keeps the active model speed when the same session reconnects', async () => {
    const stalled = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValue(stalled.promise);
    const { container, update } = render({
      loadStats,
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.textContent).toContain('200 tok/s');

    update({ currentModel: 'qwen4-max', currentModelSessionId: 's-1' });
    expect(container.textContent).toContain('50 tok/s');

    // A same-session connecting resync hides nothing and keeps the model.
    update({
      active: false,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    expect(container.textContent).toContain('50 tok/s');
    expect(container.textContent).not.toContain('200 tok/s');

    unmountLast();

    const remounted = render({
      loadStats,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    expect(remounted.container.textContent).toContain('50 tok/s');
    expect(remounted.container.textContent).not.toContain('200 tok/s');
  });

  it('does not put the outgoing model on a cached reading without a recorded model', async () => {
    const stalled = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValue(stalled.promise);
    const { container, update } = render({ loadStats });
    await flush();
    // No composer model was recorded; falls back to the newest main model.
    expect(container.textContent).toContain('50 tok/s');

    update({
      sessionId: 's-2',
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-2',
    });
    await flush();
    expect(container.innerHTML).toBe('');

    update({
      sessionId: 's-1',
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-2',
    });
    expect(container.textContent).toContain('50 tok/s');
    expect(container.textContent).not.toContain('200 tok/s');
  });

  it('ignores the outgoing model when a same-workspace switch lands on the target session', async () => {
    const target = modelSpeedStats();
    // Deepseek is the newest main model, so an unattributed snapshot falls
    // back to its 200 tok/s instead of the stale qwen4-max 50 tok/s.
    target.models['qwen4-max']!.timingSamples = [
      { at: 1_000, ttftMs: 500, generationMs: 500, outputTokens: 50 },
    ];
    target.models['deepseek-flash']!.timingSamples = [
      { at: 5_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
    ];
    const pending = deferredStats();
    const remountPending = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(remountPending.promise);
    const { container, update } = render({
      loadStats,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.textContent).toContain('50 tok/s');

    // The composer keeps reporting the outgoing model while s-2's stats land.
    update({
      sessionId: 's-2',
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.innerHTML).toBe('');

    pending.resolve({ ...target, sessionId: 's-2' });
    await flush();
    expect(container.textContent).toContain('200 tok/s');
    expect(container.textContent).not.toContain('50 tok/s');

    update({
      sessionId: 's-2',
      currentModel: undefined,
      currentModelSessionId: 's-1',
    });
    expect(container.textContent).toContain('200 tok/s');
    expect(container.textContent).not.toContain('50 tok/s');
    unmountLast();

    const remounted = render({ loadStats, sessionId: 's-2' });
    expect(remounted.container.textContent).toContain('200 tok/s');
    expect(remounted.container.textContent).not.toContain('50 tok/s');
  });

  it('reads the target composer speed when a same-model switch lands on the target session', async () => {
    const target = modelSpeedStats();
    // Deepseek is newest in the target snapshot, so resolving without the
    // owned composer model would show its 200 tok/s instead of qwen4-max 50.
    target.models['qwen4-max']!.timingSamples = [
      { at: 1_000, ttftMs: 500, generationMs: 500, outputTokens: 50 },
    ];
    target.models['deepseek-flash']!.timingSamples = [
      { at: 5_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
    ];
    const pending = deferredStats();
    const remountPending = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(remountPending.promise);
    const { container, update } = render({
      loadStats,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.textContent).toContain('50 tok/s');

    // The model string is unchanged; attribution stays on the outgoing
    // session until s-2's configuration reports the same model.
    update({
      sessionId: 's-2',
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(container.innerHTML).toBe('');
    pending.resolve({ ...target, sessionId: 's-2' });
    await flush();
    expect(container.textContent).toContain('200 tok/s');
    expect(container.textContent).not.toContain('50 tok/s');

    update({
      sessionId: 's-2',
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-2',
    });
    expect(container.textContent).toContain('50 tok/s');
    expect(container.textContent).not.toContain('200 tok/s');
    unmountLast();

    const remounted = render({
      loadStats,
      sessionId: 's-2',
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-2',
    });
    expect(remounted.container.textContent).toContain('50 tok/s');
    expect(remounted.container.textContent).not.toContain('200 tok/s');
  });

  it('does not cache a mismatched snapshot under either session', async () => {
    const pending = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 'other-session' }))
      .mockReturnValueOnce(pending.promise);
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.innerHTML).toBe('');

    update({ sessionId: 'other-session' });
    expect(container.innerHTML).toBe('');
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('keeps the last reading across a remount while the fresh stats are in flight', async () => {
    const fresh = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 's-1' }))
      .mockReturnValueOnce(fresh.promise);
    const first = render({ loadStats });
    await flush();
    expect(first.container.textContent).toContain('2 turns');
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();

    const second = render({ loadStats });
    expect(second.container.textContent).toContain('2 turns');
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(second.container.textContent).toContain('2 turns');

    fresh.resolve(stats({ sessionId: 's-1', promptCount: 5 }));
    await flush();
    expect(second.container.textContent).toContain('5 turns');
  });

  it('paints the cached reading at once when switching back to a session', async () => {
    const second = deferredStats();
    const third = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 's-1' }))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');

    update({ sessionId: 's-2' });
    await flush();
    expect(container.innerHTML).toBe('');

    update({ sessionId: 's-1' });
    expect(container.textContent).toContain('2 turns');
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);

    third.resolve(stats({ sessionId: 's-1', promptCount: 9 }));
    await flush();
    expect(container.textContent).toContain('9 turns');
  });

  it('does not reuse another session reading from the cache', async () => {
    const other = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(stats({ sessionId: 's-1' }))
      .mockReturnValueOnce(other.promise);
    render({ loadStats });
    await flush();
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();

    const second = render({ loadStats, sessionId: 's-2' });
    expect(second.container.innerHTML).toBe('');
    other.resolve(stats({ sessionId: 's-2', promptCount: 7 }));
    await flush();
    expect(second.container.textContent).toContain('7 turns');
  });

  it('evicts the least recently cached session beyond the bound', async () => {
    let hold = false;
    const stalled = deferredStats();
    const loadStats = vi.fn((id: string) =>
      hold ? stalled.promise : Promise.resolve(stats({ sessionId: id })),
    );
    const { update } = render({ loadStats });
    await flush();
    for (let i = 0; i < 17; i += 1) {
      update({ sessionId: `s-${i}` });
      await flush();
    }
    unmountLast();

    hold = true;
    // The second-oldest session survives at the 16-entry bound; s-0 is evicted.
    const retained = render({ loadStats, sessionId: 's-1' });
    expect(retained.container.textContent).toContain('2 turns');
    unmountLast();

    const evicted = render({ loadStats, sessionId: 's-0' });
    expect(evicted.container.innerHTML).toBe('');
  });

  it('paints the refreshed reading after a remount while the next load is pending', async () => {
    vi.useFakeTimers();
    const refresh = deferredStats();
    const stalled = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(stalled.promise);
    const first = render({
      loadStats,
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(first.container.textContent).toContain('2 turns');
    expect(first.container.textContent).toContain('200 tok/s');

    first.update({
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
      refreshSignal: 1,
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    refresh.resolve(modelSpeedStats({ promptCount: 6 }));
    await flush();
    expect(first.container.textContent).toContain('6 turns');
    expect(first.container.textContent).toContain('50 tok/s');
    unmountLast();

    const second = render({
      loadStats,
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-1',
    });
    expect(second.container.textContent).toContain('6 turns');
    expect(second.container.textContent).toContain('50 tok/s');
    expect(second.container.textContent).not.toContain('200 tok/s');
  });

  it('keeps a known cached model when a later reading records none', async () => {
    vi.useFakeTimers();
    const refresh = deferredStats();
    const stalled = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockResolvedValueOnce(modelSpeedStats())
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(stalled.promise);
    const { container, update } = render({
      loadStats,
      currentModel: 'qwen4-max',
      currentModelSessionId: 's-1',
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(1);

    update({
      currentModel: undefined,
      currentModelSessionId: 's-1',
      refreshSignal: 1,
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    const refreshed = modelSpeedStats({ promptCount: 6 });
    refreshed.models['deepseek-flash']!.timingSamples = [
      { at: 2_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
      { at: 6_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
    ];
    refresh.resolve(refreshed);
    await flush();
    // Live and cached renders resolve the same recorded model.
    expect(container.textContent).toContain('6 turns');
    expect(container.textContent).toContain('50 tok/s');
    expect(container.textContent).not.toContain('200 tok/s');
    unmountLast();

    const second = render({
      loadStats,
      currentModel: 'deepseek-flash',
      currentModelSessionId: 's-1',
    });
    expect(second.container.textContent).toContain('6 turns');
    expect(second.container.textContent).toContain('50 tok/s');
    expect(second.container.textContent).not.toContain('200 tok/s');
  });

  it('refreshes when usage changes, at most once a second', async () => {
    vi.useFakeTimers();
    const { loadStats, update } = render();
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(1);
    update({ refreshSignal: 1 });
    update({ refreshSignal: 2 });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
  });

  it('polls only while the session is running', async () => {
    vi.useFakeTimers();
    const { loadStats, update } = render();
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(loadStats).toHaveBeenCalledTimes(1);
    update({ running: true });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);
    // Settling reads once more, after the minimum gap since the last poll.
    update({ running: false });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(4);
    const settled = vi.mocked(loadStats).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(settled);
  });

  it('clears the reading and reads again for a new session', async () => {
    let resolveSecond: (value: DaemonSessionStatsStatus) => void = () => {};
    const loadStats = vi.fn((id: string) =>
      id === 's-1'
        ? Promise.resolve(stats({ sessionId: id }))
        : new Promise<DaemonSessionStatsStatus>((resolve) => {
            resolveSecond = resolve;
          }),
    );
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.textContent).toContain('2 turns');
    update({ sessionId: 's-2' });
    await flush();
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));
    expect(container.innerHTML).toBe('');
    resolveSecond(stats({ sessionId: 's-2', promptCount: 7 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
  });

  it('reads a new session without waiting for the previous request', async () => {
    vi.useFakeTimers();
    const first = deferredStats();
    const second = deferredStats();
    const loadStats = vi
      .fn<
        (id: string, signal?: AbortSignal) => Promise<DaemonSessionStatsStatus>
      >()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(stats({ sessionId: 's-2', promptCount: 8 }));
    const { container, update } = render({ loadStats });
    await flush();
    const firstSignal = loadStats.mock.calls[0]?.[1];
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(false);
    update({ sessionId: 's-2' });
    await flush();
    expect(firstSignal?.aborted).toBe(true);
    expect(loadStats).toHaveBeenCalledTimes(2);
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));

    update({ sessionId: 's-2', refreshSignal: 1 });
    first.resolve(stats({ promptCount: 99 }));
    await flush();
    expect(container.innerHTML).toBe('');
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);

    second.resolve(stats({ sessionId: 's-2', promptCount: 7 }));
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);
    expect(loadStats).toHaveBeenLastCalledWith('s-2', expect.any(AbortSignal));
    expect(container.textContent).toContain('8 turns');
  });

  it('ignores an old request after switching away and back', async () => {
    const first = deferredStats();
    const latest = deferredStats();
    const loadStats = vi
      .fn<(id: string) => Promise<DaemonSessionStatsStatus>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(stats({ sessionId: 's-2' }))
      .mockReturnValueOnce(latest.promise);
    const { container, update } = render({ loadStats });
    await flush();
    update({ sessionId: 's-2' });
    await flush();
    update({ sessionId: 's-1' });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(3);

    latest.resolve(stats({ promptCount: 7 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
    first.resolve(stats({ promptCount: 99 }));
    await flush();
    expect(container.textContent).toContain('7 turns');
    expect(container.textContent).not.toContain('99 turns');
    expect(loadStats).toHaveBeenCalledTimes(3);
  });

  it('reads nothing while the page is hidden and catches up when shown', async () => {
    let visibility: DocumentVisibilityState = 'hidden';
    const spy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => visibility);
    try {
      const { container, loadStats, update } = render({ running: true });
      update({ refreshSignal: 1 });
      await flush();
      expect(loadStats).not.toHaveBeenCalled();
      expect(container.innerHTML).toBe('');
      visibility = 'visible';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
      expect(loadStats).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('2 turns');
    } finally {
      spy.mockRestore();
    }
  });

  it('survives a loader that throws synchronously', async () => {
    const loadStats = vi.fn(() => {
      throw new Error('no route');
    });
    const { container, update } = render({ loadStats });
    await flush();
    expect(container.innerHTML).toBe('');
    vi.useFakeTimers();
    update({ refreshSignal: 1 });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(loadStats).toHaveBeenCalledTimes(2);
  });

  it('opens the token usage panel on click', async () => {
    const onOpen = vi.fn();
    const { container } = render({ onOpen });
    await flush();
    act(() => container.querySelector('button')!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight loadStats signal on unmount and omits cache hit when cacheHitUnknown is true', async () => {
    const inFlight = deferredStats();
    const loadInFlight = vi.fn(
      (_id: string, _signal?: AbortSignal) => inFlight.promise,
    );
    render({ loadStats: loadInFlight });
    await flush();
    const signal = loadInFlight.mock.calls[0]?.[1];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    const mountedEntry = mounted.pop()!;
    act(() => mountedEntry.root.unmount());
    mountedEntry.container.remove();
    expect(signal?.aborted).toBe(true);

    const { container } = render({
      loadStats: vi.fn(async () => ({
        ...stats({ promptCount: 0 }),
        cacheHitUnknown: true,
      })),
    });
    await flush();
    expect(container.textContent).toContain('4.36M tok');
    expect(container.textContent).not.toContain('cache hit');
    expect(container.textContent).not.toContain('turn');
    expect(container.querySelector('button')?.getAttribute('title')).toBeNull();
  });

  it('suppresses cache hit when a per-model bucket marks cacheHitUnknown (partial coverage)', async () => {
    const { container } = render({
      loadStats: vi.fn(async () => ({
        sessionId: 's-1',
        promptCount: 0,
        models: {
          known: {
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
      })),
    });
    await flush();
    expect(container.textContent).toContain('215K tok');
    expect(container.textContent).not.toContain('cache hit');
    expect(container.querySelector('button')?.getAttribute('title')).toBeNull();
  });

  it('tracks the active model recent main requests, excludes background agents, and localizes the speed tooltip', async () => {
    const base = stats();
    const multiModel = stats({
      models: {
        'qwen4-max': {
          ...base.models['qwen-plus'],
          timingSamples: [
            {
              // Strictly newer than the active model, so dropping currentModel
              // scoping would fall back to this 50 tok/s bucket.
              at: 5_000,
              ttftMs: 1_000,
              generationMs: 1_000,
              outputTokens: 100,
            },
          ],
        },
        'deepseek-flash': {
          ...base.models['qwen-max'],
          timingSamples: [
            { at: 2_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
            { at: 3_000, ttftMs: 500, generationMs: 500, outputTokens: 200 },
            {
              at: 4_000,
              ttftMs: 20_000,
              generationMs: 5_000,
              outputTokens: 50,
              source: 'managed-auto-memory-extractor',
            },
          ],
        },
      },
    });
    const { container, update } = render(
      {
        loadStats: vi.fn(async () => multiModel),
        currentModel: 'deepseek-flash(anthropic)',
        currentModelSessionId: 's-1',
      },
      'zh-CN',
    );
    await flush();
    const button = container.querySelector('button')!;
    expect(button.textContent).toContain('200 tok/s');
    const title = button.getAttribute('title')!;
    expect(title).toContain(
      'deepseek-flash · 最近 2 次主对话有效速度（含首 token）：200 tok/s',
    );
    expect(title).toContain('纯生成 400 tok/s');
    expect(title).toContain('会话均值 26 tok/s');

    // Switching currentModel immediately updates the headline reading without waiting for new stats.
    update({ currentModel: 'qwen4-max', currentModelSessionId: 's-1' });
    expect(button.textContent).toContain('50 tok/s');
    expect(button.getAttribute('title')).toContain(
      'qwen4-max · 最近 1 次主对话有效速度',
    );
  });

  it('keeps the speed tooltip while omitting unknown cache details when cacheHitUnknown is set', async () => {
    const base = stats();
    const { container } = render({
      loadStats: vi.fn(async () => ({
        ...stats({ promptCount: 0 }),
        cacheHitUnknown: true,
        models: {
          'qwen-plus': {
            ...base.models['qwen-plus'],
            timingSamples: [
              { at: 1_000, ttftMs: 500, generationMs: 500, outputTokens: 120 },
            ],
          },
        },
      })),
      currentModel: 'qwen-plus',
      currentModelSessionId: 's-1',
    });
    await flush();
    const title = container.querySelector('button')?.getAttribute('title');
    expect(title).toContain('qwen-plus · Recent 1 main request');
    expect(title).not.toContain('cache 0');
  });
});
