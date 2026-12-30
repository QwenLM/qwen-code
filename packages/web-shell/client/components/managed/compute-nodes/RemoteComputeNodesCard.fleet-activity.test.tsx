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
import { FleetActivity } from './FleetResources';
import { jsonResponse, makeWorkerNode } from './personal-worker-test-fixtures';
import {
  createWorkerGatewayClient,
  type WorkerGatewayNode,
  type WorkerGatewayRequester,
} from './worker-gateway-client';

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
        state: 'running' as const,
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

describe('RemoteComputeNodesCard fleet activity and refresh edge cases', () => {
  it('times out a hung background refresh and resumes polling', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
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
    }
  });

  it('treats a timed-out response that later resolves as a refresh failure', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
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
    }
  });

  it('ignores a superseded request that resolves after a newer refresh succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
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
            releaseStale = () =>
              resolve(jsonResponse({ nodes: [fleetHost('stale', 30_000)] }));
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
        releaseStale?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).not.toContain('Host stale');
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('ignores a paused background request that resolves after it is aborted', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    let release: (() => void) | undefined;
    const request: WorkerGatewayRequester = async (path) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (calls === 1) return jsonResponse({ nodes: [] });
      return new Promise<Response>((resolve) => {
        release = () =>
          resolve(jsonResponse({ nodes: [fleetHost('stale', 30_000)] }));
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
        release?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).not.toContain('Host stale');
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('ignores a paused background request that times out', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let calls = 0;
    const request: WorkerGatewayRequester = async (path) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      if (calls === 1) return jsonResponse({ nodes: [] });
      return new Promise<Response>(() => {});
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
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('does not start a background poll during a foreground refresh', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      let calls = 0;
      let release: (() => void) | undefined;
      const request: WorkerGatewayRequester = async (path) => {
        if (path !== '/v1/personal-workers/nodes')
          return jsonResponse({ workspaces: [] });
        calls += 1;
        if (calls === 1)
          return jsonResponse({ nodes: [fleetHost('a', 30_000)] });
        if (calls === 2) {
          document.dispatchEvent(new Event('visibilitychange'));
          return new Promise<Response>((resolve) => {
            release = () =>
              resolve(jsonResponse({ nodes: [fleetHost('a', 30_000)] }));
          });
        }
        return jsonResponse({ nodes: [fleetHost('b', 30_000)] });
      };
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
      expect(calls).toBe(1);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calls).toBe(2);
      await act(async () => {
        release!();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(button('Refresh nodes')!.disabled).toBe(false);
      expect(view.container.textContent).toContain('a/b · a · test');
    } finally {
      cleanup();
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
      screen.getByRole('link', {
        name: 'Slot 1 · Runner #987 busy: Linux · GitHub logs',
      }),
    ).toBeTruthy();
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
    const fakeSetTimeout = window.setTimeout;
    const delays: number[] = [];
    window.setTimeout = ((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      delays.push(Number(delay));
      return fakeSetTimeout(handler, delay, ...args);
    }) as typeof window.setTimeout;
    try {
      render(
        <I18nProvider language="en">
          <FleetActivity fleet={fleet} deadline={performance.now() + 30_000} />
        </I18nProvider>,
      );
      expect(delays).toContain(12_000);
      expect(delays).not.toContain(1000);
    } finally {
      window.setTimeout = fakeSetTimeout;
      cleanup();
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
    }
  });

  it('keeps advancing after a forward wall jump is corrected', async () => {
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
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).toContain('a/b · a · test');
      vi.setSystemTime(Date.now() - 60_000);
      await act(() => vi.advanceTimersByTimeAsync(25_000));
      expect(view.container.textContent).not.toContain('a/b · a · test');
    } finally {
      cleanup();
    }
  });

  it('does not jump forward when a backward wall adjustment is corrected', async () => {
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
      vi.setSystemTime(Date.now() - 60_000);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).toContain('a/b · a · test');
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(view.container.textContent).toContain('a/b · a · test');
    } finally {
      cleanup();
    }
  });

  it('keeps report details when a hidden tab corrects a backward wall adjustment', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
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
      vi.setSystemTime(Date.now() - 60_000);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).toContain('a/b · a · test');
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(view.container.textContent).toContain('a/b · a · test');
    } finally {
      cleanup();
    }
  });

  it('expires reports after a long hidden period', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const request = vi.fn(async () =>
        jsonResponse({ nodes: [fleetHost('a', 30_000)] }),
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
      vi.setSystemTime(Date.now() + 31_000);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(view.container.textContent).not.toContain('a/b · a · test');
    } finally {
      cleanup();
    }
  });

  it('uses the card monotonic clock for activity age after a forward wall jump', async () => {
    vi.useFakeTimers();
    const baseHost = fleetHost('a', 30_000);
    const jobHost = {
      ...baseHost,
      fleet: {
        ...baseHost.fleet,
        report: {
          ...baseHost.fleet.report,
          resources: {
            ...baseHost.fleet.report.resources,
            busyRunners: [
              {
                slot: 2,
                runnerId: 71,
                validMs: 9000,
                job: {
                  id: 78,
                  runId: 42,
                  name: 'Linux jump',
                  validMs: 5000,
                },
              },
            ],
          },
        },
      },
    };
    let currentNodes: (typeof jobHost)[] = [];
    const request = vi.fn(async (path: string) =>
      path === '/v1/personal-workers/nodes'
        ? jsonResponse({ nodes: currentNodes })
        : jsonResponse({ workspaces: [] }),
    );
    try {
      await act(async () => {
        render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText('Linux jump')).toBeNull();
      currentNodes = [jobHost];
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        button('Refresh nodes')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText('Linux jump')).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(screen.queryByText('Linux jump')).toBeNull();
      expect(
        screen.getByText('Job name, PR/branch, elapsed time and logs: unknown'),
      ).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('does not add list request latency to job elapsed time', async () => {
    vi.useFakeTimers();
    const base = fleetHost('a', 30_000);
    const jobHost = {
      ...base,
      fleet: {
        ...base.fleet,
        report: {
          ...base.fleet.report,
          resources: {
            ...base.fleet.report.resources,
            busyRunners: [
              {
                slot: 1,
                runnerId: 987,
                validMs: 12000,
                job: {
                  id: 78,
                  runId: 42,
                  name: 'Linux',
                  branch: 'fix/one',
                  elapsedMs: 60000,
                  validMs: 25000,
                },
              },
            ],
          },
        },
      },
    };
    try {
      const request = vi.fn(async (path: string) => {
        if (path === '/v1/personal-workers/nodes') {
          vi.setSystemTime(Date.now() + 2000);
          return jsonResponse({ nodes: [jobHost] });
        }
        return jsonResponse({ workspaces: [] });
      });
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <I18nProvider language="en">
            <RemoteComputeNodesCard request={request} fleetOnly pollingPaused />
          </I18nProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.container.textContent).toContain('Elapsed: 01:00');
    } finally {
      cleanup();
    }
  });

  it('does not double-count elapsed time across polling with an unchanged deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const jobNode = (remainingMs: number) => {
      const base = fleetHost('a', remainingMs);
      return {
        ...base,
        fleet: {
          ...base.fleet,
          report: {
            ...base.fleet.report,
            resources: {
              ...base.fleet.report.resources,
              busyRunners: [
                {
                  slot: 1,
                  runnerId: 987,
                  validMs: 12000,
                  job: {
                    id: 78,
                    runId: 42,
                    name: 'Linux',
                    branch: 'fix/one',
                    elapsedMs: 60000,
                    validMs: 25000,
                  },
                },
              ],
            },
          },
        },
      };
    };
    let calls = 0;
    const request: WorkerGatewayRequester = async (path) => {
      if (path !== '/v1/personal-workers/nodes')
        return jsonResponse({ workspaces: [] });
      calls += 1;
      return jsonResponse({
        nodes: [jobNode(30_000 - (calls - 1) * 10_000)],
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
        await Promise.resolve();
      });
      expect(view.container.textContent).toContain('Elapsed: 01:00');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calls).toBe(2);
      expect(view.container.textContent).toContain('Elapsed: 01:10');
    } finally {
      cleanup();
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
      'Enable runner is not enabled on this worker gateway yet.',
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
