// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonMetricsSeriesBucket } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { WebShellPortalRootContext } from '../../portalRoot';

import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import type { offlineDaemon } from '../../daemon/availability.test-fixtures.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const summaryReport = {
  v: 1,
  detail: 'summary',
  generatedAt: '2026-07-03T08:00:00.000Z',
  status: 'warning',
  issues: [
    {
      code: 'pending_permissions',
      severity: 'warning',
      message: '2 permission requests are waiting for a client response',
    },
  ],
  daemon: {
    pid: 4242,
    uptimeMs: 3_723_000,
    mode: 'http-bridge',
    workspaceCwd: '/work/demo',
    qwenCodeVersion: '0.9.0',
  },
  security: {
    tokenConfigured: true,
    requireAuth: false,
    loopbackBind: true,
    allowOriginConfigured: false,
    allowOriginMode: 'default',
    sessionShellCommandEnabled: false,
  },
  limits: {
    maxSessions: 8,
    maxPendingPromptsPerSession: 5,
    listenerMaxConnections: null,
    eventRingSize: 1024,
    eventRingMaxBytes: 8 * 1024 * 1024,
    promptDeadlineMs: 120_000,
    writerIdleTimeoutMs: null,
    channelIdleTimeoutMs: 60_000,
    sessionIdleTimeoutMs: 300_000,
    acpConnectionCap: null,
  },
  capabilities: {
    protocolVersions: { serve: 1 },
    features: ['daemon_status', 'session_events'],
  },
  runtime: {
    sessions: { active: 3 },
    permissions: { pending: 2, policy: 'vote' },
    channel: { live: true },
    channelWorker: { enabled: false, state: 'disabled', channels: [] },
    transport: {
      restSseActive: 1,
      acp: {
        enabled: true,
        connections: 2,
        connectionStreams: 2,
        sessionStreams: 1,
        sseStreams: 1,
        wsStreams: 0,
        pendingClientRequests: 0,
      },
    },
    // Real daemon rate-limit tiers (RateLimitTier = prompt | mutation | read).
    rateLimit: {
      enabled: true,
      rejectedSinceStart: { prompt: 37, mutation: 3, read: 1 },
    },
    process: {
      rss: 200 * 1024 * 1024,
      heapTotal: 80 * 1024 * 1024,
      heapUsed: 50 * 1024 * 1024,
    },
  },
};

const fullReport = {
  ...summaryReport,
  detail: 'full',
  // The daemon rolls workspace/preflight problems into status + issues only for
  // detail=full, so the full report is strictly more severe than the summary.
  status: 'error',
  issues: [
    ...summaryReport.issues,
    {
      code: 'preflight_error',
      severity: 'error',
      section: 'workspace.preflight',
      message: 'preflight failed: node version too old',
    },
  ],
  full: {
    sessions: [
      {
        sessionId: 'sess-1',
        workspaceCwd: '/work/demo',
        createdAt: '2026-07-03T07:00:00.000Z',
        displayName: 'My session',
        clientCount: 2,
        subscriberCount: 1,
        attachCount: 1,
        pendingPromptCount: 1,
        pendingPermissionCount: 2,
        hasActivePrompt: true,
        lastEventId: 42,
        eventRingCount: 0,
        eventRingBytes: 0,
        eventRingEvictedEvents: 0,
        eventRingEvictedBytes: 0,
        availableCommandsSnapshotBytes: 0,
      },
    ],
    acpConnections: [{ connectionId: 'conn-1' }],
    workspace: {
      mcp: {
        status: 'ok',
        durationMs: 12,
        summary: { servers: 2, connected: 2 },
      },
      preflight: {
        status: 'error',
        durationMs: 30,
        error: { kind: 'error', message: 'preflight exploded' },
      },
    },
    auth: {
      supportedDeviceFlowProviders: ['qwen'],
      pendingDeviceFlowCount: 0,
    },
  },
};

// A full metrics bucket (typed, so a dropped field is a compile error) for the
// Metrics-tab tests.
function makeBucket(t: number): DaemonMetricsSeriesBucket {
  return {
    t,
    activeSessions: 1,
    activePrompts: 0,
    queuedPrompts: 0,
    requests: 5,
    errors: 0,
    latencyP50Ms: 2,
    latencyP95Ms: 8,
    promptsCompleted: 0,
    promptQueueWaitP95Ms: 0,
    promptDurationP95Ms: 0,
    llmApiP50Ms: 0,
    llmApiP95Ms: 0,
    llmApiErrors: 0,
    llmApiRetries: 0,
    cpuPercent: 1,
    rssBytes: 200 * 1024 * 1024,
    heapUsedBytes: 50 * 1024 * 1024,
    eventLoopLagP99Ms: 3,
    pipeInBytes: 0,
    pipeOutBytes: 0,
    sseConnections: 1,
    wsConnections: 0,
    acpConnections: 2,
    rateLimitRejected: 0,
    tokensIn: 0,
    tokensOut: 0,
    childCpuPercent: 0,
    childRssBytes: 0,
  };
}

