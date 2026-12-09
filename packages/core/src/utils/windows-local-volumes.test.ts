/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isKnownLocalWindowsVolume } from './windows-local-volumes.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

describe('isKnownLocalWindowsVolume', () => {
  const launch = vi.mocked(execFileSync);

  beforeEach(() => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    launch.mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('uses one system lookup for synchronous checks and refreshes after yielding', async () => {
    launch.mockReturnValueOnce('C:\r\n').mockReturnValueOnce('D:\r\n');

    expect(isKnownLocalWindowsVolume('c:\\')).toBe(true);
    expect(isKnownLocalWindowsVolume('D:\\')).toBe(false);
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', expect.any(String)],
      expect.objectContaining({
        cwd: 'C:\\Windows\\System32',
        timeout: 2000,
        windowsHide: true,
      }),
    );

    await Promise.resolve();
    expect(isKnownLocalWindowsVolume('C:\\')).toBe(false);
    expect(isKnownLocalWindowsVolume('D:\\')).toBe(true);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('treats invalid or unavailable mapping output as unknown', async () => {
    launch
      .mockReturnValueOnce('C:\r\nunknown\r\n')
      .mockImplementationOnce(() => {
        throw new Error('volume lookup unavailable');
      });

    expect(isKnownLocalWindowsVolume('C:\\')).toBe(false);
    await Promise.resolve();
    expect(isKnownLocalWindowsVolume('C:\\')).toBe(false);
  });
});
