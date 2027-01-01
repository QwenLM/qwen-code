// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  ManagedLocalOpsCard,
  type ManagedLocalOpsLogsPayload,
  type ManagedLocalOpsStatus,
} from './ManagedLocalOpsCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: '', token: 'test-token' }),
}));

function makeStatus(
  overrides: Partial<ManagedLocalOpsStatus> = {},
): ManagedLocalOpsStatus {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:20.000Z',
    overallStatus: 'ok',
    dataDirectory: '/home/tester/.qwen/managed-local',
    java: {
      status: 'up',
      ready: true,
      httpStatus: 200,
      pid: 41001,
      pidAlive: true,
      actuatorStatus: 'UP',
      components: {
        readinessState: 'UP',
        db: 'UP',
        harnessContract: 'UP',
      },
      checkedAt: '2026-12-15T00:00:20.000Z',
      latencyMs: 14,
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
      dataDirectoryBytes: 18 * 1024 * 1024,
      dataDirectoryBytesTruncated: false,
      databaseBytes: 12 * 1024 * 1024,
      logsBytes: 512 * 1024,
      diskFreeBytes: 42 * 1024 * 1024 * 1024,
      diskTotalBytes: 100 * 1024 * 1024 * 1024,
      diskUsedPercent: 58,
    },
    workers: {
      status: 'ok',
      total: 3,
      alive: 2,
      ready: 2,
      retiring: 0,
      retired: 1,
      stale: 0,
      truncated: false,
      itemsTruncated: false,
      items: [
        {
          id: 'abcdef012345',
          state: 'READY',
          pid: 51001,
          alive: true,
          sameBoot: true,
          version: 1,
        },
        {
          id: 'fedcba987654',
          state: 'RETIRED',
          pid: 0,
          alive: false,
          sameBoot: true,
          version: 1,
        },
      ],
    },
    takeover: {
      startedAt: '2026-12-15T00:00:00.000Z',
      uptimeMs: 20_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 40_000,
      leaseTakeoverActive: true,
      phase: 'settling',
      adoptableWorkers: 2,
    },
    logs: {
      sources: [
        {
          source: 'server',
          available: true,
          sizeBytes: 24_576,
          updatedAt: '2026-12-15T00:00:19.000Z',
        },
        {
          source: 'harness',
          available: true,
          sizeBytes: 8_192,
          updatedAt: '2026-12-15T00:00:19.000Z',
        },
      ],
    },
    ...overrides,
  };
}

function makeLogsPayload(
  source: 'server' | 'harness',
): ManagedLocalOpsLogsPayload {
  return {
    schemaVersion: 1,
    source,
    tailLines: 200,
    maxTailLines: 1000,
    maxBytes: 262_144,
    sizeBytes: source === 'server' ? 24_576 : 8_192,
    truncatedByBytes: false,
    truncatedByLines: false,
    redactedLines: 1,
    updatedAt: '2026-12-15T00:00:19.000Z',
    lines: [
      `[${source}] boot complete`,
      `[${source}] Authorization: Bearer <redacted>`,
    ],
  };
}

