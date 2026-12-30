// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const summaryReport: DaemonStatusReport = {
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
    maxTotalSessions: 16,
    maxPendingPromptsPerSession: 5,
    listenerMaxConnections: null,
    maxSseConnections: 204,
    eventRingSize: 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    promptDeadlineMs: 120_000,
    writerIdleTimeoutMs: null,
    channelIdleTimeoutMs: 60_000,
    sessionIdleTimeoutMs: 300_000,
    acpConnectionCap: null,
  },
  capabilities: {
    protocolVersions: { current: 'v1', supported: ['v1'] },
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

const fullReport: DaemonStatusReport = {
  ...summaryReport,
  detail: 'full',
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
      },
    ],
    acpConnections: [{ connectionIdPrefix: 'conn-1' }],
    workspace: {
      mcp: {
        status: 'ok',
        durationMs: 12,
        summary: { servers: 2, connected: 2 },
      },
    },
    auth: {
      supportedDeviceFlowProviders: ['qwen'],
      pendingDeviceFlowCount: 0,
    },
  },
};

type HookState = {
  report: DaemonStatusReport | undefined;
  loading: boolean;
  error: Error | undefined;
};

const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
const usagePrefetch = vi.fn(async () => undefined);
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
const workspaceActionsState = { loadUsageDashboard: usagePrefetch };
const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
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
  useStatusReport: (options: { detail?: string } = {}) =>
    options.detail === 'full'
      ? { ...fullState, data: fullState.report, reload: fullReload }
      : { ...summaryState, data: summaryState.report, reload: summaryReload },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(managedLocalOpsEnabled = false): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonStatusDialog managedLocalOpsEnabled={managedLocalOpsEnabled} />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