function summaryWithSeries(count: number) {
  const series = Array.from({ length: count }, (_, i) =>
    makeBucket(1000 + i * 5000),
  );
  return {
    ...summaryReport,
    runtime: { ...summaryReport.runtime, metrics: { series } },
  };
}

type HookState = {
  report: unknown;
  loading: boolean;
  error: Error | undefined;
};

const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
let summaryState: HookState = {
  report: summaryReport,
  loading: false,
  error: undefined,
};
let fullState: HookState = {
  report: fullReport,
  loading: false,
  error: undefined,
};
const usagePrefetch = vi.fn(async () => undefined);
const workspaceActionsState = {
  loadUsageDashboard: usagePrefetch,
};
const workspaceState: {
  baseUrl: string;
  status: 'idle' | 'connecting' | 'connected' | 'error';
} = {
  baseUrl: 'http://localhost:4170',
  status: 'connected',
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => workspaceActionsState,
  // The Usage tab mounts UsageDashboardTab, which calls useUsageDashboard; a
  // missing mock would throw into the tab's ErrorBoundary on tab-switch.
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { autoLoad?: boolean; detail?: string } = {}) => {
    if (options.detail === 'full') {
      return { ...fullState, data: fullState.report, reload: fullReload };
    }
    return {
      ...summaryState,
      data: summaryState.report,
      reload: summaryReload,
    };
  },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function dialogElement(
  language: 'en' | 'zh-CN' = 'en',
  onChangeTarget?: (daemonOrigin: string, token?: string) => void,
  standalone = true,
  availability?: ReturnType<typeof offlineDaemon>['availability'],
) {
  return (
    <DaemonAvailabilityContext.Provider value={availability}>
      <StandaloneContext.Provider value={standalone}>
        <I18nProvider language={language}>
          <DaemonStatusDialog onChangeTarget={onChangeTarget} />
        </I18nProvider>
      </StandaloneContext.Provider>
    </DaemonAvailabilityContext.Provider>
  );
}

function mount(
  language: 'en' | 'zh-CN' = 'en',
  onChangeTarget?: (daemonOrigin: string, token?: string) => void,
  standalone = true,
  availability?: ReturnType<typeof offlineDaemon>['availability'],
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      dialogElement(language, onChangeTarget, standalone, availability),
    );
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  summaryState = { report: summaryReport, loading: false, error: undefined };
  fullState = { report: fullReport, loading: false, error: undefined };
  summaryReload.mockReset();
  summaryReload.mockImplementation(async () => undefined);
  fullReload.mockReset();
  fullReload.mockImplementation(async () => undefined);
  usagePrefetch.mockReset();
  usagePrefetch.mockImplementation(async () => undefined);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

