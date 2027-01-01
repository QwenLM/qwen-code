/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from '../../daemon/availability.js';
import { StandaloneContext } from '../../config/standalone';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspaces = [
  {
    id: 'ws-main',
    cwd: '/work/primary',
    displayName: 'primary-repo',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-sec',
    cwd: '/work/secondary',
    displayName: 'secondary-repo',
    primary: false,
    trusted: true,
  },
];

const summaryReport = makeDaemonStatusReport({
  generatedAt: '2026-12-17T09:00:00.000Z',
  workspaces,
});

function fullReport(
  workspaceTarget?: NonNullable<DaemonStatusReport['full']>['workspaceTarget'],
): DaemonStatusReport {
  return makeDaemonStatusReport({
    ...summaryReport,
    generatedAt: '2026-12-17T09:00:01.000Z',
    detail: 'full',
    full: {
      ...(workspaceTarget ? { workspaceTarget } : {}),
      sessions: [],
      acpMounts: [
        {
          workspaceId: 'ws-sec',
          primary: false,
          activeAcpChildren: 1,
          connectionCount: 2,
          wsStreams: 1,
          preAttachGuardFailures: 0,
        },
      ],
      acpConnections: [],
      workspace: {
        mcp: {
          status: 'ok',
          durationMs: 4,
          summary: { servers: 2, connected: 2 },
        },
      },
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
    },
  });
}

type HookState = {
  report: DaemonStatusReport | undefined;
  loading: boolean;
  error: Error | undefined;
};

let summaryState: HookState;
let fullState: HookState;
const statusOptions: Array<{ detail?: string; workspaceId?: string }> = [];

const reload = vi.fn(async () => undefined);
const workspaceState: {
  baseUrl: string;
  status: 'connected' | 'disconnected';
  capabilities?: {
    workspaces: Array<{
      id: string;
      cwd: string;
      displayName: string;
      primary: boolean;
      trusted: boolean;
      workspaceGeneration: string;
      generatedUiAvailable?: boolean;
    }>;
  };
} = {
  baseUrl: 'http://localhost:4170',
  status: 'connected',
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => ({
    loadUsageDashboard: vi.fn(async () => undefined),
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload,
  }),
  useStatusReport: (
    options: {
      detail?: string;
      workspaceId?: string;
    } = {},
  ) => {
    statusOptions.push({
      detail: options.detail,
      workspaceId: options.workspaceId,
    });
    const state = options.detail === 'full' ? fullState : summaryState;
    return { ...state, data: state.report, reload };
  },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../OAuthSessionCard', () => ({
  OAuthSessionCard: () => null,
}));

