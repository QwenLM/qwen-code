// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import { jsonResponse, makeWorkerNode } from './personal-worker-test-fixtures';
import type { WorkerGatewayRequester } from './worker-gateway-client';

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
    expect(container.textContent).toContain('Reported: running');
    expect(container.textContent).toContain('team/code · linux-ci · x64');
    expect(container.textContent).toContain(
      '4 CPU · 8.0 GiB RAM · 16.0 GiB free disk · Slots: 2',
    );
    await act(async () => button('Enable runner')!.click());
    expect(updates).toEqual([{ enabled: true, revision: 'reviewed' }]);
    expect(container.textContent).toContain('502');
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
    await act(async () =>
      screen.getAllByRole('button', { name: 'Drain runner' })[0]!.click(),
    );
    expect(button('Draining…')?.disabled).toBe(true);
    expect(button('Drain runner')?.disabled).toBe(false);
    await act(async () => button('Drain runner')!.click());
    expect(container.textContent).toContain('Try later');
    drained = true;
    await act(async () => pending.resolve(jsonResponse({ enabled: false })));
    expect(button('Draining…')).toBeUndefined();
    expect(container.textContent).toContain('Try later');
    await act(async () => button('Refresh nodes')!.click());
    expect(container.textContent).not.toContain('Try later');
  });
});