describe('ManagedLocalOpsCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders Java/Harness health, storage, workers, live lease takeover countdown, and fetches logs on demand', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:20.000Z'));

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const requestedPaths: string[] = [];
    const request = vi.fn(async (reqPath: string) => {
      requestedPaths.push(reqPath);
      if (reqPath === '/managed/local/ops/status') {
        return new Response(JSON.stringify(makeStatus()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (reqPath === '/managed/local/ops/logs?source=server&tailLines=200') {
        return new Response(JSON.stringify(makeLogsPayload('server')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (reqPath === '/managed/local/ops/logs?source=harness&tailLines=200') {
        return new Response(JSON.stringify(makeLogsPayload('harness')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });

    // Logs are strictly on-demand.
    expect(requestedPaths).toEqual([
      '/managed/local/ops/status',
      '/managed/local/worker',
    ]);
    expect(container.textContent).toContain('Local Managed runtime');
    expect(container.textContent).toContain('Ready (UP)');
    expect(container.textContent).toContain('ACCEPTING');
    expect(container.textContent).toContain('abcdef012345');
    expect(
      container.querySelector('[data-managed-local-ops-takeover="settling"]')
        ?.textContent,
    ).toContain('40s remaining');

    // Advance 3 seconds and verify client-side takeover countdown ticks down.
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(
      container.querySelector('[data-managed-local-ops-takeover="settling"]')
        ?.textContent,
    ).toContain('37s remaining');

    // Click Load logs -> fetches server.log and displays sanitized lines.
    const fetchBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-fetch="true"]',
    );
    expect(fetchBtn).not.toBeNull();
    await act(async () => {
      fetchBtn!.click();
    });
    expect(requestedPaths).toContain(
      '/managed/local/ops/logs?source=server&tailLines=200',
    );
    const logPre = container.querySelector(
      '[data-managed-local-log-output="true"]',
    );
    expect(logPre?.getAttribute('dir')).toBe('ltr');
    expect(logPre?.textContent).toContain('[server] boot complete');
    expect(logPre?.textContent).toContain('Bearer <redacted>');
    expect(
      container.querySelector('[data-managed-local-log-redacted="1"]'),
    ).not.toBeNull();

    const serverSourceBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-source="server"]',
    );
    const harnessSourceBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-source="harness"]',
    );
    expect(serverSourceBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(harnessSourceBtn?.getAttribute('aria-pressed')).toBe('false');

    // Copy button writes sanitized lines to clipboard.
    const copyBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-copy="true"]',
    );
    await act(async () => {
      copyBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith(
      '[server] boot complete\n[server] Authorization: Bearer <redacted>',
    );

    // Switching log source while open fetches harness.log immediately.
    await act(async () => {
      harnessSourceBtn!.click();
    });
    expect(requestedPaths).toContain(
      '/managed/local/ops/logs?source=harness&tailLines=200',
    );
    expect(
      container.querySelector('[data-managed-local-log-output="true"]')
        ?.textContent,
    ).toContain('[harness] boot complete');
    expect(serverSourceBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(harnessSourceBtn?.getAttribute('aria-pressed')).toBe('true');
  });

  it('clears the previous source payload when fetching another source fails', async () => {
    const request = vi.fn(async (reqPath: string) => {
      if (reqPath === '/managed/local/ops/status') {
        return new Response(JSON.stringify(makeStatus()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (reqPath === '/managed/local/ops/logs?source=server&tailLines=200') {
        return new Response(JSON.stringify(makeLogsPayload('server')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (reqPath === '/managed/local/ops/logs?source=harness&tailLines=200') {
        return new Response(JSON.stringify({ error: 'log_read_failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    const fetchBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-fetch="true"]',
    );
    await act(async () => {
      fetchBtn!.click();
    });
    expect(
      container.querySelector('[data-managed-local-log-output="true"]')
        ?.textContent,
    ).toContain('[server] boot complete');

    const harnessBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-log-source="harness"]',
    );
    await act(async () => {
      harnessBtn!.click();
    });
    expect(container.textContent).toContain('Failed to load logs');
    expect(container.textContent).toContain('log_read_failed');
    expect(
      container.querySelector('[data-managed-local-log-output="true"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('[server] boot complete');
  });

  it('refetches when the refreshKey prop advances', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(makeStatus()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} refreshKey={0} />
        </I18nProvider>,
      );
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      2,
      '/managed/local/worker',
      expect.anything(),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} refreshKey={1} />
        </I18nProvider>,
      );
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith(
      '/managed/local/ops/status',
      expect.anything(),
    );
  });

  it('discloses partial storage walks and bounded worker scans', async () => {
    const partial = makeStatus({
      storage: {
        ...makeStatus().storage,
        dataDirectoryBytesTruncated: true,
      },
      workers: {
        ...makeStatus().workers,
        truncated: true,
      },
    });
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(partial), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-managed-local-storage-partial="true"]')
        ?.textContent,
    ).toContain('Partial');
    expect(
      container.querySelector('[data-managed-local-workers-truncated="true"]')
        ?.textContent,
    ).toContain('256');
  });

  it('uses theme-distinct secondary surfaces and LTR isolation in the stylesheet', () => {
    const css = readFileSync(
      resolve(__dirname, 'ManagedLocalOpsCard.module.css'),
      'utf8',
    );
    const block = (selector: string) => {
      const start = css.indexOf(selector);
      expect(start).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf('}', start) + 1);
    };
    for (const selector of [
      '.subcard {',
      '.workerChip {',
      '.logPre {',
      '.button:hover:not(:disabled) {',
    ]) {
      const body = block(selector);
      expect(body).toContain('--secondary');
      expect(body).not.toContain('--muted');
    }
    const logPre = block('.logPre {');
    expect(logPre).toContain('direction: ltr');
    expect(logPre).toContain('unicode-bidi: isolate');
    expect(logPre).toContain('text-align: left');
  });

  it('lets every ancestor of the log pane shrink so a long line scrolls inside the pane', () => {
    const css = readFileSync(
      resolve(__dirname, 'ManagedLocalOpsCard.module.css'),
      'utf8',
    );
    const block = (selector: string) => {
      const start = css.indexOf(selector);
      expect(start).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf('}', start) + 1);
    };
    // `.logPre` is a scroll container, but a flex/grid item defaults to
    // min-width:auto, so one long log line widens the dialog instead.
    for (const selector of ['.panel {', '.logsSection {', '.subcard {']) {
      expect(block(selector)).toContain('min-width: 0');
    }
    expect(block('.logPre {')).toContain('overflow: auto');
    expect(block('.logPre {')).toContain('white-space: pre');
  });

  it('hides cleanly when the daemon returns 404 for /managed/local/ops/status', async () => {
    const request = vi.fn(
      async () => new Response('not found', { status: 404 }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-managed-local-ops="true"]'),
    ).toBeNull();
  });

  it('keeps a standalone runner reachable if ops status is unsupported', async () => {
    const request = vi.fn(async (path: string) =>
      path === '/v1/personal-workers/nodes'
        ? Response.json({ nodes: [{ nodeId: 'ci', fleet: { enabled: true } }] })
        : new Response(null, { status: 404 }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} standalone />
        </I18nProvider>,
      );
    });
    expect(request.mock.calls.map(([path]) => path)).toContain(
      '/managed/local/ops/status',
    );
    expect(
      container.querySelector('[data-managed-local-ops="true"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Drain runner');
  });

  it('renders localized Simplified Chinese copy cleanly', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(makeStatus()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('本地 Managed 运行态运维');
    expect(container.textContent).toContain('持久化 Worker 与租约接管');
    expect(container.textContent).toContain('脱敏尾部日志');
  });

  it('surfaces per-section sanitized errors instead of empty placeholders when degraded', async () => {
    const degraded = makeStatus({
      overallStatus: 'degraded',
      harness: {
        status: 'unavailable',
        state: null,
        pollStatus: null,
        pid: null,
        pidAlive: null,
        instanceId: null,
        startedAt: null,
        lastPollAt: null,
        updatedAt: null,
        stale: false,
        error: 'harness_health_missing',
      },
      storage: {
        status: 'unavailable',
        dataDirectoryBytes: null,
        dataDirectoryBytesTruncated: false,
        databaseBytes: null,
        logsBytes: null,
        diskFreeBytes: null,
        diskTotalBytes: null,
        diskUsedPercent: null,
        error: 'data_directory_symlink_refused',
      },
      workers: {
        status: 'unavailable',
        total: 0,
        alive: 0,
        ready: 0,
        retiring: 0,
        retired: 0,
        stale: 0,
        truncated: false,
        itemsTruncated: false,
        items: [],
        error: 'runtime_directory_symlink_refused',
      },
    });
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(degraded), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('harness_health_missing');
    expect(container.textContent).toContain('data_directory_symlink_refused');
    expect(container.textContent).toContain(
      'runtime_directory_symlink_refused',
    );
    expect(container.textContent).not.toContain(
      'No persisted durable workers recorded yet.',
    );
  });

  it('renders MySQL target instead of H2 database size when databaseEngine is mysql', async () => {
    const mysqlStatus = makeStatus({
      storage: {
        status: 'ok',
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        dataDirectoryBytes: 2 * 1024 * 1024,
        dataDirectoryBytesTruncated: false,
        databaseBytes: null,
        logsBytes: 512 * 1024,
        backupsBytes: 0,
        workspacesBytes: 0,
        runtimeBytes: 0,
        backupMeta: { backupCount: 0, lastSuccessfulCliVersion: '0.30.6-test' },
        diskFreeBytes: 42 * 1024 * 1024 * 1024,
        diskTotalBytes: 100 * 1024 * 1024 * 1024,
        diskUsedPercent: 58,
      },
    });
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify(mysqlStatus), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('MySQL storage');
    expect(container.textContent).toContain('Database');
    expect(container.textContent).toContain(
      'MySQL (mysql://127.0.0.1:3306/qwen_managed_agent)',
    );
    expect(container.textContent).not.toContain('H2 database');
    expect(container.textContent).not.toContain('H2 storage');
    expect(container.textContent).not.toContain('H2 backups');
    expect(container.textContent).not.toContain('Last H2 backup');
  });

  it('honors an externally supplied controller on both the injected-request and daemon paths', async () => {
    const externalStatus = makeStatus({
      dataDirectory: '/external/controller/managed-local',
      java: { ...makeStatus().java, pid: 987654 },
    });
    const refresh = vi.fn();
    const controller = {
      status: externalStatus,
      loadedAt: Date.parse('2026-12-15T00:00:20.000Z'),
      loading: false,
      error: null,
      hidden: false,
      refresh,
    };

    // Injected-request path (pure Managed gateway sidebar): the shared
    // controller must win over an internal fetch of the injected requester.
    const injected = vi.fn(
      async () =>
        new Response(JSON.stringify(makeStatus()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={injected} controller={controller} />
        </I18nProvider>,
      );
    });
    expect(injected).toHaveBeenCalledExactlyOnceWith(
      '/managed/local/worker',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(container.textContent).toContain('987654');
    expect(container.textContent).toContain(
      '/external/controller/managed-local',
    );

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    // Daemon path (embedded status dialog): the shared controller must also
    // suppress the internal daemon REST fetch.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ paired: false, running: false, enabled: false }),
      );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard controller={controller} />
        </I18nProvider>,
      );
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/managed\/local\/worker$/);
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer test-token',
    );
    fetchSpy.mockResolvedValueOnce(Response.json({ items: [] }));
    const resources = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Runtime resources',
    );
    await act(async () => resources!.click());
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [resourcesUrl, resourcesInit] = fetchSpy.mock.calls[1];
    expect(String(resourcesUrl)).toMatch(/\/managed\/local\/resources$/);
    expect(new Headers(resourcesInit?.headers).get('Authorization')).toBe(
      'Bearer test-token',
    );
    expect(container.textContent).toContain('No runtime resources yet');
    const panel = container.querySelector('[data-managed-local-ops]');
    expect(panel?.getAttribute('data-view')).toBe('resources');
    expect(resources!.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-resources-open] input')).toBeNull();
    await act(async () => resources!.click());
    expect(panel?.hasAttribute('data-view')).toBe(false);
    expect(resources!.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-resources-open]')).toBeNull();
    expect(container.textContent).toContain('Pair this machine');
    expect(container.textContent).toContain('987654');
    expect(container.textContent).toContain(
      '/external/controller/managed-local',
    );
  });

  it('supports standalone auto-refresh with Pause/Resume, visibility gate, derived Issues summary, and redacted Copy diagnostics', async () => {
    vi.useFakeTimers();
    const clipboardSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardSpy },
    });
    const originalHidden = Object.getOwnPropertyDescriptor(
      Document.prototype,
      'hidden',
    );
    let docHidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => docHidden,
    });

    try {
      let fetchCalls = 0;
      const degradedPayload = makeStatus({
        overallStatus: 'degraded',
        java: {
          ...makeStatus().java,
          status: 'down',
          ready: false,
          actuatorStatus: 'DOWN',
          components: { readinessState: 'DOWN', db: 'DOWN' },
          error: 'token=super-secret-value failed',
        },
        controlPlane: {
          sessions: { active: 2, harnessPlaced: 1 },
          turns: { active: 1, actionParked: 0, recoveryBlocked: 1 },
          pendingActions: 0,
          recoveryBlockedHeads: 1,
          claimBacklog: { count: 2, oldestAgeMs: 25_000 },
          jvm: {
            uptimeMs: 120_000,
            heapUsedBytes: 128 * 1024 * 1024,
            heapCommittedBytes: 256 * 1024 * 1024,
            heapMaxBytes: 1024 * 1024 * 1024,
            nonHeapUsedBytes: 48 * 1024 * 1024,
            liveThreads: 40,
            gcCount: 5,
            gcTimeMs: 30,
          },
          dataSource: {
            active: 20,
            idle: 0,
            maxActive: 20,
            waitThreads: 2,
            connectErrors: 1,
          },
        },
      });
      let nodeReads = 0;
      const request = vi.fn(async (path: string) => {
        if (path === '/v1/personal-workers/nodes') {
          nodeReads++;
          return Response.json({
            nodes:
              nodeReads === 1
                ? []
                : [{ nodeId: 'ci', fleet: { enabled: true } }],
          });
        }
        if (path === '/managed/local/worker')
          return new Response(null, { status: 404 });
        fetchCalls += 1;
        return new Response(JSON.stringify(degradedPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedLocalOpsCard request={request} standalone />
          </I18nProvider>,
        );
      });
      expect(fetchCalls).toBe(1);
      expect(nodeReads).toBe(1);

      // Derived Issues summary surfaces Java DOWN, recovery blocked, claim backlog, and DB pool pressure.
      const issuesRegion = container.querySelector(
        '[data-managed-local-issues="true"]',
      );
      expect(issuesRegion).not.toBeNull();
      expect(
        issuesRegion?.querySelector(
          '[data-managed-local-issue="managed_local_java_unhealthy"]',
        ),
      ).not.toBeNull();
      expect(
        issuesRegion?.querySelector(
          '[data-managed-local-issue="managed_local_recovery_blocked"]',
        ),
      ).not.toBeNull();
      expect(
        issuesRegion?.querySelector(
          '[data-managed-local-issue="managed_local_claim_backlog"]',
        ),
      ).not.toBeNull();
      expect(
        issuesRegion?.querySelector(
          '[data-managed-local-issue="managed_local_datasource_pressure"]',
        ),
      ).not.toBeNull();

      // Copy diagnostics exports redacted lines and flashes Copied feedback.
      const copyBtn = container.querySelector<HTMLButtonElement>(
        '[data-managed-local-copy-diagnostics="true"]',
      )!;
      expect(copyBtn.textContent).toBe('Copy diagnostics');
      await act(async () => {
        copyBtn.click();
      });
      expect(clipboardSpy).toHaveBeenCalledTimes(1);
      const exported = (clipboardSpy.mock.calls[0] as unknown as [string])[0];
      expect(exported).toContain('Managed Local Runtime Diagnostics');
      expect(exported).toContain('Control plane workload: sessions=2 active');
      expect(exported).toContain('DB pool: active=20/20');
      expect(exported).not.toContain('super-secret-value');
      expect(copyBtn.textContent).toBe('Copied');

      // 5s interval polls silently while visible.
      expect(nodeReads).toBe(1);
      expect(container.textContent).not.toContain('GitHub Actions');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetchCalls).toBe(2);
      expect(nodeReads).toBe(1);

      // Hidden document suppresses timer polls; returning to visible triggers a catch-up poll.
      docHidden = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchCalls).toBe(2);

      docHidden = false;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(fetchCalls).toBe(3);
      expect(container.textContent).toContain('Report expired');

      // Pause refresh stops polling; Resume refresh re-enables it.
      const pauseBtn = container.querySelector<HTMLButtonElement>(
        '[data-managed-local-pause-toggle="true"]',
      )!;
      expect(pauseBtn.textContent).toBe('Pause refresh');
      await act(async () => {
        pauseBtn.click();
      });
      expect(pauseBtn.textContent).toBe('Resume refresh');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(fetchCalls).toBe(3);
      expect(nodeReads).toBe(2);

      // Resuming immediately catches up and restarts the 5s timer.
      await act(async () => {
        pauseBtn.click();
      });
      expect(fetchCalls).toBe(4);
      expect(nodeReads).toBe(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetchCalls).toBe(5);
      expect(nodeReads).toBe(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetchCalls).toBe(6);
      expect(nodeReads).toBe(4);
    } finally {
      if (originalHidden) {
        Object.defineProperty(document, 'hidden', originalHidden);
      } else {
        delete (document as { hidden?: boolean }).hidden;
      }
      vi.useRealTimers();
    }
  });

  it('stops polling unsupported worker routes but still refreshes local status', async () => {
    vi.useFakeTimers();
    let nodes = 0;
    let status = 0;
    const request = async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        nodes++;
        if (nodes > 1)
          return Response.json({
            nodes: [{ nodeId: 'ci', fleet: { enabled: true } }],
          });
      }
      if (path === '/managed/local/ops/status') {
        status++;
        return Response.json(makeStatus());
      }
      return new Response(null, { status: 404 });
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} standalone />
        </I18nProvider>,
      );
    });
    for (let tick = 0; tick < 3; tick++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
    }
    expect(status).toBe(4);
    expect(nodes).toBe(1);
    expect(container.textContent).not.toContain('GitHub Actions');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-managed-local-ops-refresh]')!
        .click(),
    );
    expect(nodes).toBe(2);
    expect(container.textContent).toContain('Drain runner');
  });

  it('clears the derived lease-takeover issue when the countdown expires while refresh is paused', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:20.000Z'));
    let fetchCalls = 0;
    const request = vi.fn(async (path: string) => {
      if (
        path === '/managed/local/worker' ||
        path === '/v1/personal-workers/nodes'
      )
        return new Response(null, { status: 404 });
      fetchCalls += 1;
      return new Response(JSON.stringify(makeStatus()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedLocalOpsCard request={request} standalone />
        </I18nProvider>,
      );
    });
    expect(fetchCalls).toBe(1);
    expect(
      container.querySelector(
        '[data-managed-local-issue="managed_local_takeover_settling"]',
      ),
    ).not.toBeNull();

    const pauseBtn = container.querySelector<HTMLButtonElement>(
      '[data-managed-local-pause-toggle="true"]',
    )!;
    await act(async () => {
      pauseBtn.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(41_000);
    });

    expect(fetchCalls).toBe(1);
    expect(
      container.querySelector('[data-managed-local-ops-takeover="settling"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-managed-local-issue="managed_local_takeover_settling"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain('Steady');
  });

  it('keeps standalone fleet polling after the ops status becomes unavailable', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let statusCalls = 0;
    let nodeCalls = 0;
    const request = vi.fn(async (path: string) =>
      path === '/managed/local/ops/status'
        ? ++statusCalls > 1
          ? new Response(null, { status: 404 })
          : new Response(JSON.stringify(makeStatus()), { status: 200 })
        : path === '/v1/personal-workers/nodes'
          ? (nodeCalls++,
            new Response(
              JSON.stringify({
                nodes: [{ nodeId: 'a', fleet: { enabled: true } }],
              }),
              { status: 200 },
            ))
          : new Response(null, { status: 404 }),
    );
    const click = (selector: string) =>
      container.querySelector<HTMLButtonElement>(selector)!.click();
    try {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedLocalOpsCard request={request} standalone />
          </I18nProvider>,
        );
      });
      await act(async () => click('[data-managed-local-pause-toggle="true"]'));
      await act(async () => click('[data-managed-local-ops-refresh="true"]'));
      expect(
        container.querySelector('[data-managed-local-ops="true"]'),
      ).toBeNull();
      expect(container.textContent).toContain('GitHub Actions');
      const callsAfterUnavailable = nodeCalls;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(nodeCalls).toBeGreaterThan(callsAfterUnavailable);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('labels durable worker record formats clearly in chip tooltips and passes cliVersion to standalone fleet', async () => {
    const base = makeStatus();
    const statusWithFormats = makeStatus({
      runtime: { cliVersion: '0.35.1', javaVersion: '21.0.5' },
      workers: {
        ...base.workers,
        items: [
          { ...base.workers.items[0]!, id: 'w-1', pid: 5101, version: 1 },
          { ...base.workers.items[0]!, id: 'w-2', pid: 5102, version: 2 },
        ],
      },
    });
    const request = vi.fn(async (path: string) => {
      if (path === '/managed/local/ops/status')
        return Response.json(statusWithFormats);
      if (path === '/v1/personal-workers/nodes') {
        return Response.json({
          nodes: [
            {
              nodeId: 'fleet_old',
              displayName: 'Actions Box',
              platform: 'linux',
              online: true,
              protocolVersion: 1,
              clientVersion: '0.34.0',
              fleet: { enabled: true },
            },
          ],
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

    const titles = Array.from(container.querySelectorAll('[title]')).map((el) =>
      el.getAttribute('title'),
    );
    expect(titles).toContain('PID 5101 · record format v1');
    expect(titles).toContain('PID 5102 · cgroup v2 format');
    expect(
      container.querySelector('[data-testid="compute-node-version-fleet_old"]')
        ?.textContent,
    ).toBe('v0.34.0');
    expect(
      container.querySelector('[data-testid="compute-node-outdated-fleet_old"]')
        ?.textContent,
    ).toBe('Update recommended');
  });
});
