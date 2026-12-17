/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fsState } = vi.hoisted(() => ({
  fsState: {
    mode: 'full-scan' as 'full-scan' | 'subtree',
    activeReads: 0,
    maxActiveReads: 0,
    totalReadFiles: 0,
    rootProcReaddirs: 0,
  },
}));

vi.mock('node:fs/promises', () => ({
  readdir: vi.fn(async (dirPath: string) => {
    if (dirPath === '/proc') {
      fsState.rootProcReaddirs++;
      const count = fsState.mode === 'subtree' ? 1000 : 129;
      return Array.from({ length: count }, (_, i) => String(i + 1));
    }
    const taskMatch = /^\/proc\/(\d+)\/task$/.exec(dirPath);
    if (taskMatch) {
      return [taskMatch[1]!];
    }
    throw Object.assign(new Error(`ENOENT ${dirPath}`), { code: 'ENOENT' });
  }),
  readFile: vi.fn(async (filePath: string, _encoding?: string) => {
    fsState.totalReadFiles++;
    fsState.activeReads++;
    fsState.maxActiveReads = Math.max(
      fsState.maxActiveReads,
      fsState.activeReads,
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
    fsState.activeReads--;

    const childrenMatch = /^\/proc\/(\d+)\/task\/(\d+)\/children$/.exec(
      filePath,
    );
    if (childrenMatch) {
      if (fsState.mode === 'full-scan') {
        throw Object.assign(new Error('ENOENT children'), { code: 'ENOENT' });
      }
      const pid = Number(childrenMatch[1]);
      if (pid === 1) return '2 3';
      if (pid === 2) return '4';
      return '';
    }

    const match = /^\/proc\/(\d+)\/(stat|status|cmdline)$/.exec(filePath);
    if (!match) throw new Error(`unexpected read ${filePath}`);
    const pid = Number(match[1]);
    const kind = match[2];
    if (kind === 'stat') {
      const ppid =
        fsState.mode === 'subtree'
          ? pid === 1
            ? 0
            : pid === 2 || pid === 3
              ? 1
              : pid === 4
                ? 2
                : 999
          : pid === 1
            ? 0
            : 1;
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
      fsState.mode = 'full-scan';
      fsState.activeReads = 0;
      fsState.maxActiveReads = 0;
      fsState.totalReadFiles = 0;
      fsState.rootProcReaddirs = 0;
    });

    it('walks only /proc/<pid>/task/<tid>/children when available without scanning /proc', async () => {
      fsState.mode = 'subtree';
      const snapshot = await sampleShellProcessHealth(1);
      expect(snapshot).toBeDefined();
      expect(snapshot!.childProcessCount).toBe(3);
      expect(snapshot!.memoryBytes).toBe(4 * 10 * 1024);
      expect(fsState.rootProcReaddirs).toBe(0);
      // 4 tree PIDs × (children + stat + status + cmdline) = 16 reads, never ~1000.
      expect(fsState.totalReadFiles).toBeLessThanOrEqual(20);
    });

    it('bounds status and cmdline reads to PROC_READ_CONCURRENCY batches when children files are absent', async () => {
      fsState.mode = 'full-scan';
      const snapshot = await sampleShellProcessHealth(1);
      expect(PROC_READ_CONCURRENCY).toBe(64);
      expect(snapshot).toBeDefined();
      expect(snapshot!.childProcessCount).toBe(128);
      expect(snapshot!.childProcesses).toHaveLength(5);
      expect(fsState.rootProcReaddirs).toBe(1);
      expect(fsState.maxActiveReads).toBeGreaterThan(0);
      expect(fsState.maxActiveReads).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
    });
  },
);
