// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import { FleetActivity } from './FleetResources';
import { jsonResponse, makeWorkerNode } from './personal-worker-test-fixtures';
import {
  createWorkerGatewayClient,
  type WorkerGatewayNode,
  type WorkerGatewayRequester,
} from './worker-gateway-client';

afterEach(cleanup);

async function renderCard(request: WorkerGatewayRequester, fleetOnly = false) {
  const { container } = render(
    <I18nProvider language="en">
      <RemoteComputeNodesCard request={request} fleetOnly={fleetOnly} />
    </I18nProvider>,
  );
  await screen.findByRole('button', { name: 'Refresh nodes' });
  return container;
}

function button(name: string) {
  return screen.queryByRole<HTMLButtonElement>('button', { name }) ?? undefined;
}

describe('RemoteComputeNodesCard runner hosts', () => {
  it('enables the reviewed runner independently of node presence and drains stale reports', async () => {
    const updates: unknown[] = [];
    let failRefresh = true;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (
        path === '/v1/personal-workers/nodes/node%2Fci/runner' &&
        init?.method === 'POST'
      ) {
        updates.push(JSON.parse(String(init.body)));
        return jsonResponse({ enabled: updates.length === 1 });
      }
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      if (updates.length && failRefresh) {
        failRefresh = false;
        return jsonResponse({}, 502);
      }
      const fleet =
        updates.length === 1
          ? { enabled: true }
          : {
              enabled: false,
              revision: 'reviewed',
              report: {
                resources: {
                  cpuCount: 4,
                  memoryBytes: 2 ** 33,
                  freeDiskBytes: 2 ** 34,
                  slots: 2,
                },
                runner: {
                  repo: 'team/code',
                  poolId: 'linux-ci',
                  labels: ['x64'],
                  state: updates.length ? 'draining' : 'running',
                },
              },
            };
      return jsonResponse({
        nodes: [
          {
            ...makeWorkerNode({
              displayName: 'Alpha Workstation',
              nodeId: 'node/ci',
              online: false,
              onlineState: 'OFFLINE',
            }),
            fleet,
          },
        ],
      });
    };
    const container = await renderCard(request);
    expect(container.textContent).toContain('Runner disabled');
    const describedBy =
      button('Enable runner')!.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'Alpha Workstation',
    );
    expect(container.textContent).toContain('Reported: running');
    expect(container.textContent).toContain('team/code · linux-ci · x64');
    expect(container.textContent).toContain(
      '4 CPU · 8.0 GiB RAM · 16.0 GiB free disk · Slots: 2',
    );
    await act(async () => button('Enable runner')!.click());
    expect(updates).toEqual([{ enabled: true, revision: 'reviewed' }]);
    expect(container.textContent).toContain('502');
    expect(screen.getByRole('alert').className).toContain('text-destructive');
    expect(container.textContent).toContain('Runner enabled');
    expect(button('Drain runner')?.disabled).toBe(false);
    await act(async () => button('Refresh nodes')!.click());
    expect(container.textContent).toContain('Runner enabled');
    expect(container.textContent).toContain('Report expired');
    expect(container.textContent).not.toContain('team/code');
    expect(button('Enable runner')).toBeUndefined();
    await act(async () => button('Drain runner')!.click());
    expect(updates[1]).toEqual({ enabled: false });
    expect(container.textContent).toContain('Runner disabled');
    expect(container.textContent).toContain('Reported: draining');
    expect(button('Enable runner')?.disabled).toBe(false);
    expect(container.textContent).toContain('Alpha Workstation');
  });

  it('weights fresh hosts, pauses hidden polling and expires reports even on failure', async () => {
    const host = (
      nodeId: string,
      cpuCount: number,
      cpuUsagePercent: number,
      remainingMs: number,
    ) => ({
      nodeId,
      fleet: {
        enabled: nodeId === 'a',
        revision: 'rev',
        remainingMs,
        report: {
          runner: {
            repo: 'a/b',
            poolId: nodeId,
            labels: ['test'],
            state: 'running',
          },
          resources: {
            cpuCount,
            cpuUsagePercent,
            memoryBytes: 2 ** 30,
            usedMemoryBytes: 2 ** 29,
            availableMemoryBytes: 2 ** 29,
            freeDiskBytes: 0,
            diskBytes: 2 ** 31,
            slots: 2,
            slotUsage: { busy: 1, idle: 1, failed: 0, unknown: 0, draining: 0 },
            busyRunners: [
              {
                slot: 1,
                runnerId: 987,
                validMs: 12000,
                job: {
                  name: 'Linux',
                  runId: 42,
                  id: 78,
                  branch: 'fix/one',
                  pr: 17,
                  elapsedMs: 60000,
                  validMs: 8000,
                  url: 'secret',
                },
              },
            ],
            budget: {
              remaining: 3,
              windowMs: 20000,
              reset: nodeId === 'b',
              cooldownMs: nodeId === 'a' ? 30000 : undefined,
            },
          },
        },
      },
    });
    const nodes = [
      host('a', 1, 0, 12000),
      host('b', 3, 100, 25000),
      { ...host('c', 1, 50, 30000), status: 'REVOKED' },
    ];
    const request = vi.fn(async () => jsonResponse({ nodes }));
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly />
          </I18nProvider>,
        );
      });
      expect(screen.getByText(/Current reports: 2\/2/)).toBeTruthy();
      expect(
        screen.getByText(/CPU usage: 75% · RAM used: 1.0 GiB/),
      ).toBeTruthy();
      expect(screen.getByText(/Busy: 2 · Idle: 2/)).toBeTruthy();
      expect(screen.getAllByText(/GitHub API/)).toHaveLength(2);
      expect(
        screen.getByText(/Estimated remaining: 3 · Reset in: 00:15/),
      ).toBeTruthy();
      expect(screen.getByText(/Cleanup reserve: .*00:15/)).toBeTruthy();
      expect(screen.getByText(/Rate limit: .*00:12/)).toBeTruthy();
      expect(screen.getByText('Slot 1 · Runner #987 busy')).toBeTruthy();
      expect(screen.queryByText(/secret/)).toBeNull();
      request.mockImplementation(async () => jsonResponse({}, 502));
      expect(
        screen.getByRole('link', { name: 'GitHub logs' }).getAttribute('href'),
      ).toBe('https://github.com/a/b/actions/runs/42/job/78');
      expect(screen.getByText(/Elapsed: 01:05/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(screen.queryByRole('link', { name: 'GitHub logs' })).toBeNull();
      expect(screen.getByText('Slot 1 · Runner #987 busy')).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(screen.queryByText(/Runner #987/)).toBeNull();
      expect(screen.getByText(/Cleanup reserve: .*00:08/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(request).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(true);
      await act(() => vi.advanceTimersByTimeAsync(11000));
      expect(request).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Current reports: 1\/2/)).toBeTruthy();
      expect(button('Drain runner')?.disabled).toBe(false);
      hidden.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(request).toHaveBeenCalledTimes(3);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByText(/Current reports: 0\/2/)).toBeTruthy();
      expect(button('Enable runner')?.disabled).toBe(true);
      const late = Promise.withResolvers<Response>();
      request.mockImplementationOnce(() => late.promise);
      await act(() => vi.advanceTimersByTimeAsync(4000));
      await act(() => vi.advanceTimersByTimeAsync(26000));
      expect(request).toHaveBeenCalledTimes(4);
      await act(async () => late.resolve(jsonResponse({ nodes })));
      expect(screen.getByText(/Current reports: 0\/2/)).toBeTruthy();
      expect(button('Enable runner')?.disabled).toBe(true);
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps pending actions and failures independent across runner hosts', async () => {
    const pending = Promise.withResolvers<Response>();
    let drained = false;
    const request: WorkerGatewayRequester = async (path) => {
      if (path.endsWith('/a/runner')) return pending.promise;
      if (path.endsWith('/b/runner'))
        return jsonResponse(
          { error: { code: 'busy', message: 'Try later' } },
          503,
        );
      return jsonResponse({
        nodes: (drained ? ['b'] : ['a', 'b']).map((nodeId) => ({
          nodeId,
          fleet: { enabled: true },
        })),
      });
    };
    const container = await renderCard(request, true);
    const drains = screen.getAllByRole('button', { name: 'Drain runner' });
    const labels = drains.map(
      (node) =>
        document.getElementById(node.getAttribute('aria-describedby') ?? '')
          ?.textContent ?? '',
    );
    expect(new Set(labels).size).toBe(2);
    await act(async () =>
      screen.getAllByRole('button', { name: 'Drain runner' })[0]!.click(),
    );
    expect(button('Draining…')?.disabled).toBe(true);
    expect(button('Drain runner')?.disabled).toBe(false);
    await act(async () => button('Drain runner')!.click());
    expect(container.textContent).toContain('Try later');
    const runnerAlert = screen.getByText('Try later');
    expect(runnerAlert.getAttribute('role')).toBe('alert');
    expect(runnerAlert.className).toContain('text-destructive');
    drained = true;
    await act(async () => pending.resolve(jsonResponse({ enabled: false })));
    expect(button('Draining…')).toBeUndefined();
    expect(container.textContent).toContain('Try later');
    await act(async () => button('Refresh nodes')!.click());
    expect(container.textContent).not.toContain('Try later');
  });

  const fleetHost = (nodeId: string, remainingMs: number, enabled = false) => ({
    ...makeWorkerNode({
      displayName: `Host ${nodeId}`,
      nodeId,
      allowedRoots: [],
    }),
    fleet: {
      enabled,
      revision: 'rev',
      remainingMs,
      report: {
        runner: {
          repo: 'a/b',
          poolId: nodeId,
          labels: ['test'],
          state: 'running',
        },
        resources: {
          cpuCount: 1,
          cpuUsagePercent: 50,
          memoryBytes: 2 ** 30,
          usedMemoryBytes: 2 ** 29,
          availableMemoryBytes: 2 ** 29,
          freeDiskBytes: 0,
          diskBytes: 2 ** 31,
          slots: 2,
          slotUsage: { busy: 1, idle: 1, failed: 0, unknown: 0, draining: 0 },
        },
      },
    },
  });

  it('stops background polling when paused by its parent and resumes on request', async () => {
    const request = vi.fn(async () =>
      jsonResponse({ nodes: [fleetHost('a', 30_000)] }),
    );
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly pollingPaused />
          </I18nProvider>,
        );
      });
      expect(request).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(request).toHaveBeenCalledTimes(1);
      await act(async () => {
        view.rerender(
          <I18nProvider language="en">
            <RemoteComputeNodesCard
              request={request}
              fleetOnly
              pollingPaused={false}
            />
          </I18nProvider>,
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('times out a hung background refresh and resumes polling', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    let hang = false;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (hang)
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('timeout', 'TimeoutError')),
          );
        });
      return jsonResponse({ nodes: [] });
    };
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly />
          </I18nProvider>,
        );
      });
      expect(calls).toBe(1);
      hang = true;
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(calls).toBe(2);
      hang = false;
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(calls).toBe(3);
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('treats a timed-out response that later resolves as a refresh failure', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (calls === 1) return jsonResponse({ nodes: [] });
      return new Promise<Response>((resolve) => {
        init?.signal?.addEventListener('abort', () =>
          resolve(new Response('', { status: 200 })),
        );
      });
    };
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly />
          </I18nProvider>,
        );
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(calls).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await Promise.resolve();
      });
      expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ignores a superseded request that times out after a newer refresh succeeds', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    let releaseStale: (() => void) | undefined;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (calls === 1) return jsonResponse({ nodes: [] });
      if (calls === 2)
        return new Promise<Response>((resolve) => {
          init?.signal?.addEventListener('abort', () => {
            releaseStale = () => resolve(new Response('', { status: 200 }));
          });
        });
      return jsonResponse({ nodes: [] });
    };
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(calls).toBe(2);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calls).toBe(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        releaseStale?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ignores a paused background request that resolves after its timeout window', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    let release: (() => void) | undefined;
    const request: WorkerGatewayRequester = async (path) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (calls === 1) return jsonResponse({ nodes: [] });
      return new Promise<Response>((resolve) => {
        release = () =>
          resolve(jsonResponse({ nodes: [fleetHost('a', 30_000)] }));
      });
    };
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(calls).toBe(2);
      await act(async () => {
        view.rerender(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} pollingPaused />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        release?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('renders a lone-surrogate node id without crashing', async () => {
    const request: WorkerGatewayRequester = async () =>
      jsonResponse({
        nodes: [{ nodeId: '\ud800', displayName: 'Odd Host' }],
      });
    const container = await renderCard(request);
    expect(container.textContent).toContain('Odd Host');
    expect(button('Refresh nodes')).toBeTruthy();
  });

  it('keeps nodes and polling when a background refresh is temporarily unsupported', async () => {
    let mode: 'ok' | 'unsupported' | 'malformed' = 'ok';
    const request = vi.fn(async (path: string) => {
      if (path !== '/v1/personal-workers/nodes') {
        return jsonResponse({ workspaces: [] });
      }
      if (mode === 'unsupported') {
        return jsonResponse({ error: { code: 'not_found' } }, 404);
      }
      if (mode === 'malformed') return jsonResponse({ unexpected: true });
      return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
    });
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly />
          </I18nProvider>,
        );
      });
      expect(screen.getByText(/Current reports: 1\/1/)).toBeTruthy();
      mode = 'unsupported';
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Current reports: 1\/1/)).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain(
        'Failed to load remote compute nodes',
      );
      expect(screen.getByRole('alert').className).toContain('text-destructive');
      mode = 'malformed';
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(3);
      expect(screen.getByText(/Current reports: 1\/1/)).toBeTruthy();
      mode = 'ok';
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(4);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText(/Current reports: 1\/1/)).toBeTruthy();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('anchors a node action report to its own response time without extending siblings', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (
        path === '/v1/personal-workers/nodes' &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        return jsonResponse({
          nodes: [fleetHost('a', 30_000), fleetHost('b', 10_000)],
        });
      }
      if (
        path === '/v1/personal-workers/nodes/a/probe' &&
        init?.method === 'POST'
      ) {
        return jsonResponse(fleetHost('a', 30_000));
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} pollingPaused />
          </I18nProvider>,
        );
      });
      expect(screen.getByText(/Current reports: 2\/2/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      const row = screen.getByTestId('compute-node-row-a');
      await act(async () => {
        within(row).getByRole('button', { name: 'Probe' }).click();
      });
      expect(screen.getByText(/Current reports: 2\/2/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.getByText(/Current reports: 1\/2/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(screen.getByText(/Current reports: 1\/2/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.getByText(/Current reports: 0\/2/)).toBeTruthy();
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps node action errors when a background list refresh succeeds', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
      }
      if (
        path === '/v1/personal-workers/nodes/a/probe' &&
        init?.method === 'POST'
      ) {
        return jsonResponse(
          { error: { code: 'boom', message: 'Probe failed' } },
          500,
        );
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} />
          </I18nProvider>,
        );
      });
      const row = screen.getByTestId('compute-node-row-a');
      await act(async () => {
        within(row).getByRole('button', { name: 'Probe' }).click();
      });
      expect(screen.getByRole('alert').textContent).toContain('Probe failed');
      const nodeListCalls = () =>
        request.mock.calls.filter(
          ([path]) => path === '/v1/personal-workers/nodes',
        ).length;
      expect(nodeListCalls()).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(nodeListCalls()).toBe(2);
      expect(screen.getByRole('alert').textContent).toContain('Probe failed');
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('styles foreground load errors in the compact fleet view', async () => {
    const request = vi.fn(async () =>
      jsonResponse(
        { error: { code: 'unavailable', message: 'Gateway unavailable' } },
        503,
      ),
    );
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} fleetOnly />
      </I18nProvider>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Gateway unavailable');
    expect(alert.className).toContain('text-destructive');
  });

  it('does not let an older list refresh overwrite a newer node action', async () => {
    const initial = makeWorkerNode({
      nodeId: 'a',
      displayName: 'Original Host',
      allowedRoots: [],
    });
    const refresh = Promise.withResolvers<Response>();
    const probe = Promise.withResolvers<Response>();
    let listCalls = 0;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (
        path === '/v1/personal-workers/nodes' &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        listCalls += 1;
        return listCalls === 1
          ? jsonResponse({ nodes: [initial] })
          : refresh.promise;
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (
        path === '/v1/personal-workers/nodes/a/probe' &&
        init?.method === 'POST'
      ) {
        return probe.promise;
      }
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} />
      </I18nProvider>,
    );
    await screen.findByTestId('compute-node-row-a');
    await act(async () => {
      button('Refresh nodes')!.click();
    });
    expect(listCalls).toBe(2);
    const row = screen.getByTestId('compute-node-row-a');
    await act(async () => {
      within(row).getByRole('button', { name: 'Probe' }).click();
    });
    await act(async () => {
      probe.resolve(jsonResponse({ ...initial, displayName: 'Probed Host' }));
    });
    expect(screen.getByTestId('compute-node-row-a').textContent).toContain(
      'Probed Host',
    );
    await act(async () => {
      refresh.resolve(jsonResponse({ nodes: [initial] }));
    });
    expect(screen.getByTestId('compute-node-row-a').textContent).toContain(
      'Probed Host',
    );
    expect(screen.getByTestId('compute-node-row-a').textContent).not.toContain(
      'Original Host',
    );
  });

  it('does not resurrect a removed node from an older list refresh', async () => {
    const initial = makeWorkerNode({
      nodeId: 'a',
      displayName: 'Removed Host',
      allowedRoots: [],
    });
    const refresh = Promise.withResolvers<Response>();
    const remove = Promise.withResolvers<Response>();
    let listCalls = 0;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (
        path === '/v1/personal-workers/nodes' &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        listCalls += 1;
        return listCalls === 1
          ? jsonResponse({ nodes: [initial] })
          : refresh.promise;
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (
        path === '/v1/personal-workers/nodes/a' &&
        init?.method === 'DELETE'
      ) {
        return remove.promise;
      }
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} />
      </I18nProvider>,
    );
    await screen.findByTestId('compute-node-row-a');
    await act(async () => {
      button('Refresh nodes')!.click();
    });
    expect(listCalls).toBe(2);
    const row = screen.getByTestId('compute-node-row-a');
    await act(async () => {
      within(row).getByRole('button', { name: 'Remove' }).click();
    });
    await act(async () => {
      within(row).getByRole('button', { name: 'Confirm remove' }).click();
    });
    await act(async () => {
      remove.resolve(jsonResponse({ ...initial, status: 'REVOKED' }));
    });
    expect(screen.queryByTestId('compute-node-row-a')).toBeNull();
    await act(async () => {
      refresh.resolve(jsonResponse({ nodes: [initial] }));
    });
    expect(screen.queryByTestId('compute-node-row-a')).toBeNull();
  });

  it('applies a runner refresh when two runner actions overlap', async () => {
    const enableA = Promise.withResolvers<Response>();
    const enableB = Promise.withResolvers<Response>();
    const freshList = Promise.withResolvers<Response>();
    let listCalls = 0;
    const host = (nodeId: string, cpuUsagePercent = 50) => {
      const node = fleetHost(nodeId, 30_000, false);
      return {
        ...node,
        fleet: {
          ...node.fleet,
          report: {
            ...node.fleet.report,
            resources: {
              ...node.fleet.report.resources,
              cpuUsagePercent,
            },
          },
        },
      };
    };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (
        path === '/v1/personal-workers/nodes' &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        listCalls += 1;
        if (listCalls === 1) {
          return jsonResponse({ nodes: [host('a'), host('b')] });
        }
        if (listCalls === 2) {
          return new Promise<Response>((_, reject) => {
            const abort = () => reject(new Error('aborted'));
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return freshList.promise;
      }
      if (
        path === '/v1/personal-workers/nodes/a/runner' &&
        init?.method === 'POST'
      ) {
        return enableA.promise;
      }
      if (
        path === '/v1/personal-workers/nodes/b/runner' &&
        init?.method === 'POST'
      ) {
        return enableB.promise;
      }
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} fleetOnly />
      </I18nProvider>,
    );
    await screen.findByText(/Current reports: 2\/2/);
    await act(async () => {
      screen.getAllByRole('button', { name: 'Enable runner' })[0]!.click();
    });
    await act(async () => {
      screen.getByRole('button', { name: 'Enable runner' }).click();
    });
    await act(async () => {
      enableA.resolve(jsonResponse({ enabled: true }));
    });
    expect(listCalls).toBe(2);
    await act(async () => {
      enableB.resolve(jsonResponse({ enabled: true }));
    });
    expect(listCalls).toBe(3);
    await act(async () => {
      freshList.resolve(
        jsonResponse({
          nodes: [
            {
              ...host('a', 90),
              fleet: { ...host('a', 90).fleet, enabled: true },
            },
            {
              ...host('b', 90),
              fleet: { ...host('b', 90).fleet, enabled: true },
            },
          ],
        }),
      );
    });
    expect(screen.getAllByText(/CPU usage: 90%/).length).toBeGreaterThan(0);
  });

  it('hides unsafe job text and exposes fallback, cleanup and slot-backoff diagnostics', () => {
    const fleet: NonNullable<WorkerGatewayNode['fleet']> = {
      enabled: true,
      remainingMs: 30_000,
      report: {
        resources: {
          cpuCount: 1,
          memoryBytes: 1024,
          freeDiskBytes: 0,
          slots: 2,
          slotUsage: { busy: 1, idle: 0, failed: 1, unknown: 0, draining: 0 },
          busyRunners: [
            {
              slot: 1,
              runnerId: 987,
              validMs: 12_000,
              job: {
                id: 78,
                runId: 42,
                name: 'Linux',
                branch: 'fix/\u202Ebad',
                validMs: 20_000,
              },
            },
          ],
          budget: {
            remaining: 10,
            windowMs: 60_000,
            reset: false,
            cleanupFailed: true,
          },
        },
        runner: {
          repo: 'team/code',
          poolId: 'ci',
          labels: ['x'],
          state: 'running',
        },
      },
    };
    const { container } = render(
      <I18nProvider language="en">
        <FleetActivity fleet={fleet} deadline={performance.now() + 30_000} />
      </I18nProvider>,
    );
    expect(container.textContent).toContain('Slot 1 · Runner #987 busy');
    expect(container.textContent).toContain('GitHub logs');
    expect(
      Array.from(container.querySelectorAll('bdi'), (node) => node.textContent),
    ).toContain('—');
    expect(container.textContent).not.toContain('\u202E');
    expect(container.textContent).toContain(
      'Estimated remaining: 10 · Reset in: —',
    );
    expect(container.textContent).toContain('Cleanup incomplete · Retrying');
    expect(container.textContent).toContain(
      'Last report: slot replenishment in backoff',
    );
  });

  it('does not schedule a countdown tick when no countdown or valid job renders', () => {
    const fleet: NonNullable<WorkerGatewayNode['fleet']> = {
      enabled: true,
      remainingMs: 30_000,
      report: {
        resources: {
          cpuCount: 1,
          memoryBytes: 1024,
          freeDiskBytes: 0,
          slots: 2,
          slotUsage: { busy: 1, idle: 1, failed: 0, unknown: 0, draining: 0 },
          busyRunners: [
            {
              slot: 1,
              runnerId: 1,
              validMs: 12_000,
              job: {
                id: 1,
                runId: 1,
                name: '\u202e',
                validMs: 5000,
              },
            },
          ],
          budget: { remaining: 10, windowMs: 28_000, reset: false },
        },
        runner: {
          repo: 'a/b',
          poolId: 'a',
          labels: ['t'],
          state: 'running',
        },
      },
    };
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    try {
      render(
        <I18nProvider language="en">
          <FleetActivity fleet={fleet} deadline={performance.now() + 30_000} />
        </I18nProvider>,
      );
      const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      expect(delays).toContain(12_000);
      expect(delays).not.toContain(1000);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('shows activity when a legacy report omits remainingMs', () => {
    const fleet: NonNullable<WorkerGatewayNode['fleet']> = {
      enabled: true,
      report: {
        resources: {
          cpuCount: 1,
          memoryBytes: 1024,
          freeDiskBytes: 0,
          slots: 1,
          slotUsage: { busy: 1, idle: 0, failed: 0, unknown: 0, draining: 0 },
          busyRunners: [
            {
              slot: 1,
              runnerId: 987,
              validMs: 12_000,
              job: {
                id: 78,
                runId: 42,
                name: 'Linux legacy',
                branch: 'fix/one',
                elapsedMs: 60_000,
                validMs: 20_000,
              },
            },
          ],
          budget: { remaining: 10, windowMs: 60_000, reset: true },
        },
        runner: {
          repo: 'team/code',
          poolId: 'ci',
          labels: ['x'],
          state: 'running',
        },
      },
    };
    const { container } = render(
      <I18nProvider language="en">
        <FleetActivity fleet={fleet} deadline={performance.now() + 30_000} />
      </I18nProvider>,
    );
    expect(container.textContent).toContain('Slot 1 · Runner #987 busy');
    expect(container.textContent).toContain('Linux legacy');
    expect(container.textContent).toContain('GitHub logs');
    expect(container.textContent).toContain('Estimated remaining: 10');
  });

  it('does not extend report details after a browser clock rollback', async () => {
    vi.useFakeTimers();
    try {
      const request = vi.fn(async () =>
        jsonResponse({ nodes: [fleetHost('a', 25_000)] }),
      );
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly pollingPaused />
          </I18nProvider>,
        );
      });
      expect(view.container.textContent).toContain('a/b · a · test');
      vi.setSystemTime(Date.now() - 20_000);
      await act(() => vi.advanceTimersByTimeAsync(26_000));
      expect(view.container.textContent).not.toContain('a/b · a · test');
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('rejects oversized fleet slots and busy-runner lists at the client boundary', async () => {
    const runner = {
      repo: 'org/repo',
      poolId: 'ci',
      labels: ['x'],
      state: 'running',
    };
    const client = createWorkerGatewayClient({
      request: async () =>
        jsonResponse({
          nodes: [
            {
              nodeId: 'too-many-slots',
              fleet: {
                enabled: true,
                revision: 'r1',
                report: {
                  runner,
                  resources: {
                    cpuCount: 1,
                    memoryBytes: 1,
                    freeDiskBytes: 0,
                    slots: 65,
                  },
                },
              },
            },
            {
              nodeId: 'too-many-runners',
              fleet: {
                enabled: true,
                revision: 'r1',
                report: {
                  runner,
                  resources: {
                    cpuCount: 1,
                    memoryBytes: 1,
                    freeDiskBytes: 0,
                    slots: 1,
                    slotUsage: {
                      busy: 1,
                      idle: 0,
                      failed: 0,
                      unknown: 0,
                      draining: 0,
                    },
                    busyRunners: [
                      { slot: 1, runnerId: 1, validMs: 1 },
                      { slot: 1, runnerId: 2, validMs: 1 },
                    ],
                  },
                },
              },
            },
          ],
        }),
    });
    const { nodes } = await client.listNodes();
    expect(nodes[0].fleet).toEqual({ enabled: true });
    expect(nodes[1].fleet?.report?.resources.busyRunners).toBeUndefined();
  });

  it('localizes an unsupported runner action from an older gateway', async () => {
    const request: WorkerGatewayRequester = async (path) => {
      if (path.endsWith('/runner')) return jsonResponse({}, 404);
      return jsonResponse({ nodes: [fleetHost('a', 30_000, false)] });
    };
    const container = await renderCard(request, true);
    await act(async () => button('Enable runner')!.click());
    expect(container.textContent).toContain(
      'Enable is not enabled on this worker gateway yet.',
    );
    expect(container.textContent).not.toContain('Endpoint not found');
  });

  it('surfaces a malformed node list instead of hiding the fleet panel', async () => {
    const request: WorkerGatewayRequester = async () =>
      jsonResponse({ nodes: [fleetHost('a', 30_000, false), { nodeId: 123 }] });
    const container = await renderCard(request, true);
    expect(container.textContent).toContain(
      'Worker gateway returned an invalid node list.',
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Worker gateway returned an invalid node list.',
    );
  });

  it('hides the whole busy-runner list when any entry is invalid', () => {
    const fleet: NonNullable<WorkerGatewayNode['fleet']> = {
      enabled: true,
      remainingMs: 30_000,
      report: {
        resources: {
          cpuCount: 1,
          memoryBytes: 1024,
          freeDiskBytes: 0,
          slots: 2,
          slotUsage: { busy: 2, idle: 0, failed: 0, unknown: 0, draining: 0 },
          busyRunners: [
            { slot: 1, runnerId: 987, validMs: 12_000 },
            { slot: 3, runnerId: 988, validMs: 12_000 },
          ],
        },
        runner: {
          repo: 'team/code',
          poolId: 'ci',
          labels: ['x'],
          state: 'running',
        },
      },
    };
    const { container } = render(
      <I18nProvider language="en">
        <FleetActivity fleet={fleet} deadline={performance.now() + 30_000} />
      </I18nProvider>,
    );
    expect(container.textContent).not.toContain('Runner #987');
    expect(container.textContent).not.toContain('Runner #988');
    expect(container.textContent).toContain(
      'Job name, PR/branch, elapsed time and logs: unknown',
    );
  });
});
