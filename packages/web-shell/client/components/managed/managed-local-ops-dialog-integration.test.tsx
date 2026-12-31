// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';
import { StandaloneContext } from '../../config/standalone';
import { persistDaemonToken } from '../../config/daemon';
import { makeDaemonStatusReport } from '../dialogs/daemon-status-test-fixtures';

const statusReload = vi.fn(async () => undefined);
const summaryFixture = makeDaemonStatusReport({
  detail: 'summary',
  status: 'ok',
  issues: [],
});
const fullFixture = makeDaemonStatusReport({
  detail: 'full',
  status: 'ok',
  issues: [],
});
const writeClipboardMock = vi.fn(async () => undefined);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://localhost:4170',
    status: 'connected',
  }),
  useWorkspaceActions: () => ({
    loadUsageDashboard: async () => undefined,
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: async () => undefined,
  }),
  useStatusReport: (options: { detail?: string } = {}) => {
    const report = options.detail === 'full' ? fullFixture : summaryFixture;
    return {
      report,
      data: report,
      loading: false,
      error: undefined,
      reload: statusReload,
    };
  },
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: (...args: unknown[]) => writeClipboardMock(...args),
  warnClipboardWriteFailure: vi.fn(),
}));

vi.mock('../dialogs/RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../dialogs/OAuthSessionCard', () => ({
  OAuthSessionCard: () => null,
}));

const { DaemonStatusDialog } = await import('../dialogs/DaemonStatusDialog');

function makeDegradedOps(): ManagedLocalOpsStatusResponse {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:20.000Z',
    overallStatus: 'error',
    dataDirectory: '/tmp/managed-local',
    runtime: {
      cliVersion: '0.30.6',
      javaVersion: '21.0.12',
      javaSource: 'bundled',
      serverSha256Prefix: 'abcdef012345',
      approvalMode: 'auto-edit',
      modelCount: 2,
      defaultModelId: 'qwen3-coder-plus',
      mcpManifestActive: true,
      hookManifestActive: false,
      totalManagedRssBytes: 640 * 1024 * 1024,
    },
    java: {
      status: 'down',
      ready: false,
      httpStatus: 503,
      pid: 41001,
      pidAlive: true,
      rssBytes: 420 * 1024 * 1024,
      actuatorStatus: 'DOWN',
      components: { readinessState: 'DOWN', db: 'DOWN' },
      componentDetails: { db: 'H2 lock conflict' },
      checkedAt: '2026-12-15T00:00:20.000Z',
      latencyMs: 18,
    },
    harness: {
      status: 'ok',
      state: 'ACCEPTING',
      pollStatus: 'ok',
      pid: 41002,
      pidAlive: true,
      rssBytes: 140 * 1024 * 1024,
      instanceId: 'managed-local',
      startedAt: '2026-12-15T00:00:00.000Z',
      lastPollAt: '2026-12-15T00:00:19.000Z',
      updatedAt: '2026-12-15T00:00:19.000Z',
      stale: false,
      suspension: {
        cleanSuspensions: 3,
        revertedAttempts: 1,
        eligibilityFailures: 0,
        blockedTeardowns: 0,
        openBusyRefusals: 0,
        coldOpens: 2,
        coldOpenTotalMs: 400,
        approvalColdOpens: 0,
        parkRefusalTotal: 0,
      },
    },
    storage: {
      status: 'ok',
      dataDirectoryBytes: 10 * 1024 * 1024,
      dataDirectoryBytesTruncated: false,
      databaseBytes: 6 * 1024 * 1024,
      logsBytes: 512 * 1024,
      backupsBytes: 2 * 1024 * 1024,
      workspacesBytes: 1 * 1024 * 1024,
      runtimeBytes: 32 * 1024,
      diskFreeBytes: 20 * 1024 * 1024 * 1024,
      diskTotalBytes: 100 * 1024 * 1024 * 1024,
      diskUsedPercent: 80,
      backupMeta: {
        lastSuccessfulCliVersion: '0.30.5',
        lastBackupAt: '2026-12-14T10:00:00.000Z',
        lastBackupReason: 'version-upgrade',
        backupCount: 2,
      },
    },
    workers: {
      status: 'ok',
      total: 2,
      alive: 1,
      ready: 1,
      retiring: 0,
      retired: 0,
      stale: 1,
      totalRssBytes: 80 * 1024 * 1024,
      rssSampled: 1,
      truncated: false,
      itemsTruncated: false,
      items: [
        {
          id: 'worker-alive1',
          state: 'READY',
          pid: 51001,
          alive: true,
          sameBoot: true,
          version: 1,
          rssBytes: 80 * 1024 * 1024,
          startedAt: '2026-12-15T00:00:05.000Z',
        },
      ],
    },
    takeover: {
      startedAt: '2026-12-15T00:00:00.000Z',
      uptimeMs: 90_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 0,
      leaseTakeoverActive: false,
      phase: 'steady',
      adoptableWorkers: 1,
    },
    logs: { sources: [] },
    controlPlane: {
      capturedAt: '2026-12-15T00:01:30.000Z',
      sessions: { active: 3, harnessPlaced: 1 },
      turns: { active: 2, actionParked: 1, recoveryBlocked: 1 },
      pendingActions: 1,
      recoveryBlockedHeads: 1,
      claimBacklog: { count: 2, oldestAgeMs: 22_000 },
      jvm: {
        uptimeMs: 90_000,
        heapUsedBytes: 128 * 1024 * 1024,
        heapCommittedBytes: 256 * 1024 * 1024,
        heapMaxBytes: 1024 * 1024 * 1024,
        nonHeapUsedBytes: 48 * 1024 * 1024,
        liveThreads: 42,
        gcCount: 5,
        gcTimeMs: 30,
      },
      dataSource: {
        active: 19,
        idle: 1,
        maxActive: 20,
        waitThreads: 2,
        connectErrors: 1,
      },
    },
  };
}