describe('DaemonStatusDialog metrics sync and touch', () => {
  it('synchronizes crosshair across all 12 metrics charts on mouse hover with a single tooltip on the source chart', () => {
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    const buckets: DaemonMetricsSeriesBucket[] = [0, 1, 2, 3].map((i) => ({
      ...makeBucket(baseTs + i * 60_000),
      activePrompts: i === 1 ? 9 : 1,
      eventLoopLagP99Ms: i === 1 ? 345 : 11,
      tokensIn: i === 1 ? 8888 : 100,
    }));
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: buckets } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const svgs = Array.from(
      container!.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
    );
    expect(svgs.length).toBe(12);
    for (const svg of svgs) {
      svg.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 120,
          right: 300,
          bottom: 260,
          width: 300,
          height: 140,
          x: 0,
          y: 120,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const mkPtr = (
      type: string,
      opts: {
        pointerType?: string;
        pointerId?: number;
        clientX?: number;
        clientY?: number;
      } = {},
    ) => {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: opts.clientX ?? 0,
        clientY: opts.clientY ?? 0,
      });
      Object.defineProperty(ev, 'pointerType', {
        value: opts.pointerType ?? 'mouse',
      });
      Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
      return ev;
    };

    // Rest state: sync bar shows Live, zero cursors/tooltips, legend shows
    // latest bucket values (11ms / 100) rather than bucket 1's spike values.
    const syncBar = container!.querySelector('[data-metrics-sync-bar]')!;
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);
    expect(container!.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
    const latestValues = Array.from(
      container!.querySelectorAll('[data-chart-value-mode="latest"]'),
    ).map((n) => n.textContent);
    expect(latestValues).toContain('11ms');
    expect(latestValues).not.toContain('345ms');
    expect(latestValues).not.toContain('8,888');

    // Hover bucket 1 (clientX = 100 on width 300 with 4 buckets -> round(1/3 * 3) = 1)
    // on the first chart (Concurrency).
    act(() => {
      svgs[0]!.dispatchEvent(
        mkPtr('pointermove', { pointerType: 'mouse', clientX: 100 }),
      );
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('comparing');
    expect(syncBar.textContent).toContain('Comparing');
    // All 12 charts show a synced vertical crosshair and active legend values.
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(12);
    expect(
      container!.querySelectorAll('[data-chart-active-index="1"]'),
    ).toHaveLength(12);
    const activeValues = Array.from(
      container!.querySelectorAll('[data-chart-value-mode="active"]'),
    ).map((n) => n.textContent);
    expect(activeValues).toContain('345ms');
    expect(activeValues).toContain('8,888');
    // Only the directly interacted chart pops up a floating tooltip.
    expect(container!.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(
      svgs[0]!.parentElement?.querySelector('[role="tooltip"]'),
    ).not.toBeNull();
    expect(
      svgs[1]!.parentElement?.querySelector('[role="tooltip"]'),
    ).toBeNull();

    // Real A→B sweep: the browser dispatches pointerout(A) carrying B as
    // relatedTarget, then pointermove(B). The crosshair must never blank in
    // between (R1-6), so assert the bar right after the leave, in its own act.
    const outToChart2 = mkPtr('pointerout', { pointerType: 'mouse' });
    Object.defineProperty(outToChart2, 'relatedTarget', { value: svgs[1]! });
    act(() => {
      svgs[0]!.dispatchEvent(outToChart2);
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('comparing');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(12);
    act(() => {
      svgs[1]!.dispatchEvent(
        mkPtr('pointermove', { pointerType: 'mouse', clientX: 200 }),
      );
    });
    expect(
      container!.querySelectorAll('[data-chart-active-index="2"]'),
    ).toHaveLength(12);
    expect(container!.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(
      svgs[1]!.parentElement?.querySelector('[role="tooltip"]'),
    ).not.toBeNull();

    // Leaving the whole grid (relatedTarget outside it) returns to Live.
    const outOfGrid = mkPtr('pointerout', { pointerType: 'mouse' });
    Object.defineProperty(outOfGrid, 'relatedTarget', {
      value: document.body,
    });
    act(() => {
      svgs[1]!.dispatchEvent(outOfGrid);
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);
    expect(container!.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
  });

  it('pins all 12 charts on touch tap, tracks the locked timestamp across rolling polls, and clears via re-tap, button, outside tap, or Escape', () => {
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    const makeSeries = (startIndex: number): DaemonMetricsSeriesBucket[] =>
      [0, 1, 2, 3].map((offset) => {
        const k = startIndex + offset;
        return {
          ...makeBucket(baseTs + k * 60_000),
          eventLoopLagP99Ms: k === 1 ? 456 : 10 + k,
        };
      });
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          metrics: { series: makeSeries(0) },
        },
      },
      loading: false,
      error: undefined,
    };
    const rerenderDialog = () => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="metrics" tabRequestKey={1} />
          </I18nProvider>,
        );
      });
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    rerenderDialog();

    const svgs = Array.from(
      container.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
    );
    expect(svgs.length).toBe(12);
    for (const svg of svgs) {
      svg.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 120,
          right: 300,
          bottom: 260,
          width: 300,
          height: 140,
          x: 0,
          y: 120,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const mkTouch = (
      type: string,
      pointerId: number,
      clientX: number,
      clientY = 160,
    ) => {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: pointerId });
      return ev;
    };

    const tapSvg = (svg: SVGSVGElement, clientX: number, id: number) => {
      act(() => {
        svg.dispatchEvent(mkTouch('pointerdown', id, clientX));
        svg.dispatchEvent(mkTouch('pointerup', id, clientX));
        svg.dispatchEvent(mkTouch('pointerout', id, clientX));
      });
    };

    // Tap bucket 1 (t = baseTs + 60s, lag = 456ms) on chart 0.
    tapSvg(svgs[0]!, 100, 10);
    const syncBar = container.querySelector('[data-metrics-sync-bar]')!;
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(syncBar.textContent).toContain('Pinned');
    expect(
      container.querySelectorAll('[data-chart-pinned="true"]'),
    ).toHaveLength(12);
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(
      Array.from(
        container.querySelectorAll('[data-chart-value-mode="active"]'),
      ).map((n) => n.textContent),
    ).toContain('456ms');

    // WebKit fires a synthetic `mouse` pointermove at the stale tap position
    // when a lower chart scrolls underneath; it must NOT downgrade the pin to
    // hover or hide the Clear button.
    act(() => {
      const synthMouse = new MouseEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 159,
      });
      Object.defineProperty(synthMouse, 'pointerType', { value: 'mouse' });
      Object.defineProperty(synthMouse, 'pointerId', { value: 1 });
      svgs[1]!.dispatchEvent(synthMouse);
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(container.querySelector('[data-metrics-sync-clear]')).not.toBeNull();
    expect(
      svgs[0]!.parentElement?.querySelector('[role="tooltip"]'),
    ).not.toBeNull();

    // Rolling poll drops bucket 0 and appends bucket 4: the pinned timestamp
    // shifts from index 1 to index 0 without drifting to the wrong bucket.
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          metrics: { series: makeSeries(1) },
        },
      },
      loading: false,
      error: undefined,
    };
    rerenderDialog();
    expect(
      container.querySelectorAll('[data-chart-active-index="0"]'),
    ).toHaveLength(12);
    expect(
      Array.from(
        container.querySelectorAll('[data-chart-value-mode="active"]'),
      ).map((n) => n.textContent),
    ).toContain('456ms');

    // Tapping the bucket that now occupies the stale pin index (index 1 on the
    // same source chart svgs[0]) must NOT be deduped away — its timestamp is
    // new, so all 12 charts move to index 1.
    tapSvg(svgs[0]!, 100, 10);
    expect(
      container.querySelectorAll('[data-chart-active-index="1"]'),
    ).toHaveLength(12);
    expect(
      Array.from(
        container.querySelectorAll('[data-chart-value-mode="active"]'),
      ).map((n) => n.textContent),
    ).not.toContain('456ms');

    // Return to bucket 0 on svgs[0], then verify tapping a chart's ⓘ info
    // trigger preserves the pinned crosshair instead of dropping it.
    tapSvg(svgs[0]!, 0, 100);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    const infoTrigger = container.querySelector<HTMLButtonElement>(
      '[data-info-hint-trigger]',
    )!;
    act(() => {
      infoTrigger.dispatchEvent(mkTouch('pointerdown', 101, 20, 20));
      infoTrigger.dispatchEvent(mkTouch('pointerup', 101, 20, 20));
      infoTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(infoTrigger.getAttribute('aria-expanded')).toBe('true');
    // Tapping inside the portaled help popover itself must also preserve the
    // pinned crosshair and Clear affordance (guards `[data-info-hint-popover]`
    // in the outside-tap exemption chain).
    const infoPopover = document.querySelector<HTMLElement>(
      '[data-info-hint-popover]',
    )!;
    expect(infoPopover).not.toBeNull();
    act(() => {
      infoPopover.dispatchEvent(mkTouch('pointerdown', 103, 30, 40));
      infoPopover.dispatchEvent(mkTouch('pointerup', 103, 30, 40));
      infoPopover.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(container.querySelector('[data-metrics-sync-clear]')).not.toBeNull();
    // Close the help popover via re-click; pin still stays active.
    act(() => {
      infoTrigger.dispatchEvent(mkTouch('pointerdown', 102, 20, 20));
      infoTrigger.dispatchEvent(mkTouch('pointerup', 102, 20, 20));
      infoTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(infoTrigger.getAttribute('aria-expanded')).toBe('false');

    // Tapping a different chart at the same bucket moves the tooltip there
    // instead of unpinning.
    tapSvg(svgs[2]!, 0, 11);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(
      svgs[2]!.parentElement?.querySelector('[role="tooltip"]'),
    ).not.toBeNull();

    // Re-tapping the same bucket on the active source chart unlocks it.
    tapSvg(svgs[2]!, 0, 12);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');
    expect(container.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);

    // Pin again, verify Clear button unlocks it.
    tapSvg(svgs[0]!, 0, 13);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    const clearBtn = container.querySelector<HTMLButtonElement>(
      '[data-metrics-sync-clear]',
    )!;
    act(() => {
      clearBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');

    // Pin again, verify vertical touch scrolling outside a chart preserves the
    // pin while an outside tap unlocks it.
    tapSvg(svgs[0]!, 0, 14);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    const heading = container.querySelector('h3')!;
    act(() => {
      heading.dispatchEvent(mkTouch('pointerdown', 15, 40, 40));
      heading.dispatchEvent(mkTouch('pointermove', 15, 40, 90));
      heading.dispatchEvent(mkTouch('pointerup', 15, 40, 90));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');

    act(() => {
      heading.dispatchEvent(mkTouch('pointerdown', 16, 40, 40));
      heading.dispatchEvent(mkTouch('pointerup', 16, 40, 41));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');

    // Pin again, then unlock with Escape.
    tapSvg(svgs[0]!, 0, 17);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');

    // Pin again and tap the sync bar itself (not its Clear button): the bar is
    // an inside surface, so the pinned comparison must survive (guards
    // `[data-metrics-sync-bar]` in the outside-tap exemption chain).
    tapSvg(svgs[0]!, 0, 18);
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    act(() => {
      syncBar.dispatchEvent(mkTouch('pointerdown', 19, 60, 30));
      syncBar.dispatchEvent(mkTouch('pointerup', 19, 60, 30));
      syncBar.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(container.querySelector('[data-metrics-sync-clear]')).not.toBeNull();
  });

  it('never re-arms an evicted pin when the same timestamp reappears in a later poll', () => {
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    const makeSeries = (startIndex: number): DaemonMetricsSeriesBucket[] =>
      [0, 1, 2, 3].map((offset) => {
        const k = startIndex + offset;
        return {
          ...makeBucket(baseTs + k * 60_000),
          eventLoopLagP99Ms: k === 1 ? 456 : 10 + k,
        };
      });
    const renderWith = (startIndex: number) => {
      summaryState = {
        report: {
          ...summaryReport,
          runtime: {
            ...summaryReport.runtime,
            metrics: { series: makeSeries(startIndex) },
          },
        },
        loading: false,
        error: undefined,
      };
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="metrics" tabRequestKey={1} />
          </I18nProvider>,
        );
      });
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderWith(0);

    const svgs = Array.from(
      container.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
    );
    expect(svgs.length).toBe(12);
    for (const svg of svgs) {
      svg.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 120,
          right: 300,
          bottom: 260,
          width: 300,
          height: 140,
          x: 0,
          y: 120,
          toJSON: () => ({}),
        }) as DOMRect;
    }
    const tap = (svg: SVGSVGElement, clientX: number, id: number) => {
      for (const type of ['pointerdown', 'pointerup', 'pointerout']) {
        const ev = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY: 160,
        });
        Object.defineProperty(ev, 'pointerType', { value: 'touch' });
        Object.defineProperty(ev, 'pointerId', { value: id });
        Object.defineProperty(ev, 'isPrimary', { value: true });
        act(() => {
          svg.dispatchEvent(ev);
        });
      }
    };
    const syncBar = () =>
      container!
        .querySelector('[data-metrics-sync-bar]')!
        .getAttribute('data-sync-mode');

    // Pin bucket 1 (t = baseTs + 60s).
    tap(svgs[0]!, 100, 21);
    expect(syncBar()).toBe('pinned');

    // A later poll evicts that bucket entirely: the pin must fall back to Live.
    renderWith(4);
    expect(syncBar()).toBe('live');
    expect(container.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);

    // The daemon then reports the original window again (restart/replay). The
    // dismissed pin must NOT silently re-arm just because its timestamp is back.
    renderWith(0);
    expect(syncBar()).toBe('live');
    expect(container.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);
    expect(container.querySelector('[data-metrics-sync-clear]')).toBeNull();
  });

  it('portals InfoHint into WebShellPortalRootContext and closes on Escape, re-click, or outside click', async () => {
    summaryState = {
      report: summaryWithSeries(2),
      loading: false,
      error: undefined,
    };
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      act(() => {
        root!.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="metrics" tabRequestKey={1} />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-info-hint-trigger]',
      )!;
      expect(trigger).not.toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();

      // Click opens the popover inside the dedicated portal root with its
      // explanation copy rendered in the portaled body.
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      const openedPop = portalRoot.querySelector('[data-info-hint-popover]')!;
      expect(openedPop).not.toBeNull();
      expect(openedPop.textContent).toBe(trigger.getAttribute('aria-label'));

      // Escape closes the popover and resets aria-expanded.
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();

      // Verify the two disambiguation help bubbles render their copy inside
      // the portaled PopoverContent body (not only on the trigger aria-label).
      for (const expectedCopy of [
        'Each failed attempt = 1 error',
        'NOT model calls',
      ]) {
        const disambigTrigger = container.querySelector<HTMLButtonElement>(
          `[data-info-hint-trigger][aria-label*="${expectedCopy}"]`,
        )!;
        expect(disambigTrigger).not.toBeNull();
        act(() => {
          disambigTrigger.dispatchEvent(
            new MouseEvent('click', { bubbles: true }),
          );
        });
        expect(
          portalRoot.querySelector('[data-info-hint-popover]')!.textContent,
        ).toContain(expectedCopy);
        act(() => {
          disambigTrigger.dispatchEvent(
            new MouseEvent('click', { bubbles: true }),
          );
        });
        expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();
      }

      // Re-open, then click trigger again to toggle off cleanly.
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();

      // Re-open, let Radix DismissableLayer attach its deferred document
      // listener, then verify outside touch tap (pointerdown + click) closes it.
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      await act(async () => {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
      });
      act(() => {
        const outsideDown = new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(outsideDown, 'pointerType', { value: 'touch' });
        document.body.dispatchEvent(outsideDown);
        document.body.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();
    } finally {
      portalRoot.remove();
    }
  });

  it('keeps focus inside the panel when the Clear button unmounts with the pin', async () => {
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          metrics: {
            series: [0, 1, 2, 3].map((i) => makeBucket(baseTs + i * 60_000)),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    act(() => {
      container!
        .querySelector('#daemon-tab-metrics')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const svg = container!.querySelector<SVGSVGElement>('svg[role="img"]')!;
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 120,
        right: 300,
        bottom: 260,
        width: 300,
        height: 140,
        x: 0,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 160,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 51 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        svg.dispatchEvent(ev);
      });
    }
    const clear = container!.querySelector<HTMLButtonElement>(
      '[data-metrics-sync-clear]',
    )!;
    expect(clear).not.toBeNull();
    clear.focus();
    expect(document.activeElement).toBe(clear);
    act(() => {
      clear.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Focus is handed over on the next task, after the browser's own
    // focused-node-removed cleanup has run.
    await act(async () => {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    });
    expect(
      container!
        .querySelector('[data-metrics-sync-bar]')!
        .contains(document.activeElement),
    ).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // Re-pin, focus Clear again, and dismiss via Escape: focus must still be
    // handed to the surviving sync bar instead of dropping to <body>.
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 160,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 52 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        svg.dispatchEvent(ev);
      });
    }
    const clear2 = container!.querySelector<HTMLButtonElement>(
      '[data-metrics-sync-clear]',
    )!;
    clear2.focus();
    expect(document.activeElement).toBe(clear2);
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    });
    expect(
      container!
        .querySelector('[data-metrics-sync-bar]')!
        .contains(document.activeElement),
    ).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // Re-pin while an outside control holds focus, then tap outside: dismissal
    // must NOT steal focus into the sync bar.
    const metricsTab = container!.querySelector<HTMLButtonElement>(
      '#daemon-tab-metrics',
    )!;
    metricsTab.focus();
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 160,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 53 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        svg.dispatchEvent(ev);
      });
    }
    expect(
      container!.querySelector('[data-metrics-sync-clear]'),
    ).not.toBeNull();
    const heading = container!.querySelector('h3')!;
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 54 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        heading.dispatchEvent(ev);
      });
    }
    await act(async () => {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    });
    expect(container!.querySelector('[data-metrics-sync-clear]')).toBeNull();
    expect(
      container!
        .querySelector('[data-metrics-sync-bar]')!
        .contains(document.activeElement),
    ).toBe(false);

    // Re-pin bucket 0, focus Clear, then roll the pinned bucket out of the
    // window: the eviction render unmounts Clear before the cleanup effect
    // runs, so bar focus tracking must still hand focus to the surviving bar.
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 0,
        clientY: 160,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 55 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        svg.dispatchEvent(ev);
      });
    }
    const clearEvict = container!.querySelector<HTMLButtonElement>(
      '[data-metrics-sync-clear]',
    )!;
    clearEvict.focus();
    expect(document.activeElement).toBe(clearEvict);
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          metrics: {
            series: [10, 11, 12, 13].map((i) =>
              makeBucket(baseTs + i * 60_000),
            ),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    act(() => {
      root!.render(dialogElement());
    });
    await act(async () => {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    });
    expect(container!.querySelector('[data-metrics-sync-clear]')).toBeNull();
    expect(
      container!
        .querySelector('[data-metrics-sync-bar]')!
        .contains(document.activeElement),
    ).toBe(true);
  });

  it('scrolls only the horizontal tab strip (never scrollIntoView or focus) on programmatic open after loading and on strip resize, and disconnects ResizeObserver on unmount', () => {
    const scrollIntoViewCalls: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    const originalRO = globalThis.ResizeObserver;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    let disconnectCount = 0;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {
        disconnectCount += 1;
      }
    }
    Element.prototype.scrollIntoView = function scrollIntoViewStub() {
      scrollIntoViewCalls.push(this);
    };
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      // Programmatic open starts with both summary and full reports undefined
      // (loading screen): no tablist is mounted yet.
      summaryState = {
        report: undefined,
        loading: true,
        error: undefined,
      };
      fullState = {
        report: undefined,
        loading: true,
        error: undefined,
      };
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="diagnostics" tabRequestKey={1} />
          </I18nProvider>,
        );
      });
      expect(container.querySelector('#daemon-tab-diagnostics')).toBeNull();
      expect(observed).toHaveLength(0);

      // Once the report lands and the tablist mounts, the ResizeObserver
      // attaches directly to `[role="tablist"]` and does not steal focus or
      // invoke `scrollIntoView` (which would jump the vertical panel scroller).
      summaryState = {
        report: summaryReport,
        loading: false,
        error: undefined,
      };
      fullState = {
        report: fullReport,
        loading: false,
        error: undefined,
      };
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="diagnostics" tabRequestKey={1} />
          </I18nProvider>,
        );
      });
      const strip =
        container.querySelector<HTMLDivElement>('[role="tablist"]')!;
      const selected = container.querySelector<HTMLButtonElement>(
        '#daemon-tab-diagnostics',
      )!;
      expect(strip).not.toBeNull();
      expect(selected).not.toBeNull();
      expect(observed).toEqual([strip]);
      expect(document.activeElement).not.toBe(selected);
      expect(scrollIntoViewCalls).toHaveLength(0);

      // Simulate an overflowing 200px strip where the selected tab sits at
      // 260..360px, then fire the strip ResizeObserver: strip.scrollLeft must
      // advance horizontally by 160px without calling scrollIntoView.
      Object.defineProperty(strip, 'scrollWidth', {
        configurable: true,
        value: 400,
      });
      Object.defineProperty(strip, 'clientWidth', {
        configurable: true,
        value: 200,
      });
      strip.scrollLeft = 0;
      strip.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: 200,
          bottom: 34,
          width: 200,
          height: 34,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      selected.getBoundingClientRect = () =>
        ({
          left: 260,
          top: 0,
          right: 360,
          bottom: 34,
          width: 100,
          height: 34,
          x: 260,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      expect(resizeCallbacks.length).toBeGreaterThan(0);
      act(() => {
        resizeCallbacks[0]!([], {} as unknown as ResizeObserver);
      });
      expect(strip.scrollLeft).toBe(160);
      expect(scrollIntoViewCalls).toHaveLength(0);

      // Unmounting disconnects the ResizeObserver cleanly.
      act(() => {
        root!.unmount();
      });
      root = null;
      expect(disconnectCount).toBe(1);
    } finally {
      Element.prototype.scrollIntoView = original;
      globalThis.ResizeObserver = originalRO;
    }
  });

  it('marks the help popover hover-only so it cannot block the chart, delays hover close by 120ms, cancels on re-enter, and keeps click-open interactive', () => {
    vi.useFakeTimers();
    try {
      summaryState = {
        report: summaryWithSeries(2),
        loading: false,
        error: undefined,
      };
      mount();
      act(() => {
        container!
          .querySelector('#daemon-tab-metrics')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const trigger = container!.querySelector<HTMLButtonElement>(
        '[data-info-hint-trigger]',
      )!;
      const dispatchMouse = (type: string) => {
        const ev = new MouseEvent(type, { bubbles: true });
        Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
        act(() => {
          trigger.dispatchEvent(ev);
        });
      };
      // React synthesizes onPointerEnter / onPointerLeave from bubbling
      // pointerover / pointerout.
      dispatchMouse('pointerover');
      const hoverPop = document.querySelector('[data-info-hint-popover]')!;
      expect(hoverPop).not.toBeNull();
      expect(hoverPop.hasAttribute('data-info-hint-hover-only')).toBe(true);

      // Leaving schedules a 120ms close; re-entering before 120ms cancels it.
      dispatchMouse('pointerout');
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(document.querySelector('[data-info-hint-popover]')).not.toBeNull();
      dispatchMouse('pointerover');
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector('[data-info-hint-popover]')).not.toBeNull();

      // Leaving and letting the full 120ms elapse closes the hover preview.
      dispatchMouse('pointerout');
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(document.querySelector('[data-info-hint-popover]')).toBeNull();

      // Hover again, then click to promote it to a pinned-open interactive
      // popover (no hover-only attribute, survives past 120ms after leave).
      dispatchMouse('pointerover');
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const clickPop = document.querySelector('[data-info-hint-popover]')!;
      expect(clickPop.hasAttribute('data-info-hint-hover-only')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a touch pin when the pointer leaves the chart grid', () => {
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          metrics: {
            series: [0, 1, 2, 3].map((i) => makeBucket(baseTs + i * 60_000)),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    act(() => {
      container!
        .querySelector('#daemon-tab-metrics')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const svg = container!.querySelector<SVGSVGElement>('svg[role="img"]')!;
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 120,
        right: 300,
        bottom: 260,
        width: 300,
        height: 140,
        x: 0,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    for (const type of ['pointerdown', 'pointerup']) {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 160,
      });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      Object.defineProperty(ev, 'pointerId', { value: 61 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      act(() => {
        svg.dispatchEvent(ev);
      });
    }
    const bar = container!.querySelector('[data-metrics-sync-bar]')!;
    expect(bar.getAttribute('data-sync-mode')).toBe('pinned');
    const out = new MouseEvent('pointerout', { bubbles: true });
    Object.defineProperty(out, 'pointerType', { value: 'mouse' });
    Object.defineProperty(out, 'relatedTarget', { value: document.body });
    act(() => {
      svg.dispatchEvent(out);
    });
    expect(bar.getAttribute('data-sync-mode')).toBe('pinned');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(12);
  });

  it('memoizes per-chart series and timestamps across bucket-crossing hover sweeps so SVG paths are not rebuilt', () => {
    summaryState = {
      report: summaryWithSeries(40),
      loading: false,
      error: undefined,
    };
    mount();
    act(() => {
      container!
        .querySelector('#daemon-tab-metrics')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const svgs = Array.from(
      container!.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
    );
    expect(svgs).toHaveLength(12);
    for (const svg of svgs) {
      svg.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 220,
          right: 300,
          bottom: 360,
          width: 300,
          height: 140,
          x: 0,
          y: 220,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const toFixedSpy = vi.spyOn(Number.prototype, 'toFixed');
    try {
      for (const clientX of [10, 150, 290]) {
        const move = new MouseEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY: 260,
        });
        Object.defineProperty(move, 'pointerType', { value: 'mouse' });
        act(() => {
          svgs[0]!.dispatchEvent(move);
        });
      }
      // Without memoizing `lines` and `times` in MetricsCharts, 3 crossings
      // across 26 series x 40 buckets x 2 coords would invoke toFixed > 6,000
      // times; with memo hits only active legend/tooltip formatters call it.
      expect(toFixedSpy.mock.calls.length).toBeLessThan(200);
    } finally {
      toFixedSpy.mockRestore();
    }
  });

  it('pins narrow-viewport horizontal scrolling, flush tab hairline, and sync-bar overflow guards in DaemonStatusDialog.module.css', () => {
    const css = readFileSync(
      resolve(__dirname, './DaemonStatusDialog.module.css'),
      'utf8',
    );
    const rootCss = postcss.parse(css);
    const declsFor = (selector: string): Record<string, string> => {
      const out: Record<string, string> = {};
      rootCss.walkRules((rule) => {
        if (!rule.selectors.some((s) => s.trim() === selector)) return;
        rule.walkDecls((d) => {
          out[d.prop] = d.value.trim();
        });
      });
      return out;
    };
    const tabs = declsFor('.tabs');
    const tab = declsFor('.tab');
    const syncBar = declsFor('.metricsSyncBar');
    const syncHint = declsFor('.metricsSyncHint');
    expect(tabs['overflow-x']).toBe('auto');
    expect(tabs['scrollbar-width']).toBe('none');
    expect(tabs['flex']).toBe('0 0 auto');
    expect(tabs['box-shadow']).toContain('inset 0 -1px 0');
    expect(tab['white-space']).toBe('nowrap');
    expect(tab['flex-shrink']).toBe('0');
    expect(syncBar['max-width']).toBe('100%');
    expect(syncBar['overflow']).toBe('hidden');
    expect(syncBar['z-index']).toBe('5');
    expect(syncHint['flex']).toBe('0 100 auto');
    // The strip's overflow clips an outer outline, so focus must paint inside.
    expect(declsFor('.tab:focus-visible')['outline-offset']).toBe('-2px');
    // A hover-only help preview must not intercept chart pointer events.
    expect(
      declsFor('.infoHintPopover[data-info-hint-hover-only]')['pointer-events'],
    ).toBe('none');
  });
});
