// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonMetricsSeriesBucket } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  baseRuntime,
  makeDaemonStatusReport,
} from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseReport = makeDaemonStatusReport();
const runtimeMemory = {
  registeredWorkspaces: 1,
  activeAcpChildren: 0,
  childRssCoverage: 'active_children' as const,
  modeled: {
    recommendedShareAtRegisteredMb: null,
    recommendedShareAtActiveMb: null,
  },
};

const issues = [
  {
    code: 'pending_permissions',
    severity: 'warning' as const,
    message: '2 permission requests are waiting for a client response',
  },
  {
    code: 'daemon_log_degraded',
    severity: 'warning' as const,
    message: 'Daemon file logging is degraded',
  },
  {
    code: 'connection_capacity_high',
    severity: 'warning' as const,
    message: 'Connection capacity is near the cap',
  },
  {
    code: 'acp_channel_down',
    severity: 'warning' as const,
    message: 'ACP channel is down',
  },
  {
    code: 'daemon_memory_pressure',
    severity: 'warning' as const,
    message: 'Memory pressure is elevated',
  },
  {
    code: 'channel_worker_exited',
    severity: 'warning' as const,
    message: 'Channel worker exited',
  },
];

const summaryReport = makeDaemonStatusReport({
  generatedAt: '2026-07-04T10:30:00.000Z',
  status: 'warning',
  issues,
  daemon: { ...baseReport.daemon, logHealth: 'degraded', logMode: 'stable' },
  runtime: { ...baseRuntime, memory: runtimeMemory },
});

const fullReport = {
  ...summaryReport,
  detail: 'full',
  status: 'error',
  issues: [
    ...issues,
    {
      code: 'preflight_error',
      severity: 'error' as const,
      section: 'preflight',
      message: 'preflight failed: node version too old',
    },
  ],
  full: {
    sessions: [
      {
        sessionId: 'sess-pending',
        workspaceCwd: '/work/demo',
        createdAt: '2026-07-03T07:00:00.000Z',
        displayName: 'Awaiting approval',
        clientCount: 1,
        subscriberCount: 1,
        attachCount: 1,
        pendingPromptCount: 0,
        pendingPermissionCount: 2,
        hasActivePrompt: false,
        lastEventId: 42,
        lastSeenAt: Date.parse('2026-07-04T10:00:00.000Z'),
      },
      {
        sessionId: 'sess-idle',
        workspaceCwd: '/work/demo',
        createdAt: '2026-07-03T08:00:00.000Z',
        displayName: 'Idle session',
        clientCount: 0,
        subscriberCount: 0,
        attachCount: 0,
        pendingPromptCount: 0,
        pendingPermissionCount: 0,
        hasActivePrompt: false,
        lastEventId: 7,
        lastSeenAt: Date.parse('2026-07-04T09:00:00.000Z'),
      },
    ],
    acpConnections: [],
    workspace: {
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

const buckets = [0, 1, 2, 3].map((i) =>
  makeBucket(Date.UTC(2026, 11, 10, 10, i, 0)),
);
const summaryWithSeries = {
  ...summaryReport,
  runtime: { ...summaryReport.runtime, metrics: { series: buckets } },
};

type HookState = {
  report: unknown;
  loading: boolean;
  error: Error | undefined;
};

const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
let summaryState: HookState = {
  report: summaryWithSeries,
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
  client?: {
    daemonUpdateStatus?: (refresh?: boolean) => Promise<unknown>;
    prepareDaemonUpdate?: () => Promise<unknown>;
  };
} = {
  baseUrl: 'http://localhost:4170',
  status: 'connected',
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => workspaceActionsState,
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { detail?: string } = {}) => {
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

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let scrollSpy: ReturnType<typeof vi.fn>;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <DaemonStatusDialog />
      </I18nProvider>,
    );
  });
}

function click(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

function selectedTab(): string | null {
  return (
    container!.querySelector('[role="tab"][aria-selected="true"]')?.id ?? null
  );
}

function chartSvgs(): SVGSVGElement[] {
  return Array.from(
    container!.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
  );
}

function pointerEvent(type: string, clientX = 100) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY: 0,
  });
  Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
  Object.defineProperty(ev, 'pointerId', { value: 1 });
  return ev;
}

