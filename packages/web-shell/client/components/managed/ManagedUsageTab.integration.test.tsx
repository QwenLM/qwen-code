// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedRightPanel } from './ManagedRightPanel';
import { ManagedUsageTab } from './ManagedUsageTab';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import {
  flushManagedPanel as flush,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import type {
  ManagedAgentProvider,
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import type { ManagedComponentTimingsSnapshot } from './managed-component-timings-types';
import type { ManagedTurnTimelineSnapshot } from './managed-usage-timeline-types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  for (const { root, container } of mounted) {
    await act(async () => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function componentTimingsFixture(
  sessionId = 's1',
): ManagedComponentTimingsSnapshot {
  return {
    schemaVersion: 1,
    sessionId,
    availability: 'available',
    scope: 'process_memory',
    capturedSince: 1_766_016_000_000,
    updatedAt: 1_766_016_123_456,
    truncated: false,
    groups: [
      {
        id: 'harness',
        count: 3,
        errorCount: 0,
        totalMs: 420,
        maxMs: 210,
        phases: [
          { key: 'queue_wait_ms', count: 3, totalMs: 120, maxMs: 60 },
          { key: 'execution_ms', count: 3, totalMs: 300, maxMs: 150 },
        ],
      },
      {
        id: 'runtime_worker',
        count: 2,
        errorCount: 0,
        totalMs: 180,
        maxMs: 110,
        phases: [
          { key: 'prepare_ms', count: 2, totalMs: 20, maxMs: 12 },
          { key: 'response_headers_ms', count: 2, totalMs: 160, maxMs: 98 },
        ],
      },
    ],
    slowCalls: [
      {
        spanName: 'managed_agent.harness.exchange',
        groupId: 'harness',
        route: '/session/:id/prompt',
        startedAt: 1_766_016_100_000,
        durationMs: 210,
        outcome: 'ok',
        traceId: '0123456789abcdef0123456789abcdef',
        turnId: 'turn-1',
        phasesMs: { queue_wait_ms: 60, execution_ms: 150 },
      },
    ],
    recentTurns: [
      {
        turnId: 'turn-1',
        status: 'COMPLETED',
        createdAt: 1_766_016_090_000,
        completedAt: 1_766_016_115_000,
        traceId: '0123456789abcdef0123456789abcdef',
        traceUrl: 'https://traces.example.com/0123456789abcdef0123456789abcdef',
      },
    ],
  };
}

function turnTimelineFixture(sessionId = 's1'): ManagedTurnTimelineSnapshot {
  return {
    schemaVersion: 1,
    sessionId,
    availability: 'partial',
    coverageReasons: ['tool_timestamps_unavailable'],
    truncated: false,
    spans: [
      {
        id: 'wait:setup:turn-1',
        kind: 'wait',
        category: 'setup_or_queue',
        turnId: 'turn-1',
        startMs: 1_766_016_090_000,
        endMs: 1_766_016_090_500,
        inferred: true,
      },
      {
        id: 'model:exec-1',
        kind: 'model',
        category: 'model_call',
        label: 'qwen3-coder-plus',
        turnId: 'turn-1',
        startMs: 1_766_016_090_500,
        endMs: 1_766_016_091_500,
        inferred: false,
      },
    ],
    turns: [
      {
        turnId: 'turn-1',
        status: 'COMPLETED',
        createdAt: 1_766_016_090_000,
        completedAt: 1_766_016_091_500,
        wallMs: 1_500,
        setupWaitMs: 500,
        approvalWaitMs: null,
        workMs: 1_000,
      },
    ],
  };
}

describe('ManagedUsageTab S1-S4 integration', () => {
  it('omits component timings and skips its query by default (production delivery mode)', async () => {
    const getComponentTimings = vi
      .fn()
      .mockResolvedValue(componentTimingsFixture('s1'));
    const diagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getComponentTimings,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="token-usage-component-timings"]'),
    ).toBeNull();
    expect(getComponentTimings).not.toHaveBeenCalled();

    const diagnosticsWithoutReader = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
    } as unknown as ManagedDiagnosticsProvider;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnosticsWithoutReader}
            sessionId="s1"
            clientId="client-a"
            componentTimingsEnabled
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="token-usage-component-timings"]'),
    ).toBeNull();
  });

  it('mounts collapsed component timings when enabled and loads groups and traces on expand', async () => {
    const getComponentTimings = vi
      .fn()
      .mockResolvedValue(componentTimingsFixture('s1'));
    const diagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getComponentTimings,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            componentTimingsEnabled
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});

    const details = container.querySelector<HTMLDetailsElement>(
      '[data-testid="token-usage-component-timings"]',
    );
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(getComponentTimings).not.toHaveBeenCalled();

    const summary = details?.querySelector('summary');
    await act(async () => {
      if (details) {
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
      } else {
        summary?.click();
      }
    });
    await act(async () => {});

    expect(getComponentTimings).toHaveBeenCalledTimes(1);
    expect(getComponentTimings).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(container.textContent).toContain('0123456789abcdef0123456789abcdef');
    expect(container.textContent).toContain('420ms');
  });

  it('projects persisted turn timeline spans into UsageTimeline and degrades fail-closed on failure', async () => {
    const getTurnTimeline = vi
      .fn()
      .mockResolvedValue(turnTimelineFixture('s1'));
    const diagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getTurnTimeline,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});

    expect(getTurnTimeline).toHaveBeenCalledWith('s1', {
      clientId: 'client-a',
    });
    const timelineDetails = container.querySelector<HTMLDetailsElement>(
      '[data-testid="token-usage-timeline"]',
    );
    expect(timelineDetails).not.toBeNull();
    await act(async () => {
      if (timelineDetails) {
        timelineDetails.open = true;
        timelineDetails.dispatchEvent(new Event('toggle'));
      }
    });
    await act(async () => {});
    expect(container.textContent).toContain('Setup & queue');
    expect(container.textContent).toContain('qwen3-coder-plus');

    const failingDiagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getTurnTimeline: vi.fn().mockRejectedValue(new Error('503 unavailable')),
    } as unknown as ManagedDiagnosticsProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={failingDiagnostics}
            sessionId="s1"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toContain('API time1.0s');
  });

  it('forwards capabilities.componentTimings through ManagedRightPanel to ManagedUsageTab', async () => {
    stubMatchMedia(true);
    const getComponentTimings = vi
      .fn()
      .mockResolvedValue(componentTimingsFixture('session-panel'));
    const provider = {
      storageKey: 'managed:test',
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue({
          ...diagnosticStats,
          sessionId: 'session-panel',
        }),
        getComponentTimings,
      },
    } as unknown as ManagedAgentProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            provider={provider}
            capabilities={{
              canSend: true,
              canCancel: false,
              diagnostics: true,
              componentTimings: true,
            }}
            running={false}
            sessionId="session-panel"
            clientId="client-a"
            initialKind="usage"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    await flush();

    expect(
      container.querySelector('[data-testid="token-usage-component-timings"]'),
    ).not.toBeNull();
    expect(getComponentTimings).not.toHaveBeenCalled();
  });

  it('wires JavaManagedAgentProvider capabilities.componentTimings and validated diagnostic readers', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/agent/web-shell/v1/sessions/query')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                sessionId: 'sess-live',
                agentId: 'qwen-code',
                status: 'active',
                createdAt: 1_766_016_000,
                updatedAt: 1_766_016_100,
                lastSequence: 1,
                capabilities: {
                  tasks: true,
                  diagnostics: true,
                  componentTimings: true,
                  artifacts: false,
                  actions: false,
                  workspaceTurns: false,
                  sessionClose: false,
                  sessionArchive: false,
                  sessionUnarchive: false,
                  sessionDelete: false,
                  cwdChange: false,
                  contextCompression: false,
                  btw: false,
                  recap: false,
                  clientFiles: false,
                },
              },
            ],
            hasMore: false,
            nextCursor: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        url.endsWith('/api/agent/web-shell/v1/session-component-timings/query')
      ) {
        return new Response(
          JSON.stringify(componentTimingsFixture('sess-live')),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/agent/web-shell/v1/session-turn-timeline/query')) {
        return new Response(JSON.stringify(turnTimelineFixture('sess-live')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://managed.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const listed = await provider.listSessions({ clientId: 'c1' });
    expect(listed.sessions[0]?.capabilities.componentTimings).toBe(true);

    const timings = await provider.diagnostics?.getComponentTimings?.(
      'sess-live',
      { clientId: 'c1' },
    );
    expect(timings?.groups).toHaveLength(2);
    expect(timings?.recentTurns[0]?.traceId).toBe(
      '0123456789abcdef0123456789abcdef',
    );

    const timeline = await provider.diagnostics?.getTurnTimeline?.(
      'sess-live',
      { clientId: 'c1' },
    );
    expect(timeline?.spans).toHaveLength(2);
    expect(timeline?.turns[0]?.setupWaitMs).toBe(500);
  });

  it('skips redundant getTurnTimeline polls while idle, refreshes on stats change or active turn, and resets on session switch', async () => {
    vi.useFakeTimers();
    let currentStats = diagnosticStats;
    let currentTimeline = turnTimelineFixture('s1');
    const getStatistics = vi.fn(async () => currentStats);
    const getTurnTimeline = vi.fn(async (sid: string) => ({
      ...currentTimeline,
      sessionId: sid,
    }));
    const diagnostics = {
      getStatistics,
      getTurnTimeline,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    expect(getStatistics).toHaveBeenCalledTimes(1);
    expect(getTurnTimeline).toHaveBeenCalledTimes(1);

    // Two idle polls with unchanged stats/activity reuse the cached timeline.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getStatistics).toHaveBeenCalledTimes(3);
    expect(getTurnTimeline).toHaveBeenCalledTimes(1);

    // When session revision advances (e.g. new turn starts before model/activity stats change), timeline is refetched immediately.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            running={false}
            revision="0:1:0:idle:turn-new"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(2);

    // While running=true, polls keep refreshing timeline even if stats/revision stay unchanged.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            running
            revision="0:1:0:idle:turn-new"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(3);

    // When readRevision advances with an in-progress turn, timeline continues refreshing even after running=false.
    currentStats = { ...diagnosticStats, readRevision: '13' };
    currentTimeline = {
      ...turnTimelineFixture('s1'),
      turns: [
        {
          turnId: 'turn-2',
          status: 'RUNNING',
          createdAt: 1_766_016_200_000,
          completedAt: null,
          wallMs: null,
          setupWaitMs: null,
          approvalWaitMs: null,
          workMs: null,
        },
      ],
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            running={false}
            revision="0:1:0:idle:turn-new"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(4);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(5);

    // Switching sessions queries the new session immediately.
    currentStats = { ...diagnosticStats, sessionId: 's2', readRevision: '1' };
    currentTimeline = turnTimelineFixture('s2');
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s2"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(6);
    expect(getTurnTimeline).toHaveBeenLastCalledWith('s2', {
      clientId: 'client-a',
    });
  });

  it('does not stamp a post-transition revision onto a timeline prefetched before the revision advanced', async () => {
    vi.useFakeTimers();
    let resolveFirstStats!: (value: ManagedDiagnosticStats) => void;
    const firstStatsPromise = new Promise<ManagedDiagnosticStats>((resolve) => {
      resolveFirstStats = resolve;
    });
    let resolveFirstTimeline!: (value: ManagedTurnTimelineSnapshot) => void;
    const firstTimelinePromise = new Promise<ManagedTurnTimelineSnapshot>(
      (resolve) => {
        resolveFirstTimeline = resolve;
      },
    );
    const getStatistics = vi
      .fn<ManagedDiagnosticsProvider['getStatistics']>()
      .mockReturnValueOnce(firstStatsPromise)
      .mockResolvedValue(diagnosticStats);
    const getTurnTimeline = vi
      .fn<NonNullable<ManagedDiagnosticsProvider['getTurnTimeline']>>()
      .mockReturnValueOnce(firstTimelinePromise)
      .mockResolvedValue(turnTimelineFixture('s1'));
    const diagnostics = {
      getStatistics,
      getTurnTimeline,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            running={false}
            revision="rev-1"
          />
        </I18nProvider>,
      );
    });
    expect(getTurnTimeline).toHaveBeenCalledTimes(1);

    // Advance revision while BOTH stats and the prefetched timeline are still in flight.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
            running={false}
            revision="rev-2"
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      resolveFirstStats(diagnosticStats);
      resolveFirstTimeline(turnTimelineFixture('s1'));
    });
    await act(async () => {});

    // Next poll must observe cached revision (rev-1) !== current revision (rev-2) and refetch.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(2);
  });

  it('forwards contextRevision and running from ManagedRightPanel to drive timeline cache refreshes', async () => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    const getStatistics = vi.fn(async () => ({
      ...diagnosticStats,
      sessionId: 'session-panel',
    }));
    const getTurnTimeline = vi.fn(async () =>
      turnTimelineFixture('session-panel'),
    );
    const provider = {
      storageKey: 'managed:test',
      diagnostics: {
        getStatistics,
        getTurnTimeline,
      },
    } as unknown as ManagedAgentProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderPanel = (props: {
      running: boolean;
      contextRevision: string;
    }) => (
      <I18nProvider language="en">
        <ManagedRightPanel
          provider={provider}
          capabilities={{
            canSend: true,
            canCancel: false,
            diagnostics: true,
            componentTimings: false,
          }}
          running={props.running}
          contextRevision={props.contextRevision}
          sessionId="session-panel"
          clientId="client-a"
          initialKind="usage"
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderPanel({ running: false, contextRevision: 'rev-1' }));
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(1);

    // Idle poll with unchanged contextRevision reuses cached timeline.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(1);

    // Advancing contextRevision through ManagedRightPanel triggers timeline refetch on next poll.
    await act(async () => {
      root.render(renderPanel({ running: false, contextRevision: 'rev-2' }));
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(2);

    // Switching running=true through ManagedRightPanel keeps refreshing timeline even with unchanged contextRevision.
    await act(async () => {
      root.render(renderPanel({ running: true, contextRevision: 'rev-2' }));
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await act(async () => {});
    expect(getTurnTimeline).toHaveBeenCalledTimes(3);
  });

  it('survives synchronous throws from getTurnTimeline without failing model statistics', async () => {
    const syncThrowTimeline = vi.fn(() => {
      throw new Error('sync timeline boom');
    });
    const diagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getTurnTimeline: syncThrowTimeline,
    } as unknown as ManagedDiagnosticsProvider;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={diagnostics}
            sessionId="s1"
            clientId="client-a"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});

    expect(syncThrowTimeline).toHaveBeenCalledWith('s1', {
      clientId: 'client-a',
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-hero"]')?.textContent,
    ).toContain('API time1.0s');
  });
});
