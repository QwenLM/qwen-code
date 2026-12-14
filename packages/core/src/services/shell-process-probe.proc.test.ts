/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fsState } = vi.hoisted(() => ({
  fsState: {
    activeReads: 0,
    maxActiveReads: 0,
  },
}));

vi.mock('node:fs/promises', () => ({
  readdir: vi.fn(async () =>
    Array.from({ length: 129 }, (_, i) => String(i + 1)),
  ),
  readFile: vi.fn(async (filePath: string, _encoding?: string) => {
    fsState.activeReads++;
    fsState.maxActiveReads = Math.max(
      fsState.maxActiveReads,
      fsState.activeReads,
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
    fsState.activeReads--;
    const match = /^\/proc\/(\d+)\/(stat|status|cmdline)$/.exec(filePath);
    if (!match) throw new Error(`unexpected read ${filePath}`);
    const pid = Number(match[1]);
    const kind = match[2];
    if (kind === 'stat') {
      const ppid = pid === 1 ? 0 : 1;
      return `${pid} (proc${pid}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1 1024000 250 0`;
    }
    if (kind === 'status') {
      return 'Name:\tproc\nVmRSS:\t10 kB\n';
    }
    return Buffer.from(`proc-${pid}\0`) as unknown as string;
  }),
}));

const { PROC_READ_CONCURRENCY, sampleShellProcessHealth } = await import(
  './shell-process-probe.js'
);

describe.skipIf(process.platform !== 'linux')(
  'sampleShellProcessHealth /proc concurrency',
  () => {
    beforeEach(() => {
      fsState.activeReads = 0;
      fsState.maxActiveReads = 0;
    });

    it('bounds status and cmdline reads to PROC_READ_CONCURRENCY batches', async () => {
      const snapshot = await sampleShellProcessHealth(1);
      expect(PROC_READ_CONCURRENCY).toBe(64);
      expect(snapshot).toBeDefined();
      expect(snapshot!.childProcessCount).toBe(128);
      expect(snapshot!.childProcesses).toHaveLength(5);
      expect(fsState.maxActiveReads).toBeGreaterThan(0);
      expect(fsState.maxActiveReads).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
    });
  },
);
