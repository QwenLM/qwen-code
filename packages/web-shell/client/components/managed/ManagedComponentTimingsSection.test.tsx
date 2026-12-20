// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { BOARD_STATE_KEY } from '../artifacts/UsageSection';
import {
  ManagedComponentTimingsSection,
  type ManagedComponentTimingsSectionProps,
} from './ManagedComponentTimingsSection';
import type {
  ManagedComponentTimingsQueryOptions,
  ManagedComponentTimingsSnapshot,
} from './managed-component-timings-types';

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
  try {
    window.localStorage.removeItem(BOARD_STATE_KEY);
  } catch {
    // Ignore storage errors in jsdom environments without localStorage.
  }
  vi.useRealTimers();
});

function makeSnapshot(
  overrides: Partial<ManagedComponentTimingsSnapshot> = {},
): ManagedComponentTimingsSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'sess-a',
    availability: 'available',
    scope: 'process_memory',
    capturedSince: 1_700_000_000_000,
    updatedAt: 1_700_000_030_000,
    truncated: false,
    groups: [
      {
        id: 'session_store',
        count: 10,
        errorCount: 0,
        totalMs: 120,
        maxMs: 25,
        phases: [
          { key: 'response_body_ms', count: 10, totalMs: 80, maxMs: 20 },
        ],
      },
      {
        id: 'runtime_worker',
        count: 2,
        errorCount: 1,
        totalMs: 1_400,
        maxMs: 900,
        phases: [
          { key: 'provision_ms', count: 1, totalMs: 600, maxMs: 600 },
          { key: 'execution_ms', count: 2, totalMs: 800, maxMs: 500 },
        ],
      },
      {
        id: 'harness',
        count: 5,
        errorCount: 0,
        totalMs: 450,
        maxMs: 150,
        phases: [{ key: 'queue_wait_ms', count: 5, totalMs: 100, maxMs: 40 }],
      },
      {
        id: 'client_files',
        count: 3,
        errorCount: 0,
        totalMs: 90,
        maxMs: 40,
        phases: [{ key: 'ssh_forward_ms', count: 3, totalMs: 60, maxMs: 30 }],
      },
      {
        id: 'event_dispatch',
        count: 20,
        errorCount: 0,
        totalMs: 40,
        maxMs: 8,
        phases: [{ key: 'enqueue_ms', count: 20, totalMs: 40, maxMs: 8 }],
      },
    ],
    slowCalls: [
      {
        spanName: 'runtime_worker.provision',
        groupId: 'runtime_worker',
        route: '/api/worker/provision',
        startedAt: 1_700_000_010_000,
        durationMs: 900,
        outcome: 'error',
        traceId: 'trace-slow-1',
        turnId: 'turn-1',
        phasesMs: { provision_ms: 600, prepare_ms: 300 },
      },
    ],
    recentTurns: [
      {
        turnId: 'turn-1',
        status: 'completed',
        createdAt: 1_700_000_005_000,
        completedAt: 1_700_000_008_000,
        traceId: 'trace-slow-1',
        traceUrl: 'https://trace.example.test/trace/trace-slow-1',
      },
    ],
    ...overrides,
  };
}

function mountSection(
  props: ManagedComponentTimingsSectionProps,
  language: WebShellLanguage = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (
    nextProps: ManagedComponentTimingsSectionProps,
    nextLanguage = language,
  ) => {
    act(() => {
      root.render(
        <I18nProvider language={nextLanguage}>
          <ManagedComponentTimingsSection {...nextProps} />
        </I18nProvider>,
      );
    });
  };
  render(props);
  return { container, rerender: render };
}

function toggleSection(container: HTMLElement, open: boolean) {
  const details = container.querySelector(
    'details[data-testid="token-usage-component-timings"]',
  ) as HTMLDetailsElement;
  act(() => {
    details.open = open;
    details.dispatchEvent(new Event('toggle'));
  });
}

