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
import { ManagedLocalOpsCard } from './ManagedLocalOpsCard';

const statusReload = vi.fn(async () => undefined);
const summaryFixture = makeDaemonStatusReport({ detail: 'summary' });
const fullFixture = makeDaemonStatusReport({ detail: 'full' });

let baseUrl = window.location.origin;
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl,
    token: 'wiring-test-token',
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
  vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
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
    baseUrl = window.location.origin;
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

  const auditToggle = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Access log',
    );
  const click = async (button: HTMLElement) =>
    act(async () => {
      button.click();
    });

  it.each([false, true])(
    'loads access records on demand from the active daemon (managed: %s)',
    async (managed) => {
      await renderDialog(managed);
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith('/daemon/audit'),
        ),
      ).toBe(false);
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await click(auditToggle()!);
      const [url, init] = fetchMock.mock.calls.at(-1)!;
      expect(String(url)).toBe(`${baseUrl}/daemon/audit`);
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer wiring-test-token',
      );
      expect(container.textContent).toContain('do not have permission');
      const refresh = Array.from(
        auditToggle()!.closest('section')!.querySelectorAll('button'),
      ).find((b) => b.textContent === 'Refresh')!;
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await click(refresh);
      expect(container.textContent).toContain('Could not load the access log');
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await click(refresh);
      expect(container.textContent).toContain(
        'Access log is unavailable; file logging may be disabled.',
      );
      fetchMock.mockResolvedValueOnce(
        Response.json({ records: [], droppedRecords: 0 }),
      );
      await click(refresh);
      expect(container.textContent).toContain('No results');
    },
  );

  it('labels the overview as all records and keeps rows visible while refreshing', async () => {
    await renderDialog(false);
    const records = [
      {
        timestamp: '2026-12-15T00:00:00Z',
        sourceIp: '192.0.2.9',
        method: 'GET',
        route: '/route-local',
        status: 200,
        auth: 'accepted',
        transport: 'http',
        outcome: 'allowed',
        durationMs: 1,
        remote: false,
      },
      {
        timestamp: '2026-12-15T00:00:01Z',
        sourceIp: '198.51.100.1',
        method: 'GET',
        route: '/route-remote',
        status: 200,
        auth: 'accepted',
        transport: 'http',
        outcome: 'allowed',
        durationMs: 1,
        remote: true,
      },
    ];
    fetchMock.mockResolvedValueOnce(
      Response.json({ records, droppedRecords: 0, active: [] }),
    );
    const toggle = auditToggle()!;
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBeTruthy();
    expect(
      container.querySelector(`#${toggle.getAttribute('aria-controls')}`),
    ).not.toBeNull();
    const panel = toggle.closest('section')!;
    expect(panel.textContent).toContain('By source IP (2) · all records');
    expect(panel.textContent).toContain('Snapshot at');
    const [remote] = panel.querySelectorAll<HTMLElement>('[role="checkbox"]');
    await click(remote!);
    expect(panel.textContent).toContain('By source IP (2) · all records');
    let resolveRefresh!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const refresh = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.textContent === 'Refresh',
    )!;
    await click(refresh);
    expect(panel.textContent).toContain('/route-remote');
    await act(async () => {
      resolveRefresh(Response.json({ records, droppedRecords: 0, active: [] }));
    });
    await vi.waitFor(() =>
      expect(panel.textContent).toContain('/route-remote'),
    );
  });

  it('clamps the page index when a refresh returns fewer matching rows', async () => {
    await renderDialog(false);
    const makeRecords = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        timestamp: '2026-12-15T00:00:00Z',
        sourceIp: '198.51.100.1',
        method: 'GET',
        route: `/route-${i}`,
        status: 200,
        auth: 'accepted',
        transport: 'http',
        outcome: 'allowed',
        durationMs: 1,
        remote: true,
      }));
    fetchMock.mockResolvedValueOnce(
      Response.json({
        records: makeRecords(15),
        droppedRecords: 0,
        active: [],
      }),
    );
    const toggle = auditToggle()!;
    await click(toggle);
    const panel = toggle.closest('section')!;
    const next = () =>
      Array.from(panel.querySelectorAll('button')).find(
        (b) => b.textContent === 'Next page',
      )!;
    await click(next());
    expect(panel.textContent).toContain('2 / 2');
    expect(panel.querySelectorAll('ol li')).toHaveLength(5);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        records: makeRecords(8),
        droppedRecords: 0,
        active: [],
      }),
    );
    const refresh = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.textContent === 'Refresh',
    )!;
    await click(refresh);
    await vi.waitFor(() =>
      expect(panel.querySelectorAll('ol li')).toHaveLength(8),
    );
    expect(panel.textContent).toContain('/route-7');
  });

  it('summarizes requests without WS closes and includes active-only IPs and alerts', async () => {
    await renderDialog(false);
    const timestamp = '2026-12-15T00:00:00Z';
    const sourceIp = '192.0.2.3';
    const connection = {
      sourceIp,
      remote: true,
      startedAt: timestamp,
      transport: 'sse',
    };
    const record = {
      sourceIp,
      timestamp,
      method: 'GET',
      route: '/acp',
      transport: 'websocket',
      remote: true,
      durationMs: 1,
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({
        droppedRecords: 0,
        active: [
          connection,
          { ...connection, transport: 'websocket' },
          { ...connection, sourceIp: '127.0.0.1', remote: false },
        ],
        alerts: [{ kind: 'auth_failures', sourceIp, timestamp }],
        records: [
          { ...record, outcome: 'closed', timestamp: '2026-12-16T00:00:00Z' },
          { ...record, outcome: 'closed', sourceIp: '192.0.2.4' },
          { ...record, outcome: 'rejected', auth: 'rejected' },
          { ...record, outcome: 'opened', timestamp: '2026-12-14T00:00:00Z' },
        ],
      }),
    );
    await click(auditToggle()!);
    const panel = auditToggle()!.closest('section')!;
    expect(
      panel.querySelector('aside[role="status"]')?.getAttribute('aria-label'),
    ).toBe('Local daemon alerts');
    expect(panel.textContent).toContain('5+ auth failures in 60 seconds');
    expect(panel.textContent).toContain(
      'Remote IPs online: 1 · SSE: 2 · WS: 1',
    );
    const rows = Array.from(panel.querySelectorAll('tbody tr'), (row) =>
      Array.from(row.children, (cell) => cell.textContent),
    );
    expect(rows).toEqual([
      [
        sourceIp,
        '1',
        '1',
        new Date('2026-12-14T00:00:00Z').toLocaleString('en'),
        new Date('2026-12-16T00:00:00Z').toLocaleString('en'),
        '2',
        '1',
      ],
      ['127.0.0.1', '1', '0', '—', '—', '0', '0'],
      [
        '192.0.2.4',
        '0',
        '0',
        new Date(timestamp).toLocaleString('en'),
        new Date(timestamp).toLocaleString('en'),
        '0',
        '0',
      ],
    ]);
  });

  it('pages and filters the snapshot locally, clearing it on daemon changes', async () => {
    await renderDialog(false);
    const records = Array.from({ length: 11 }, (_, i) => ({
      timestamp: '2026-12-15T00:00:00Z',
      sourceIp: `192.0.2.${i}`,
      method: 'GET',
      route: `/route-${i}`,
      status: 403,
      auth: i === 1 ? 'rejected' : 'accepted',
      transport: 'http',
      outcome: 'complete',
      durationMs: 2,
      remote: i !== 0,
    }));
    fetchMock.mockResolvedValueOnce(
      Response.json({ records, droppedRecords: 3 }),
    );
    await click(auditToggle()!);
    const panel = auditToggle()!.closest('section')!;
    expect(panel.textContent).toContain('Dropped records: 3');
    expect(panel.textContent).not.toContain('/route-10');
    await click(
      Array.from(panel.querySelectorAll('button')).find(
        (b) => b.textContent === 'Next page',
      )!,
    );
    expect(panel.textContent).toContain('/route-10');
    const [remote, rejected] =
      panel.querySelectorAll<HTMLElement>('[role="checkbox"]');
    await click(remote!);
    expect(panel.textContent).not.toContain('/route-0');
    expect(panel.querySelectorAll('li')).toHaveLength(10);
    await click(rejected!);
    expect(panel.querySelectorAll('li')).toHaveLength(1);
    expect(panel.textContent).toContain('/route-1');
    const input = panel.querySelector('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '192.0.2.10');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(panel.textContent).toContain('No results');
    await click(rejected!);
    expect(panel.textContent).toContain('/route-10');
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/daemon/audit'),
      ),
    ).toHaveLength(1);
    baseUrl = 'http://127.0.0.1:4180';
    await renderDialog(false);
    expect(auditToggle()).toBeUndefined();
    expect(container.textContent).not.toContain('/route-10');
    baseUrl = 'https://external.example';
    await renderDialog(false);
    expect(auditToggle()).toBeUndefined();
  });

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

  it('resumes standalone fleet polling when paused and local ops status disappears', async () => {
    vi.useFakeTimers();
    try {
      let statusCalls = 0;
      let nodeReads = 0;
      let available = true;
      const request = vi.fn(async (path: string) => {
        if (path === '/managed/local/ops/status') {
          statusCalls++;
          return available
            ? Response.json(makeOpsStatus())
            : new Response(null, { status: 404 });
        }
        if (path === '/v1/personal-workers/nodes') {
          nodeReads++;
          return Response.json({
            nodes: [{ nodeId: 'ci', fleet: { enabled: true } }],
          });
        }
        return new Response(null, { status: 404 });
      });
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedLocalOpsCard request={request} standalone />
          </I18nProvider>,
        );
      });
      expect(statusCalls).toBe(1);
      expect(nodeReads).toBe(1);
      const pause = container.querySelector<HTMLButtonElement>(
        '[data-managed-local-pause-toggle="true"]',
      )!;
      await act(async () => {
        pause.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(nodeReads).toBe(1);
      available = false;
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-managed-local-ops-refresh="true"]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-managed-local-pause-toggle="true"]'),
      ).toBeNull();
      expect(container.textContent).toContain('GitHub Actions');
      const before = nodeReads;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(nodeReads).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
