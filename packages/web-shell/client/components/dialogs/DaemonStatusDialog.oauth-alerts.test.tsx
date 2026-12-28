/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeReport(
  detail: 'summary' | 'full',
  issues: DaemonStatusReport['issues'],
): DaemonStatusReport {
  return {
    v: 1,
    detail,
    generatedAt: '2026-12-25T10:00:00.000Z',
    status: issues.length > 0 ? 'warning' : 'ok',
    issues,
    daemon: {
      pid: 4242,
      uptimeMs: 60_000,
      mode: 'http-bridge',
      workspaceCwd: '/work/demo',
      qwenCodeVersion: '0.31.1',
    },
    security: {
      tokenConfigured: false,
      requireAuth: true,
      loopbackBind: false,
      allowOriginConfigured: false,
      allowOriginMode: 'default',
      sessionShellCommandEnabled: false,
      oauthEnabled: true,
      canAcknowledgeOAuthAlerts: true,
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
      sessions: { active: 1 },
      permissions: { pending: 0, policy: 'default' },
      channel: { live: true },
      channelWorker: { enabled: false, state: 'disabled', channels: [] },
      transport: {
        restSseActive: 0,
        acp: {
          enabled: true,
          connections: 1,
          connectionStreams: 1,
          sessionStreams: 1,
          sseStreams: 0,
          wsStreams: 1,
          pendingClientRequests: 0,
        },
      },
      rateLimit: {
        enabled: false,
        rejectedSinceStart: { prompt: 0, mutation: 0, read: 0 },
      },
      process: {
        rss: 100 * 1024 * 1024,
        heapTotal: 50 * 1024 * 1024,
        heapUsed: 30 * 1024 * 1024,
      },
    },
  };
}

const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
let summaryReportState = makeReport('summary', []);
let fullReportState = makeReport('full', []);

const workspaceState = {
  baseUrl: 'http://localhost:4170',
  token: 'test-token' as string | undefined,
  status: 'connected' as const,
};

const oauthSessionCardProps: Array<{ showAlerts?: boolean }> = [];

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => ({
    loadUsageDashboard: vi.fn(async () => undefined),
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { detail?: string } = {}) =>
    options.detail === 'full'
      ? {
          report: fullReportState,
          data: fullReportState,
          loading: false,
          error: undefined,
          reload: fullReload,
        }
      : {
          report: summaryReportState,
          data: summaryReportState,
          loading: false,
          error: undefined,
          reload: summaryReload,
        },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../OAuthSessionCard', () => ({
  OAuthSessionCard: (props: { showAlerts?: boolean }) => {
    oauthSessionCardProps.push(props);
    return null;
  },
}));

const { DaemonConnectionsSettings, DaemonStatusDialog } = await import(
  './DaemonStatusDialog'
);
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(connectionsOnly = false): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          {connectionsOnly ? (
            <DaemonConnectionsSettings />
          ) : (
            <DaemonStatusDialog />
          )}
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

beforeEach(() => {
  oauthSessionCardProps.length = 0;
  summaryReload.mockReset();
  summaryReload.mockImplementation(async () => undefined);
  fullReload.mockReset();
  fullReload.mockImplementation(async () => undefined);
  workspaceState.baseUrl = 'http://localhost:4170';
  workspaceState.token = 'test-token';
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('DaemonStatusDialog OAuth security alerts', () => {
  it('renders log navigation and inline acknowledge for OAuth alerts, sends POST /auth/oauth/alerts/ack, and suppresses duplicate card alerts in overview', async () => {
    const oauthIssues = [
      {
        code: 'oauth_unauthorized_attempt',
        severity: 'warning' as const,
        message:
          '2 unauthorized OAuth sign-in attempt(s) blocked (providers: dingtalk). Check the daemon log for details.',
      },
      {
        code: 'rate_limit_hits',
        severity: 'warning' as const,
        message:
          '3 request(s) have been rejected by rate limiting since start.',
      },
    ];
    summaryReportState = makeReport('summary', oauthIssues);
    fullReportState = makeReport('full', oauthIssues);

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            acknowledgedAt: 1_700_000_000_000,
            alerts: { alerts: [], acknowledgedAt: 1_700_000_000_000 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    mount(false);

    // Overview passes showAlerts={false} so OAuth alerts are not duplicated.
    expect(oauthSessionCardProps.some((p) => p.showAlerts === false)).toBe(
      true,
    );

    // Non-OAuth issue gets no OAuth ack button.
    expect(
      container!.querySelector('[data-daemon-oauth-ack="rate_limit_hits"]'),
    ).toBeNull();

    // OAuth issue gets both log navigation and inline acknowledge.
    const navBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="oauth_unauthorized_attempt"]',
    );
    const ackBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-oauth-ack="oauth_unauthorized_attempt"]',
    );
    expect(navBtn).not.toBeNull();
    expect(ackBtn).not.toBeNull();

    await act(async () => {
      ackBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const ackCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/auth/oauth/alerts/ack'),
    );
    expect(ackCall).toBeTruthy();
    const [, init] = ackCall as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      code: 'oauth_unauthorized_attempt',
    });
    expect(summaryReload).toHaveBeenCalled();
    expect(fullReload).toHaveBeenCalled();
  });

  it('keeps log navigation but offers no acknowledgement on a secondary connection', () => {
    const issues = [
      {
        code: 'oauth_provider_error',
        severity: 'warning' as const,
        message: 'Provider error',
      },
    ];
    summaryReportState = makeReport('summary', issues);
    fullReportState = makeReport('full', issues);
    summaryReportState.security.canAcknowledgeOAuthAlerts = false;
    fullReportState.security.canAcknowledgeOAuthAlerts = false;
    mount();
    expect(container!.textContent).toContain('Provider error');
    expect(container!.querySelector('[data-daemon-issue-nav]')).not.toBeNull();
    expect(container!.querySelector('[data-daemon-oauth-ack]')).toBeNull();
    expect(container!.textContent).toContain('primary daemon connection');
  });

  it('shows inline error feedback when acknowledging an OAuth alert fails', async () => {
    const oauthIssues = [
      {
        code: 'oauth_provider_error',
        severity: 'warning' as const,
        message:
          '1 upstream OAuth provider error(s) occurred (providers: github). Check the daemon log for details.',
      },
    ];
    summaryReportState = makeReport('summary', oauthIssues);
    fullReportState = makeReport('full', oauthIssues);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'Server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    mount(false);
    const ackBtn = container!.querySelector<HTMLButtonElement>(
      '[data-daemon-oauth-ack="oauth_provider_error"]',
    );
    expect(ackBtn).not.toBeNull();

    await act(async () => {
      ackBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not acknowledge alert.',
    );
    expect(summaryReload).not.toHaveBeenCalled();
  });

  it('keeps OAuthSessionCard default alerts enabled in connectionsOnly mode', () => {
    mount(true);
    expect(oauthSessionCardProps.length).toBeGreaterThan(0);
    expect(oauthSessionCardProps.every((p) => p.showAlerts !== false)).toBe(
      true,
    );
  });
});