describe('ManagedComponentTimingsSection', () => {
  it('renders nothing and issues zero requests when enabled is false', async () => {
    const reader = vi.fn().mockResolvedValue(makeSnapshot());
    const { container } = mountSection({
      enabled: false,
      sessionId: 'sess-a',
      reader,
    });
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(reader).not.toHaveBeenCalled();
  });

  it('starts collapsed with zero network requests even if localStorage has saved open boards', async () => {
    try {
      window.localStorage.setItem(
        BOARD_STATE_KEY,
        JSON.stringify(['speed', 'tokens', 'component-timings']),
      );
    } catch {
      // Ignore if localStorage is unavailable.
    }
    const reader = vi.fn().mockResolvedValue(makeSnapshot());
    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
    });
    await act(async () => {});

    const details = container.querySelector(
      'details[data-testid="token-usage-component-timings"]',
    ) as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });

  it('lazy-loads on expand and renders all 5 groups, slow calls, turn traces, and honest notices', async () => {
    const reader = vi.fn().mockResolvedValue(makeSnapshot({ truncated: true }));
    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      clientId: 'client-1',
      reader,
      pollIntervalMs: 0,
    });

    expect(reader).not.toHaveBeenCalled();
    toggleSection(container, true);
    await act(async () => {});

    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]?.[0]).toBe('sess-a');
    expect(reader.mock.calls[0]?.[1]).toMatchObject({ clientId: 'client-1' });

    const body = container.querySelector(
      '[data-testid="component-timings-body"]',
    )!;
    expect(body).not.toBeNull();
    expect(
      container.querySelector('[data-testid="component-timings-scope-notice"]')
        ?.textContent,
    ).toContain('process_memory');
    expect(
      container.querySelector('[data-testid="component-timings-truncated"]'),
    ).not.toBeNull();

    const groupRows = Array.from(
      container.querySelectorAll('[data-testid^="component-timing-group-"]'),
    );
    expect(groupRows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'component-timing-group-runtime_worker',
      'component-timing-group-harness',
      'component-timing-group-session_store',
      'component-timing-group-client_files',
      'component-timing-group-event_dispatch',
    ]);
    expect(groupRows[0]?.textContent).toContain('1.4s');
    expect(groupRows[0]?.textContent).toContain('700ms');
    expect(groupRows[0]?.textContent).toContain('900ms');
    expect(groupRows[0]?.textContent).toContain('Provision 600ms');

    const slowRow = container.querySelector(
      '[data-testid="component-slow-call-0"]',
    )!;
    expect(slowRow.textContent).toContain('runtime_worker.provision');
    expect(slowRow.textContent).toContain('/api/worker/provision');
    expect(slowRow.textContent).toContain('900ms');

    const traceRow = container.querySelector(
      '[data-testid="turn-trace-row-turn-1"]',
    )!;
    expect(traceRow.textContent).toContain('trace-slow-1');
  });

  it('aborts in-flight requests on session switch and ignores late responses from the previous session', async () => {
    let resolveSessionA!: (value: ManagedComponentTimingsSnapshot) => void;
    const signals: AbortSignal[] = [];
    const reader = vi.fn(
      (sessionId: string, options?: ManagedComponentTimingsQueryOptions) => {
        if (options?.signal) signals.push(options.signal);
        if (sessionId === 'sess-a') {
          return new Promise<ManagedComponentTimingsSnapshot>((resolve) => {
            resolveSessionA = resolve;
          });
        }
        return Promise.resolve(
          makeSnapshot({
            sessionId: 'sess-b',
            slowCalls: [
              {
                spanName: 'session_b.only_span',
                groupId: 'harness',
                route: null,
                startedAt: 1_700_000_020_000,
                durationMs: 320,
                outcome: 'ok',
                traceId: 'trace-b',
                turnId: 'turn-b',
                phasesMs: {},
              },
            ],
            recentTurns: [],
          }),
        );
      },
    );

    const { container, rerender } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 0,
    });
    toggleSection(container, true);
    await act(async () => {});
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    rerender({
      enabled: true,
      sessionId: 'sess-b',
      reader,
      pollIntervalMs: 0,
    });
    await act(async () => {});

    expect(signals[0]?.aborted).toBe(true);
    expect(container.textContent).toContain('session_b.only_span');

    await act(async () => {
      resolveSessionA(
        makeSnapshot({
          sessionId: 'sess-a',
          slowCalls: [
            {
              spanName: 'stale_session_a.leaked_span',
              groupId: 'harness',
              route: null,
              startedAt: 1_700_000_010_000,
              durationMs: 999,
              outcome: 'ok',
              traceId: 'trace-a',
              turnId: 'turn-a',
              phasesMs: {},
            },
          ],
        }),
      );
    });

    expect(container.textContent).toContain('session_b.only_span');
    expect(container.textContent).not.toContain('stale_session_a.leaked_span');
  });

  it('fails closed to unavailable on foreign sessionId or unsupported schemaVersion without alert', async () => {
    const reader = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot({ sessionId: 'foreign-session' }));
    const { container, rerender } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 0,
    });
    toggleSection(container, true);
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="component-timings-unavailable"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('runtime_worker.provision');

    const badSchemaReader = vi.fn().mockResolvedValue({
      ...makeSnapshot({ sessionId: 'sess-b' }),
      schemaVersion: 2,
    } as unknown as ManagedComponentTimingsSnapshot);
    rerender({
      enabled: true,
      sessionId: 'sess-b',
      reader: badSchemaReader,
      pollIntervalMs: 0,
    });
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="component-timings-unavailable"]'),
    ).not.toBeNull();
  });

  it('shows retryable error alert on transport failure and recovers on retry', async () => {
    const reader = vi
      .fn()
      .mockRejectedValueOnce(new Error('Component timings query failed (500)'))
      .mockResolvedValue(makeSnapshot());
    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 0,
    });
    toggleSection(container, true);
    await act(async () => {});

    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Component timings query failed (500)');

    await act(async () => {
      alert.querySelector('button')!.click();
    });
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="component-timings-body"]'),
    ).not.toBeNull();
  });

  it('polls only while expanded and active, and stops polling when collapsed or inactive', async () => {
    vi.useFakeTimers();
    const reader = vi.fn().mockResolvedValue(makeSnapshot());
    const { container, rerender } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      active: true,
      pollIntervalMs: 5_000,
    });

    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(reader).not.toHaveBeenCalled();

    toggleSection(container, true);
    await act(async () => {});
    expect(reader).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(reader).toHaveBeenCalledTimes(2);

    rerender({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      active: false,
      pollIntervalMs: 5_000,
    });
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(reader).toHaveBeenCalledTimes(2);

    rerender({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      active: true,
      pollIntervalMs: 5_000,
    });
    await act(async () => {});
    expect(reader).toHaveBeenCalledTimes(3);

    toggleSection(container, false);
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(reader).toHaveBeenCalledTimes(3);
  });

  it('handles not_recorded, disabled, and zero-count abnormal numeric edge cases cleanly', async () => {
    const reader = vi.fn().mockResolvedValue(
      makeSnapshot({
        availability: 'not_recorded',
        groups: [],
        slowCalls: [],
        recentTurns: [],
      }),
    );
    const { container, rerender } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 0,
    });
    toggleSection(container, true);
    await act(async () => {});
    expect(container.textContent).toContain(
      'No component timing observations have been recorded',
    );

    const disabledReader = vi.fn().mockResolvedValue(
      makeSnapshot({
        sessionId: 'sess-disabled',
        availability: 'disabled',
        groups: [],
        slowCalls: [],
        recentTurns: [],
      }),
    );
    rerender({
      enabled: true,
      sessionId: 'sess-disabled',
      reader: disabledReader,
      pollIntervalMs: 0,
    });
    await act(async () => {});
    expect(container.textContent).toContain(
      'Component timing collection is disabled on this server.',
    );
    expect(container.querySelector('summary')?.textContent).toContain(
      'Component timing collection is disabled on this server.',
    );

    const zeroCountReader = vi.fn().mockResolvedValue(
      makeSnapshot({
        sessionId: 'sess-zero',
        groups: [
          {
            id: 'harness',
            count: 0,
            errorCount: 0,
            totalMs: 250,
            maxMs: Number.NaN,
            phases: [],
          },
        ],
        slowCalls: [],
        recentTurns: [],
      }),
    );
    rerender({
      enabled: true,
      sessionId: 'sess-zero',
      reader: zeroCountReader,
      pollIntervalMs: 0,
    });
    await act(async () => {});
    const row = container.querySelector(
      '[data-testid="component-timing-group-harness"]',
    );
    expect(row).not.toBeNull();
    const rowText = row!.textContent ?? '';
    expect(rowText).toContain('250ms');
    expect(rowText).not.toContain('NaN');
    expect(rowText).not.toContain('Infinity');
  });

  it('updates collapsed summary counts and resets stale summary across session switches', async () => {
    const readerA = vi.fn().mockResolvedValue(
      makeSnapshot({
        sessionId: 'sess-a',
        groups: [
          {
            id: 'harness',
            count: 3,
            errorCount: 1,
            totalMs: 300,
            maxMs: 120,
            phases: [],
          },
          {
            id: 'runtime_worker',
            count: 2,
            errorCount: 0,
            totalMs: 100,
            maxMs: 60,
            phases: [],
          },
        ],
      }),
    );
    const readerB = vi.fn().mockResolvedValue(
      makeSnapshot({
        sessionId: 'sess-b',
        groups: [
          {
            id: 'session_store',
            count: 4,
            errorCount: 0,
            totalMs: 80,
            maxMs: 25,
            phases: [],
          },
        ],
      }),
    );

    const { container, rerender } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader: readerA,
      pollIntervalMs: 0,
    });

    expect(container.querySelector('summary')?.textContent).toContain(
      'Expand to inspect process-memory timings',
    );

    toggleSection(container, true);
    await act(async () => {});
    toggleSection(container, false);
    expect(container.querySelector('summary')?.textContent).toContain(
      '5 calls · 1 errors',
    );

    // Switching sessions while collapsed must never show the previous session's summary counts.
    rerender({
      enabled: true,
      sessionId: 'sess-b',
      reader: readerB,
      pollIntervalMs: 0,
    });
    expect(container.querySelector('summary')?.textContent).toContain(
      'Expand to inspect process-memory timings',
    );
    expect(container.querySelector('summary')?.textContent).not.toContain(
      '5 calls',
    );
    expect(readerB).not.toHaveBeenCalled();

    toggleSection(container, true);
    await act(async () => {});
    toggleSection(container, false);
    expect(container.querySelector('summary')?.textContent).toContain(
      '4 calls',
    );
    expect(container.querySelector('summary')?.textContent).not.toContain(
      'errors',
    );
  });

  it('keeps existing snapshot visible on background refresh failure', async () => {
    vi.useFakeTimers();
    const reader = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot())
      .mockRejectedValueOnce(new Error('502 Bad Gateway'));

    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 5_000,
    });

    toggleSection(container, true);
    await act(async () => {});
    expect(reader).toHaveBeenCalledTimes(1);

    // Next background poll fails: alert appears while existing data stays readable.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(reader).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="component-timing-group-harness"]'),
    ).not.toBeNull();
  });

  it('still renders persisted recentTurns trace links when process_memory spans are not_recorded after restart', async () => {
    const reader = vi.fn().mockResolvedValue(
      makeSnapshot({
        availability: 'not_recorded',
        groups: [],
        slowCalls: [],
        recentTurns: [
          {
            turnId: 'turn-persisted-1',
            status: 'completed',
            createdAt: 1_766_016_000_000,
            completedAt: 1_766_016_009_000,
            traceId: '9e369bce25fa44268a107d7114b99a96',
            traceUrl:
              'https://traces.example.test/trace/9e369bce25fa44268a107d7114b99a96',
          },
        ],
      }),
    );

    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
    });
    toggleSection(container, true);
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="managed-turn-trace-list"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="turn-trace-row-turn-persisted-1"]')
        ?.textContent,
    ).toContain('9e369bce25fa44268a107d7114b99a96');
  });

  it('tones all server error outcome tokens and error/failed/timeout suffixes as error badges', async () => {
    const outcomes = [
      { outcome: 'timed_out', expected: 'error' },
      { outcome: 'handler_failed', expected: 'error' },
      { outcome: 'http_error', expected: 'error' },
      { outcome: 'transport_error', expected: 'error' },
      { outcome: 'rpc_timeout', expected: 'error' },
      { outcome: 'cancelled', expected: 'error' },
      { outcome: 'dispatch_deadline', expected: 'error' },
      { outcome: 'ok', expected: 'ok' },
      { outcome: 'handed_off', expected: 'neutral' },
    ] as const;

    const reader = vi.fn().mockResolvedValue(
      makeSnapshot({
        slowCalls: outcomes.map((entry, idx) => ({
          spanName: `managed_agent.runtime.worker_call_${idx}`,
          groupId: 'runtime_worker' as const,
          route: '/internal/test',
          startedAt: 1_700_000_000_000 + idx * 100,
          durationMs: 200 - idx,
          outcome: entry.outcome,
          traceId: null,
          turnId: null,
          phasesMs: {},
        })),
      }),
    );

    const { container } = mountSection({
      enabled: true,
      sessionId: 'sess-a',
      reader,
      pollIntervalMs: 0,
    });
    toggleSection(container, true);
    await act(async () => {});

    const badges = Array.from(
      container.querySelectorAll(
        '[data-testid^="component-slow-call-"] [data-tone]',
      ),
    );
    expect(badges).toHaveLength(outcomes.length);
    for (let i = 0; i < outcomes.length; i++) {
      expect(badges[i]?.textContent).toBe(outcomes[i]!.outcome);
      expect(badges[i]?.getAttribute('data-tone')).toBe(outcomes[i]!.expected);
    }
  });
});
