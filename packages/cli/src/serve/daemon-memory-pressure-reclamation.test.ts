/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import v8 from 'node:v8';
import { describe, expect, it, vi } from 'vitest';
import { reclaimDetachedSessionsUnderMemoryPressure } from './daemon-memory-pressure.js';

function runtime(release: () => Promise<void>) {
  return {
    workspaceId: 'workspace-1',
    bridge: { releaseDetachedRetainedSessions: release },
  };
}

describe('detached session memory-pressure reclamation', () => {
  it('invokes every runtime at critical pressure using the same RSS sample', async () => {
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const triggered = reclaimDetachedSessionsUnderMemoryPressure({
      memoryPressureMode: 'observe',
      availableMemoryMb: 100,
      rssBytes: 99 * 1024 * 1024,
      heapUsedBytes: 0,
      runtimes: [runtime(first), runtime(second)],
      onError: () => {},
    });
    await Promise.resolve();
    expect(triggered).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('reclaims at hard pressure, but not normally or when observation is off', () => {
    const release = vi.fn(async () => {});
    const cases = [
      {
        memoryPressureMode: 'observe' as const,
        rssBytes: 50 * 1024 * 1024,
        expected: false,
      },
      {
        memoryPressureMode: 'observe' as const,
        rssBytes: 70 * 1024 * 1024,
        expected: true,
      },
      {
        memoryPressureMode: 'off' as const,
        rssBytes: 99 * 1024 * 1024,
        expected: false,
      },
    ];
    for (const { memoryPressureMode, rssBytes, expected } of cases) {
      const triggered = reclaimDetachedSessionsUnderMemoryPressure({
        memoryPressureMode,
        availableMemoryMb: 100,
        rssBytes,
        heapUsedBytes: 0,
        runtimes: [runtime(release)],
        onError: () => {},
      });
      expect(triggered).toBe(expected);
    }
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('reclaims on heap-only pressure when RSS stays below the hard threshold', async () => {
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const release = vi.fn(async () => {});
    const low = reclaimDetachedSessionsUnderMemoryPressure({
      memoryPressureMode: 'observe',
      availableMemoryMb: 100_000,
      rssBytes: 1024,
      heapUsedBytes: Math.floor(heapLimit * 0.2),
      runtimes: [runtime(release)],
      onError: () => {},
    });
    expect(low).toBe(false);
    expect(release).not.toHaveBeenCalled();

    const high = reclaimDetachedSessionsUnderMemoryPressure({
      memoryPressureMode: 'observe',
      availableMemoryMb: 100_000,
      rssBytes: 1024,
      heapUsedBytes: Math.ceil(heapLimit * 0.85),
      runtimes: [runtime(release)],
      onError: () => {},
    });
    await Promise.resolve();
    expect(high).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('continues to the next runtime after a reclamation failure', async () => {
    const onError = vi.fn();
    const next = vi.fn(async () => {});
    reclaimDetachedSessionsUnderMemoryPressure({
      availableMemoryMb: 100,
      rssBytes: 99 * 1024 * 1024,
      heapUsedBytes: 0,
      memoryPressureMode: undefined,
      runtimes: [
        runtime(async () => {
          throw new Error('child exited');
        }),
        runtime(next),
      ],
      onError,
    });
    await Promise.resolve();
    expect(next).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      'workspace-1',
      new Error('child exited'),
    );
  });

  it('triggers on sampled child RSS when the daemon root is comfortable', async () => {
    const release = vi.fn(async () => {});
    const triggered = reclaimDetachedSessionsUnderMemoryPressure({
      memoryPressureMode: 'observe',
      availableMemoryMb: 100,
      rssBytes: 5 * 1024 * 1024,
      heapUsedBytes: 0,
      availableMemorySource: 'constrained',
      children: {
        rssBytes: 80 * 1024 * 1024,
        sampled: 2,
        activeAcpChildren: 3,
      },
      runtimes: [runtime(release)],
      onError: () => {},
    });
    await Promise.resolve();
    expect(triggered).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('keeps the root-only verdict when no child sample is provided', () => {
    const release = vi.fn(async () => {});
    expect(
      reclaimDetachedSessionsUnderMemoryPressure({
        memoryPressureMode: 'observe',
        availableMemoryMb: 100,
        rssBytes: 5 * 1024 * 1024,
        heapUsedBytes: 0,
        runtimes: [runtime(release)],
        onError: () => {},
      }),
    ).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it('ignores older bridges without the optional reclamation method', () => {
    expect(() =>
      reclaimDetachedSessionsUnderMemoryPressure({
        availableMemoryMb: 100,
        rssBytes: 99 * 1024 * 1024,
        heapUsedBytes: 0,
        memoryPressureMode: 'observe',
        runtimes: [{ workspaceId: 'legacy', bridge: {} }],
        onError: () => {},
      }),
    ).not.toThrow();
  });
});
