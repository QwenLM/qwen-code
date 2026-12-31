/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonStatusHealthReport,
} from '@qwen-code/sdk/daemon';

const mocks = vi.hoisted(() => {
  const loadDaemonStatus = vi.fn();
  const state: {
    actions: { loadDaemonStatus: typeof loadDaemonStatus };
    capabilities?: { features: string[] };
    client?: object;
  } = {
    actions: { loadDaemonStatus },
    capabilities: undefined,
    client: {},
  };
  return { loadDaemonStatus, state };
});

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useOptionalDaemonWorkspace: () => mocks.state,
}));

const {
  DAEMON_HEALTH_POLL_INTERVAL_MS,
  isInvalidDetailHttpError,
  useDaemonHealthSummary,
} = await import('./useDaemonHealthSummary.js');

function healthReport(
  overrides: Partial<DaemonStatusHealthReport> = {},
): DaemonStatusHealthReport {
  return {
    v: 1,
    detail: 'health',
    generatedAt: '2026-12-14T00:00:00.000Z',
    status: 'ok',
    issues: [],
    daemon: { pid: 100, uptimeMs: 5000, qwenCodeVersion: '0.30.0' },
    runtime: {
      activity: {
        activePrompts: 0,
        pendingPrompts: 0,
        queuedPrompts: 0,
        lastActivityAt: null,
        idleSinceMs: null,
      },
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.4,
        eventLoopLagP99Ms: 22,
        sampledAtMs: 1_000,
      },
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 1_000,
        mounts: [],
      },
    },
    ...overrides,
  };
}

