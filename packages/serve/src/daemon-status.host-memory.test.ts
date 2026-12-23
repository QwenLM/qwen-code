/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { makeOptions } from './daemon-status.test-helpers.js';
import type { HostMemorySnapshot } from './host-memory-monitor.js';

describe('daemon status host memory projection', () => {
  const snapshot: HostMemorySnapshot = {
    enabled: true,
    level: 'warning',
    source: 'meminfo',
    scope: 'host',
    usedBytes: 56 * 1024 ** 3,
    availableBytes: 8 * 1024 ** 3,
    totalBytes: 64 * 1024 ** 3,
    usedRatio: 0.875,
    sampledAtMs: 5_000,
    warnEnterRatio: 0.85,
    critEnterRatio: 0.92,
  };

  it('passes runtime.hostMemory through on summary and full envelopes', async () => {
    const summary = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ hostMemorySnapshot: snapshot }),
    );
    expect(summary.runtime.hostMemory).toEqual(snapshot);
    expect(summary.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_host_memory_high',
          severity: 'warning',
        }),
      ]),
    );

    const full = await buildDaemonStatusResponse(
      'full',
      makeOptions({ hostMemorySnapshot: snapshot }),
    );
    expect(full.runtime.hostMemory).toEqual(snapshot);
    expect(full.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_host_memory_high',
          severity: 'warning',
        }),
      ]),
    );
  });

  it('omits runtime.hostMemory when no getter is wired', async () => {
    const response = await buildDaemonStatusResponse('summary', makeOptions());
    expect(response.runtime.hostMemory).toBeUndefined();
  });
});
