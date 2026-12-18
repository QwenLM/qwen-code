/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';

const mocks = vi.hoisted(() => ({
  createdHostMemoryOptions: [] as Array<{
    getDaemonTreeRssBytes?: () => number;
    getBudgetTotalBytes?: () => number | undefined;
  }>,
  resolveDaemonMemoryBudget: vi.fn(() => ({ availableMemoryMb: 4_096 })),
}));

vi.mock('../host-memory-monitor.js', () => ({
  createHostMemoryMonitor: (options: {
    getDaemonTreeRssBytes?: () => number;
    getBudgetTotalBytes?: () => number | undefined;
  }) => {
    mocks.createdHostMemoryOptions.push(options);
    return {
      snapshot: () => ({}),
      refresh: async () => ({}),
      dispose: () => {},
    };
  },
  readDaemonTreeRssBytes: () => 12_345,
}));

vi.mock('@qwen-code/acp-bridge/daemonMemoryBudget', () => ({
  resolveDaemonMemoryBudget: mocks.resolveDaemonMemoryBudget,
}));

const { createServeHealthMonitors } = await import('./health-monitors.js');

function budget(availableMemoryMb: number): DaemonMemoryBudget {
  return { availableMemoryMb } as unknown as DaemonMemoryBudget;
}

function disabledDiskSpaceSnapshot() {
  return {
    enabled: true as const,
    level: 'ok' as const,
    sampledAtMs: 0,
    mounts: [],
  };
}

describe('createServeHealthMonitors default host memory wiring', () => {
  beforeEach(() => {
    mocks.createdHostMemoryOptions.length = 0;
    mocks.resolveDaemonMemoryBudget.mockClear();
  });

  it('uses the daemon memory budget as the daemon-tree denominator', () => {
    const monitors = createServeHealthMonitors(
      true,
      false,
      { getDiskSpaceSnapshot: disabledDiskSpaceSnapshot },
      {},
      '/workspace',
      budget(8_192),
    );
    expect(mocks.createdHostMemoryOptions).toHaveLength(1);
    const options = mocks.createdHostMemoryOptions[0]!;
    expect(options.getDaemonTreeRssBytes?.()).toBe(12_345);
    expect(options.getBudgetTotalBytes?.()).toBe(8_192 * 1024 * 1024);
    expect(mocks.resolveDaemonMemoryBudget).not.toHaveBeenCalled();
    monitors.dispose();
  });

  it('resolves the cgroup/host memory denominator when direct-embed callers omit a budget', () => {
    const monitors = createServeHealthMonitors(
      true,
      false,
      { getDiskSpaceSnapshot: disabledDiskSpaceSnapshot },
      {},
      '/workspace',
    );
    expect(mocks.resolveDaemonMemoryBudget).toHaveBeenCalledTimes(1);
    const options = mocks.createdHostMemoryOptions[0]!;
    expect(options.getBudgetTotalBytes?.()).toBe(4_096 * 1024 * 1024);
    monitors.dispose();
  });
});
