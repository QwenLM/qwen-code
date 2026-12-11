// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonMetricsSeriesBucket } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getDaemonToken, persistDaemonToken } from '../../config/daemon';

import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';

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
const seenDetails: Array<string | undefined> = [];
const seenAutoLoads: Array<boolean | undefined> = [];
const usagePrefetch = vi.fn(async () => undefined);
const workspaceActionsState = {
  loadUsageDashboard: usagePrefetch,
};
const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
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
    seenDetails.push(options.detail);
    seenAutoLoads.push(options.autoLoad);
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

const { DaemonConnectionsSettings, DaemonStatusDialog } = await import(
  './DaemonStatusDialog'
);
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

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
      <DaemonAvailabilityContext.Provider value={availability}>
        <StandaloneContext.Provider value={standalone}>
          <I18nProvider language={language}>
            <DaemonStatusDialog onChangeTarget={onChangeTarget} />
          </I18nProvider>
        </StandaloneContext.Provider>
      </DaemonAvailabilityContext.Provider>,
    );
  });
}

function mountConnections(
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonConnectionsSettings onAddConnection={onAddConnection} />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

// The toolbar status badge is the first span whose text is a level label; it
// renders before the issues card, so `find` returns the top badge.
function topBadgeText(): string | undefined {
  return Array.from(container!.querySelectorAll('span'))
    .map((s) => s.textContent?.trim() ?? '')
    .find(
      (label) => label === 'OK' || label === 'Warning' || label === 'Error',
    );
}

// Diagnostics (sessions / workspace / auth) live under their own tab now;
// reveal it before asserting on that content.
function openDiagnostics(): void {
  // Diagnostics is the last tab; match by role so this works in any locale
  // (the label is "Diagnostics" / "诊断").
  const tabs = container!.querySelectorAll('[role="tab"]');
  const btn = tabs[tabs.length - 1];
  if (!btn) throw new Error('Diagnostics tab not found');
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  summaryState = { report: summaryReport, loading: false, error: undefined };
  fullState = { report: fullReport, loading: false, error: undefined };
  seenDetails.length = 0;
  seenAutoLoads.length = 0;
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

describe('DaemonStatusDialog', () => {
  it.each([false, true])(
    'shows outage and connection repair (cached=%s)',
    async (cached) => {
      const report = cached ? summaryReport : undefined;
      const { availability } = offlineDaemon();
      try {
        await availability.check(true);
        summaryState.report = report;
        fullState.report = undefined;
        mount('zh-CN', undefined, true, availability);
        expect(container!.textContent).toContain('无法连接服务。');
        expect(container!.querySelector('form')).not.toBeNull();
      } finally {
        availability.dispose();
      }
    },
  );

  it('does not load status reports for the Connections settings page', () => {
    vi.useFakeTimers();
    mountConnections();

    expect(seenAutoLoads).toEqual([false, false]);
    act(() => vi.advanceTimersByTime(15_000));
    expect(summaryReload).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
    expect(usagePrefetch).not.toHaveBeenCalled();
  });

  it('prefetches the usage aggregate once on open so the Usage tab is warm', () => {
    mount();

    // Fired in the background on open (range-independent server-side), before
    // the operator ever clicks the Usage tab.
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
    expect(usagePrefetch).toHaveBeenCalledWith({ range: 'today' });

    // A real re-render (switching tabs) must not re-fire it: the effect deps
    // are stable for the life of the connection target.
    const tabs = container!.querySelectorAll('[role="tab"]');
    act(() => {
      tabs[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
  });

  it('does not prefetch usage while the daemon is unavailable', async () => {
    const { availability } = offlineDaemon();
    try {
      await availability.check(true);
      mount('en', undefined, true, availability);
      expect(usagePrefetch).not.toHaveBeenCalled();
    } finally {
      availability.dispose();
    }
  });

  it('swallows a prefetch rejection so it never becomes an unhandled error', async () => {
    usagePrefetch.mockRejectedValueOnce(new Error('usage load failed'));
    mount();
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
    // Let the rejected prefetch settle; the effect's .catch must absorb it.
    // Without the .catch this is an unhandled rejection, which fails the run
    // on Linux (dangerouslyIgnoreUnhandledErrors is false there).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container!.querySelectorAll('[role="tab"]').length).toBeGreaterThan(
      0,
    );
  });

  it('rejects a mixed-content target before passing its token to navigation', () => {
    const originalLocation = Object.getOwnPropertyDescriptor(
      window,
      'location',
    )!;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://shell.example/'),
    });
    const onAddConnection = vi.fn();
    try {
      mountConnections(onAddConnection);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'http://remote.example:4173');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const token = typeToken('secret');
      act(() => {
        token
          .closest('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(onAddConnection).not.toHaveBeenCalled();
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'HTTPS page cannot connect',
      );
      expect(container!.textContent).toContain('Allow remote connections');
      expect(window.localStorage.getItem('qwen-remote-connections')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', originalLocation);
    }
  });

  it('adds a new remote origin without replacing the current target', () => {
    const onAddConnection = vi.fn(() => true);
    mountConnections(onAddConnection);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, 'secret');
      token.dispatchEvent(new Event('input', { bubbles: true }));
      container!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    expect(onAddConnection).toHaveBeenCalledWith(
      'https://remote.example',
      'secret',
    );
    expect(container!.textContent).toContain('Add connection');
  });

  it('lists, switches, and forgets connected computers', () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify(['https://remote.example:4170']),
    );
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);

    const connection = container!.querySelector<HTMLButtonElement>(
      'button[title="https://remote.example:4170"]',
    )!;
    expect(connection.textContent).toContain('remote.example:4170');
    act(() => connection.click());
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      undefined,
    );

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Forget https://remote.example:4170"]',
        )!
        .click();
    });
    expect(container!.textContent).not.toContain('remote.example:4170');
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-remote-connections') || 'null',
      ),
    ).toEqual([]);
  });

  it('shows and switches the daemon connection target', () => {
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);
    expect(container!.textContent).toContain('http://localhost:4170');
    expect(container!.textContent).toContain('Connected');
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, 'remote-token');
      token.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      'remote-token',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://another.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(token.value).toBe('');
  });

  // A switch whose credential cannot ride along is refused, and the operator
  // has to be told: the shell would otherwise stay put while the form read as
  // if the target had changed.
  it('reports a refused target switch', () => {
    const onChangeTarget = vi.fn(() => false);
    mount('en', onChangeTarget);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      undefined,
    );
    expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
      'could not be carried',
    );
  });

  it('shows the target but no switch form outside the standalone shell', () => {
    mount('en', vi.fn(), false);
    expect(container!.textContent).toContain('http://localhost:4170');
    expect(container!.querySelector('#daemon-connection-address')).toBeNull();
  });

  // An expired token or a stopped target leaves no report to render, and that
  // is exactly when the operator needs the form to re-enter a token.
  it('keeps the connection form when the status report fails to load', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('Unauthorized'),
    };
    fullState = {
      report: undefined,
      loading: false,
      error: new Error('Unauthorized'),
    };
    mount('en', vi.fn());
    expect(container!.textContent).toContain('Unauthorized');
    expect(
      container!.querySelector('#daemon-connection-address'),
    ).not.toBeNull();
    const stateLabel = Array.from(container!.querySelectorAll('span')).find(
      (span) => span.textContent === 'Connection state',
    );
    expect(stateLabel?.nextElementSibling?.textContent).toBe('Error');
  });

  it('keeps an invalid daemon address on the form', () => {
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'file:///tmp/daemon');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const alert = container!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('valid HTTP or HTTPS');
    expect(onChangeTarget).not.toHaveBeenCalled();
    // The rejected string stays in the field so it can be corrected in place.
    expect(address.value).toBe('file:///tmp/daemon');
    // Native constraint validation must not preempt the localized copy.
    expect(address.closest('form')!.noValidate).toBe(true);
    // The alert describes the address field, not the token field below it.
    const formChildren = Array.from(address.closest('form')!.children);
    expect(alert.id).toBe('daemon-connection-address-error');
    expect(address.getAttribute('aria-invalid')).toBe('true');
    expect(address.getAttribute('aria-describedby')).toBe(alert.id);
    expect(formChildren.indexOf(alert)).toBeLessThan(
      formChildren.indexOf(
        container!.querySelector('#daemon-connection-token')!,
      ),
    );
  });

  function typeToken(value: string): HTMLInputElement {
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, value);
      token.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return token;
  }

  async function submitConnect(token: HTMLInputElement): Promise<void> {
    await act(async () => {
      token
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
  }

  // The address field is pre-filled with the current target, so submitting a
  // typed token there must probe it before the stored credential is replaced:
  // a failed probe keeps the old token instead of navigating.
  it.each([
    [401, 'rejected'],
    [403, 'HTTP 403'],
    [503, 'did not accept'],
  ])(
    'keeps the stored credential when a same-target probe returns %i',
    async (status, message) => {
      const onChangeTarget = vi.fn();
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status });
      vi.stubGlobal('fetch', fetchMock);
      try {
        persistDaemonToken('working-token', 'http://localhost:4170');
        mount('en', onChangeTarget);
        const token = typeToken('bad-token');
        await submitConnect(token);
        expect(fetchMock).toHaveBeenCalledWith(
          'http://localhost:4170/capabilities',
          expect.anything(),
        );
        expect(
          new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers),
        ).toEqual(new Headers({ Authorization: 'Bearer bad-token' }));
        expect(onChangeTarget).not.toHaveBeenCalled();
        expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
        expect(
          container!.querySelector('[role="alert"]')!.textContent,
        ).toContain(message);
      } finally {
        persistDaemonToken('', 'http://localhost:4170');
        vi.unstubAllGlobals();
      }
    },
  );

  // A rejection means no answer arrived — including the abort this handler
  // arms for itself — so it is conclusive, not an inconclusive probe that may
  // fall back to write-then-navigate.
  it('keeps the stored credential when a same-target probe gets no answer', async () => {
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      persistDaemonToken('working-token', 'http://localhost:4170');
      mount('en', onChangeTarget);
      const token = typeToken('typed-unvalidated');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'browser could not reach',
      );
    } finally {
      persistDaemonToken('', 'http://localhost:4170');
      vi.unstubAllGlobals();
    }
  });

  it('reports its own 10s probe timeout instead of switching anyway', async () => {
    vi.useFakeTimers();
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('The user aborted a request.')),
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      persistDaemonToken('working-token', 'http://localhost:4170');
      mount('en', onChangeTarget);
      const token = typeToken('typed-unvalidated');
      await act(async () => {
        token
          .closest('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'browser could not reach',
      );
    } finally {
      persistDaemonToken('', 'http://localhost:4170');
      vi.unstubAllGlobals();
    }
  });

  it('switches the current target once the typed token probes green', async () => {
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(onChangeTarget).toHaveBeenCalledWith(
        'http://localhost:4170',
        'good-token',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports when a validated token cannot be applied to the current target', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(
      null,
      '',
      '/?daemon=http%3A%2F%2Flocalhost%3A4170',
    );
    const originalStorage = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('storage disabled');
      },
      configurable: true,
    });
    try {
      mount('en');
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'new token could not be applied',
      );
    } finally {
      Object.defineProperty(window, 'sessionStorage', {
        value: originalStorage,
        writable: true,
        configurable: true,
      });
      persistDaemonToken('', 'http://localhost:4170');
      window.history.replaceState(null, '', '/');
      vi.unstubAllGlobals();
    }
  });

  // A same-target probe that answers green calls onChangeTarget, which persists
  // the credential and reloads the page. Both cases below abandon the submit
  // before that answer arrives, so nothing may be written or reloaded: the
  // first destroys a freshly typed address, the second reloads a session the
  // operator already returned to when they closed the panel.
  //
  // Two stub shapes, because the fix has two mechanisms and each needs its own
  // mutation pin:
  // - signal-respecting: `abort()` rejects the fetch, so `wasAborted()` proves
  //   the request was actually torn down rather than merely ignored. Deleting
  //   the abort turns that assertion red.
  // - deferred (ignores `init.signal`): the response still lands after the probe
  //   was retired, which is exactly what the ownership guard is for. Defeating
  //   the guard turns that assertion red. A stub that ignores the signal is also
  //   how this bug survived so long — the green-path stub above resolves
  //   immediately and never observes a late landing.
  function mountPendingProbe(signalRespecting: boolean) {
    let pending:
      | ((response: { ok: boolean; status: number }) => void)
      | undefined;
    let aborted = false;
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<{ ok: boolean; status: number }>((resolve, reject) => {
          pending = resolve;
          if (signalRespecting) {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('The user aborted a request.'));
            });
          }
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return {
      fetchMock,
      wasAborted: () => aborted,
      // Resolved lazily: the executor only runs once the submit calls fetch.
      resolveProbe: (response: { ok: boolean; status: number }): void => {
        if (!pending) throw new Error('the probe never started');
        pending(response);
      },
    };
  }

  it('drops a same-target probe the operator typed over', async () => {
    const onChangeTarget = vi.fn();
    // Deferred on purpose: the answer arrives even though the probe was
    // retired, so what stops the switch is the ownership guard in `.then`. A
    // signal-respecting stub cannot reach that guard, because the retirement's
    // abort rejects the promise first and `.then` never runs.
    const { fetchMock, resolveProbe } = mountPendingProbe(false);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'https://other-daemon.example:4170');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        resolveProbe({ ok: true, status: 200 });
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(address.value).toBe('https://other-daemon.example:4170');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports no stale error for a probe the operator typed over', async () => {
    const onChangeTarget = vi.fn();
    // Signal-respecting, and the dialog stays mounted: the retirement's abort
    // rejects the fetch, so the `.catch` continuation runs against a live tree.
    // Without the ownership check there it paints "the daemon did not accept
    // the connection" over an address the operator has already typed over —
    // exactly the stale error the alert assertion below forbids. The unmount
    // case cannot pin this, because `setConnectionError` on a dead tree is a
    // no-op either way.
    const { fetchMock, wasAborted } = mountPendingProbe(true);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'https://other-daemon.example:4170');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(wasAborted()).toBe(true);
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(address.value).toBe('https://other-daemon.example:4170');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aborts a same-target probe when the panel closes', async () => {
    const onChangeTarget = vi.fn();
    const { fetchMock, wasAborted, resolveProbe } = mountPendingProbe(true);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(wasAborted()).toBe(false);
      // The parent mounts the dialog only while the panel is open, so closing
      // it unmounts this component with the fetch still in flight.
      act(() => root!.unmount());
      expect(wasAborted()).toBe(true);
      // And if an answer slips through anyway, it still must not switch.
      await act(async () => {
        resolveProbe({ ok: true, status: 200 });
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders live summary counters with the full-detail rollup badge', () => {
    mount();
    const text = container!.textContent ?? '';
    // Live counters come from the summary response.
    expect(text).toContain(
      '2 permission requests are waiting for a client response',
    );
    expect(text).toContain('0.9.0');
    expect(text).toContain('4242');
    expect(text).toContain('/work/demo');
    expect(text).toContain('1h 2m 3s');
    expect(text).toContain('daemon_status');
    // rate-limit rejects are summed across tiers (37 + 4)
    expect(text).toContain('41');
    // The badge + issues reflect the full rollup (error + preflight), not the
    // summary (warning) — otherwise the dialog would read "OK/Warning" while a
    // loaded full diagnostic is failing.
    expect(topBadgeText()).toBe('Error');
    expect(text).toContain('preflight failed: node version too old');
  });

  it('translates workspace section status badges, including "unavailable"', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          workspace: {
            preflight: {
              status: 'unavailable',
              durationMs: 5,
              error: { kind: 'timeout', message: 'timed out' },
            },
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount('zh-CN');
    openDiagnostics();
    const text = container!.textContent ?? '';
    // The section badge is translated ("不可用"), not the raw wire value.
    expect(text).toContain('不可用');
    expect(text).not.toContain('unavailable');
  });

  it('fetches both summary and full detail; diagnostics live under the Diagnostics tab', () => {
    mount();
    // Both detail levels are requested up front; there is no user-facing
    // summary/full switch to reason about (the tabs are Overview / Metrics /
    // Diagnostics, not a detail selector).
    expect(seenDetails).toContain('summary');
    expect(seenDetails).toContain('full');
    const buttonLabels = Array.from(container!.querySelectorAll('button')).map(
      (el) => el.textContent,
    );
    expect(buttonLabels).not.toContain('Summary');
    expect(buttonLabels).not.toContain('Full');
    // Diagnostics content is on its own tab — the default (Overview) panel does
    // not render it, so the full report is fetched but parked until the tab is
    // opened.
    expect(container!.textContent ?? '').not.toContain('Workspace Diagnostics');
    openDiagnostics();
    // Now the detail sections render.
    const text = container!.textContent ?? '';
    expect(text).toContain('My session');
    expect(text).toContain('preflight exploded');
    expect(text).toContain('Workspace Diagnostics');
    // A healthy workspace section renders its name, translated status, and
    // summary chips.
    expect(text).toContain('mcp');
    expect(text).toContain('OK');
    expect(text).toContain('servers: 2');
  });

  it('renders charts on the Metrics tab from the series and hides Overview', () => {
    summaryState = {
      report: summaryWithSeries(2),
      loading: false,
      error: undefined,
    };
    mount();
    // Overview is the default tab.
    expect(container!.textContent ?? '').toContain('4242'); // pid (Overview)
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    // Chart cards render (spot-check i18n'd titles across the set)...
    expect(text).toContain('Concurrency');
    expect(text).toContain('LLM API latency');
    expect(text).toContain('Model API health');
    expect(text).toContain('Token burn');
    // ...one SvgLineChart per card (12 charts on the Metrics tab); a floor of
    // 12 catches a regression that silently drops a chart card.
    expect(
      container!.querySelectorAll('svg[role="img"]').length,
    ).toBeGreaterThanOrEqual(12);
    // ...and the panels are mutually exclusive: Overview content is gone.
    expect(text).not.toContain('4242');
  });

  it('shows the collecting-metrics placeholder when the series is empty', () => {
    // summaryReport carries no runtime.metrics.
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container!.textContent ?? '').toContain('Collecting metrics');
  });

  it('formats large legend values via the compact-count, percent, and KB branches', () => {
    const big = makeBucket(1000);
    big.requests = 15000; // formatCount ≥10k branch → "15k"
    big.cpuPercent = 120; // formatPercent ≥100 branch → "120%" (no decimal)
    big.pipeInBytes = 5 * 1024; // formatBytes sub-MB branch → "5.0 KB"
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [big] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    expect(text).toContain('15k');
    expect(text).toContain('120%');
    expect(text).toContain('5.0 KB');
  });

  it('charts model API errors and automatic retries on the Metrics tab', () => {
    const b = makeBucket(1000);
    b.llmApiErrors = 4;
    b.llmApiRetries = 7;
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [b] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    // The dedicated model-API-health card renders with both series legends and
    // their peak values (distinct 4 / 7 so neither collides with fixture data).
    expect(text).toContain('Model API health');
    expect(text).toContain('API errors');
    expect(text).toContain('Retries');
    expect(text).toContain('4');
    expect(text).toContain('7');
  });

  it('gives every metrics chart a toggleable help affordance with self-explaining copy', () => {
    summaryState = {
      report: summaryWithSeries(2),
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // One ⓘ help button per chart card; its aria-label carries the full
    // explanation to assistive tech (filter to the long help sentences so the
    // toolbar/tab buttons don't count).
    const helpButtons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button[aria-label]'),
    ).filter((b) => (b.getAttribute('aria-label') ?? '').length > 20);
    expect(helpButtons.length).toBeGreaterThanOrEqual(12);
    // The ⓘ must be a SIBLING of the heading, not a child: a nested button's
    // aria-label folds the whole help sentence into the heading's accessible
    // name. No <h3> may contain a button.
    for (const h of container!.querySelectorAll('h3')) {
      expect(h.querySelector('button')).toBeNull();
    }
    // The two highest-value disambiguations are carried on the triggers'
    // aria-labels AND open into portaled popovers when toggled.
    const apiHealthBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label*="Provider-side LLM failures"]',
    );
    const requestsBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label*="NOT model calls"]',
    );
    expect(apiHealthBtn).not.toBeNull();
    expect(requestsBtn).not.toBeNull();
    expect(apiHealthBtn!.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      apiHealthBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(apiHealthBtn!.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-info-hint-popover]')?.textContent,
    ).toContain('Each failed attempt = 1 error');

    // Toggling the same button closes its popover; opening Requests shows its copy.
    act(() => {
      apiHealthBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(apiHealthBtn!.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-info-hint-popover]')).toBeNull();

    act(() => {
      requestsBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(requestsBtn!.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-info-hint-popover]')?.textContent,
    ).toContain('NOT model calls');
  });

  it('tolerates a metrics bucket from a daemon predating the API-health fields', () => {
    // Older daemon: the wire bucket omits llmApiErrors/llmApiRetries. The chart
    // must fall back to zero rather than throwing or gapping.
    const legacy = makeBucket(1000) as Partial<DaemonMetricsSeriesBucket>;
    delete legacy.llmApiErrors;
    delete legacy.llmApiRetries;
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [legacy] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Renders without a crash; the card is still present.
    expect(container!.textContent ?? '').toContain('Model API health');
  });

  it('moves between tabs with arrow / Home / End keys (roving tabindex)', () => {
    mount();
    const tabs = container!.querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(4);
    // Overview active by default; ArrowRight advances to the next tab (Usage).
    act(() => {
      tabs[0].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    // Roving tabindex: only the active tab stays in the tab order.
    expect(tabs[1].getAttribute('tabindex')).toBe('0');
    expect(tabs[0].getAttribute('tabindex')).toBe('-1');
    // End jumps to the last tab, Home back to the first (with wrap-around via
    // the modulo also covered: ArrowLeft from the first tab would land on End).
    act(() => {
      tabs[1].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'End',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[3].getAttribute('aria-selected')).toBe('true');
    act(() => {
      tabs[3].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Home',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    // Each tab points at its panel for assistive tech.
    expect(tabs[0].getAttribute('aria-controls')).toBe(
      'daemon-tabpanel-overview',
    );
  });

  it('auto-refresh reloads only the cheap summary, never the full report', async () => {
    vi.useFakeTimers();
    mount();
    expect(summaryReload).not.toHaveBeenCalled();
    // Advance one interval at a time, flushing the in-flight `.finally` between
    // ticks so the guard is clear for the next tick.
    for (let tick = 1; tick <= 3; tick++) {
      await act(async () => {
        vi.advanceTimersByTime(5_000);
        await Promise.resolve();
      });
      expect(summaryReload).toHaveBeenCalledTimes(tick);
    }
    // The expensive detail path is never hit by the interval.
    expect(fullReload).not.toHaveBeenCalled();
  });

  it('skips a poll tick while the previous summary reload is still in flight', async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    summaryReload.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    mount();
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1); // first tick, still pending
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1); // coalesced away while pending
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(2); // fires again once free
  });

  it('does not poll while the tab is backgrounded', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    mount();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(summaryReload).not.toHaveBeenCalled();
    // Bring the tab back to the foreground; polling resumes.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(document, 'hidden');
  });

  it('manual refresh reloads both summary and full', () => {
    mount();
    const refreshButton = Array.from(
      container!.querySelectorAll('button'),
    ).find((el) => el.textContent === 'Refresh');
    expect(refreshButton).toBeDefined();
    act(() => {
      refreshButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);
    expect(fullReload).toHaveBeenCalledTimes(1);
  });

  it('stops refreshing after unmount', () => {
    vi.useFakeTimers();
    mount();
    act(() => root!.unmount());
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(summaryReload).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
  });

  it('falls back to the summary rollup badge while diagnostics are still loading', () => {
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    let text = container!.textContent ?? '';
    // Top cards come from the summary and render right away...
    expect(text).toContain('4242');
    // Before the full report lands the badge reflects the summary rollup, and
    // the full-only preflight issue is not shown yet.
    expect(topBadgeText()).toBe('Warning');
    expect(text).not.toContain('preflight failed: node version too old');
    // ...while the detail sections (under the Diagnostics tab) show a loading
    // placeholder rather than the report.
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Loading diagnostics');
    expect(text).not.toContain('Workspace Diagnostics');
  });

  it('shows the load error when no report is available', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('connection refused'),
    };
    fullState = { report: undefined, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load daemon status');
    expect(text).toContain('connection refused');
  });

  it('keeps the toolbar healthy when only the full fetch fails, and flags the detail section', () => {
    // Summary succeeds (cards + timestamp fresh); only the detail fetch fails.
    fullState = {
      report: undefined,
      loading: false,
      error: new Error('full boom'),
    };
    mount();
    let text = container!.textContent ?? '';
    // Live summary cards still render...
    expect(text).toContain('4242');
    expect(text).toContain('http-bridge');
    // ...the toolbar does NOT show the summary-failure banner...
    expect(text).not.toContain('Failed to load daemon status');
    // With no full report, the badge falls back to the summary rollup.
    expect(topBadgeText()).toBe('Warning');
    // ...and the failure is confined to the diagnostics section (its tab).
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
  });

  it('shows the SSE admission cap paired with the aggregate stream occupancy', () => {
    const withOccupancy = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: 204 },
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          restSseActive: 3,
          streamOccupancy: {
            total: 6,
            bySurface: {
              restEvents: 3,
              agentEvents: 0,
              generation: 0,
              artifactLibrary: 0,
              hostedEvents: 0,
              acpSse: 2,
              acpWs: 1,
            },
            // A non-primary distribution the daemon really produces (streams
            // parked on the pairing listeners): total 6 ≠ primary 3, so the
            // paired assertion below reds if the row reads byListener.primary
            // instead of total (review R1-2).
            byListener: { primary: 3, 'local-control': 2, 'remote-access': 1 },
          },
        },
      },
    };
    summaryState = { report: withOccupancy, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('SSE admission (used / cap)');
    // The aggregate occupancy pairs with the cap — not the REST-only 3 and
    // not the primary listener's share (3).
    expect(text).toContain('6 / 204');
  });

  it('shows the cap alone when the daemon predates the occupancy breakdown', () => {
    const capOnly = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: 204 },
    };
    summaryState = { report: capOnly, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // Row renders the label and value as adjacent spans with no separator.
    // The cap-only branch must show the bare cap: pairing restSseActive (1
    // in this fixture) into the fallback would render '1 / 204' — the exact
    // misreading the row comment warns about — and both asserts below red
    // (review R1-1).
    expect(text).toContain('SSE admission (used / cap)204');
    expect(text).not.toContain('/ 204');
  });

  it('shows unlimited when the SSE admission cap is disabled', () => {
    const unlimited = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: null },
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          streamOccupancy: {
            total: 0,
            bySurface: {
              restEvents: 0,
              agentEvents: 0,
              generation: 0,
              artifactLibrary: 0,
              hostedEvents: 0,
              acpSse: 0,
              acpWs: 0,
            },
            byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
          },
        },
      },
    };
    summaryState = { report: unlimited, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('0 / unlimited');
  });

  it('omits the SSE admission row for daemons that predate the cap', () => {
    summaryState = { report: summaryReport, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').not.toContain('SSE admission');
  });

  it('renders the ACP-disabled branch when the transport is off', () => {
    const acpOff = {
      ...summaryReport,
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          acp: {
            ...summaryReport.runtime.transport.acp,
            enabled: false,
          },
        },
      },
    };
    summaryState = { report: acpOff, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('ACP transport disabled');
    expect(text).not.toContain('ACP streams (session/SSE/WS)');
  });

  it('formats uptime, memory, and durations across unit boundaries', () => {
    const boundaries = {
      ...summaryReport,
      daemon: { ...summaryReport.daemon, uptimeMs: 90_061_000 }, // 1d 1h 1m
      limits: {
        ...summaryReport.limits,
        promptDeadlineMs: 1_500, // fractional seconds -> "1.5s"
        sessionIdleTimeoutMs: 500, // sub-second -> "500ms"
      },
      runtime: {
        ...summaryReport.runtime,
        process: {
          rss: 2 * 1024 * 1024 * 1024, // 2 GB
          heapTotal: 1024 * 1024 * 1024,
          heapUsed: 512 * 1024 * 1024, // 512.0 MB
        },
      },
    };
    summaryState = { report: boundaries, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('1d 1h 1m'); // formatUptime day branch
    expect(text).toContain('2.00 GB'); // formatBytes GB branch
    expect(text).toContain('512.0 MB'); // formatBytes MB branch
    expect(text).toContain('1.5s'); // formatDurationMs fractional-second branch
    expect(text).toContain('500ms'); // formatDurationMs sub-second branch
  });

  it('surfaces runtime startup state and channel-worker diagnostics', () => {
    const degraded = {
      ...summaryReport,
      runtime: {
        ...summaryReport.runtime,
        loading: true,
        channel: { live: false },
        channelWorker: {
          enabled: true,
          state: 'exited',
          channels: ['alpha'],
          error: 'worker crashed on boot',
          restartCount: 3,
          exitCode: 1,
        },
      },
    };
    summaryState = { report: degraded, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Runtime is starting'); // runtime.loading cue
    expect(text).toContain('down'); // channel.live === false
    expect(text).toContain('exited (exit 1)'); // channelWorkerState()
    expect(text).toContain('worker crashed on boot'); // channelWorker.error
    expect(text).toContain('Worker restarts'); // restartCount > 0
    expect(text).toContain('3');
  });

  it('shows the runtime start-failure message', () => {
    const failed = {
      ...summaryReport,
      runtime: { ...summaryReport.runtime, error: 'bind EADDRINUSE :4170' },
    };
    summaryState = { report: failed, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Runtime failed to start');
    expect(text).toContain('bind EADDRINUSE :4170');
  });

  it('renders empty/disabled placeholders (sessions, rate limit, capabilities, ACP)', () => {
    const sparseSummary = {
      ...summaryReport,
      capabilities: { protocolVersions: { serve: 1 }, features: [] },
      runtime: {
        ...summaryReport.runtime,
        rateLimit: { enabled: false, rejectedSinceStart: {} },
        transport: {
          ...summaryReport.runtime.transport,
          acp: { ...summaryReport.runtime.transport.acp, enabled: false },
        },
      },
    };
    summaryState = { report: sparseSummary, loading: false, error: undefined };
    fullState = {
      report: { ...fullReport, full: { ...fullReport.full, sessions: [] } },
      loading: false,
      error: undefined,
    };
    mount();
    let text = container!.textContent ?? '';
    // Overview placeholders: acp disabled, rate-limit disabled, empty caps.
    expect(text).toContain('ACP transport disabled'); // acp.enabled === false
    // rate-limit disabled and empty capabilities both render "disabled"/"none".
    expect(text).toContain('disabled');
    expect(text).toContain('none');
    // The empty-sessions placeholder lives under the Diagnostics tab.
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('No active sessions');
  });

  it('shows the connection error when a poll fails but data is present', () => {
    // Distinct from the no-data early return: the summary has stale data plus
    // an error, so the cards render and the toolbar banner appears.
    summaryState = {
      report: summaryReport,
      loading: false,
      error: new Error('poll failed'),
    };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('4242'); // stale cards still render
    expect(text).toContain('Failed to load daemon status'); // toolbar banner
    expect(text).toContain('Connection stateError');
  });

  it('shows the pure loading state before any report arrives', () => {
    summaryState = { report: undefined, loading: true, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Loading daemon status');
    expect(text).not.toContain('Failed to load daemon status');
  });

  it('renders the workspace empty-state when no sections are reported', () => {
    fullState = {
      report: { ...fullReport, full: { ...fullReport.full, workspace: {} } },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    expect(container!.textContent ?? '').toContain(
      'No workspace diagnostics reported',
    );
  });

  it('contains a malformed daemon response and surfaces the render error', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // channelWorker is required by the wire type, but an older daemon could
    // omit it; the inner render would throw on `.enabled` without the boundary.
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, channelWorker: undefined },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // The outer boundary fallback renders instead of the throw escaping, and
    // the function-form fallback surfaces the actual render error.
    expect(text).toContain('Failed to load daemon status');
    expect(text).toContain('enabled'); // the TypeError message is included
    errorSpy.mockRestore();
  });

  it('contains a detail-section crash without losing the summary cards', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A malformed detail=full payload (auth omitted) throws inside FullDetail.
    summaryState = { report: summaryReport, loading: false, error: undefined };
    fullState = {
      report: {
        ...fullReport,
        full: {
          sessions: [],
          workspace: {},
          acpConnections: [],
          auth: undefined,
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    let text = container!.textContent ?? '';
    // Summary cards stay live...
    expect(text).toContain('4242');
    // The whole-dialog (outer) fallback did NOT trigger.
    expect(text).not.toContain('Failed to load daemon status');
    // ...only the detail region (its tab) shows its own boundary fallback.
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
    errorSpy.mockRestore();
  });

  it('shows a failed state when the full fetch resolves without a full section', () => {
    summaryState = { report: summaryReport, loading: false, error: undefined };
    // Fetch resolved (no error, not loading) but the daemon omitted `full`.
    fullState = {
      report: { ...summaryReport },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
    expect(text).not.toContain('Loading diagnostics');
  });

  it('renders runtime.activity counters when the daemon reports them', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          activity: {
            activePrompts: 2,
            lastActivityAt: '2026-07-03T07:59:00.000Z',
            idleSinceMs: 65_000,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Active prompts');
    expect(text).toContain('2');
    expect(text).toContain('Idle for');
    expect(text).toContain('1m 5s'); // formatDurationMs(65000)
  });

  it('shows "no activity yet" when idleSinceMs is null', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          activity: {
            activePrompts: 0,
            lastActivityAt: null,
            idleSinceMs: null,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('no activity yet');
  });

  it('omits the activity rows for a daemon that predates runtime.activity', () => {
    // The default fixture has no runtime.activity — the section must not render.
    mount();
    expect(container!.textContent ?? '').not.toContain('Active prompts');
  });

  it('falls back to the session id when a session has no display name', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          sessions: [
            {
              sessionId: 'sess-no-name-9',
              workspaceCwd: '/work/demo',
              createdAt: '2026-07-03T07:00:00.000Z',
              clientCount: 1,
              subscriberCount: 0,
              attachCount: 0,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 1,
              eventRingCount: 0,
              eventRingBytes: 0,
              eventRingEvictedEvents: 0,
              eventRingEvictedBytes: 0,
              availableCommandsSnapshotBytes: 0,
            },
          ],
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    expect(container!.textContent ?? '').toContain('sess-no-name-9');
  });

  it('names the individual warning/error cells behind a section status', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          workspace: {
            preflight: {
              status: 'warning',
              durationMs: 8,
              summary: { initialized: true, cellsCount: 3 },
              data: {
                cells: [
                  { kind: 'node_version', status: 'ok' },
                  {
                    kind: 'auth',
                    status: 'warning',
                    error: 'No auth method configured.',
                  },
                  { kind: 'egress', status: 'not_started', hint: 'not impl' },
                ],
              },
            },
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    const text = container!.textContent ?? '';
    // The warning cell is named with its message...
    expect(text).toContain('auth');
    expect(text).toContain('No auth method configured.');
    // ...while ok / not_started cells are not surfaced as problems.
    expect(text).not.toContain('node_version');
    expect(text).not.toContain('not impl');
  });

  it('formats the channel-worker signal branch', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          channel: { live: false },
          channelWorker: {
            enabled: true,
            state: 'exited',
            channels: [],
            signal: 'SIGTERM', // no exitCode -> signal branch
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('exited (SIGTERM)');
  });

  it('suppresses the toolbar banner when the summary is absent but the full fallback provides data', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('summary poll down'),
    };
    fullState = { report: fullReport, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // Cards render from the full fallback...
    expect(text).toContain('4242');
    // ...so the toolbar must not claim the dashboard failed to load.
    expect(text).not.toContain('Failed to load daemon status');
  });

  it('renders overload diagnostics with reason, thresholds, slow routes, and copy action', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    summaryState = {
      report: {
        ...summaryReport,
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.39,
            eventLoopLagP99Ms: 1102,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
            thresholds: {
              loadRatioEnter: 3.5,
              loadRatioExit: 1.5,
              loadCorroborationEnterMs: 300,
              loadCorroborationExitMs: 120,
              eventLoopLagEnterMs: 1500,
              eventLoopLagExitMs: 300,
              sustainSamples: 4,
              sampleIntervalMs: 2000,
            },
          },
          metrics: {
            series: [],
            slowRoutes: [
              {
                route: 'GET /workspaces/:workspace/autofix-pr/watches',
                count: 14,
                maxMs: 2271,
                avgMs: 825,
                slowCount: 14,
                lastSeenAtMs: Date.parse('2026-12-01T09:12:34.000Z'),
              },
            ],
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="zh-CN">
            <DaemonStatusDialog initialTab="metrics" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });

    const card = container.querySelector(
      '[data-web-shell-overload-diagnostics]',
    );
    expect(card).not.toBeNull();
    const cardText = card!.textContent ?? '';
    expect(cardText).toContain('系统过载诊断');
    // R2-5: pin live Overloaded badge + custom thresholds + R3-5 per-tile sustain + R3-6 OR recovery.
    expect(cardText).toContain('过载暂停新建');
    expect(cardText).toContain('event_loop_lag');
    const loadRatioTile = card!.querySelector(
      '[data-overload-metric="load-ratio"]',
    );
    const eventLoopTile = card!.querySelector(
      '[data-overload-metric="event-loop-lag"]',
    );
    expect(loadRatioTile?.textContent).toContain('0.39');
    expect(loadRatioTile?.textContent).toContain('≥ 3.5');
    expect(loadRatioTile?.textContent).toContain('< 1.5 或 p99 < 120 ms');
    expect(loadRatioTile?.textContent).toContain('连续 4 次采样（约 8 秒）');
    expect(eventLoopTile?.textContent).toContain('1102 ms');
    expect(eventLoopTile?.textContent).toContain('≥ 1500 ms');
    expect(eventLoopTile?.textContent).toContain('连续 4 次采样（约 8 秒）');
    expect(cardText).toContain('GET /workspaces/:workspace/autofix-pr/watches');
    expect(cardText).toContain('2271 ms');
    expect(cardText).toContain('825 ms');

    // Initial tab honors metrics directly.
    const metricsTab = container.querySelector<HTMLButtonElement>(
      '#daemon-tab-metrics',
    );
    expect(metricsTab?.getAttribute('aria-selected')).toBe('true');

    // Clicking copy copies structured diagnostic text.
    const copyBtn = Array.from(card!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制诊断信息'),
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain('event_loop_lag');
    expect(writeText.mock.calls[0]?.[0]).toContain(
      'GET /workspaces/:workspace/autofix-pr/watches',
    );
  });

  it('shows healthy load-admission status on Overview and post-recovery slow routes on Metrics', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.25,
            eventLoopLagP99Ms: 14,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
          },
          metrics: {
            series: [],
            slowRoutes: [
              {
                route: 'GET /workspaces/:workspace/sessions',
                count: 5,
                maxMs: 4200,
                avgMs: 2100,
                slowCount: 5,
                lastSeenAtMs: Date.parse('2026-12-01T09:14:55.000Z'),
              },
            ],
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]'),
    ).toBeNull();
    expect(container.textContent).toContain('Load admission');
    expect(container.textContent).toContain('Healthy (0.25 · 14 ms)');

    // Updating tabRequestKey jumps to Metrics and shows the slow-routes card.
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="metrics" tabRequestKey={2} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(
      container
        .querySelector('#daemon-tab-metrics')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.textContent).toContain(
      'GET /workspaces/:workspace/sessions',
    );
    expect(container.textContent).toContain('4200 ms');

    // Same-tab tabRequestKey bump: user manually moves to Overview, then another
    // metrics request arrives with the same initialTab="metrics" and higher key.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('#daemon-tab-overview')
        ?.click();
    });
    expect(
      container
        .querySelector('#daemon-tab-overview')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="metrics" tabRequestKey={3} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(
      container
        .querySelector('#daemon-tab-metrics')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // Disabled load admission renders `Disabled` in Overview Runtime card.
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: false,
            overloaded: false,
            reason: null,
            loadRatio: 0,
            eventLoopLagP99Ms: 0,
            sampledAtMs: 0,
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={4} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).toContain('Load admission');
    expect(container.textContent).toContain('Disabled');
  });

  it('surfaces overload diagnostics using overloadHint when an older daemon omits loadAdmission or during a reactive pause', () => {
    summaryState = {
      report: { ...summaryReport, status: 'ok', issues: [] },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="metrics"
              tabRequestKey={1}
              overloadHint="System overloaded (cpu_load)"
            />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    const card = container.querySelector(
      '[data-web-shell-overload-diagnostics]',
    );
    expect(card).not.toBeNull();
    // R2-5 & R2-6: older daemon omitting loadAdmission shows Paused badge and
    // promotes the toolbar badge to Warning rather than contradicting with OK.
    expect(card!.textContent).toContain('Paused');
    expect(card!.textContent).toContain('System overloaded (cpu_load)');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );

    summaryState = {
      report: {
        ...summaryReport,
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.4,
            eventLoopLagP99Ms: 18,
            sampledAtMs: Date.parse('2026-12-01T09:15:10.000Z'),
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
            <DaemonStatusDialog
              initialTab="overview"
              tabRequestKey={2}
              overloadHint="System overloaded (event_loop_lag)"
              overloadHintSource="refusal"
            />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    const reactiveCard = container.querySelector(
      '[data-web-shell-overload-diagnostics]',
    );
    expect(reactiveCard).not.toBeNull();
    expect(reactiveCard!.textContent).toContain(
      'System overloaded (event_loop_lag)',
    );
    // R1-2 & R2-5: reactive cooldown card uses Recovering and never says Overloaded.
    expect(reactiveCard!.textContent).toContain('Recovering');
    expect(reactiveCard!.textContent).toContain(
      'Recent overload refusal — cooling down',
    );
    expect(reactiveCard!.textContent).not.toContain('Overloaded');
    // yiliang114 P2: omitted thresholds render "not reported" instead of hardcoded defaults.
    expect(reactiveCard!.textContent).toContain(
      'Thresholds not reported by this daemon',
    );
    expect(reactiveCard!.textContent).not.toContain('≥ 2.0');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );
    // R3-2: Overview Runtime `Load admission` row agrees with Recovering and never says Healthy (.
    expect(container.textContent).toContain('Load admission');
    expect(container.textContent).toContain('Recovering (0.40 · 18 ms)');
    expect(container.textContent).not.toContain('Healthy (');
    // R1-7: undefined slowRoutes distinguishes older/unreported daemons from `[]`.
    expect(reactiveCard!.textContent).toContain(
      'Slow-route breakdown was not reported by this daemon',
    );

    // R2-9: poll-sourced hint while summary is one poll behind must use neutral
    // wording and never claim a refusal happened.
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="metrics"
              tabRequestKey={3}
              overloadHint="Host load ratio 2.50, event-loop p99 300 ms (cpu_load)."
              overloadHintSource="poll"
            />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    const pollLagCard = container.querySelector(
      '[data-web-shell-overload-diagnostics]',
    );
    expect(pollLagCard).not.toBeNull();
    expect(pollLagCard!.textContent).toContain('Paused');
    expect(pollLagCard!.textContent).toContain('Latest status detail');
    expect(pollLagCard!.textContent).not.toContain('Recent overload refusal');

    // #19110 D1: the Overview `Load admission` row must be exercised in the
    // poll arm too — the assertions above only covered the card, so the row's
    // poll behaviour was unasserted.
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="overview"
              tabRequestKey={4}
              overloadHint="Host load ratio 2.50, event-loop p99 300 ms (cpu_load)."
              overloadHintSource="poll"
            />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).toContain('Load admission');
    expect(container.textContent).toContain('Paused (');
    expect(container.textContent).not.toContain('Healthy (');
    expect(container.textContent).not.toContain('Recent overload refusal');
  });

  it('copies diagnostics over plain HTTP via execCommand fallback and warns without flashing on failure (R1-1)', async () => {
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    const execCommand = vi.fn(() => true);
    document.execCommand = execCommand;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    summaryState = {
      report: {
        ...summaryReport,
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.42,
            eventLoopLagP99Ms: 1200,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
          },
          metrics: {
            series: [],
            slowRoutes: [
              {
                route: 'GET /workspaces/:workspace/autofix-pr/watches',
                count: 1200,
                slowCount: 3,
                maxMs: 1820,
                avgMs: 14,
                lastSeenAtMs: Date.parse('2026-12-01T09:12:34.000Z'),
              },
            ],
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="metrics" tabRequestKey={1} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });

      const card = container.querySelector(
        '[data-web-shell-overload-diagnostics]',
      );
      expect(card).not.toBeNull();
      // R1-4 & R1-5: route renders inside <bdi dir="ltr"> and slowCount is shown.
      const bdi = card!.querySelector('bdi[dir="ltr"]');
      expect(bdi?.textContent).toBe(
        'GET /workspaces/:workspace/autofix-pr/watches',
      );
      const cells = Array.from(card!.querySelectorAll('tbody td')).map(
        (td) => td.textContent,
      );
      expect(cells).toEqual([
        'GET /workspaces/:workspace/autofix-pr/watches',
        '1200',
        '3',
        '1820 ms',
        '14 ms',
      ]);

      const copyBtn = Array.from(card!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Copy diagnostics'),
      );
      expect(copyBtn).toBeDefined();
      await act(async () => {
        copyBtn!.click();
        await Promise.resolve();
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copyBtn!.textContent).toBe('Copied');

      // When both clipboard and execCommand fail, warn and do not flash Copied.
      execCommand.mockReturnValue(false);
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog
                key="fail-copy"
                initialTab="metrics"
                tabRequestKey={2}
              />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
      const failCopyBtn = Array.from(
        container.querySelectorAll(
          '[data-web-shell-overload-diagnostics] button',
        ),
      ).find((b) => b.textContent?.includes('Copy diagnostics'));
      await act(async () => {
        failCopyBtn!.click();
        await Promise.resolve();
      });
      expect(warnSpy).toHaveBeenCalled();
      expect(failCopyBtn!.textContent).toBe('Copy diagnostics');
    } finally {
      warnSpy.mockRestore();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
      document.execCommand = originalExecCommand;
    }
  });

  it('keeps toolbar badge synced with live overload transitions, distinguishes empty slowRoutes [], and focuses Metrics tab from button (R1-2/R1-3/R1-7)', () => {
    // Full report landed healthy, then 5 s summary transitioned to overloaded.
    fullState = {
      report: { ...summaryReport, detail: 'full', status: 'ok', issues: [] },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.6,
            eventLoopLagP99Ms: 310,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
          },
          metrics: { series: [], slowRoutes: [] },
        },
      },
      loading: false,
      error: undefined,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });

    // Toolbar badge reflects live warning despite stale healthy full report.
    const statusBadge = container.querySelector('[role="status"]');
    expect(statusBadge?.textContent).toBe('Warning');

    // Measured empty slowRoutes (`[]`) shows the "No slow HTTP routes" message.
    const card = container.querySelector(
      '[data-web-shell-overload-diagnostics]',
    );
    expect(card?.textContent).toContain('No slow HTTP routes (>= 250 ms)');

    // R1-3: clicking "Open Metrics charts" switches to Metrics AND moves focus
    // onto #daemon-tab-metrics instead of dropping focus to document.body.
    const openMetricsBtn = Array.from(card!.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Open Metrics charts'),
    );
    expect(openMetricsBtn).toBeDefined();
    act(() => {
      openMetricsBtn!.click();
    });
    expect(
      container
        .querySelector('#daemon-tab-metrics')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(document.activeElement?.id).toBe('daemon-tab-metrics');

    // R2-13: while overloaded, suppress the duplicate raw English system_overloaded
    // issue row beneath the localized diagnostics card while preserving other issues.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:12:34.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
          {
            code: 'workspace_untrusted',
            severity: 'warning',
            message: 'Workspace needs trust confirmation',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:12:35.000Z',
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.6,
            eventLoopLagP99Ms: 310,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
          },
          metrics: { series: [], slowRoutes: [] },
        },
      },
      loading: false,
      error: undefined,
    };
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={10} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]')
        ?.textContent,
    ).toContain('Overloaded');
    expect(container.textContent).not.toContain('System overloaded (cpu_load)');
    expect(container.textContent).toContain(
      'Workspace needs trust confirmation',
    );

    // Recovery: full report still carries stale system_overloaded warning (T=09:12),
    // but fresher 5 s summary (T=09:16) recovered -> OK badge, no card, no issue row (R2-8).
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:12:34.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:16:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.3,
            eventLoopLagP99Ms: 12,
            sampledAtMs: Date.parse('2026-12-01T09:16:00.000Z'),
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={2} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('System overloaded (cpu_load)');
  });

  it('prefers a fresher full report over a stale or failed summary for overload status (R2-1)', () => {
    // Stale healthy summary (timed out on refresh) vs fresh full report with
    // warning + [system_overloaded] must NOT show OK or suppress the issue row.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'ok',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 10,
            sampledAtMs: Date.parse('2026-12-01T09:10:00.000Z'),
          },
        },
      },
      loading: false,
      error: new Error('summary timed out'),
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:12:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (event_loop_lag)',
          },
        ],
      },
      loading: false,
      error: undefined,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );
    expect(container.textContent).toContain(
      'System overloaded (event_loop_lag)',
    );

    // Mirror case: stale overloaded summary vs fresher healthy full report -> OK.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.8,
            eventLoopLagP99Ms: 400,
            sampledAtMs: Date.parse('2026-12-01T09:10:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:15:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.25,
            eventLoopLagP99Ms: 12,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={2} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]'),
    ).toBeNull();

    // R3-1 (Critical): strictly newer healthy summary retaining an error must NOT
    // be overridden by an older warning full report.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:15:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 12,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
          },
        },
      },
      loading: false,
      error: new Error('poll failed'),
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.7,
            eventLoopLagP99Ms: 320,
            sampledAtMs: Date.parse('2026-12-01T09:10:00.000Z'),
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={3} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]'),
    ).toBeNull();

    // R3-1 / yiliang114 P2 mirror: strictly newer overloaded summary with error
    // + older healthy full report with error must still display Warning & Overloaded.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:15:00.000Z',
        status: 'warning',
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.4,
            eventLoopLagP99Ms: 1150,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
          },
        },
      },
      loading: false,
      error: new Error('summary refresh failed'),
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 10,
            sampledAtMs: Date.parse('2026-12-01T09:10:00.000Z'),
          },
        },
      },
      loading: false,
      error: new Error('full refresh failed'),
    };
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={4} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );
    expect(
      container.querySelector('[data-web-shell-overload-diagnostics]')
        ?.textContent,
    ).toContain('Overloaded');

    // R4-1 (Critical): stale overload full report + fresher summary carrying
    // `loadAdmission.overloaded=false` AND a live non-overload error issue must
    // NOT downgrade the badge to OK — it must show Error and render the live issue
    // while still preserving full-only issues.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
          {
            code: 'workspace_untrusted',
            severity: 'warning',
            message: 'Workspace needs trust confirmation',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:15:00.000Z',
        status: 'error',
        issues: [
          {
            code: 'acp_channel_down',
            severity: 'error',
            message: 'ACP channel down',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.25,
            eventLoopLagP99Ms: 12,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={5} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Error',
    );
    expect(container.textContent).toContain('ACP channel down');
    expect(container.textContent).toContain(
      'Workspace needs trust confirmation',
    );
    expect(container.textContent).not.toContain('System overloaded (cpu_load)');

    // Never-sampled snapshot (`sampledAtMs === 0`) shows Sampling… rather than Healthy (0.00 · 0 ms),
    // and unparseable generatedAt does not blindly downgrade a warning full report to OK.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: 'not-a-timestamp',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: 'not-a-timestamp',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0,
            eventLoopLagP99Ms: 0,
            sampledAtMs: 0,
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
            <DaemonStatusDialog initialTab="overview" tabRequestKey={6} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );
    expect(container.textContent).toContain('Sampling…');
    expect(container.textContent).not.toContain('Healthy (0.00');
  });

  it('replaces counter-bearing rollup issues with the fresher summary copy and keeps per-workspace rows (R6-3)', () => {
    // The summary re-derives every runtime issue, so a changed counter must
    // replace the rollup row rather than render beside it.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '1 permission request(s) are pending.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '2 permission request(s) are pending.',
          },
          {
            code: 'workspace_status_unavailable',
            severity: 'warning',
            section: 'mcp',
            message: 'mcp status is unavailable.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).toContain(
      '1 permission request(s) are pending.',
    );
    expect(container.textContent).not.toContain(
      '2 permission request(s) are pending.',
    );
    // Full-only diagnostics survive the replacement.
    expect(container.textContent).toContain('mcp status is unavailable.');

    // Per-workspace rows share BOTH code and section — only the message tells
    // them apart — so an identity-keyed merge must not collapse them.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:25:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'channel_worker_exited',
            severity: 'warning',
            section: 'runtime.channelWorkers',
            message: 'Channel worker for workspace /a is exited.',
          },
          {
            code: 'channel_worker_exited',
            severity: 'warning',
            section: 'runtime.channelWorkers',
            message: 'Channel worker for workspace /b is exited.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'channel_worker_exited',
            severity: 'warning',
            section: 'runtime.channelWorkers',
            message: 'Channel worker for workspace /a is exited.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={2} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).toContain(
      'Channel worker for workspace /a is exited.',
    );
    expect(container.textContent).toContain(
      'Channel worker for workspace /b is exited.',
    );
  });

  it('drops a rollup issue the fresher summary no longer reports, and never re-adds the raw overload row (R6-3 discriminators)', () => {
    // A recovered code is what separates replacement from an identity-keyed
    // merge: the worker row is absent from the fresher summary, so keeping it
    // would render a recovered workspace as still exited.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '1 permission request(s) are pending.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'channel_worker_exited',
            severity: 'warning',
            section: 'runtime.channelWorkers',
            message: 'Channel worker for workspace /a is exited.',
          },
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '2 permission request(s) are pending.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).not.toContain(
      'Channel worker for workspace /a is exited.',
    );
    expect(container.textContent).toContain(
      '1 permission request(s) are pending.',
    );

    // The summary's own `system_overloaded` row must stay suppressed: the
    // localized card above already accounts for it.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:25:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (event_loop_lag)',
          },
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '3 permission request(s) are pending.',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.4,
            eventLoopLagP99Ms: 1150,
            sampledAtMs: Date.parse('2026-12-01T09:25:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={2} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).not.toContain(
      'System overloaded (event_loop_lag)',
    );
    expect(container.textContent).toContain(
      '3 permission request(s) are pending.',
    );
  });

  it('keeps Error when a stale overload full report carries no other issue (R4-1 sharp shape)', () => {
    // The committed R4-1 case also carries a full-only issue, which alone keeps
    // the badge off OK. This shape isolates the live summary issue.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:15:00.000Z',
        status: 'error',
        issues: [
          {
            code: 'acp_channel_down',
            severity: 'error',
            message: 'ACP channel down',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.25,
            eventLoopLagP99Ms: 12,
            sampledAtMs: Date.parse('2026-12-01T09:15:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Error',
    );
    expect(container.textContent).toContain('ACP channel down');
    expect(container.textContent).not.toContain('System overloaded (cpu_load)');
  });

  it('treats the rollup itself as a fresh overload source when timestamps are unparseable (R6-3 identity disjunct)', () => {
    // No summary report: `overloadReport === rollupReport` is the only thing
    // that can make the source fresh, because both timestamps parse to NaN.
    summaryState = { report: undefined, loading: false, error: undefined };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: 'not-a-timestamp',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 10,
            sampledAtMs: 1_000,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
    expect(container.textContent).not.toContain('System overloaded (cpu_load)');
  });

  it('clears runtime rows and the badge when the last issue resolves (R9-1)', () => {
    const healthyLoad = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.2,
      eventLoopLagP99Ms: 10,
      sampledAtMs: 1_000,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'system_overloaded',
            severity: 'warning',
            message: 'System overloaded (cpu_load)',
          },
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '2 permission request(s) are pending.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '1 permission request(s) are pending.',
          },
        ],
        runtime: { ...summaryReport.runtime, loadAdmission: healthyLoad },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = (key: number) =>
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="overview" tabRequestKey={key} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    renderDialog(1);
    expect(container.textContent).toContain(
      '1 permission request(s) are pending.',
    );

    // 2 -> 1 -> 0: the empty summary must clear the row, not restore the
    // rollup's stale count.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:30:00.000Z',
        status: 'ok',
        issues: [],
        runtime: { ...summaryReport.runtime, loadAdmission: healthyLoad },
      },
      loading: false,
      error: undefined,
    };
    renderDialog(2);
    expect(container.textContent).not.toContain('permission request(s)');
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
  });

  it('clears a stale native_scanner_unavailable full warning once a fresher summary recovers', () => {
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'native_scanner_unavailable',
            severity: 'warning',
            message:
              'Native session-scan helper (@qwen-code/native-linux-x64) is unavailable; falling back to JavaScript scanners.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'ok',
        issues: [],
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" tabRequestKey={1} />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });
    expect(container.textContent).not.toContain('Native session-scan helper');
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
  });

  it('drops the error badge once its only cause recovers, but keeps a retained full-only error (R9-2)', () => {
    const acpDown = {
      code: 'acp_channel_down',
      severity: 'error' as const,
      message: 'ACP channel down',
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'error',
        issues: [acpDown],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [
          {
            code: 'pending_permissions',
            severity: 'warning',
            message: '1 permission request(s) are pending.',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          transport: {
            ...summaryReport.runtime.transport,
            acp: { ...summaryReport.runtime.transport.acp, enabled: true },
          },
        },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = (key: number) =>
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="overview" tabRequestKey={key} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    renderDialog(1);
    expect(container.textContent).not.toContain('ACP channel down');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Warning',
    );

    // Negative control: a full-only error the summary cannot report must still
    // hold the badge at Error.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'error',
        issues: [
          acpDown,
          {
            code: 'preflight_error',
            severity: 'error',
            section: 'preflight',
            message: 'preflight checks failed.',
          },
        ],
      },
      loading: false,
      error: undefined,
    };
    renderDialog(2);
    expect(container.textContent).toContain('preflight checks failed.');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Error',
    );
  });

  it('replaces and clears bootstrap runtime issues instead of duplicating them (R10-1)', () => {
    // The bootstrap handler answers both details during the cold window, so
    // the same startup issue arrives in the cached full and the newer summary.
    const starting = {
      code: 'daemon_runtime_starting',
      severity: 'warning' as const,
      message: 'Daemon runtime is still starting.',
    };
    const healthyLoad = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.2,
      eventLoopLagP99Ms: 10,
      sampledAtMs: 1_000,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'warning',
        issues: [starting],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:20:00.000Z',
        status: 'warning',
        issues: [starting],
        runtime: { ...summaryReport.runtime, loadAdmission: healthyLoad },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = (key: number) =>
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="overview" tabRequestKey={key} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    renderDialog(1);
    expect(
      container.textContent?.split('Daemon runtime is still starting.').length -
        1,
    ).toBe(1);

    // A healthy poll must clear it, not leave the cached copy behind.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:30:00.000Z',
        status: 'ok',
        issues: [],
        runtime: { ...summaryReport.runtime, loadAdmission: healthyLoad },
      },
      loading: false,
      error: undefined,
    };
    renderDialog(2);
    expect(container.textContent).not.toContain(
      'Daemon runtime is still starting.',
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe('OK');
  });

  it('feeds the post-recovery slow-routes table from the arbitrated report (#19110 A1)', () => {
    const healthyLoad = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.2,
      eventLoopLagP99Ms: 10,
      sampledAtMs: 1_000,
    };
    const route = (name: string, maxMs: number) => ({
      route: name,
      count: 3,
      maxMs,
      avgMs: Math.round(maxMs / 2),
      slowCount: 3,
      lastSeenAtMs: 1_000,
    });
    // The divergence needs the FULL report to be the fresher one: `report`
    // resolves to the summary whenever it exists, while `overloadReport`
    // arbitrates by timestamp. So the stale summary carries one hotspot and
    // the newer full carries another; the badge already follows the full.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:30:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [route('GET /fresh', 700)] },
        },
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [route('GET /stale', 2400)] },
        },
      },
      loading: false,
      error: undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = (key: number) =>
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="en">
              <DaemonStatusDialog initialTab="metrics" tabRequestKey={key} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    renderDialog(1);
    expect(container.textContent).toContain('GET /fresh');
    expect(container.textContent).not.toContain('GET /stale');

    // An empty arbitrated table clears it rather than restoring the stale row.
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:40:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [] },
        },
      },
      loading: false,
      error: undefined,
    };
    renderDialog(2);
    expect(container.textContent).not.toContain('GET /stale');
    expect(container.textContent).not.toContain('GET /fresh');

    // Third arm: the summary poll is the fresher source — the runtime steady
    // state, since the summary polls every 5s while the full refreshes only on
    // open/manual. `rollupReport` still points at the cached full here, so this
    // arm goes red if the table reads it (or `fullReport ?? report`) instead of
    // `overloadReport`. Keep fullState.report defined: without it the arm
    // collapses into the no-full path where `report` is the summary either way.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:50:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [route('GET /poll-fresh', 400)] },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: {
            series: [],
            slowRoutes: [route('GET /cached-stale', 2400)],
          },
        },
      },
      loading: false,
      error: undefined,
    };
    renderDialog(3);
    expect(container.textContent).toContain('GET /poll-fresh');
    expect(container.textContent).not.toContain('GET /cached-stale');

    // Fourth arm: the `> 0` guard line itself must read the arbitrated source.
    // An empty stale summary must not hide a fresher full report's hotspots;
    // reverting only the guard to `report` keeps the other three arms green
    // (their summaries all carry routes) but hides the table here.
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-01T09:10:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [] },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...summaryReport,
        detail: 'full',
        generatedAt: '2026-12-01T09:40:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          loadAdmission: healthyLoad,
          metrics: { series: [], slowRoutes: [route('GET /full-only', 900)] },
        },
      },
      loading: false,
      error: undefined,
    };
    renderDialog(4);
    expect(container.textContent).toContain('GET /full-only');
    expect(container.textContent).not.toContain('GET /poll-fresh');
  });

  it('renders DiskSpaceDiagnosticsCard, suppresses duplicate daemon_disk_* issues, copies diagnostics, and clears when fresher summary recovers', async () => {
    const GIB = 1024 ** 3;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const criticalDisk = {
      enabled: true,
      level: 'critical' as const,
      sampledAtMs: Date.parse('2026-12-10T08:00:00.000Z'),
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen', '/home/dev/repo'],
          roles: ['qwen_home', 'workspace'],
          level: 'critical' as const,
          reason: 'bytes',
          freeBytes: 420 * 1024 ** 2,
          totalBytes: 200 * GIB,
          freeRatio: (420 * 1024 ** 2) / (200 * GIB),
          freeInodes: 400_000,
          totalInodes: 2_000_000,
          freeInodeRatio: 0.2,
          warnEnterBytes: 5 * GIB,
          warnExitBytes: 6 * GIB,
          critEnterBytes: 1 * GIB,
          critExitBytes: 1.5 * GIB,
          warnEnterInodes: 50_000,
          warnExitInodes: 60_000,
          critEnterInodes: 10_000,
          critExitInodes: 15_000,
        },
      ],
    };

    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-10T08:00:00.000Z',
        status: 'error',
        issues: [
          {
            code: 'daemon_disk_critical',
            severity: 'error',
            message: 'Disk space critically low on /home/dev (420 MB free).',
          },
        ],
        runtime: {
          ...summaryReport.runtime,
          diskSpace: criticalDisk,
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderView = (key = 1) => {
      act(() => {
        root!.render(
          <StandaloneContext.Provider value>
            <I18nProvider language="zh-CN">
              <DaemonStatusDialog initialTab="overview" tabRequestKey={key} />
            </I18nProvider>
          </StandaloneContext.Provider>,
        );
      });
    };
    renderView(1);

    const card = container.querySelector('[data-daemon-disk-card]');
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-level')).toBe('critical');
    expect(card!.textContent).toContain('磁盘空间诊断');
    expect(card!.textContent).toContain('/home/dev/.qwen');
    expect(card!.textContent).toContain('420 MB');
    expect(card!.textContent).toContain('< 5.0 GB / < 1.0 GB');
    // Raw English issue row is suppressed while the localized card accounts for it.
    expect(container.textContent).not.toContain(
      'Disk space critically low on /home/dev',
    );
    // Toolbar badge reflects critical error status and Runtime card shows Disk space row.
    expect(
      container.querySelector('[role="status"]')?.getAttribute('aria-label'),
    ).toContain('错误');
    expect(container.textContent).toContain('磁盘空间');
    expect(container.textContent).toContain('危急（剩余 420 MB）');

    // Copy diagnostics copies plain text summary.
    const copyBtn = Array.from(card!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制诊断信息'),
    );
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain(
      'Daemon disk space diagnostics (critical)',
    );

    // Fresher summary recovery clears card, stale full issue, and toolbar Error badge.
    fullState = {
      report: {
        ...fullReport,
        generatedAt: '2026-12-10T08:00:00.000Z',
        status: 'error',
        issues: [
          {
            code: 'daemon_disk_critical',
            severity: 'error',
            message: 'Disk space critically low on /home/dev (420 MB free).',
          },
        ],
        runtime: {
          ...fullReport.runtime,
          diskSpace: criticalDisk,
        },
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryReport,
        generatedAt: '2026-12-10T08:01:00.000Z',
        status: 'ok',
        issues: [],
        runtime: {
          ...summaryReport.runtime,
          diskSpace: {
            ...criticalDisk,
            level: 'ok',
            mounts: [
              {
                ...criticalDisk.mounts[0]!,
                level: 'ok',
                reason: null,
                freeBytes: 25 * GIB,
                freeRatio: 25 / 200,
              },
            ],
          },
        },
      },
      loading: false,
      error: undefined,
    };
    renderView(2);
    expect(container.querySelector('[data-daemon-disk-card]')).toBeNull();
    expect(container.textContent).not.toContain(
      'Disk space critically low on /home/dev',
    );
    expect(
      container.querySelector('[role="status"]')?.getAttribute('aria-label'),
    ).toContain('正常');
  });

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

      // Click opens the popover inside the dedicated portal root.
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(
        portalRoot.querySelector('[data-info-hint-popover]'),
      ).not.toBeNull();

      // Escape closes the popover and resets aria-expanded.
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(portalRoot.querySelector('[data-info-hint-popover]')).toBeNull();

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
  });

  it('scrolls the selected tab into view without stealing focus', () => {
    const calls: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoViewStub() {
      calls.push(this);
    };
    try {
      summaryState = {
        report: summaryReport,
        loading: false,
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
      const selected = container.querySelector('#daemon-tab-diagnostics')!;
      expect(calls).toContain(selected);
      expect(document.activeElement).not.toBe(selected);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('marks the help popover hover-only so it cannot block the chart, and keeps click-open interactive', () => {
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
    // React synthesizes onPointerEnter from a bubbling pointerover.
    const enter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(enter, 'pointerType', { value: 'mouse' });
    act(() => {
      trigger.dispatchEvent(enter);
    });
    const hoverPop = document.querySelector('[data-info-hint-popover]')!;
    expect(hoverPop).not.toBeNull();
    expect(hoverPop.hasAttribute('data-info-hint-hover-only')).toBe(true);

    // Clicking promotes it to a pinned-open popover, which stays interactive.
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const clickPop = document.querySelector('[data-info-hint-popover]')!;
    expect(clickPop.hasAttribute('data-info-hint-hover-only')).toBe(false);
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
