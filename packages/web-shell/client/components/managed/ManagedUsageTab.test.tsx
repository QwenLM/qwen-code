// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ManagedUsageTab } from './ManagedUsageTab';
import type {
  ManagedDiagnosticActivityStats,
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

type DiagnosticCallOptions = { clientId?: string; includeChildren?: boolean };

function renderTab(
  getStatistics: ReturnType<typeof vi.fn>,
  options?: {
    sessionId?: string;
    getActivityStatistics?: ReturnType<typeof vi.fn>;
    getModelTelemetry?: ReturnType<typeof vi.fn>;
  },
): {
  container: HTMLElement;
  calls: DiagnosticCallOptions[];
  activityCalls: DiagnosticCallOptions[];
  telemetryCalls: DiagnosticCallOptions[];
} {
  const sessionId = options?.sessionId ?? 's1';
  const calls: DiagnosticCallOptions[] = [];
  const activityCalls: DiagnosticCallOptions[] = [];
  const telemetryCalls: DiagnosticCallOptions[] = [];
  const diagnostics = {
    getStatistics: async (id: string, req: DiagnosticCallOptions) => {
      calls.push(req);
      return getStatistics(id, req);
    },
    ...(options?.getActivityStatistics
      ? {
          getActivityStatistics: (id: string, req: DiagnosticCallOptions) => {
            activityCalls.push(req);
            return options.getActivityStatistics!(id, req);
          },
        }
      : {}),
    ...(options?.getModelTelemetry
      ? {
          getModelTelemetry: (id: string, req: DiagnosticCallOptions) => {
            telemetryCalls.push(req);
            return options.getModelTelemetry!(id, req);
          },
        }
      : {}),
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
  return { container, calls, activityCalls, telemetryCalls };
}

function measuredActivityStats(
  overrides: Partial<ManagedDiagnosticActivityStats> = {},
): ManagedDiagnosticActivityStats {
  const zero = {
    requested: 0,
    admission: { allowed: 0, denied: 0, invalid: 0, unknown: 0 },
    execution: {
      not_started: 0,
      running: 0,
      success: 0,
      error: 0,
      cancelled: 0,
      unknown: 0,
    },
    delivery: {
      pending: 0,
      complete: 0,
      partial: 0,
      unavailable: 0,
      unknown: 0,
    },
  };
  const toolMetrics = {
    requested: 2,
    admission: { allowed: 2, denied: 0, invalid: 0, unknown: 0 },
    execution: {
      not_started: 0,
      running: 0,
      success: 2,
      error: 0,
      cancelled: 0,
      unknown: 0,
    },
    delivery: {
      pending: 0,
      complete: 2,
      partial: 0,
      unavailable: 0,
      unknown: 0,
    },
    timing: {
      executionDurationMs: '500',
      executionDurationSamples: '2',
      attributedMs: '500',
      overlapMs: '0',
    },
  };
  return {
    schemaVersion: 1,
    sessionId: 's1',
    scope: 'self',
    readRevision: '12',
    coverageStartSequence: '1',
    coveredThroughSequence: '20',
    startedAt: 1_700_000_000_000,
    availability: 'available',
    coverageReasons: [],
    statistics: {
      tools: toolMetrics,
      files: zero,
      fileOperations: { read: zero, write: zero, edit: zero },
      skills: zero,
      skillLoads: zero,
      extensionCommands: zero,
      toolBuckets: [
        {
          key: 'builtin:read_file',
          name: 'builtin: read_file',
          metrics: toolMetrics,
        },
      ],
      skillBuckets: [],
      otherTools: zero,
      otherSkills: zero,
    },
    ...overrides,
  };
}

describe('ManagedUsageTab', () => {
  it('renders the shared panel from the statistics side-query with the tenant id', async () => {
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    const { container, calls } = renderTab(getStatistics);
    await act(async () => {});
    expect(calls).toEqual([{ clientId: 'client-a', includeChildren: true }]);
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

  it('fetches optional local model telemetry and forwards its usageHistory into the panel snapshot', async () => {
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    const getModelTelemetry = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      sessionId: 's1',
      recordCount: 1,
      truncated: false,
      attempts: [],
      timingSamplesByModel: {},
      timingSamplesTruncated: false,
      failuresByModel: {},
      usageHistory: {
        truncated: false,
        minutes: [
          {
            startMs: 1_700_000_000_000,
            requests: 1,
            errors: 0,
            durationMs: 100,
            cacheInput: 0,
            cached: 0,
          },
        ],
        turns: [
          {
            turnId: 'turn-1',
            startMs: 1_700_000_000_000,
            requests: 1,
            errors: 0,
            slowestMs: 100,
          },
        ],
      },
    });
    const { container, telemetryCalls } = renderTab(getStatistics, {
      getModelTelemetry,
    });
    await act(async () => {});
    expect(telemetryCalls).toEqual([{ clientId: 'client-a' }]);
    expect(getModelTelemetry).toHaveBeenCalledWith('s1', {
      clientId: 'client-a',
    });
    expect(container.textContent).toContain('Live history');
  });

  it('degrades to snapshot-only when local model telemetry rejects', async () => {
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    const getModelTelemetry = vi
      .fn()
      .mockRejectedValue(new Error('local telemetry unavailable'));
    const { container, telemetryCalls } = renderTab(getStatistics, {
      getModelTelemetry,
    });
    await act(async () => {});
    expect(telemetryCalls).toEqual([{ clientId: 'client-a' }]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toContain('Total tokens');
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

  it('keeps known turns when statistics are unavailable', async () => {
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      promptCount: 4,
      availability: 'unsupported',
      statistics: null,
    });
    const { container } = renderTab(getStatistics);
    await act(async () => {});
    const panel = container.querySelector('[data-testid="token-usage-panel"]')!;
    expect(panel.textContent).toContain('4 turns');
    expect(panel.textContent).toContain(
      'Usage is unavailable for this session.',
    );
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

  it('merges parallel activity tool timing with execution-only semantics', async () => {
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    const getActivityStatistics = vi
      .fn()
      .mockResolvedValue(measuredActivityStats());
    const { container, calls, activityCalls } = renderTab(getStatistics, {
      getActivityStatistics,
    });
    await act(async () => {});
    expect(calls).toEqual([{ clientId: 'client-a', includeChildren: true }]);
    expect(activityCalls).toEqual([
      { clientId: 'client-a', includeChildren: true },
    ]);
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toBe(
      'Total tokens110Cache hit20.0%Total time1.5sOutput speed10.0 tok/sFirst token100ms',
    );
    expect(
      container.querySelector(
        '[data-testid="token-usage-tool-time-unavailable"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-tool-timing-scope"]')
        ?.textContent,
    ).toBe(
      'Tool durations measure execution time only and exclude approval waits.',
    );
    expect(
      container.querySelector(
        '[data-testid="token-usage-tool-timing-partial"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-tools"]')?.textContent,
    ).toContain('ReadFile');
  });

  it('degrades tool timing gracefully when activity statistics reject or throw', async () => {
    for (const getActivityStatistics of [
      vi.fn().mockRejectedValue(new Error('Activity query failed (500)')),
      vi.fn().mockImplementation(() => {
        throw new Error('sync boom');
      }),
    ]) {
      const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
      const { container } = renderTab(getStatistics, { getActivityStatistics });
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="token-usage-hero"]')
          ?.textContent,
      ).toContain('API time1.0s');
      expect(
        container.querySelector(
          '[data-testid="token-usage-tool-time-unavailable"]',
        ),
      ).not.toBeNull();
    }
  });

  it('ignores foreign or unsupported activity envelopes without failing model stats', async () => {
    for (const badActivity of [
      measuredActivityStats({ sessionId: 'other-session' }),
      measuredActivityStats({ schemaVersion: 2 as unknown as 1 }),
      measuredActivityStats({ availability: 'unsupported', statistics: null }),
    ]) {
      const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
      const getActivityStatistics = vi.fn().mockResolvedValue(badActivity);
      const { container } = renderTab(getStatistics, { getActivityStatistics });
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="token-usage-hero"]')
          ?.textContent,
      ).toContain('API time1.0s');
      expect(
        container.querySelector(
          '[data-testid="token-usage-tool-time-unavailable"]',
        ),
      ).not.toBeNull();
    }
  });

  it('renders partial coverage and subtree rollup overlap and child agent sources', async () => {
    const childBucket = {
      ...diagnosticStats.statistics!.totals,
      requests: {
        total: 2,
        success: 2,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 200,
        candidates: 20,
        total: 220,
        cached: 40,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 2,
        candidates: 2,
        total: 2,
        cached: 2,
        thoughts: 0,
      },
      latencyMs: 2_000,
    };
    const statsWithRollup: ManagedDiagnosticStats = {
      ...diagnosticStats,
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded: 1,
        childSessionsOmitted: 0,
        truncated: false,
        coverageReasons: [],
        sources: [
          {
            id: 'child-1',
            taskId: 'task-1',
            sessionId: 'child-1',
            name: 'agent · task-1',
            type: 'child_agent',
            depth: 1,
            availability: 'available',
            tokens: {
              prompt: 100,
              candidates: 10,
              total: 110,
              cached: 20,
              thoughts: 0,
            },
            usageKnown: {
              prompt: 1,
              candidates: 1,
              total: 1,
              cached: 1,
              thoughts: 0,
            },
            latencyMs: 1_000,
          },
        ],
        statistics: {
          ...diagnosticStats.statistics!,
          totals: childBucket,
          models: [
            {
              ...diagnosticStats.statistics!.models[0]!,
              metrics: childBucket,
            },
          ],
        },
      },
    };
    const activityWithRollup = measuredActivityStats({
      rollup: {
        scope: 'subtree',
        availability: 'partial',
        childSessionsIncluded: 1,
        childSessionsOmitted: 0,
        truncated: false,
        coverageReasons: ['tool_timing_incomplete'],
        totalCalls: '3',
        totalSuccess: '3',
        totalFail: '0',
        totalDurationMs: '2500',
        totalAttributedMs: '1000',
        totalOverlapMs: '1500',
        tools: [
          {
            key: 'hosted:agent',
            name: 'agent',
            count: '1',
            success: '1',
            fail: '0',
            durationMs: '2000',
            measuredCount: '1',
            attributedMs: '500',
            overlapMs: '1500',
            timingComplete: true,
          },
          {
            key: 'builtin:read_file',
            name: 'read_file',
            count: '1',
            success: '1',
            fail: '0',
            durationMs: '500',
            measuredCount: '1',
            attributedMs: '500',
            overlapMs: '0',
            timingComplete: true,
          },
        ],
        otherTools: {
          key: 'other',
          name: 'other',
          count: '1',
          success: '1',
          fail: '0',
          durationMs: '0',
          measuredCount: '0',
          attributedMs: '0',
          overlapMs: '0',
          timingComplete: false,
        },
      },
    });
    const getStatistics = vi.fn().mockResolvedValue(statsWithRollup);
    const getActivityStatistics = vi.fn().mockResolvedValue(activityWithRollup);
    const { container } = renderTab(getStatistics, { getActivityStatistics });
    await act(async () => {});
    // API 2.0s + Tool attributed (500ms agent + 500ms read_file) = 3.0s
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toContain('Total time3.0s');
    expect(
      container.querySelector('[data-testid="token-usage-tool-timing-scope"]')
        ?.textContent,
    ).toBe(
      'Tool durations measure execution time only and exclude approval waits.',
    );
    expect(
      container.querySelector('[data-testid="token-usage-tool-timing-partial"]')
        ?.textContent,
    ).toBe('Tool timing covers only part of the recorded tool executions.');
    const excluded = container.querySelector(
      '[data-testid="token-usage-excluded-time"]',
    )!;
    expect(excluded.textContent).toContain('Overlap: 1.5s');
    const toolsBoard = container.querySelector(
      '[data-testid="token-usage-tools"]',
    )!;
    expect(toolsBoard.textContent).toContain('Other tools');
    // Child sources enable the By model / By agent toggle.
    expect(
      container.querySelector('[data-testid="token-usage-tokens"]')
        ?.textContent,
    ).toContain('By agent');
  });
});
