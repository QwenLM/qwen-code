// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import {
  OVERLOAD_POLL_INTERVAL_MS,
  OVERLOAD_REFUSAL_TTL_MS,
  useDaemonOverloadPause,
} from './useDaemonOverloadPause.js';

const providerMock = vi.hoisted(() => ({
  workspace: undefined as
    | { actions: { loadDaemonStatus: ReturnType<typeof vi.fn> } }
    | undefined,
}));

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useOptionalDaemonWorkspace: () => providerMock.workspace,
}));

function reportWith(
  overloaded: boolean,
  status: 'ok' | 'warning' | 'error' = overloaded ? 'warning' : 'ok',
  issueCount = overloaded ? 1 : 0,
): DaemonStatusReport {
  return {
    status,
    issues: Array.from({ length: issueCount }, (_, index) => ({
      code: `issue_${index}`,
      severity: status === 'error' ? 'error' : 'warning',
      message: `Issue ${index}`,
    })),
    runtime: {
      loadAdmission: {
        enabled: true,
        overloaded,
        reason: overloaded ? 'cpu_load' : null,
        loadRatio: overloaded ? 2.5 : 0.3,
        eventLoopLagP99Ms: 20,
        sampledAtMs: 1_000,
      },
    },
  } as unknown as DaemonStatusReport;
}

function deferredReport() {
  let resolve!: (report: DaemonStatusReport) => void;
  const promise = new Promise<DaemonStatusReport>((executor) => {
    resolve = executor;
  });
  return { promise, resolve };
}

