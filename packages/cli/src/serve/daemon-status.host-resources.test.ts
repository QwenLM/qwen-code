/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { makeOptions } from './daemon-status.test-helpers.js';
import type { HostResourceLimitsSnapshot } from './host-resource-limits.js';

function healthySnapshot(): HostResourceLimitsSnapshot {
  return {
    enabled: true,
    sampledAtMs: 5_000,
    fd: { open: 120, softLimit: 4096, ratio: 0.0293, level: 'ok' },
    inotify: {
      daemonWatches: 247,
      userWatches: 1_000,
      maxUserWatches: 8_192,
      ratio: 0.1221,
      level: 'ok',
    },
    processTree: {
      processCount: 12,
      totalRssBytes: 512 * 1024 ** 2,
      availableBytes: 64 * 1024 ** 3,
      ratio: 0.0078,
      level: 'ok',
    },
    acpControlRpc: {
      windowMs: 60_000,
      total: 20,
      timeouts: 0,
      timeoutRatio: 0,
      level: 'ok',
    },
  };
}

function withHostResources(
  snapshot: HostResourceLimitsSnapshot | undefined,
): ReturnType<typeof makeOptions> {
  const options = makeOptions();
  if (snapshot !== undefined) {
    options.getHostResourceLimitsSnapshot = () => snapshot;
  }
  return options;
}

describe('daemon status host resource limits projection', () => {
  it('stays byte-equivalent when no getter is wired', async () => {
    const response = await buildDaemonStatusResponse('summary', makeOptions());
    expect(response.status).toBe('ok');
    expect(response.issues).toEqual([]);
    expect(response.runtime.hostResources).toBeUndefined();

    const health = await buildDaemonStatusResponse('health', makeOptions());
    expect(health.runtime.hostResources).toBeUndefined();
  });

  it('omits disabled snapshots and adds no issues', async () => {
    const disabled: HostResourceLimitsSnapshot = {
      ...healthySnapshot(),
      enabled: false,
      fd: { open: 0, softLimit: null, ratio: null, level: 'ok' },
    };
    const response = await buildDaemonStatusResponse(
      'summary',
      withHostResources(disabled),
    );
    expect(response.status).toBe('ok');
    expect(response.issues).toEqual([]);
    expect(response.runtime.hostResources).toBeUndefined();
  });

  it('projects a healthy snapshot without raising status', async () => {
    const snapshot = healthySnapshot();
    const summary = await buildDaemonStatusResponse(
      'summary',
      withHostResources(snapshot),
    );
    expect(summary.status).toBe('ok');
    expect(summary.issues).toEqual([]);
    expect(summary.runtime.hostResources).toEqual(snapshot);

    const full = await buildDaemonStatusResponse(
      'full',
      withHostResources(snapshot),
    );
    expect(full.runtime.hostResources).toEqual(snapshot);

    const health = await buildDaemonStatusResponse(
      'health',
      withHostResources(snapshot),
    );
    expect(health.runtime.hostResources).toEqual(snapshot);
  });

  it.each([
    [
      'fd',
      {
        fd: { open: 3_400, softLimit: 4_096, ratio: 0.8301, level: 'warning' },
      },
      'daemon_fd_high',
      'warning',
      'warning',
    ],
    [
      'inotify',
      {
        inotify: {
          daemonWatches: 247,
          userWatches: 7_000,
          maxUserWatches: 8_192,
          ratio: 0.8545,
          level: 'warning',
        },
      },
      'daemon_inotify_high',
      'warning',
      'warning',
    ],
    [
      'processTree',
      {
        processTree: {
          processCount: 452,
          totalRssBytes: 50 * 1024 ** 3,
          availableBytes: 64 * 1024 ** 3,
          ratio: 0.7813,
          level: 'warning',
        },
      },
      'daemon_process_tree_memory_high',
      'warning',
      'warning',
    ],
    [
      'acpControlRpc',
      {
        acpControlRpc: {
          windowMs: 60_000,
          total: 10,
          timeouts: 3,
          timeoutRatio: 0.3,
          level: 'warning',
        },
      },
      'daemon_acp_rpc_timeouts_high',
      'warning',
      'warning',
    ],
  ] as const)(
    'raises status on %s warning',
    async (_name, partial, code, severity, expectedStatus) => {
      const snapshot = { ...healthySnapshot(), ...partial };
      const response = await buildDaemonStatusResponse(
        'summary',
        withHostResources(snapshot),
      );
      expect(response.status).toBe(expectedStatus);
      expect(response.runtime.hostResources).toEqual(snapshot);
      expect(response.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code, severity })]),
      );
    },
  );

  it.each([
    [
      'fd',
      {
        fd: { open: 4_000, softLimit: 4_096, ratio: 0.9766, level: 'critical' },
      },
      'daemon_fd_critical',
    ],
    [
      'inotify',
      {
        inotify: {
          daemonWatches: 247,
          userWatches: 7_800,
          maxUserWatches: 8_192,
          ratio: 0.9521,
          level: 'critical',
        },
      },
      'daemon_inotify_critical',
    ],
    [
      'processTree',
      {
        processTree: {
          processCount: 452,
          totalRssBytes: 58 * 1024 ** 3,
          availableBytes: 64 * 1024 ** 3,
          ratio: 0.9063,
          level: 'critical',
        },
      },
      'daemon_process_tree_memory_critical',
    ],
    [
      'acpControlRpc',
      {
        acpControlRpc: {
          windowMs: 60_000,
          total: 10,
          timeouts: 5,
          timeoutRatio: 0.5,
          level: 'critical',
        },
      },
      'daemon_acp_rpc_timeouts_high',
    ],
  ] as const)(
    'raises status to error on %s critical',
    async (_name, partial, code) => {
      const snapshot = { ...healthySnapshot(), ...partial };
      const response = await buildDaemonStatusResponse(
        'summary',
        withHostResources(snapshot),
      );
      expect(response.status).toBe('error');
      expect(response.runtime.hostResources).toEqual(snapshot);
      expect(response.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code, severity: 'error' }),
        ]),
      );
    },
  );
});
