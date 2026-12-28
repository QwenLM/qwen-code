/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  parseProcStatusVmRssBytes,
  parsePsRssOutput,
  readProcessRssBytes,
} from './managed-local-process-rss.js';

describe('managed-local-process-rss', () => {
  it('parses VmRSS from Linux /proc/<pid>/status', () => {
    const sample = [
      'Name:\tnode',
      'State:\tS (sleeping)',
      'VmPeak:\t  987654 kB',
      'VmRSS:\t  131072 kB',
      'Threads:\t11',
    ].join('\n');
    expect(parseProcStatusVmRssBytes(sample)).toBe(131_072 * 1024);
    expect(parseProcStatusVmRssBytes('VmRSS:\t0 kB')).toBe(0);
    expect(parseProcStatusVmRssBytes('Name:\tnode\nThreads:\t1')).toBeNull();
  });

  it('parses batched macOS ps -o pid=,rss= output and filters to allowed PIDs', () => {
    const output = [
      '  1001   51200',
      '2002\t1048576',
      '  3003   notanumber',
      '  4004   2048',
      '',
    ].join('\n');
    const parsed = parsePsRssOutput(output, new Set([1001, 2002]));
    expect(parsed.size).toBe(2);
    expect(parsed.get(1001)).toBe(51_200 * 1024);
    expect(parsed.get(2002)).toBe(1_048_576 * 1024);
    expect(parsed.has(4004)).toBe(false);
  });

  it('returns an empty map for empty or invalid PID lists', async () => {
    expect((await readProcessRssBytes([])).size).toBe(0);
    expect((await readProcessRssBytes([0, -5, Number.NaN])).size).toBe(0);
  });

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
    'samples positive RSS for the current process on macOS and Linux',
    async () => {
      const map = await readProcessRssBytes([process.pid, process.pid]);
      expect(map.size).toBe(1);
      expect(map.get(process.pid)).toBeGreaterThan(0);
    },
  );

  it('recovers surviving allowed PIDs from partial stdout on darwin ps rejection and excludes non-allowed PIDs', async () => {
    const err = Object.assign(new Error('ps exited with code 1'), {
      stdout: '  1001   51200\n  9999   99999\n  2002   102400\n',
    });
    const map = await readProcessRssBytes([1001, 2002, 3003], {
      platform: 'darwin',
      execFile: async () => {
        throw err;
      },
    });
    expect(map.size).toBe(2);
    expect(map.get(1001)).toBe(51_200 * 1024);
    expect(map.get(2002)).toBe(102_400 * 1024);
    expect(map.has(9999)).toBe(false);
    expect(map.has(3003)).toBe(false);
  });

  it('drops unterminated trailing lines on darwin ps rejection (e.g. timeout kill mid-line)', async () => {
    const partialErr = Object.assign(new Error('ETIMEDOUT'), {
      killed: true,
      stdout: '  1001   51200\n  2002   456',
    });
    const map = await readProcessRssBytes([1001, 2002], {
      platform: 'darwin',
      execFile: async () => {
        throw partialErr;
      },
    });
    expect(map.size).toBe(1);
    expect(map.get(1001)).toBe(51_200 * 1024);
    expect(map.has(2002)).toBe(false);

    const singleTruncatedErr = Object.assign(new Error('ETIMEDOUT'), {
      killed: true,
      stdout: '  2002   456',
    });
    const emptyMap = await readProcessRssBytes([2002], {
      platform: 'darwin',
      execFile: async () => {
        throw singleTruncatedErr;
      },
    });
    expect(emptyMap.size).toBe(0);
  });

  it('returns an empty map on darwin rejection without stdout or on unsupported platforms', async () => {
    const noStdout = await readProcessRssBytes([1001], {
      platform: 'darwin',
      execFile: async () => {
        throw new Error('spawn ENOENT');
      },
    });
    expect(noStdout.size).toBe(0);

    const winMap = await readProcessRssBytes([1001], {
      platform: 'win32',
    });
    expect(winMap.size).toBe(0);
  });
});
