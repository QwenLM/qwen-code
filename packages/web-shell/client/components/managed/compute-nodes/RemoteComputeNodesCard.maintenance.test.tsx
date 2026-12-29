// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen } from '@testing-library/react';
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

function button(name: string) {
  return screen.queryByRole<HTMLButtonElement>('button', { name }) ?? undefined;
}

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

describe('RemoteComputeNodesCard maintenance edges', () => {
  it('keeps and retries the default card after an initial timeout', async () => {
    let nodeCalls = 0;
    let workspaceCalls = 0;
    let policyCalls = 0;
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        nodeCalls++;
        return nodeCalls === 1
          ? new Promise<Response>(() => {})
          : jsonResponse({ nodes: [makeWorkerNode()] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        workspaceCalls++;
        return jsonResponse({ workspaces: [makePersonalWorkspace()] });
      }
      if (path === '/managed/local/ops/status') {
        policyCalls++;
        return jsonResponse({
          workerGateway: { enabled: true, externalShellEnabled: true },
        });
      }
      return jsonResponse({}, 404);
    });
    await renderTimed(request, false);
    expect(nodeCalls).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByRole('alert').textContent).toBe(
      'The worker gateway request timed out. Please try again.',
    );
    expect(screen.getByTestId('remote-compute-nodes-card')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nodeCalls).toBe(2);
    expect(workspaceCalls).toBe(1);
    expect(policyCalls).toBe(1);
    expect(screen.getByText(/Bound external workspaces \(1\)/)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nodeCalls).toBe(3);
    expect(workspaceCalls).toBe(1);
    expect(policyCalls).toBe(1);
    await act(async () => {
      button('Refresh nodes')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nodeCalls).toBe(4);
    expect(workspaceCalls).toBe(2);
    expect(policyCalls).toBe(1);
  });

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

  it.each([
    ['Drain', '/v1/personal-workers/nodes/a/drain', 'POST'],
    ['Remove', '/v1/personal-workers/nodes/a', 'DELETE'],
  ] as const)(
    'bounds %s with the 30 second action timeout',
    async (action, actionPath, method) => {
      let pending: AbortSignal | null | undefined;
      const request: WorkerGatewayRequester = async (path, init) => {
        if (path === '/v1/personal-workers/nodes') {
          return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
        }
        if (path === actionPath && init?.method === method) {
          pending = init.signal;
          return new Promise(() => {});
        }
        if (path === '/v1/personal-workers/workspaces') {
          return jsonResponse({ workspaces: [] });
        }
        return jsonResponse({}, 404);
      };
      await renderTimed(request, false);
      await act(async () => {
        if (action === 'Drain') {
          screen.getByTestId('worker-toggle-drain').click();
        } else {
          button('Remove')!.click();
        }
      });
      if (action === 'Remove') {
        await act(async () => button('Confirm remove')!.click());
      }
      expect(pending).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(pending?.aborted).toBe(true);
      expect(screen.getByRole('alert').textContent).toBe(
        'The worker gateway request timed out. Please try again.',
      );
    },
  );

  it('clears a stale action error when a background refresh becomes unsupported', async () => {
    let listCalls = 0;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path === '/v1/personal-workers/nodes') {
        listCalls++;
        return listCalls === 1
          ? jsonResponse({ nodes: [fleetHost('a', 30_000)] })
          : jsonResponse({ error: { code: 'not_found' } }, 404);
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
      return jsonResponse({}, 404);
    };
    await renderTimed(request, false);
    await act(async () => button('Probe')!.click());
    expect(screen.getByRole('alert').textContent).toContain('Probe failed');
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(listCalls).toBe(2);
    expect(screen.getByRole('alert').textContent).toContain(
      'Failed to load remote compute nodes',
    );
    expect(screen.getByRole('alert').textContent).not.toContain('Probe failed');
  });

  it('localizes unsupported runner actions and links the button to its host', async () => {
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
      }
      if (
        path === '/v1/personal-workers/nodes/a/runner' &&
        init?.method === 'POST'
      ) {
        return jsonResponse({ error: { code: 'not_found' } }, 404);
      }
      return jsonResponse({}, 404);
    };
    await renderTimed(request, true);
    const runnerButton = button('Enable runner')!;
    const describedBy = runnerButton.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'Host a',
    );
    await act(async () => runnerButton.click());
    expect(screen.getByRole('alert').textContent).toBe(
      'Enable runner is not enabled on this worker gateway yet.',
    );
    expect(button('Enable runner')?.disabled).toBe(false);
  });

  it('surfaces a newer background failure instead of a stale foreground error', async () => {
    let listCalls = 0;
    const request: WorkerGatewayRequester = async (path, init) => {
      if (path === '/v1/personal-workers/nodes') {
        listCalls++;
        if (listCalls === 1) {
          return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
        }
        return jsonResponse(
          { error: { code: 'unavailable', message: 'Refresh failed' } },
          503,
        );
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
      return jsonResponse({}, 404);
    };
    await renderTimed(request, false);
    await act(async () => button('Probe')!.click());
    expect(screen.getByRole('alert').textContent).toContain('Probe failed');
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(listCalls).toBe(2);
    expect(screen.getByRole('alert').textContent).toContain('Refresh failed');
    expect(screen.getByRole('alert').textContent).not.toContain('Probe failed');
  });
});
