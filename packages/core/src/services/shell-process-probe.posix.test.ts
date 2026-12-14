/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn().mockRejectedValue(new Error('/proc unavailable')),
  };
});

const { sampleShellProcessHealth } = await import('./shell-process-probe.js');

describe.skipIf(process.platform !== 'linux')(
  'sampleShellProcessHealth POSIX ps fallback',
  () => {
    beforeEach(() => {
      execFileMock.mockReset();
    });

    it('uses the shared ps invocation with bounded timeout/args when /proc cannot be read', async () => {
      const psOutput = [
        '  100    1  2048 Ss   00:00.10 bash -c node watch.mjs',
        '  102  100 81920 R+   00:12.40 node gh-pr-watch.mjs 20309',
      ].join('\n');
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout?: string) => void,
        ) => {
          callback(null, psOutput);
        },
      );

      const snapshot = await sampleShellProcessHealth(100);
      expect(execFileMock).toHaveBeenCalledTimes(1);
      expect(execFileMock).toHaveBeenCalledWith(
        'ps',
        ['-axo', 'pid=,ppid=,rss=,state=,cputime=,args='],
        expect.objectContaining({
          timeout: 2_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        }),
        expect.any(Function),
      );
      expect(snapshot).toMatchObject({
        processState: 'R',
        childProcessCount: 1,
        childProcesses: [
          {
            pid: 102,
            command: 'node gh-pr-watch.mjs 20309',
            state: 'R',
          },
        ],
      });
      expect(snapshot?.memoryBytes).toBe((2048 + 81920) * 1024);
      expect(snapshot?.cpuTimeMs).toBe(100 + 12400);
    });

    it('returns undefined without throwing when the shared ps invocation fails', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: readonly string[],
          _options: unknown,
          callback: (error: Error | null, stdout?: string) => void,
        ) => {
          callback(new Error('ps unavailable'));
        },
      );

      await expect(sampleShellProcessHealth(100)).resolves.toBeUndefined();
    });
  },
);