describe('useDaemonOverloadPause', () => {
  let loadDaemonStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    loadDaemonStatus = vi.fn().mockResolvedValue(reportWith(false));
    providerMock.workspace = { actions: { loadDaemonStatus } };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      value: false,
      configurable: true,
    });
  });

  const renderPause = (
    refusal: { message: string; expiresAt: number } | null = null,
    enabled = true,
  ) => {
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal, onRefusalExpired }),
    );
    return { view, onRefusalExpired };
  };

  const flush = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  it('fetches the lightweight summary once on mount, before any interval tick', async () => {
    renderPause();
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary', {
      includeMetrics: false,
    });
  });

  it('pauses while the poll reports overload', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(true);
    expect(view.result.current.loadAdmission?.loadRatio).toBe(2.5);
  });

  it('stays unpaused with a normal poll and no refusal', async () => {
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  it('stays unpaused when the daemon omits the field entirely', async () => {
    loadDaemonStatus.mockResolvedValue({
      runtime: {},
    } as unknown as DaemonStatusReport);
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  it('tolerates a missing workspace provider without throwing', async () => {
    providerMock.workspace = undefined;
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(false);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  it('pauses on an unexpired refusal even while the poll looks normal', async () => {
    const { view } = renderPause({
      message: 'System overloaded (cpu_load…)',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(false);
    expect(view.result.current.refusalMessage).toBe(
      'System overloaded (cpu_load…)',
    );
  });

  it('expires the refusal hint and notifies the caller', async () => {
    const { view, onRefusalExpired } = renderPause({
      message: 'hint',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    expect(view.result.current.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(OVERLOAD_REFUSAL_TTL_MS + 1);
    expect(onRefusalExpired).toHaveBeenCalledTimes(1);
    view.rerender();
    expect(view.result.current.paused).toBe(false);
  });

  it('keeps pausing when the poll confirms overload past the hint expiry', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view, onRefusalExpired } = renderPause({
      message: 'hint',
      expiresAt: Date.now() + OVERLOAD_REFUSAL_TTL_MS,
    });
    await flush();
    await vi.advanceTimersByTimeAsync(OVERLOAD_REFUSAL_TTL_MS + 1);
    expect(onRefusalExpired).toHaveBeenCalledTimes(1);
    view.rerender();
    expect(view.result.current.paused).toBe(true);
  });

  it('reloads on the poll interval while enabled', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(3);
  });

  it('does not stack requests while one summary is still in flight', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    loadDaemonStatus.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  it('does not poll while the tab is hidden', async () => {
    renderPause();
    await flush();
    loadDaemonStatus.mockClear();
    Object.defineProperty(document, 'hidden', {
      value: true,
      configurable: true,
    });
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  it('does not poll while disabled', async () => {
    renderPause(null, false);
    await flush();
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).not.toHaveBeenCalled();
  });

  it('drops a stale overloaded verdict once status polls keep failing', async () => {
    loadDaemonStatus.mockResolvedValueOnce(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);
    loadDaemonStatus.mockRejectedValue(new Error('502 from proxy'));
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  it.each([true, false])(
    'does not revive an old pause while the next retry is pending (overload=%o)',
    async (initiallyOverloaded) => {
      loadDaemonStatus.mockResolvedValueOnce(reportWith(initiallyOverloaded));
      const { view } = renderPause();
      await flush();
      expect(view.result.current.paused).toBe(initiallyOverloaded);

      loadDaemonStatus.mockRejectedValueOnce(new Error('502 from proxy'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
      });
      await flush();
      expect(loadDaemonStatus).toHaveBeenCalledTimes(2);
      expect(view.result.current.paused).toBe(false);

      const recovery = deferredReport();
      loadDaemonStatus.mockImplementationOnce(() => recovery.promise);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
      });
      expect(loadDaemonStatus).toHaveBeenCalledTimes(3);
      expect(view.result.current.paused).toBe(false);
      expect(view.result.current.pollOverloaded).toBe(false);

      recovery.resolve(reportWith(initiallyOverloaded));
      await flush();
      expect(view.result.current.paused).toBe(initiallyOverloaded);
    },
  );

  it('preserves an old pause while a healthy refresh is pending', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.paused).toBe(true);

    const refresh = deferredReport();
    loadDaemonStatus.mockImplementationOnce(() => refresh.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
    });
    expect(loadDaemonStatus).toHaveBeenCalledTimes(2);
    expect(view.result.current.paused).toBe(true);

    refresh.resolve(reportWith(false));
    await flush();
    expect(view.result.current.paused).toBe(false);
  });

  it('does not stack an interval request on a pending mount request', async () => {
    loadDaemonStatus.mockImplementationOnce(() => new Promise(() => {}));
    renderPause();
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  it('issues no mount request while hidden and loads once visible', async () => {
    Object.defineProperty(document, 'hidden', {
      value: true,
      configurable: true,
    });
    renderPause();
    await flush();
    expect(loadDaemonStatus).not.toHaveBeenCalled();
    Object.defineProperty(document, 'hidden', {
      value: false,
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
  });

  it('drops the poll pause when enabled flips false (daemon offline)', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(true));
    let enabled = true;
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal: null, onRefusalExpired }),
    );
    await flush();
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(true);

    // useDaemonResource retains the last payload with error unset when
    // disabled; the hook must not keep creation paused across an outage.
    enabled = false;
    view.rerender();
    expect(view.result.current.paused).toBe(false);
    expect(view.result.current.pollOverloaded).toBe(false);
    expect(view.result.current.healthStatus).toBeUndefined();
    expect(view.result.current.issueCount).toBe(0);
  });

  it('exposes healthStatus and issueCount from the shared lightweight poll and drops them on failure', async () => {
    loadDaemonStatus.mockResolvedValueOnce(reportWith(false, 'error', 3));
    const { view } = renderPause();
    await flush();
    expect(view.result.current.healthStatus).toBe('error');
    expect(view.result.current.issueCount).toBe(3);
    expect(view.result.current.issues).toHaveLength(3);

    loadDaemonStatus.mockRejectedValueOnce(new Error('503'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
    });
    await flush();
    expect(view.result.current.healthStatus).toBeUndefined();
    expect(view.result.current.issueCount).toBe(0);
    expect(view.result.current.issues).toEqual([]);
  });

  it('suspends lightweight polling while suspended, accepts synced dialog summaries, and resumes on close', async () => {
    loadDaemonStatus.mockResolvedValue(reportWith(false, 'ok', 0));
    let suspended = false;
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({
        enabled: true,
        suspended,
        refusal: null,
        onRefusalExpired,
      }),
    );
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(view.result.current.healthStatus).toBe('ok');
    loadDaemonStatus.mockClear();

    // Open DaemonStatusDialog: outer lightweight polling stops completely.
    suspended = true;
    view.rerender();
    await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS * 3);
    expect(loadDaemonStatus).not.toHaveBeenCalled();

    // Dialog feeds back a fresh warning + overloaded summary without double polling.
    act(() => {
      view.result.current.syncSummary({
        report: reportWith(true, 'warning', 2),
      });
    });
    expect(view.result.current.healthStatus).toBe('warning');
    expect(view.result.current.issueCount).toBe(2);
    expect(view.result.current.paused).toBe(true);
    expect(view.result.current.pollOverloaded).toBe(true);

    // Synced dialog error clears stale freshness just like a failed outer poll.
    act(() => {
      view.result.current.syncSummary({
        report: reportWith(true, 'warning', 2),
        error: new Error('dialog poll down'),
      });
    });
    expect(view.result.current.healthStatus).toBeUndefined();
    expect(view.result.current.issueCount).toBe(0);
    expect(view.result.current.pollOverloaded).toBe(false);

    // Close dialog: lightweight polling resumes immediately and clears synced error.
    loadDaemonStatus.mockResolvedValue(reportWith(false, 'ok', 0));
    suspended = false;
    view.rerender();
    await flush();
    expect(loadDaemonStatus).toHaveBeenCalledTimes(1);
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary', {
      includeMetrics: false,
    });
    expect(view.result.current.healthStatus).toBe('ok');
    expect(view.result.current.issueCount).toBe(0);
  });

  it('surfaces runtime.diskSpace from the same summary poll and clears it on error, disable, or disabled snapshot', async () => {
    const diskSpace = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    loadDaemonStatus.mockResolvedValue({
      runtime: {
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.2,
          eventLoopLagP99Ms: 10,
          sampledAtMs: 1_000,
        },
        diskSpace,
      },
    } as unknown as DaemonStatusReport);

    let enabled = true;
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal: null, onRefusalExpired }),
    );
    await flush();
    expect(view.result.current.paused).toBe(false);
    expect(view.result.current.diskSpace).toEqual(diskSpace);

    // Disabled hides stale disk alerts immediately.
    enabled = false;
    view.rerender();
    expect(view.result.current.diskSpace).toBeUndefined();

    // Poll error clears stale disk alerts rather than reviving cached data.
    enabled = true;
    loadDaemonStatus.mockRejectedValueOnce(new Error('network down'));
    view.rerender();
    await flush();
    expect(view.result.current.diskSpace).toBeUndefined();

    // Disabled disk snapshot from daemon is treated as inactive.
    loadDaemonStatus.mockResolvedValueOnce({
      runtime: {
        diskSpace: { ...diskSpace, enabled: false },
      },
    } as unknown as DaemonStatusReport);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
    });
    expect(view.result.current.diskSpace).toBeUndefined();
  });

  it('surfaces runtime.hostMemory from the same summary poll and clears it on error, disable, or disabled snapshot', async () => {
    const hostMemory = {
      enabled: true,
      level: 'warning' as const,
      source: 'meminfo' as const,
      scope: 'host' as const,
      usedBytes: 56 * 1024 ** 3,
      availableBytes: 8 * 1024 ** 3,
      totalBytes: 64 * 1024 ** 3,
      usedRatio: 0.875,
      sampledAtMs: 1_700_000_000_000,
    };
    loadDaemonStatus.mockResolvedValue({
      runtime: {
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.2,
          eventLoopLagP99Ms: 10,
          sampledAtMs: 1_000,
        },
        hostMemory,
      },
    } as unknown as DaemonStatusReport);

    let enabled = true;
    const onRefusalExpired = vi.fn();
    const view = renderHook(() =>
      useDaemonOverloadPause({ enabled, refusal: null, onRefusalExpired }),
    );
    await flush();
    expect(view.result.current.paused).toBe(false);
    expect(view.result.current.hostMemory).toEqual(hostMemory);

    // Disabled hides stale host-memory alerts immediately.
    enabled = false;
    view.rerender();
    expect(view.result.current.hostMemory).toBeUndefined();

    // Poll error clears stale host-memory alerts rather than reviving cached data.
    enabled = true;
    loadDaemonStatus.mockRejectedValueOnce(new Error('network down'));
    view.rerender();
    await flush();
    expect(view.result.current.hostMemory).toBeUndefined();

    // Disabled host-memory snapshot from daemon is treated as inactive.
    loadDaemonStatus.mockResolvedValueOnce({
      runtime: {
        hostMemory: { ...hostMemory, enabled: false },
      },
    } as unknown as DaemonStatusReport);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OVERLOAD_POLL_INTERVAL_MS);
    });
    expect(view.result.current.hostMemory).toBeUndefined();
  });

  it('does not let an in-flight outer poll clear a dialog-synced error after suspension', async () => {
    let resolveOuter!: (report: DaemonStatusReport) => void;
    loadDaemonStatus.mockImplementationOnce(
      () =>
        new Promise<DaemonStatusReport>((resolve) => {
          resolveOuter = resolve;
        }),
    );
    let suspended = false;
    const view = renderHook(() =>
      useDaemonOverloadPause({
        enabled: true,
        suspended,
        refusal: null,
        onRefusalExpired: vi.fn(),
      }),
    );

    // Suspend while the mount lightweight poll is still in flight, then sync a dialog error.
    suspended = true;
    view.rerender();
    act(() => {
      view.result.current.syncSummary({
        error: new Error('dialog summary failed'),
      });
    });

    // Late resolution of the pre-suspension outer poll must not wipe syncedError.
    await act(async () => {
      resolveOuter(reportWith(true, 'warning', 2));
      await Promise.resolve();
    });
    expect(view.result.current.healthStatus).toBeUndefined();
    expect(view.result.current.issueCount).toBe(0);
    expect(view.result.current.pollOverloaded).toBe(false);
  });

  it('degrades to no reading when a status envelope arrives without a runtime block', async () => {
    // Older daemons and partial fixtures answer with the envelope only; the
    // nested read must not throw the App into its root ErrorBoundary.
    loadDaemonStatus.mockResolvedValue({
      status: 'ok',
      issues: [],
    } as unknown as DaemonStatusReport);
    const { view } = renderPause();
    await flush();
    expect(view.result.current.healthStatus).toBe('ok');
    expect(view.result.current.issueCount).toBe(0);
    expect(view.result.current.loadAdmission).toBeUndefined();
    expect(view.result.current.diskSpace).toBeUndefined();
    expect(view.result.current.pollOverloaded).toBe(false);
    expect(view.result.current.paused).toBe(false);
  });
});
