// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ManagedUsageTab } from './ManagedUsageTab';
import type {
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';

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

function renderTab(
  getStatistics: ReturnType<typeof vi.fn>,
  sessionId = 's1',
): { container: HTMLElement; calls: Array<{ clientId?: string }> } {
  const calls: Array<{ clientId?: string }> = [];
  const diagnostics = {
    getStatistics: async (id: string, options: { clientId: string }) => {
      calls.push(options);
      return getStatistics(id, options);
    },
  } as unknown as ManagedDiagnosticsProvider;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ManagedUsageTab
          diagnostics={diagnostics}
          sessionId={sessionId}
          clientId="client-a"
        />
      </I18nProvider>,
    );
  });
  return { container, calls };
}

describe('ManagedUsageTab', () => {
  it('renders the shared panel from the statistics side-query with the tenant id', async () => {
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    const { container, calls } = renderTab(getStatistics);
    await act(async () => {});
    expect(calls).toEqual([{ clientId: 'client-a' }]);
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toBe(
      'Total tokens110Cache hit20.0%API time1.0sOutput speed10.0 tok/sFirst token100ms',
    );
    const tokens = container.querySelector(
      '[data-testid="token-usage-tokens"]',
    )!;
    expect(tokens.textContent).toContain('model-a');
    expect(tokens.textContent).not.toContain('a'.repeat(64));
    expect(
      container.querySelector(
        '[data-testid="token-usage-tool-time-unavailable"]',
      ),
    ).not.toBeNull();
  });

  it('shows unavailable for a foreign-session envelope', async () => {
    const getStatistics = vi
      .fn()
      .mockResolvedValue({ ...diagnosticStats, sessionId: 'other-session' });
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')?.textContent,
    ).toBe('Usage is unavailable for this session.');
  });

  it('shows the unavailable state when statistics are unsupported', async () => {
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      availability: 'unsupported',
      statistics: null,
    });
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')?.textContent,
    ).toBe('Usage is unavailable for this session.');
  });

  it('maps provider identity mismatch rejections to the unavailable state', async () => {
    const getStatistics = vi
      .fn()
      .mockRejectedValue(new Error('Managed diagnostics identity mismatch'));
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')?.textContent,
    ).toBe('Usage is unavailable for this session.');
  });

  it('maps an unsupported schema version to the unavailable state', async () => {
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      schemaVersion: 2,
    } as unknown as ManagedDiagnosticStats);
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-panel"]')?.textContent,
    ).toBe('Usage is unavailable for this session.');
  });

  it('surfaces transport/server failures as a retryable error', async () => {
    const getStatistics = vi
      .fn()
      .mockRejectedValueOnce(new Error('Statistics query failed (500)'))
      .mockResolvedValue(diagnosticStats);
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Statistics query failed (500)');
    await act(async () => {
      alert.querySelector('button')!.click();
    });
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="token-usage-hero"]'),
    ).not.toBeNull();
  });

  it('counts cancelled calls as failures on the model performance card', async () => {
    const bucket = diagnosticStats.statistics!.totals;
    const cancelledBucket = {
      ...bucket,
      requests: {
        total: 10,
        success: 6,
        error: 0,
        cancelled: 4,
        interrupted: 0,
      },
    };
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      statistics: {
        ...diagnosticStats.statistics!,
        totals: cancelledBucket,
        models: [
          {
            ...diagnosticStats.statistics!.models[0]!,
            metrics: cancelledBucket,
          },
        ],
      },
    });
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    const perf = container.querySelector(
      '[data-testid="token-usage-performance"]',
    )!;
    expect(perf.textContent).toContain('6/10');
    expect(perf.textContent).not.toContain('10/10');
  });

  it('polls at the Managed cadence, not the daemon cadence', async () => {
    vi.useFakeTimers();
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    renderTab(getStatistics);
    await act(async () => {});
    expect(getStatistics).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(getStatistics).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await act(async () => {});
    expect(getStatistics).toHaveBeenCalledTimes(2);
  });

  it('renders UsageHistory when session-stats returns minute and turn history', async () => {
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      promptCount: 4,
      usageHistory: {
        truncated: false,
        minutes: [
          {
            startMs: 1_766_000_040_000,
            requests: 2,
            errors: 0,
            durationMs: 1_200,
            cacheInput: 100,
            cached: 20,
            contextTokens: 100,
            retry: false,
            compression: false,
            modelChange: false,
          },
        ],
        turns: [
          {
            turnId: 'turn-1',
            startMs: 1_766_000_000_000,
            requests: 2,
            errors: 0,
            slowestMs: 700,
          },
        ],
      },
    });
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    const historyDetails = container.querySelector<HTMLDetailsElement>(
      '[data-testid="token-usage-history"]',
    );
    expect(historyDetails).toBeTruthy();
    expect(historyDetails!.textContent).toContain('Live history');
    await act(async () => {
      historyDetails!.open = true;
      historyDetails!.dispatchEvent(new Event('toggle'));
    });
    expect(historyDetails!.textContent).toContain('700ms');
    // Managed does not record per-Turn tool counts: the column must read as
    // unavailable, never as "0 tools".
    const turnRow = Array.from(historyDetails!.querySelectorAll('tr')).find(
      (row) => row.textContent?.includes('700ms'),
    );
    expect(turnRow).toBeTruthy();
    const cells = Array.from(turnRow!.querySelectorAll('td')).map(
      (cell) => cell.textContent,
    );
    expect(cells[3]).toBe('—');
  });
});
