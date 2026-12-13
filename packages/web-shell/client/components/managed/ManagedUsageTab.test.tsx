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
      'Total tokens110Cache hit20.0%API time1.0sOutput speed11.1 tok/sFirst token100ms',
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

  it('surfaces a schema mismatch as a retryable error', async () => {
    const getStatistics = vi
      .fn()
      .mockResolvedValueOnce({
        ...diagnosticStats,
        schemaVersion: 2,
      } as unknown as ManagedDiagnosticStats)
      .mockResolvedValue(diagnosticStats);
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(
      'Managed statistics schema version mismatch',
    );
    await act(async () => {
      alert.querySelector('button')!.click();
    });
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="token-usage-hero"]'),
    ).not.toBeNull();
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
});