beforeEach(() => {
  summaryState = { report: summaryReport, loading: false, error: undefined };
  fullState = { report: fullReport, loading: false, error: undefined };
  workspaceState.baseUrl = 'http://localhost:4170';
  summaryReload.mockReset();
  summaryReload.mockImplementation(async () => undefined);
  fullReload.mockReset();
  fullReload.mockImplementation(async () => undefined);
  usagePrefetch.mockReset();
  usagePrefetch.mockImplementation(async () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('DaemonStatusDialog toolbar controls and usage prefetch', () => {
  it('pauses and resumes 5s auto-refresh while keeping manual refresh working', async () => {
    vi.useFakeTimers();
    let nodes = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/v1/personal-workers/nodes')) {
        nodes++;
        return Response.json({ nodes: [] });
      }
      return new Response(null, { status: 404 });
    });
    mount(true);
    await act(async () => {});
    expect(nodes).toBe(1);
    const pauseBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-toggle-auto-refresh]',
    );
    expect(pauseBtn).not.toBeNull();
    expect(pauseBtn!.textContent).toBe('Pause refresh');
    expect(pauseBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(
      container!.querySelector('[data-daemon-auto-refresh-paused]'),
    ).toBeNull();

    // Pause auto-refresh: 5s ticks stop completely and notice renders.
    act(() => {
      pauseBtn!.click();
    });
    expect(pauseBtn!.textContent).toBe('Resume refresh');
    expect(pauseBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(
      container!.querySelector('[data-daemon-auto-refresh-paused]')
        ?.textContent,
    ).toBe('Auto-refresh paused');

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(summaryReload).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
    expect(nodes).toBe(1);

    // Manual Refresh still reloads both summary and full while paused.
    const refreshButton = Array.from(
      container!.querySelectorAll('button'),
    ).find((el) => el.textContent === 'Refresh');
    await act(async () => {
      refreshButton!.click();
    });
    expect(nodes).toBe(2);
    expect(summaryReload).toHaveBeenCalledTimes(1);
    expect(fullReload).toHaveBeenCalledTimes(1);
    summaryReload.mockClear();
    fullReload.mockClear();

    // Resume auto-refresh: triggers an immediate summary-only catch-up reload
    // and resumes 5s polling without re-fetching the expensive full report.
    await act(async () => {
      pauseBtn!.click();
      await Promise.resolve();
    });
    expect(pauseBtn!.textContent).toBe('Pause refresh');
    expect(pauseBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(nodes).toBe(3);
    expect(
      container!.querySelector('[data-daemon-auto-refresh-paused]'),
    ).toBeNull();
    expect(summaryReload).toHaveBeenCalledTimes(1);
    expect(fullReload).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(2);
    expect(fullReload).not.toHaveBeenCalled();
  });

  it('refreshes remote compute nodes when resuming auto-refresh', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        calls.push(url);
        if (url.endsWith('/v1/personal-workers/nodes')) {
          return new Response(JSON.stringify({ nodes: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 404 });
      });
    try {
      mount(true);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const nodeCalls = () =>
        calls.filter((url) => url.endsWith('/v1/personal-workers/nodes'))
          .length;
      expect(nodeCalls()).toBe(1);
      const pauseBtn = container!.querySelector<HTMLButtonElement>(
        '[data-daemon-toggle-auto-refresh]',
      )!;
      await act(async () => {
        pauseBtn.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(nodeCalls()).toBe(1);
      await act(async () => {
        pauseBtn.click();
        await Promise.resolve();
      });
      expect(nodeCalls()).toBe(2);
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('copies a redacted full diagnostics summary from the persistent toolbar button even when not overloaded', async () => {
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    summaryState = {
      report: {
        ...summaryReport,
        status: 'warning',
        issues: [
          {
            code: 'channel_worker_exited',
            severity: 'warning',
            message: 'Request failed with Bearer secret-token-value-1234',
          },
        ],
      },
      loading: false,
      error: undefined,
    };

    try {
      mount();
      const copyBtn = container!.querySelector<HTMLButtonElement>(
        '[data-daemon-copy-diagnostics]',
      );
      expect(copyBtn).not.toBeNull();
      expect(copyBtn!.textContent).toBe('Copy diagnostics');

      await act(async () => {
        copyBtn!.click();
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedText = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copiedText).toContain('Qwen Code Daemon Diagnostics');
      expect(copiedText).toContain('Version: 0.9.0');
      expect(copiedText).toContain('PID: 4242');
      expect(copiedText).toContain('maxTotalSessions=16');
      expect(copiedText).toContain('Full diagnostics:');
      expect(copiedText).toContain('[REDACTED]');
      expect(copiedText).not.toContain('secret-token-value-1234');
      expect(copyBtn!.textContent).toBe('Copied');

      // Active overload issue is suppressed from the inline Issues card (since
      // OverloadDiagnosticsCard renders it) but still retained — exactly once,
      // never duplicated when both full rollup and fresher summary carry it —
      // in the toolbar export.
      fullState = {
        report: {
          ...fullReport,
          generatedAt: '2026-12-10T08:00:00.000Z',
          status: 'warning',
          issues: [
            {
              code: 'system_overloaded',
              severity: 'warning',
              message: 'System load high (2.5x)',
            },
            {
              code: 'daemon_disk_critical',
              severity: 'warning',
              message: 'Filesystem root is almost full',
            },
            // Summary-rederived rows: the fresher summary owns these counters,
            // so the cached full copies must never survive into the clipboard.
            {
              code: 'daemon_log_degraded',
              severity: 'warning',
              message: 'stale full log row',
            },
            {
              code: 'channel_worker_exited',
              severity: 'error',
              message: 'stale full worker row',
            },
          ],
        },
        loading: false,
        error: undefined,
      };
      summaryState = {
        report: {
          ...summaryReport,
          generatedAt: '2026-12-10T08:05:00.000Z',
          status: 'warning',
          issues: [
            {
              code: 'system_overloaded',
              severity: 'warning',
              message: 'System load high (2.8x)',
            },
          ],
          runtime: {
            ...summaryReport.runtime,
            loadAdmission: {
              enabled: true,
              overloaded: true,
              reason: 'cpu_load',
              loadRatio: 2.8,
              eventLoopLagP99Ms: 320,
              sampledAtMs: 2_000,
            },
          },
        },
        loading: false,
        error: undefined,
      };
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const overloadExport = (
        writeText.mock.calls[1] as unknown as [string]
      )[0];
      expect(overloadExport).toContain(
        '[warning] system_overloaded: System load high (2.8x)',
      );
      expect(overloadExport.match(/system_overloaded/g)).toHaveLength(1);

      // Recovery: the fresher summary now reports a healthy daemon while the
      // cached full report still carries the resolved overload + disk issues.
      // The stale-issue strip must drop both from the clipboard, otherwise a
      // recovered daemon would export resolved incidents as active warnings.
      summaryState = {
        report: {
          ...summaryReport,
          generatedAt: '2026-12-10T08:10:00.000Z',
          status: 'ok',
          issues: [],
          runtime: {
            ...summaryReport.runtime,
            loadAdmission: {
              enabled: true,
              overloaded: false,
              reason: null,
              loadRatio: 0.4,
              eventLoopLagP99Ms: 8,
              sampledAtMs: 3_000,
            },
            diskSpace: {
              enabled: true,
              level: 'ok' as const,
              sampledAtMs: 3_000,
              mounts: [],
            },
          },
        },
        loading: false,
        error: undefined,
      };
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const recoveredExport = (
        writeText.mock.calls[2] as unknown as [string]
      )[0];
      expect(recoveredExport).not.toContain('system_overloaded');
      expect(recoveredExport).not.toContain('daemon_disk_critical');
      // The summary-rederived filter is load-bearing on its own: these codes
      // are neither `system_overloaded` nor disk codes, so only that clause
      // keeps the cached full counters out of a recovered daemon's report.
      expect(recoveredExport).not.toContain('daemon_log_degraded');
      expect(recoveredExport).not.toContain('channel_worker_exited');
      expect(recoveredExport).not.toContain('stale full log row');
      expect(recoveredExport).not.toContain('stale full worker row');
      expect(recoveredExport).toContain('State: ok');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('exports the same report the overload card arbitrates when the summary poll errored on an unparseable timestamp', async () => {
    // Cross-surface pin: the dialog forwards its summary poll-error flag to the
    // exporter. Without it the clipboard keeps the retained summary's load
    // reading while the card shows the last coherent full report.
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const load = (overloaded: boolean, loadRatio: number) => ({
      enabled: true,
      overloaded,
      reason: overloaded ? ('cpu_load' as const) : null,
      loadRatio,
      eventLoopLagP99Ms: overloaded ? 320 : 8,
      sampledAtMs: 2_000,
    });
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: 'not-a-date',
        status: 'warning',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: load(true, 2.8),
        },
      },
      loading: false,
      error: new Error('summary poll failed'),
    };
    fullState = {
      report: {
        ...fullReport,
        generatedAt: '2026-12-10T08:00:00.000Z',
        status: 'ok',
        issues: [],
        runtime: { ...fullReport.runtime, loadAdmission: load(false, 0.1) },
      },
      loading: false,
      error: undefined,
    };

    try {
      mount();
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const text = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(text).toContain('loadRatio=0.10');
      expect(text).not.toContain('loadRatio=2.80');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('skips usage prefetch when overloaded, opening on metrics tab, or in error status', () => {
    const renderCustom = (props: Record<string, unknown>) => {
      if (root) {
        act(() => root!.unmount());
      }
      container?.remove();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog {...props} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    };

    // 1. overloadHint present
    usagePrefetch.mockClear();
    renderCustom({ overloadHint: 'System overloaded' });
    expect(usagePrefetch).not.toHaveBeenCalled();

    // 2. initialTab === 'metrics'
    usagePrefetch.mockClear();
    renderCustom({ initialTab: 'metrics', tabRequestKey: 1 });
    expect(usagePrefetch).not.toHaveBeenCalled();

    // 3. liveLoadAdmission.overloaded === true
    usagePrefetch.mockClear();
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.8,
            eventLoopLagP99Ms: 320,
            sampledAtMs: 2_000,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    renderCustom({});
    expect(usagePrefetch).not.toHaveBeenCalled();

    // 4. summary status === 'error'
    usagePrefetch.mockClear();
    summaryState = {
      report: { ...summaryReport, status: 'error' },
      loading: false,
      error: undefined,
    };
    renderCustom({});
    expect(usagePrefetch).not.toHaveBeenCalled();
  });

  it('syncs summary poll outcomes to onSummarySync so App can suspend its duplicate poller', () => {
    const onSummarySync = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog onSummarySync={onSummarySync} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(onSummarySync).toHaveBeenCalledWith({
      report: summaryReport,
      error: undefined,
    });

    const pollError = new Error('poll failed');
    summaryState = { report: summaryReport, loading: false, error: pollError };
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog onSummarySync={onSummarySync} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(onSummarySync).toHaveBeenLastCalledWith({
      report: summaryReport,
      error: pollError,
    });
  });

  it('defers usage prefetch on a cold open until the first report arrives and skips if that report is overloaded', () => {
    summaryState = { report: undefined, loading: true, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = () => {
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    };

    // Cold mount before first report arrives: must not mark origin decided yet.
    renderDialog();
    expect(usagePrefetch).not.toHaveBeenCalled();

    // First healthy summary lands -> prefetches exactly once.
    summaryState = { report: summaryReport, loading: false, error: undefined };
    renderDialog();
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
    expect(usagePrefetch).toHaveBeenCalledWith({
      range: 'today',
      heatmapDays: 365,
    });

    // Subsequent summary updates do not re-prefetch.
    summaryState = {
      report: { ...summaryReport, generatedAt: '2026-12-10T08:05:00.000Z' },
      loading: false,
      error: undefined,
    };
    renderDialog();
    expect(usagePrefetch).toHaveBeenCalledTimes(1);

    // Cold open where the first arriving report is overloaded -> never prefetches.
    act(() => root!.unmount());
    root = createRoot(container);
    usagePrefetch.mockClear();
    summaryState = { report: undefined, loading: true, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    renderDialog();
    expect(usagePrefetch).not.toHaveBeenCalled();

    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.9,
            eventLoopLagP99Ms: 300,
            sampledAtMs: 2_000,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    renderDialog();
    expect(usagePrefetch).not.toHaveBeenCalled();
  });

  it('reports polling active state on pause, resume, and ErrorBoundary fallback so App never leaves zero pollers', () => {
    const onPollingActiveChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = () => {
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog
                onPollingActiveChange={onPollingActiveChange}
              />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    };

    renderDialog();
    expect(onPollingActiveChange).toHaveBeenLastCalledWith(true);

    const pauseBtn = container.querySelector<HTMLButtonElement>(
      '[data-daemon-toggle-auto-refresh]',
    )!;
    act(() => pauseBtn.click());
    expect(onPollingActiveChange).toHaveBeenLastCalledWith(false);

    act(() => pauseBtn.click());
    expect(onPollingActiveChange).toHaveBeenLastCalledWith(true);

    // Render throw drops DaemonStatusDialogInner behind ErrorBoundary -> cleanup reports false.
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      summaryState = {
        report: { ...summaryReport, runtime: undefined as never },
        loading: false,
        error: undefined,
      };
      renderDialog();
      expect(onPollingActiveChange).toHaveBeenLastCalledWith(false);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not duplicate an outstanding summary poll when resuming auto-refresh', async () => {
    vi.useFakeTimers();
    let release!: (value: undefined) => void;
    const outstanding = new Promise<undefined>((resolve) => {
      release = resolve;
    });
    mount();
    // Hold the interval's poll open so summaryPollInFlightRef stays true.
    summaryReload.mockImplementation(() => outstanding);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);

    const pauseBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-toggle-auto-refresh]',
    )!;
    act(() => pauseBtn.click());
    summaryReload.mockClear();

    // Resume while the earlier poll is still outstanding: no catch-up reload.
    await act(async () => {
      pauseBtn.click();
      await Promise.resolve();
    });
    expect(summaryReload).not.toHaveBeenCalled();

    await act(async () => {
      release(undefined);
      await outstanding;
    });
    summaryReload.mockImplementation(async () => undefined);
  });

  it('does not fire the resume catch-up reload while the tab is backgrounded', async () => {
    vi.useFakeTimers();
    mount();
    const pauseBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-toggle-auto-refresh]',
    )!;
    act(() => pauseBtn.click());
    summaryReload.mockClear();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    try {
      await act(async () => {
        pauseBtn.click();
        await Promise.resolve();
      });
      expect(summaryReload).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });
    }
  });

  it('skips an interval tick while a summary poll is outstanding and resumes after it settles', async () => {
    vi.useFakeTimers();
    let release!: (value: undefined) => void;
    const outstanding = new Promise<undefined>((resolve) => {
      release = resolve;
    });
    mount();
    summaryReload.mockImplementationOnce(() => outstanding);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);

    // Second tick arrives while the first poll is still pending -> skipped.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);

    // Once the first poll settles, the next tick fires normally.
    await act(async () => {
      release(undefined);
      await outstanding;
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(2);
  });

  it('dedupes a forward-compat summary code+section exactly once while keeping the same code in another section', async () => {
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    // Synthetic unknown summary code representing a future daemon addition not
    // yet listed in SUMMARY_REDERIVED_ISSUE_CODES.
    const sharedIssue = {
      code: 'future_summary_issue',
      severity: 'warning' as const,
      section: 'runtime.future',
      message: 'future summary warning.',
    };
    // Same unknown code, DIFFERENT section: only the `code + section` key keeps
    // this full-only row. Keying on `code` alone would drop it as a duplicate.
    const otherSectionIssue = {
      code: 'future_summary_issue',
      severity: 'warning' as const,
      section: 'runtime.other',
      message: 'future other-section warning.',
    };
    fullState = {
      report: {
        ...fullReport,
        generatedAt: '2026-12-10T08:00:00.000Z',
        issues: [sharedIssue, otherSectionIssue],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-10T08:05:00.000Z',
        issues: [sharedIssue],
      },
      loading: false,
      error: undefined,
    };
    try {
      mount();
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const copied = (writeText.mock.calls[0] as unknown as [string])[0];
      // The shared code+section row appears exactly once, and the other-section
      // row survives — both halves of the forward-compat key are load-bearing.
      expect(copied).toContain('future summary warning.');
      expect(copied).toContain('future other-section warning.');
      expect(copied.match(/future summary warning\./g)).toHaveLength(1);
      expect(copied.match(/future other-section warning\./g)).toHaveLength(1);
      expect(copied.match(/future_summary_issue/g)).toHaveLength(2);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('prefetches usage again after switching to a different daemon target in place', () => {
    const originalBaseUrl = workspaceState.baseUrl;
    // Keep every other input identical across the re-render so only the target
    // change can explain a second prefetch.
    const stableReport = summaryReport;
    summaryState = { report: stableReport, loading: false, error: undefined };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = () => {
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    };
    try {
      renderDialog();
      expect(usagePrefetch).toHaveBeenCalledTimes(1);

      workspaceState.baseUrl = 'http://127.0.0.1:4199';
      summaryState = { report: stableReport, loading: false, error: undefined };
      renderDialog();
      expect(usagePrefetch).toHaveBeenCalledTimes(2);
    } finally {
      workspaceState.baseUrl = originalBaseUrl;
    }
  });
});