describe('DaemonStatusDialog managed-local Step 1 integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/managed/local/ops/status')) {
        return new Response(JSON.stringify(makeDegradedOps()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    persistDaemonToken('integration-test-token');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    persistDaemonToken('');
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('elevates toolbar badge, surfaces managed issues with navigation, renders enriched card fields, and includes managed ops in clipboard export', async () => {
    const onManagedLocalOpsSync = vi.fn();
    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider
          value={offlineDaemon().availability}
        >
          <StandaloneContext.Provider value={true}>
            <I18nProvider language="en">
              <DaemonStatusDialog
                onChangeTarget={() => {}}
                managedLocalOpsEnabled={true}
                onManagedLocalOpsSync={onManagedLocalOpsSync}
              />
            </I18nProvider>
          </StandaloneContext.Provider>
        </DaemonAvailabilityContext.Provider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-managed-local-runtime-config="true"]'),
      ).not.toBeNull();
    });

    // P0-1: Toolbar status badge elevates to Error even though legacy report is OK.
    const toolbarBadge = container.querySelector('[role="status"]');
    expect(toolbarBadge?.textContent).toBe('Error');

    // P0-1: Managed issues appear in Issues card with jump buttons.
    expect(
      container.querySelector(
        '[data-daemon-issue-nav="managed_local_java_unhealthy"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-daemon-issue-nav="managed_local_stale_workers"]',
      ),
    ).not.toBeNull();
    expect(onManagedLocalOpsSync).toHaveBeenCalledWith(
      expect.objectContaining({ hidden: false, error: null }),
    );

    // P1: Enriched ManagedLocalOpsCard fields are rendered.
    expect(
      container.querySelector('[data-managed-local-ops-total-rss="true"]')
        ?.textContent,
    ).toContain('640 MiB');
    expect(
      container.querySelector('[data-managed-local-component-detail="db"]')
        ?.textContent,
    ).toContain('H2 lock conflict');
    expect(
      container.querySelector('[data-managed-local-harness-suspension="true"]')
        ?.textContent,
    ).toContain('3 suspended');
    expect(
      container.querySelector(
        '[data-managed-local-harness-suspension-alerts="true"]',
      )?.textContent,
    ).toContain('reverted=1');
    expect(
      container.querySelector('[data-managed-local-backup-meta="true"]')
        ?.textContent,
    ).toContain('2 saved');
    expect(container.textContent).toContain('auto-edit');
    expect(container.textContent).toContain('21.0.12 (bundled)');
    expect(container.textContent).toContain('80.0 MiB');
    expect(
      container.querySelector('[data-managed-local-jvm="true"]')?.textContent,
    ).toContain('128 MiB / 1.0 GiB');
    expect(
      container.querySelector('[data-managed-local-datasource="true"]')
        ?.textContent,
    ).toContain('19 active · 1 idle / 20 max');
    expect(
      container.querySelector('[data-managed-local-datasource-alerts="true"]')
        ?.textContent,
    ).toContain('waitThreads=2, connectErrors=1');
    expect(
      container.querySelector('[data-managed-local-workload="true"]')
        ?.textContent,
    ).toContain('3 active · 1 on Harness');
    expect(
      container.querySelector('[data-managed-local-recovery-alerts="true"]')
        ?.textContent,
    ).toContain('1 turn(s), 1 session head(s)');
    expect(
      container.querySelector('[data-managed-local-claim-backlog-alert="true"]')
        ?.textContent,
    ).toContain('2 waiting (oldest 22s)');
    expect(
      container.querySelector(
        '[data-daemon-issue-nav="managed_local_recovery_blocked"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-daemon-issue-nav="managed_local_claim_backlog"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-daemon-issue-nav="managed_local_datasource_pressure"]',
      ),
    ).not.toBeNull();

    // P0-2: Copy diagnostics includes Local Managed runtime section and issues.
    const copyBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy diagnostics',
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
    });
    expect(writeClipboardMock).toHaveBeenCalledTimes(1);
    const copied = String(writeClipboardMock.mock.calls[0]?.[0] ?? '');
    expect(copied).toContain('Status: error');
    expect(copied).toContain('managed_local_java_unhealthy');
    expect(copied).toContain('Local Managed runtime:');
    expect(copied).toContain('totalManagedRss=640 MiB');
    expect(copied).toContain('Java component detail (db): H2 lock conflict');
    expect(copied).toContain(
      'Harness suspension: clean=3, coldOpens=2 (avg 200ms)',
    );
    expect(copied).toContain('H2 backups: count=2');
    expect(copied).toContain('Control plane workload: sessions=3 active');
    expect(copied).toContain('Java JVM: heap=128 MiB/1.0 GiB');
    expect(copied).toContain('DB pool: active=19/20, idle=1, waitThreads=2');

    // P0-1 navigation: clicking the Managed issue jump button from Metrics tab
    // switches back to Overview and scrolls to [data-daemon-section="managed-local"].
    const metricsTab = container.querySelector<HTMLButtonElement>(
      '#daemon-tab-metrics',
    );
    expect(metricsTab).not.toBeNull();
    await act(async () => {
      metricsTab!.click();
    });
    expect(metricsTab?.getAttribute('aria-selected')).toBe('true');

    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-daemon-issue-nav="managed_local_java_unhealthy"]',
    );
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn!.click();
    });
    expect(
      container
        .querySelector('#daemon-tab-overview')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      container.querySelector('[data-daemon-section="managed-local"]'),
    ).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalled();
  });

  it('renders remote compute nodes through a same-origin trusted proxy and copies a worker-reachable command from the ops dialog', async () => {
    const proxyCalls: Array<{
      url: string;
      authorization: string | null;
      tenant: string | null;
      actor: string | null;
      managementToken: string | null;
    }> = [];
    const proxyFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (url.endsWith('/managed/local/ops/status')) {
          return json({
            ...makeDegradedOps(),
            workerGateway: {
              enabled: true,
              publicUrl: 'http://127.0.0.1:8780',
            },
          });
        }
        if (url.endsWith('/v1/personal-workers/nodes')) {
          proxyCalls.push({
            url,
            authorization: headers.get('Authorization'),
            tenant: headers.get('X-Qwen-Tenant-Id'),
            actor: headers.get('X-Qwen-Actor-Id'),
            managementToken: headers.get('X-Qwen-Management-Token'),
          });
          return json({
            nodes: [
              {
                nodeId: 'node-proxy-1',
                displayName: 'Proxy Host',
                status: 'ACTIVE',
                onlineState: 'ONLINE',
                online: true,
                tokenGeneration: 1,
                protocolVersion: 1,
                clientVersion: '0.31.0',
                platform: 'linux',
                capabilities: [],
                allowedRoots: ['/srv/ops'],
                lastHeartbeatAt: 1_700_000_000_000,
                revokedAt: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                capacity: {
                  cpuCores: 8,
                  memoryFreeBytes: 16 * 1024 * 1024 * 1024,
                  activeSessions: 1,
                  maxSessions: 4,
                },
              },
            ],
          });
        }
        if (url.endsWith('/v1/personal-workers/workspaces')) {
          return json({
            workspaces: [
              {
                workspaceId: 'ws-proxy-1',
                nodeId: 'node-proxy-1',
                canonicalRoot: '/srv/ops/app',
                virtualMountRoot: '/personal/ws-proxy-1',
                aliasPath: '/personal/ws-proxy-1',
                displayName: 'ops-app',
                isolationClass: 'workspace',
              },
            ],
          });
        }
        if (url.endsWith('/v1/personal-workers/enrollment-tokens')) {
          return json({
            pairingId: 'pair-proxy',
            enrollmentToken: 'proxy-token-123',
            displayName: 'Proxy Host',
            expiresAt: Date.now() + 900_000,
          });
        }
        return json({ ok: true });
      },
    );
    vi.stubGlobal('fetch', proxyFetch);

    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider
          value={offlineDaemon().availability}
        >
          <StandaloneContext.Provider value={true}>
            <I18nProvider language="en">
              <DaemonStatusDialog
                onChangeTarget={() => {}}
                managedLocalOpsEnabled={true}
              />
            </I18nProvider>
          </StandaloneContext.Provider>
        </DaemonAvailabilityContext.Provider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="compute-node-row-node-proxy-1"]',
        ),
      ).not.toBeNull();
    });
    expect(
      container.querySelector('[data-testid="compute-node-row-node-proxy-1"]')
        ?.textContent,
    ).toContain('8c');
    expect(
      container.querySelector('[data-testid="bound-external-workspaces"]')
        ?.textContent,
    ).toContain('/srv/ops/app');

    // Browser sends daemon auth to the same-origin trusted proxy only; identity
    // headers and the gateway management token stay server-side.
    expect(proxyCalls.length).toBeGreaterThanOrEqual(1);
    expect(proxyCalls[0]?.url).toBe(
      'http://localhost:4170/v1/personal-workers/nodes',
    );
    expect(proxyCalls[0]?.authorization).toBe('Bearer integration-test-token');
    expect(proxyCalls[0]?.tenant).toBeNull();
    expect(proxyCalls[0]?.actor).toBeNull();
    expect(proxyCalls[0]?.managementToken).toBeNull();

    const pairBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Pair device',
    );
    expect(pairBtn).toBeDefined();
    await act(async () => {
      pairBtn!.click();
    });
    const dialog =
      document.querySelector('[data-testid="worker-pairing-dialog"]') ??
      container.querySelector('[data-testid="worker-pairing-dialog"]');
    expect(dialog).not.toBeNull();
    const rootInput = dialog!.querySelector<HTMLInputElement>(
      '#worker-enrollment-root',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(rootInput, '/srv/ops');
      rootInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(
        Array.from(dialog!.querySelectorAll('button')).some(
          (btn) => btn.textContent?.trim() === 'Generate enrollment token',
        ),
      ).toBe(true);
    });
    const generateBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Generate enrollment token',
    )!;
    await act(async () => {
      generateBtn.click();
    });
    expect(
      dialog!.querySelector('[data-testid="enrollment-command-value"]')
        ?.textContent,
    ).toBe(
      "printf '%s' 'proxy-token-123' | qwen worker connect --server http://127.0.0.1:8780 --root /srv/ops --token-stdin --start",
    );
  });

  it('refetches managed ops during 5s auto-refresh ticks and pauses when auto-refresh is paused', async () => {
    vi.useFakeTimers();
    const opsCalls = () =>
      fetchMock.mock.calls.filter(([input]) =>
        String(input).endsWith('/managed/local/ops/status'),
      ).length;

    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider
          value={offlineDaemon().availability}
        >
          <StandaloneContext.Provider value={true}>
            <I18nProvider language="en">
              <DaemonStatusDialog
                onChangeTarget={() => {}}
                managedLocalOpsEnabled={true}
              />
            </I18nProvider>
          </StandaloneContext.Provider>
        </DaemonAvailabilityContext.Provider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(opsCalls()).toBe(1);

    // P0-3: Auto-refresh interval refetches managed local ops in sync.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(opsCalls()).toBe(2);

    // Pausing auto-refresh stops further polling.
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-daemon-toggle-auto-refresh="true"]',
    );
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn!.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(opsCalls()).toBe(2);
  });
});