vi.mock('./UsageDashboardTab', () => ({
  USAGE_DASHBOARD_HEATMAP_DAYS: 168,
  UsageDashboardTab: ({
    analysisHost,
  }: {
    analysisHost?: { workspace: { id: string } };
  }) => (
    <div data-testid="usage-host">{analysisHost?.workspace.id ?? 'none'}</div>
  ),
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');

let container: HTMLDivElement;
let root: Root;
let availabilityState: DaemonAvailabilityState = 'available';
const availabilityListeners = new Set<() => void>();
const testAvailability = {
  getSnapshot: () => availabilityState,
  getReason: () =>
    availabilityState === 'available'
      ? undefined
      : availabilityState === 'auth-required'
        ? 'auth-required'
        : 'unreachable',
  subscribe: (listener: () => void) => {
    availabilityListeners.add(listener);
    return () => availabilityListeners.delete(listener);
  },
  assertAvailable: () => {},
  getGeneration: () => 1,
  reportFailure: () => {},
} as unknown as DaemonAvailability;

function setAvailability(state: DaemonAvailabilityState) {
  availabilityState = state;
  act(() => {
    for (const listener of [...availabilityListeners]) listener();
  });
}

function element() {
  return (
    <DaemonAvailabilityContext.Provider value={testAvailability}>
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonStatusDialog usageWorkspaceCwd="/work/secondary" />
        </I18nProvider>
      </StandaloneContext.Provider>
    </DaemonAvailabilityContext.Provider>
  );
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(element());
  });
}

function rerender() {
  act(() => {
    root.render(element());
  });
}

function openDiagnostics() {
  const tabs = container.querySelectorAll<HTMLElement>('[role="tab"]');
  const tab = tabs[tabs.length - 1];
  if (!tab) throw new Error('Diagnostics tab not found');
  act(() => {
    tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function latestFullWorkspaceId(): string | undefined {
  for (let i = statusOptions.length - 1; i >= 0; i -= 1) {
    if (statusOptions[i]!.detail === 'full') {
      return statusOptions[i]!.workspaceId;
    }
  }
  return undefined;
}

beforeEach(() => {
  availabilityState = 'available';
  summaryState = { report: summaryReport, loading: false, error: undefined };
  fullState = { report: fullReport(), loading: false, error: undefined };
  statusOptions.length = 0;
  workspaceState.baseUrl = 'http://localhost:4170';
  workspaceState.status = 'connected';
  workspaceState.capabilities = {
    workspaces: workspaces.map((workspace) => ({
      ...workspace,
      workspaceGeneration: `gen-${workspace.id}`,
    })),
  };
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('DaemonStatusDialog workspace diagnostics selection', () => {
  it('clears the usage host when authority is lost', () => {
    mount();
    act(() => {
      container.querySelector<HTMLButtonElement>('#daemon-tab-usage')!.click();
    });
    expect(
      container.querySelector('[data-testid="usage-host"]')?.textContent,
    ).toBe('ws-sec');

    setAvailability('auth-required');
    rerender();
    expect(
      container.querySelector('[data-testid="usage-host"]')?.textContent,
    ).toBe('none');

    setAvailability('available');
    rerender();
    expect(
      container.querySelector('[data-testid="usage-host"]')?.textContent,
    ).toBe('ws-sec');
  });

  it('hides custom usage analysis when the workspace declares it unavailable', () => {
    workspaceState.capabilities!.workspaces[1]!.generatedUiAvailable = false;
    mount();
    act(() => {
      container.querySelector<HTMLButtonElement>('#daemon-tab-usage')!.click();
    });
    expect(
      container.querySelector('[data-testid="usage-host"]')?.textContent,
    ).toBe('none');
  });

  it('retains the usage analysis host across a transient connection drop', () => {
    mount();
    act(() => {
      container.querySelector<HTMLButtonElement>('#daemon-tab-usage')!.click();
    });
    const host = () =>
      container.querySelector('[data-testid="usage-host"]')?.textContent;
    expect(host()).toBe('ws-sec');

    workspaceState.status = 'disconnected';
    rerender();
    expect(host()).toBe('ws-sec');

    workspaceState.baseUrl = 'http://other.example:4170';
    rerender();
    expect(host()).toBe('none');

    workspaceState.baseUrl = 'http://localhost:4170';
    rerender();
    expect(host()).toBe('none');

    workspaceState.status = 'connected';
    rerender();
    expect(host()).toBe('ws-sec');
  });

  it('ignores a retained workspace target and full export while switching back to primary', async () => {
    summaryState = { report: summaryReport, loading: false, error: undefined };
    fullState = {
      report: fullReport({
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary-repo',
        primary: false,
      }),
      loading: true,
      error: undefined,
    };
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copied = text;
        }),
      },
    });
    mount();
    openDiagnostics();
    const text = container.textContent ?? '';
    expect(text).toContain('/work/primary');
    expect(text).not.toContain('/work/secondary');
    expect(text).not.toContain('ACP mounts & sharding');
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-daemon-copy-diagnostics="true"]',
    )!;
    act(() => {
      copy.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(copied).not.toContain('Workspace target: id=ws-sec');
    expect(copied).not.toContain('ACP mounts');
  });

  it('keeps an explicit selection when the summary report is unavailable', async () => {
    summaryState = { report: undefined, loading: true, error: undefined };
    fullState = {
      report: fullReport(),
      loading: false,
      error: undefined,
    };
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copied = text;
        }),
      },
    });
    mount();
    openDiagnostics();
    const select = container.querySelector<HTMLSelectElement>(
      '[data-daemon-workspace-diagnostics-select]',
    )!;
    expect(select).not.toBeNull();
    act(() => {
      select.value = 'ws-sec';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(latestFullWorkspaceId()).toBe('ws-sec');
    const text = container.textContent ?? '';
    expect(text).not.toContain('ACP mounts & sharding');
    expect(text).toContain('does not support per-workspace diagnostics');
    expect(
      container.querySelector('[data-daemon-section="workspace"]'),
    ).not.toBeNull();
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-daemon-copy-diagnostics="true"]',
    )!;
    act(() => {
      copy.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(copied).not.toContain('ACP mounts');
  });

  it('clears a selection that becomes untrusted and stops requesting it', () => {
    mount();
    openDiagnostics();
    const select = container.querySelector<HTMLSelectElement>(
      '[data-daemon-workspace-diagnostics-select]',
    )!;
    act(() => {
      select.value = 'ws-sec';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(latestFullWorkspaceId()).toBe('ws-sec');

    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        workspaces: workspaces.map((workspace) =>
          workspace.id === 'ws-sec'
            ? { ...workspace, trusted: false }
            : workspace,
        ),
      }),
      loading: false,
      error: undefined,
    };
    rerender();
    const updated = container.querySelector<HTMLSelectElement>(
      '[data-daemon-workspace-diagnostics-select]',
    )!;
    expect(updated.value).toBe('');
    expect(latestFullWorkspaceId()).toBeUndefined();

    summaryState = {
      report: summaryReport,
      loading: false,
      error: undefined,
    };
    rerender();
    expect(latestFullWorkspaceId()).toBeUndefined();
    expect(
      container.querySelector<HTMLSelectElement>(
        '[data-daemon-workspace-diagnostics-select]',
      )!.value,
    ).toBe('');
  });

  it('drops a retained non-primary target when switching to a different trusted non-primary workspace', () => {
    const threeWorkspaces = [
      ...workspaces,
      {
        id: 'ws-third',
        cwd: '/work/third',
        displayName: 'third-repo',
        primary: false,
        trusted: true,
      },
    ];
    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        workspaces: threeWorkspaces,
      }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...fullReport({
          id: 'ws-sec',
          cwd: '/work/secondary',
          displayName: 'secondary-repo',
          primary: false,
        }),
        workspaces: threeWorkspaces,
      },
      loading: true,
      error: undefined,
    };
    mount();
    openDiagnostics();
    const select = container.querySelector<HTMLSelectElement>(
      '[data-daemon-workspace-diagnostics-select]',
    )!;
    act(() => {
      select.value = 'ws-third';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(latestFullWorkspaceId()).toBe('ws-third');
    const loadingText = container.textContent ?? '';
    expect(loadingText).toContain('/work/third');
    expect(loadingText).not.toContain('/work/secondary');
    expect(loadingText).not.toContain('ACP mounts & sharding');

    fullState = {
      report: {
        ...fullReport({
          id: 'ws-third',
          cwd: '/work/third',
          displayName: 'third-repo',
          primary: false,
        }),
        workspaces: threeWorkspaces,
      },
      loading: false,
      error: undefined,
    };
    rerender();
    const loadedText = container.textContent ?? '';
    expect(loadedText).toContain('ACP mounts & sharding');
    expect(loadedText).toContain('/work/third');
  });

  it('defers pending-permissions issue navigation and filter until matching workspace diagnostics load', () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollSpy,
      configurable: true,
      writable: true,
    });
    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        generatedAt: '2026-12-17T09:00:02.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '1 permission request is waiting for a client response',
          },
        ],
      }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: fullReport({
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary-repo',
        primary: false,
      }),
      loading: true,
      error: undefined,
    };
    mount();
    const navButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="pending_permissions"]',
    )!;
    expect(navButton).not.toBeNull();
    act(() => {
      navButton.click();
    });
    expect(scrollSpy).not.toHaveBeenCalled();

    const matchingFull = fullReport();
    matchingFull.generatedAt = '2026-12-17T09:00:03.000Z';
    matchingFull.full!.sessions = [
      {
        sessionId: 'sess-pending',
        workspaceCwd: '/work/primary',
        createdAt: '2026-12-17T08:00:00.000Z',
        displayName: 'Awaiting approval',
        clientCount: 1,
        subscriberCount: 1,
        attachCount: 1,
        pendingPromptCount: 0,
        pendingPermissionCount: 1,
      },
      {
        sessionId: 'sess-idle',
        workspaceCwd: '/work/primary',
        createdAt: '2026-12-17T08:01:00.000Z',
        displayName: 'Idle session',
        clientCount: 0,
        subscriberCount: 0,
        attachCount: 0,
        pendingPromptCount: 0,
        pendingPermissionCount: 0,
      },
    ];
    fullState = {
      report: matchingFull,
      loading: false,
      error: undefined,
    };
    rerender();

    const sessionsCard = container.querySelector(
      '[data-daemon-section="sessions"]',
    );
    expect(sessionsCard).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(sessionsCard);
    expect(
      container
        .querySelector(
          '[data-testid="diagnostics-session-filter-pending_permissions"]',
        )
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-row-sess-pending"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-row-sess-idle"]',
      ),
    ).toBeNull();
  });

  it('waits for matching workspace detail instead of scrolling the transient fallback workspace card', () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollSpy,
      configurable: true,
      writable: true,
    });
    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        generatedAt: '2026-12-17T09:00:02.000Z',
        status: 'error',
        issues: [
          {
            code: 'preflight_error',
            severity: 'error',
            section: 'preflight',
            message: 'Workspace preflight failed',
          },
        ],
      }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: fullReport({
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary-repo',
        primary: false,
      }),
      loading: true,
      error: undefined,
    };
    mount();
    const navButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="preflight_error"]',
    )!;
    expect(navButton).not.toBeNull();
    act(() => {
      navButton.click();
    });
    expect(
      container.querySelector('[data-daemon-section="workspace"]'),
    ).not.toBeNull();
    expect(scrollSpy).not.toHaveBeenCalled();

    fullState = {
      report: fullReport(),
      loading: false,
      error: undefined,
    };
    rerender();

    const finalWorkspaceCard = container.querySelector(
      '[data-daemon-section="workspace"]',
    );
    expect(finalWorkspaceCard).not.toBeNull();
    expect(finalWorkspaceCard?.isConnected).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(finalWorkspaceCard);
  });

  it('scrolls logs issue navigation immediately even while workspace diagnostics are switching', () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollSpy,
      configurable: true,
      writable: true,
    });
    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        generatedAt: '2026-12-17T09:00:02.000Z',
        status: 'warning',
        issues: [
          {
            code: 'daemon_log_degraded',
            severity: 'warning',
            message: 'Daemon log file degraded',
          },
        ],
      }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: fullReport({
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary-repo',
        primary: false,
      }),
      loading: true,
      error: undefined,
    };
    mount();
    const navButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="daemon_log_degraded"]',
    )!;
    expect(navButton).not.toBeNull();
    act(() => {
      navButton.click();
    });
    const logsCard = container.querySelector('[data-daemon-section="logs"]');
    expect(logsCard).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(logsCard);
  });

  it('hides zero-valued admissions in flight and shows positive values in Runtime', () => {
    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          sessions: { active: 2, admissionInFlight: 0 },
        },
      }),
      loading: false,
      error: undefined,
    };
    mount();
    expect(container.textContent ?? '').not.toContain('Admissions in flight');

    summaryState = {
      report: makeDaemonStatusReport({
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          sessions: { active: 2, admissionInFlight: 3 },
        },
      }),
      loading: false,
      error: undefined,
    };
    rerender();
    expect(container.textContent ?? '').toContain('Admissions in flight');
    expect(container.textContent ?? '').toContain('3');
  });
});
