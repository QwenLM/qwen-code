// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { createDeferred } from '../../../test/deferred';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import {
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type { WorkerGatewayRequester } from './worker-gateway-client';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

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
  it('shows the first load and hides the card when there are no hosts', async () => {
    const pending = createDeferred<Response>();
    const ref = createRef<HTMLDivElement>();
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard
          ref={ref}
          request={() => pending.promise}
          fleetOnly
        />
      </I18nProvider>,
    );
    expect(ref.current?.contains(screen.getByText('GitHub Actions'))).toBe(
      true,
    );
    expect(button('Refreshing…')?.disabled).toBe(true);
    await act(async () => pending.resolve(jsonResponse({ nodes: [] })));
    expect(screen.queryByText('GitHub Actions')).toBeNull();
    expect(ref.current).toBeNull();
  });

  it('blocks node actions while a runner change is pending', async () => {
    const pending = createDeferred<Response>();
    await renderCard(async (path) => {
      if (path.endsWith('/runner')) return pending.promise;
      if (path.endsWith('/nodes'))
        return jsonResponse({
          nodes: [makeWorkerNode({ fleet: { enabled: true } })],
        });
      return jsonResponse({ workspaces: [] });
    });
    const drain = screen.getByTestId<HTMLButtonElement>('worker-toggle-drain');
    await act(async () => button('Drain runner')!.click());
    expect(drain.disabled).toBe(true);
    await act(async () => pending.resolve(jsonResponse({ enabled: false })));
    expect(drain.disabled).toBe(false);
  });

  it('keeps a slow background poll alive and leaves manual refresh usable', async () => {
    const pending = createDeferred<Response>();
    const signals: (AbortSignal | null | undefined)[] = [];
    const request: WorkerGatewayRequester = async (_path, init) => {
      signals.push(init?.signal);
      return signals.length === 2
        ? pending.promise
        : jsonResponse({
            nodes: [makeWorkerNode({ fleet: { enabled: true } })],
          });
    };
    await renderTimed(request);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(signals).toHaveLength(2);
    expect(button('Refresh nodes')?.disabled).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    await act(async () => pending.resolve(jsonResponse({ nodes: [] })));
    expect(button('Drain runner')).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(button('Drain runner')).toBeTruthy();
    expect(signals).toHaveLength(3);
  });

  it('uses the latest probe result when a previously live report expires', async () => {
    const node = makeWorkerNode();
    const container = await renderCard(async (path) => {
      if (path.endsWith('/probe')) return jsonResponse(node);
      if (!path.endsWith('/nodes')) return jsonResponse({ workspaces: [] });
      return jsonResponse({
        nodes: [
          {
            ...node,
            fleet: {
              enabled: false,
              revision: 'old',
              report: {
                resources: {
                  cpuCount: 4,
                  memoryBytes: 1024,
                  freeDiskBytes: 1024,
                  slots: 1,
                },
                runner: {
                  repo: 'org/repo',
                  poolId: 'linux-ci',
                  labels: ['Linux'],
                  state: 'running',
                },
              },
            },
          },
        ],
      });
    });
    expect(container.textContent).toContain('Reported: running');
    expect(button('Enable runner')?.disabled).toBe(false);
    await act(async () => button('Probe')!.click());
    expect(container.textContent).not.toContain('Reported: running');
    expect(container.textContent).not.toContain('linux-ci');
    expect(button('Enable runner')).toBeUndefined();
  });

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
      request.mockImplementation(async () => jsonResponse({}, 502));
      await act(() => vi.advanceTimersByTimeAsync(10000));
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
      const late = createDeferred<Response>();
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
    const pending = createDeferred<Response>();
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
    await act(async () =>
      screen.getAllByRole('button', { name: 'Drain runner' })[0]!.click(),
    );
    expect(button('Draining…')?.disabled).toBe(true);
    expect(button('Drain runner')?.disabled).toBe(false);
    await act(async () => button('Drain runner')!.click());
    expect(container.textContent).toContain('Try later');
    expect(
      screen.getByRole('alert').classList.contains('text-destructive'),
    ).toBe(true);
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

  it('shows unknown measurements for a mixed fleet without inventing zeros', async () => {
    const legacy = fleetHost('legacy', 30_000);
    const { resources } = legacy.fleet.report;
    const current = fleetHost('new', 30_000);
    current.fleet.report.resources.slotUsage.idle = 0;
    current.fleet.report.resources.slotUsage.unknown = 1;
    const nodes = [
      current,
      {
        ...legacy,
        fleet: {
          ...legacy.fleet,
          report: {
            ...legacy.fleet.report,
            resources: {
              cpuCount: resources.cpuCount,
              slots: resources.slots,
              memoryBytes: resources.memoryBytes,
              freeDiskBytes: 0,
            },
          },
        },
      },
    ];
    await renderCard(async () => jsonResponse({ nodes }), true);
    expect(screen.getByText(/Current reports: 2\/2/)).toBeTruthy();
    expect(
      screen.getByText(
        /Busy: — · Idle: — · Failed: — · Unknown: 3 · Draining \(overlapping\): —/,
      ),
    ).toBeTruthy();
    expect(
      screen.getAllByText(
        /CPU usage: — · RAM used: — · Available: — · Disk total: —/,
      ),
    ).toHaveLength(2);
  });

  async function renderTimed(
    request: WorkerGatewayRequester,
    fleetOnly = true,
    pollingPaused = false,
  ) {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <RemoteComputeNodesCard
            request={request}
            fleetOnly={fleetOnly}
            pollingPaused={pollingPaused}
          />
        </I18nProvider>,
      );
    });
  }

  it('expires legacy TTL on visibility change even with timers and polling paused', async () => {
    const node = fleetHost('a', 1000);
    const request = vi.fn(async () =>
      jsonResponse({
        nodes: [
          {
            ...node,
            fleet: { ...node.fleet, remainingMs: undefined },
          },
        ],
      }),
    );
    await renderTimed(request, true, true);
    expect(screen.getAllByText(/CPU usage: 50%/)).toHaveLength(1);
    expect(screen.getByText(/Idle slots may not be schedulable/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(button('Enable runner')?.disabled).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Current reports: 0\/1/)).toBeTruthy();
    expect(button('Enable runner')?.disabled).toBe(true);
  });

  it('applies slow execution policy to nodes and workspaces after a poll', async () => {
    const policy = createDeferred<Response>();
    let lists = 0;
    await renderTimed(async (path) => {
      if (path.endsWith('/status')) return policy.promise;
      if (path.endsWith('/workspaces'))
        return jsonResponse({ workspaces: [makePersonalWorkspace()] });
      lists++;
      return jsonResponse({
        nodes: [makeWorkerNode({ capabilities: ['fg-shell/1'] })],
      });
    }, false);
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(lists).toBe(2);
    await act(async () =>
      policy.resolve(
        jsonResponse({
          workerGateway: { enabled: true, externalShellEnabled: false },
        }),
      ),
    );
    expect(screen.getAllByText('Files only')).toHaveLength(2);
  });

  it('recovers from a stalled background poll after reports expire', async () => {
    let stalled: AbortSignal | null | undefined;
    let calls = 0;
    await renderTimed(async (_, init) => {
      if (++calls === 2) {
        stalled = init?.signal;
        return new Promise(() => {});
      }
      return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
    });
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(stalled?.aborted).toBe(true);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText(/Current reports: 0\/1/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls).toBe(3);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/Current reports: 1\/1/)).toBeTruthy();
  });

  it.each(['Probe', 'Enable runner'])(
    'bounds %s and pauses automatic requests while pending',
    async (action) => {
      let lists = 0;
      let pending: AbortSignal | null | undefined;
      await renderTimed(async (path, init) => {
        if (init?.method === 'POST') {
          pending = init.signal;
          return new Promise(() => {});
        }
        if (!path.endsWith('/nodes')) return jsonResponse({ workspaces: [] });
        lists++;
        return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
      }, false);
      await act(async () => button(action)!.click());
      expect(button('Probe')?.disabled ?? button('Probing…')?.disabled).toBe(
        true,
      );
      if (action === 'Probe')
        expect(button('Enable runner')?.disabled).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(lists).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(pending?.aborted).toBe(true);
      expect(screen.getByRole('alert').textContent).toBe(
        'The worker gateway request timed out. Please try again.',
      );
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(lists).toBe(2);
      expect(button('Enable runner')?.disabled).toBe(false);
    },
  );

  it('localizes timeout errors without a raw duration suffix', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await act(async () => {
      render(
        <I18nProvider language="zh-CN">
          <RemoteComputeNodesCard
            request={() => new Promise<Response>(() => {})}
            fleetOnly
          />
        </I18nProvider>,
      );
    });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByRole('alert').textContent).toBe(
      'Worker 网关请求超时，请重试。',
    );
  });

  it('does not issue a follow-up list request after unmount', async () => {
    const pending = createDeferred<Response>();
    let lists = 0;
    const request: WorkerGatewayRequester = async (path) => {
      if (path.endsWith('/runner')) return pending.promise;
      if (path.endsWith('/nodes')) {
        lists++;
        return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
      }
      return jsonResponse({ workspaces: [] });
    };
    const view = render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} fleetOnly />
      </I18nProvider>,
    );
    await screen.findByText(/Current reports: 1\/1/);
    await act(async () => button('Enable runner')!.click());
    expect(lists).toBe(1);
    view.unmount();
    await act(async () => pending.resolve(jsonResponse({ enabled: true })));
    expect(lists).toBe(1);
  });

  it('shows only one alert when the initial request and retry both fail', async () => {
    await renderTimed(async () => jsonResponse({}, 503));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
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
      expect(request).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
      hidden.mockRestore();
      vi.useRealTimers();
    }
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
    const refresh = createDeferred<Response>();
    const probe = createDeferred<Response>();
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
    const refresh = createDeferred<Response>();
    const remove = createDeferred<Response>();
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
    const enableA = createDeferred<Response>();
    const enableB = createDeferred<Response>();
    const freshList = createDeferred<Response>();
    let superseded: AbortSignal | null | undefined;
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
          superseded = init?.signal;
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
    expect(superseded?.aborted).toBe(true);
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
});