describe('useDaemonHealthSummary capability negotiation and fallback', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.loadDaemonStatus.mockReset();
    mocks.state.capabilities = undefined;
    mocks.state.client = {};
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('polls detail=health when daemon_status_lightweight is advertised', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    mocks.loadDaemonStatus.mockResolvedValue(
      healthReport({
        status: 'warning',
        issues: [
          { code: 'system_overloaded', severity: 'warning', message: 'busy' },
        ],
      }),
    );

    let latest: ReturnType<typeof useDaemonHealthSummary> | undefined;
    function Harness() {
      latest = useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });

    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
    expect(latest?.status).toBe('warning');
    expect(latest?.issueCount).toBe(1);
    expect(latest?.issues).toEqual([
      { code: 'system_overloaded', severity: 'warning', message: 'busy' },
    ]);
    expect(latest?.diskSpace?.level).toBe('ok');
  });

  it('still polls detail=health when workspace.client is undefined', async () => {
    mocks.state.client = undefined;
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    mocks.loadDaemonStatus.mockResolvedValue(healthReport());

    function Harness() {
      useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });

    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
  });

  it('falls back to summary?metrics=0 for older daemons and upgrades once capabilities resolve', async () => {
    mocks.state.capabilities = { features: ['daemon_status'] };
    mocks.loadDaemonStatus.mockResolvedValue(healthReport());

    function Harness() {
      useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenLastCalledWith('summary', {
      includeMetrics: false,
    });

    // Capabilities later advertise daemon_status_lightweight; next interval switches.
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenLastCalledWith('health');
  });

  it('latches fallback to summary?metrics=0 on 400 invalid_detail and resets on new client', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const fallbackReport = healthReport({ status: 'ok' });
    mocks.loadDaemonStatus.mockImplementation(async (detail: string) => {
      if (detail === 'health') {
        throw new DaemonHttpError(
          400,
          {
            code: 'invalid_detail',
            error: 'detail must be one of: summary, full',
          },
          'bad detail',
        );
      }
      return fallbackReport;
    });

    let latest: ReturnType<typeof useDaemonHealthSummary> | undefined;
    function Harness() {
      latest = useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(latest?.status).toBe('ok');
    expect(mocks.loadDaemonStatus).toHaveBeenNthCalledWith(1, 'health');
    expect(mocks.loadDaemonStatus).toHaveBeenNthCalledWith(2, 'summary', {
      includeMetrics: false,
    });

    // Next poll uses latched fallback directly without retrying health.
    mocks.loadDaemonStatus.mockClear();
    mocks.loadDaemonStatus.mockResolvedValue(fallbackReport);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('summary', {
      includeMetrics: false,
    });

    // Switching to a new client clears the fallback latch.
    mocks.state.client = {};
    mocks.loadDaemonStatus.mockClear();
    mocks.loadDaemonStatus.mockResolvedValue(healthReport());
    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
  });

  it('does not latch legacy fallback on a 503 that echoes invalid_detail and re-probes health next interval', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const unavailable = new DaemonHttpError(
      503,
      { code: 'invalid_detail', error: 'service unavailable' },
      'unavailable',
    );
    expect(isInvalidDetailHttpError(unavailable)).toBe(false);
    mocks.loadDaemonStatus.mockRejectedValueOnce(unavailable);

    let latest: ReturnType<typeof useDaemonHealthSummary> | undefined;
    function Harness() {
      latest = useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
    expect(latest?.status).toBeUndefined();

    mocks.loadDaemonStatus.mockClear();
    mocks.loadDaemonStatus.mockResolvedValue(healthReport());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
  });

  it('does not throw TypeError or latch fallback on a 400 with null body and re-probes health next interval', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const nullBody = new DaemonHttpError(400, null, 'bad request');
    expect(isInvalidDetailHttpError(nullBody)).toBe(false);
    mocks.loadDaemonStatus.mockRejectedValueOnce(nullBody);

    function Harness() {
      useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');

    mocks.loadDaemonStatus.mockClear();
    mocks.loadDaemonStatus.mockResolvedValue(healthReport());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(mocks.loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadDaemonStatus).toHaveBeenCalledWith('health');
  });

  it('exposes fresh hostMemory from health reports and clears it on poll error', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const hostMemory = {
      enabled: true,
      level: 'warning' as const,
      source: 'meminfo' as const,
      scope: 'host' as const,
      usedBytes: 56 * 1024 ** 3,
      availableBytes: 8 * 1024 ** 3,
      totalBytes: 64 * 1024 ** 3,
      usedRatio: 0.875,
      sampledAtMs: 5_000,
    };
    mocks.loadDaemonStatus.mockResolvedValueOnce(
      healthReport({
        status: 'warning',
        runtime: {
          activity: {
            activePrompts: 0,
            pendingPrompts: 0,
            queuedPrompts: 0,
            lastActivityAt: null,
            idleSinceMs: null,
          },
          hostMemory,
        },
      }),
    );

    let latest: ReturnType<typeof useDaemonHealthSummary> | undefined;
    function Harness() {
      latest = useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(latest?.hostMemory).toEqual(hostMemory);

    await act(async () => {
      latest?.syncSummary({ error: new Error('poll failed') });
    });
    expect(latest?.hostMemory).toBeUndefined();
  });

  it('clears loadAdmission on poll error just like the fresh resource snapshots', async () => {
    mocks.state.capabilities = {
      features: ['daemon_status', 'daemon_status_lightweight'],
    };
    const baseReport = healthReport();
    mocks.loadDaemonStatus.mockResolvedValueOnce({
      ...baseReport,
      runtime: {
        ...baseReport.runtime,
        loadAdmission: {
          enabled: true,
          overloaded: true,
          reason: 'cpu_load',
          loadRatio: 2.5,
          eventLoopLagP99Ms: 100,
          sampledAtMs: 1_000,
        },
        hostMemory: {
          enabled: true,
          level: 'warning',
          source: 'meminfo',
          scope: 'host',
          usedBytes: 56 * 1024 ** 3,
          availableBytes: 8 * 1024 ** 3,
          totalBytes: 64 * 1024 ** 3,
          usedRatio: 0.875,
          sampledAtMs: 1_000,
        },
        diskSpace: {
          enabled: true,
          level: 'ok',
          sampledAtMs: 1_000,
          mounts: [],
        },
      },
    });

    let latest: ReturnType<typeof useDaemonHealthSummary> | undefined;
    function Harness() {
      latest = useDaemonHealthSummary({ enabled: true });
      return null;
    }

    await act(async () => {
      root.render((<Harness />) as ReactNode);
    });
    expect(latest?.loadAdmission?.overloaded).toBe(true);
    expect(latest?.pollOverloaded).toBe(true);

    mocks.loadDaemonStatus.mockRejectedValueOnce(new Error('poll failed'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_POLL_INTERVAL_MS);
    });
    expect(latest?.loadAdmission).toBeUndefined();
    expect(latest?.hostMemory).toBeUndefined();
    expect(latest?.diskSpace).toBeUndefined();
    expect(latest?.pollOverloaded).toBe(false);
  });
});