beforeEach(() => {
  summaryState = {
    report: summaryWithSeries,
    loading: false,
    error: undefined,
  };
  fullState = { report: fullReport, loading: false, error: undefined };
  summaryReload.mockReset();
  fullReload.mockReset();
  usagePrefetch.mockReset();
  delete workspaceState.client;
  scrollSpy = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    value: scrollSpy,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('DaemonStatusDialog issue navigation and metrics grouping', () => {
  it('jumps pending permissions to diagnostics with the pending permissions filter and scrolls to sessions', () => {
    mount();
    const navButton = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="pending_permissions"]',
    )!;
    expect(navButton.textContent).toBe('Review pending approvals');
    expect(
      container!
        .querySelector('[data-daemon-issue-nav="pending_permissions"]')
        ?.closest('[class*="issueRow"]')?.textContent,
    ).toContain('2 permission requests are waiting for a client response');
    expect(
      container!.querySelector(
        '[data-daemon-issue-nav="channel_worker_exited"]',
      ),
    ).toBeNull();

    click(navButton);

    expect(selectedTab()).toBe('daemon-tab-diagnostics');
    const sessionsCard = container!.querySelector(
      '[data-daemon-section="sessions"]',
    );
    expect(sessionsCard).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(sessionsCard);
    expect(scrollSpy).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    });
    expect(
      container!
        .querySelector(
          '[data-testid="diagnostics-session-filter-pending_permissions"]',
        )
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      container!.querySelector(
        '[data-testid="diagnostics-session-row-sess-pending"]',
      ),
    ).not.toBeNull();
    expect(
      container!.querySelector(
        '[data-testid="diagnostics-session-row-sess-idle"]',
      ),
    ).toBeNull();
  });

  it('scrolls diagnostics logs and workspace issues to their cards', () => {
    mount();
    click(
      container!.querySelector('[data-daemon-issue-nav="daemon_log_degraded"]'),
    );
    expect(selectedTab()).toBe('daemon-tab-diagnostics');
    const logsCard = container!.querySelector('[data-daemon-section="logs"]');
    expect(logsCard).not.toBeNull();
    expect(scrollSpy.mock.instances[0]).toBe(logsCard);

    scrollSpy.mockClear();
    click(
      container!.querySelector('[data-daemon-issue-nav="preflight_error"]'),
    );
    const workspaceCard = container!.querySelector(
      '[data-daemon-section="workspace"]',
    );
    expect(workspaceCard).not.toBeNull();
    expect(scrollSpy.mock.instances[0]).toBe(workspaceCard);
  });

  it('scrolls overview runtime and memory issues to their cards', () => {
    mount();
    click(
      container!.querySelector('[data-daemon-issue-nav="acp_channel_down"]'),
    );
    expect(selectedTab()).toBe('daemon-tab-overview');
    const runtimeCard = container!.querySelector(
      '[data-daemon-section="runtime"]',
    );
    expect(runtimeCard).not.toBeNull();
    expect(scrollSpy.mock.instances[0]).toBe(runtimeCard);

    scrollSpy.mockClear();
    click(
      container!.querySelector(
        '[data-daemon-issue-nav="daemon_memory_pressure"]',
      ),
    );
    const memoryCard = container!.querySelector(
      '[data-daemon-section="memory"]',
    );
    expect(memoryCard).not.toBeNull();
    expect(scrollSpy.mock.instances[0]).toBe(memoryCard);
  });

  it('switches connection capacity issues to metrics with the connections group selected', () => {
    mount();
    click(
      container!.querySelector(
        '[data-daemon-issue-nav="connection_capacity_high"]',
      ),
    );
    expect(selectedTab()).toBe('daemon-tab-metrics');
    expect(
      container!
        .querySelector('[data-metrics-group="connections"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(chartSvgs()).toHaveLength(4);
    expect(
      container!
        .querySelector('[data-daemon-section="metrics"]')
        ?.contains(chartSvgs()[0]!),
    ).toBe(true);
  });

  it('filters the 12 charts by group with counts and keeps selection only while its chart stays visible', () => {
    mount();
    click(container!.querySelector('#daemon-tab-metrics'));

    const groupButton = (id: string) =>
      container!.querySelector<HTMLButtonElement>(
        `[data-metrics-group="${id}"]`,
      )!;
    expect(groupButton('all').textContent).toContain('All');
    expect(groupButton('all').textContent).toContain('12');
    expect(groupButton('latency').textContent).toContain('Latency & overload');
    expect(groupButton('latency').textContent).toContain('5');
    expect(groupButton('resources').textContent).toContain(
      'Resources & memory',
    );
    expect(groupButton('resources').textContent).toContain('3');
    expect(groupButton('connections').textContent).toContain(
      'Connections & throughput',
    );
    expect(groupButton('connections').textContent).toContain('4');
    expect(chartSvgs()).toHaveLength(12);

    click(groupButton('resources'));
    expect(groupButton('resources').getAttribute('aria-pressed')).toBe('true');
    expect(groupButton('all').getAttribute('aria-pressed')).toBe('false');
    expect(chartSvgs()).toHaveLength(3);

    click(groupButton('all'));
    const svgs = chartSvgs();
    expect(svgs).toHaveLength(12);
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
    const syncBar = container!.querySelector('[data-metrics-sync-bar]')!;
    act(() => {
      svgs[0]!.dispatchEvent(pointerEvent('pointermove', 100));
    });
    expect(syncBar.getAttribute('data-sync-mode')).toBe('comparing');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(12);

    // Switching to a group that keeps concurrency preserves the comparison.
    click(groupButton('latency'));
    expect(syncBar.getAttribute('data-sync-mode')).toBe('comparing');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(5);

    // Switching to a group that hides the selected chart clears the selection.
    click(groupButton('resources'));
    expect(syncBar.getAttribute('data-sync-mode')).toBe('live');
    expect(container!.querySelectorAll('[data-chart-cursor]')).toHaveLength(0);
    expect(container!.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
  });

  it('waits for the full diagnostics report before scrolling to a pending issue target', () => {
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    click(
      container!.querySelector('[data-daemon-issue-nav="pending_permissions"]'),
    );
    expect(selectedTab()).toBe('daemon-tab-diagnostics');
    expect(
      container!.querySelector('[data-daemon-section="sessions"]'),
    ).toBeNull();
    expect(scrollSpy).not.toHaveBeenCalled();

    fullState = { report: fullReport, loading: false, error: undefined };
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <DaemonStatusDialog />
        </I18nProvider>,
      );
    });
    const sessionsCard = container!.querySelector(
      '[data-daemon-section="sessions"]',
    );
    expect(sessionsCard).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(sessionsCard);
  });

  it('shows the daemon update status in the overview daemon card without polling', async () => {
    const daemonUpdateStatus = vi.fn(async () => ({
      state: 'up-to-date' as const,
      currentVersion: '0.9.0',
      latestVersion: '0.9.0',
      canInstall: false,
    }));
    workspaceState.client = {
      daemonUpdateStatus,
      prepareDaemonUpdate: vi.fn(async () => ({
        state: 'available' as const,
        canInstall: false,
      })),
    };
    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(daemonUpdateStatus).toHaveBeenCalledTimes(1);
    expect(daemonUpdateStatus).toHaveBeenCalledWith(false);
    expect(
      container!.querySelector('[data-daemon-update-status="up-to-date"]')
        ?.textContent,
    ).toContain('Up to date (v0.9.0)');
  });

  it('lets a manual session filter choice survive remounting diagnostics after an issue jump', () => {
    mount();
    click(
      container!.querySelector('[data-daemon-issue-nav="pending_permissions"]'),
    );
    expect(
      container!
        .querySelector('[data-testid="diagnostics-session-filter-all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');

    click(
      container!.querySelector(
        '[data-testid="diagnostics-session-filter-all"]',
      ),
    );
    expect(
      container!
        .querySelector('[data-testid="diagnostics-session-filter-all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    click(container!.querySelector('#daemon-tab-overview'));
    click(container!.querySelector('#daemon-tab-diagnostics'));
    expect(
      container!
        .querySelector('[data-testid="diagnostics-session-filter-all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      container!
        .querySelector(
          '[data-testid="diagnostics-session-filter-pending_permissions"]',
        )
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });

  it('lets a manual metrics group choice survive remounting metrics after an issue jump', () => {
    mount();
    click(
      container!.querySelector(
        '[data-daemon-issue-nav="connection_capacity_high"]',
      ),
    );
    expect(
      container!
        .querySelector('[data-metrics-group="connections"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    click(container!.querySelector('[data-metrics-group="all"]'));
    expect(
      container!
        .querySelector('[data-metrics-group="all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    click(container!.querySelector('#daemon-tab-overview'));
    click(container!.querySelector('#daemon-tab-metrics'));
    expect(
      container!
        .querySelector('[data-metrics-group="all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      container!
        .querySelector('[data-metrics-group="connections"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    expect(chartSvgs()).toHaveLength(12);
  });
});
