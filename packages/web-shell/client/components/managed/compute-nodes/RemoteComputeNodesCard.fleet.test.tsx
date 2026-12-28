// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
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
  it('shows the first load and hides the card when there are no hosts', async () => {
    const pending = Promise.withResolvers<Response>();
    render(
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={() => pending.promise} fleetOnly />
      </I18nProvider>,
    );
    expect(screen.getByText('GitHub Actions')).toBeTruthy();
    expect(button('Refreshing…')?.disabled).toBe(true);
    await act(async () => pending.resolve(jsonResponse({ nodes: [] })));
    expect(screen.queryByText('GitHub Actions')).toBeNull();
  });

  it('blocks node actions while a runner change is pending', async () => {
    const pending = Promise.withResolvers<Response>();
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
    const pending = Promise.withResolvers<Response>();
    const signals: (AbortSignal | null | undefined)[] = [];
    const request: WorkerGatewayRequester = async (_path, init) => {
      signals.push(init?.signal);
      return signals.length === 2
        ? pending.promise
        : jsonResponse({
            nodes: [makeWorkerNode({ fleet: { enabled: true } })],
          });
    };
    const card = (pollKey: number) => (
      <I18nProvider language="en">
        <RemoteComputeNodesCard request={request} fleetOnly pollKey={pollKey} />
      </I18nProvider>
    );
    const view = render(card(0));
    await screen.findByRole('button', { name: 'Drain runner' });
    await act(async () => view.rerender(card(1)));
    expect(signals).toHaveLength(2);
    expect(button('Refresh nodes')?.disabled).toBe(false);
    await act(async () => view.rerender(card(2)));
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    await act(async () => pending.resolve(jsonResponse({ nodes: [] })));
    expect(button('Drain runner')).toBeUndefined();
    await act(async () => view.rerender(card(3)));
    await screen.findByRole('button', { name: 'Drain runner' });
    expect(signals).toHaveLength(3);
  });

  it('styles a fleet load failure as an alert', async () => {
    await renderCard(async () => jsonResponse({}, 502), true);
    expect(
      screen.getByRole('alert').classList.contains('text-destructive'),
    ).toBe(true);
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
    const host = (name: string) => within(screen.getByRole('group', { name }));
    await act(async () =>
      host('a').getByRole('button', { name: 'Drain runner' }).click(),
    );
    expect(button('Draining…')?.disabled).toBe(true);
    expect(button('Drain runner')?.disabled).toBe(false);
    await act(async () =>
      host('b').getByRole('button', { name: 'Drain runner' }).click(),
    );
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
});
