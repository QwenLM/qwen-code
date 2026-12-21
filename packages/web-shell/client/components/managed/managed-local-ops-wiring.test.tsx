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
const summaryFixture = makeDaemonStatusReport({ detail: 'summary' });
const fullFixture = makeDaemonStatusReport({ detail: 'full' });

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

vi.mock('../dialogs/RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../dialogs/OAuthSessionCard', () => ({
  OAuthSessionCard: () => null,
}));

const { DaemonStatusDialog } = await import('../dialogs/DaemonStatusDialog');

function makeOpsStatus(): ManagedLocalOpsStatusResponse {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:20.000Z',
    overallStatus: 'ok',
    dataDirectory: '/tmp/managed-local',
    java: {
      status: 'up',
      ready: true,
      httpStatus: 200,
      pid: 41001,
      pidAlive: true,
      actuatorStatus: 'UP',
      components: { readinessState: 'UP', db: 'UP', harnessContract: 'UP' },
      checkedAt: '2026-12-15T00:00:20.000Z',
      latencyMs: 12,
    },
    harness: {
      status: 'ok',
      state: 'ACCEPTING',
      pollStatus: 'ok',
      pid: 41002,
      pidAlive: true,
      instanceId: 'managed-local',
      startedAt: '2026-12-15T00:00:00.000Z',
      lastPollAt: '2026-12-15T00:00:19.000Z',
      updatedAt: '2026-12-15T00:00:19.000Z',
      stale: false,
    },
    storage: {
      status: 'ok',
      dataDirectoryBytes: 4096,
      dataDirectoryBytesTruncated: false,
      databaseBytes: 2048,
      logsBytes: 512,
      diskFreeBytes: 1024 * 1024,
      diskTotalBytes: 2 * 1024 * 1024,
      diskUsedPercent: 50,
    },
    workers: {
      status: 'ok',
      total: 0,
      alive: 0,
      ready: 0,
      retiring: 0,
      retired: 0,
      stale: 0,
      truncated: false,
      itemsTruncated: false,
      items: [],
    },
    takeover: {
      startedAt: '2026-12-15T00:00:00.000Z',
      uptimeMs: 20_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 0,
      leaseTakeoverActive: false,
      phase: 'steady',
      adoptableWorkers: 0,
    },
    logs: {
      sources: [
        {
          source: 'server',
          available: true,
          sizeBytes: 512,
          updatedAt: '2026-12-15T00:00:19.000Z',
        },
        {
          source: 'harness',
          available: true,
          sizeBytes: 256,
          updatedAt: '2026-12-15T00:00:19.000Z',
        },
      ],
    },
  };
}

const createFetchMock = () =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/managed/local/ops/status')) {
      return new Response(JSON.stringify(makeOpsStatus()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

describe('DaemonStatusDialog managed-local ops wiring', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof createFetchMock>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = createFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    persistDaemonToken('wiring-test-token');
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    persistDaemonToken('');
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    document
      .querySelectorAll('meta[name="qwen-managed-app"]')
      .forEach((node) => node.remove());
  });

  const renderDialog = async (managedLocalOpsEnabled?: boolean) => {
    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider
          value={offlineDaemon().availability}
        >
          <StandaloneContext.Provider value={true}>
            <I18nProvider language="en">
              <DaemonStatusDialog
                onChangeTarget={() => {}}
                managedLocalOpsEnabled={managedLocalOpsEnabled}
              />
            </I18nProvider>
          </StandaloneContext.Provider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
  };

  const statusCalls = () =>
    fetchMock.mock.calls.filter(([input]) =>
      String(input).endsWith('/managed/local/ops/status'),
    ).length;

  it('mounts the card only when enabled and refetches status when the dialog refresh button is clicked', async () => {
    await renderDialog(false);
    await vi.waitFor(() => {
      expect(
        container.querySelector('#daemon-tabpanel-overview'),
      ).not.toBeNull();
    });
    expect(
      container.querySelector('[data-managed-local-ops="true"]'),
    ).toBeNull();
    expect(statusCalls()).toBe(0);

    await renderDialog(true);
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-managed-local-ops="true"]'),
      ).not.toBeNull();
    });
    expect(statusCalls()).toBe(1);

    const refreshBtn = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Refresh',
    );
    expect(refreshBtn).toBeDefined();
    await act(async () => {
      refreshBtn!.click();
    });
    await vi.waitFor(() => {
      expect(statusCalls()).toBeGreaterThanOrEqual(2);
    });
  });

  it('defaults to the qwen-managed-app meta gate when managedLocalOpsEnabled is omitted', async () => {
    await renderDialog(undefined);
    await vi.waitFor(() => {
      expect(
        container.querySelector('#daemon-tabpanel-overview'),
      ).not.toBeNull();
    });
    expect(
      container.querySelector('[data-managed-local-ops="true"]'),
    ).toBeNull();

    const meta = document.createElement('meta');
    meta.name = 'qwen-managed-app';
    meta.content = 'true';
    document.head.appendChild(meta);
    await renderDialog(undefined);
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-managed-local-ops="true"]'),
      ).not.toBeNull();
    });
  });
});
