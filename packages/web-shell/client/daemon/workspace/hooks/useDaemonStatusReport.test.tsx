/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonMetricsSeriesBucket } from '@qwen-code/sdk/daemon';

// The real provider memoizes its actions object; mirror that with a stable
// reference so `load`/`reload` identities stay put (a fresh object each render
// would loop the resource effect).
const { loadDaemonStatus, actions, workspace } = vi.hoisted(() => {
  const fn = vi.fn();
  const act = { loadDaemonStatus: fn };
  return {
    loadDaemonStatus: fn,
    actions: act,
    workspace: {
      actions: act,
      capabilities: undefined as { features: string[] } | undefined,
      client: {} as object,
    },
  };
});
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => actions,
  useOptionalDaemonWorkspace: () => workspace,
}));

const { useDaemonStatusReport } = await import('./useDaemonStatusReport.js');

describe('useDaemonStatusReport', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    loadDaemonStatus.mockReset();
    workspace.capabilities = undefined;
    workspace.client = {};
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('exposes the loaded data through the `report` alias', async () => {
    // Guards the alias itself: the dialog reads `.report`, but its own test
    // mocks the whole hook, so only this real-hook test catches a regression
    // where `report: result.data` is dropped as "redundant".
    const report = { v: 1, detail: 'summary', status: 'ok', issues: [] };
    loadDaemonStatus.mockResolvedValue(report);
    let result: ReturnType<typeof useDaemonStatusReport> | undefined;

    function TestComponent() {
      result = useDaemonStatusReport({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(result?.report).toBe(report);
    expect(result?.report).toBe(result?.data);
  });

  it('forwards the detail level to loadDaemonStatus (default summary)', async () => {
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'full' });

    function Full() {
      useDaemonStatusReport({ autoLoad: true, detail: 'full' });
      return null;
    }
    await act(async () => {
      root.render((<Full />) as ReactNode);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('full');

    loadDaemonStatus.mockClear();
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'summary' });
    function Default() {
      useDaemonStatusReport({ autoLoad: true });
      return null;
    }
    await act(async () => {
      root.render((<Default />) as ReactNode);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary');
  });

  it('requests incremental metricsSince on subsequent polls and resyncs full series on daemon runId change', async () => {
    workspace.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const makeBucket = (t: number): DaemonMetricsSeriesBucket => ({
      t,
      activeSessions: 1,
      activePrompts: 0,
      queuedPrompts: 0,
      requests: 1,
      errors: 0,
      latencyP50Ms: 5,
      latencyP95Ms: 5,
      promptsCompleted: 0,
      promptQueueWaitP95Ms: 0,
      promptDurationP95Ms: 0,
      llmApiP50Ms: 0,
      llmApiP95Ms: 0,
      llmApiErrors: 0,
      llmApiRetries: 0,
      cpuPercent: 0,
      rssBytes: 100,
      heapUsedBytes: 50,
      eventLoopLagP99Ms: 20,
      pipeInBytes: 0,
      pipeOutBytes: 0,
      sseConnections: 0,
      wsConnections: 0,
      acpConnections: 0,
      rateLimitRejected: 0,
      tokensIn: 0,
      tokensOut: 0,
      childCpuPercent: 0,
      childRssBytes: 0,
    });
    const makeReport = (runId: string, ts: number[]) => ({
      v: 1,
      detail: 'summary',
      status: 'ok',
      issues: [],
      daemon: {
        pid: 1,
        uptimeMs: 1000,
        mode: 'http-bridge',
        workspaceCwd: '/w',
        runId,
      },
      runtime: { metrics: { series: ts.map(makeBucket) } },
    });

    loadDaemonStatus
      .mockResolvedValueOnce(makeReport('run-1', [10_000, 15_000]))
      .mockResolvedValueOnce(makeReport('run-1', [20_000]))
      // Daemon restarted: incremental response carries new runId -> triggers full resync.
      .mockResolvedValueOnce(makeReport('run-2', [30_000]))
      .mockResolvedValueOnce(makeReport('run-2', [25_000, 30_000]));

    let latest: ReturnType<typeof useDaemonStatusReport> | undefined;
    function Incremental() {
      latest = useDaemonStatusReport({
        autoLoad: true,
        detail: 'summary',
        incrementalMetrics: true,
      });
      return null;
    }

    await act(async () => {
      root.render((<Incremental />) as ReactNode);
    });
    expect(loadDaemonStatus).toHaveBeenNthCalledWith(1, 'summary', {
      metricsSince: 0,
    });
    expect(latest?.report?.runtime.metrics?.series.map((b) => b.t)).toEqual([
      10_000, 15_000,
    ]);

    await act(async () => {
      await latest!.reload();
    });
    expect(loadDaemonStatus).toHaveBeenNthCalledWith(2, 'summary', {
      metricsSince: 15_000,
    });
    expect(latest?.report?.runtime.metrics?.series.map((b) => b.t)).toEqual([
      10_000, 15_000, 20_000,
    ]);

    await act(async () => {
      await latest!.reload();
    });
    expect(loadDaemonStatus).toHaveBeenNthCalledWith(3, 'summary', {
      metricsSince: 20_000,
    });
    expect(loadDaemonStatus).toHaveBeenNthCalledWith(4, 'summary', {
      metricsSince: 0,
    });
    expect(latest?.report?.runtime.metrics?.series.map((b) => b.t)).toEqual([
      25_000, 30_000,
    ]);
  });

  it('forwards workspaceId only for full reports and reloads when it changes', async () => {
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'full' });

    function Full({ workspaceId }: { workspaceId?: string }) {
      useDaemonStatusReport({
        autoLoad: true,
        detail: 'full',
        workspaceId,
      });
      return null;
    }

    await act(async () => {
      root.render(<Full workspaceId="ws-secondary" />);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('full', {
      workspace: 'ws-secondary',
    });

    loadDaemonStatus.mockClear();
    await act(async () => {
      root.render(<Full />);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('full');

    loadDaemonStatus.mockClear();
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'summary' });
    function Summary({ workspaceId }: { workspaceId?: string }) {
      useDaemonStatusReport({
        autoLoad: true,
        detail: 'summary',
        workspaceId,
      });
      return null;
    }
    await act(async () => {
      root.render(<Summary workspaceId="ws-secondary" />);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary');
  });
});
