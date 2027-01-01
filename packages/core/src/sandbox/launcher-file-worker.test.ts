/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executionLaunch } from '../utils/execution-launcher.js';
import { writeSandboxFile } from './file-worker-client.js';
import { encodeSandboxWriteRequest } from './file-worker-protocol.js';

const launcher = vi.hoisted(() => ({ enabled: true }));
vi.mock('../utils/execution-launcher.js', () => ({
  get executionLauncherEnabled() {
    return launcher.enabled;
  },
  executionLaunch: vi.fn(),
}));
vi.mock('./sandbox-execution.js', () => ({
  sandboxAsset: () => '/installed/file-worker.js',
}));
vi.mock('./execute-sandbox.js', () => ({ executeSandbox: vi.fn() }));

describe.skipIf(process.platform === 'win32')('file worker launcher', () => {
  beforeEach(() => {
    vi.mocked(executionLaunch).mockClear();
  });
  const request = {
    operation: 'write' as const,
    destination: '/workspace/data.txt',
    expected: null,
    content: Buffer.from([0, 10, 0xff]),
  };
  const write = () =>
    writeSandboxFile(undefined, request, new AbortController().signal);
  const simulate = (script: string) =>
    vi.mocked(executionLaunch).mockReturnValueOnce({
      command: process.execPath,
      args: ['-e', script],
    });

  it('passes the worker and sends the binary request through stdin only', async () => {
    simulate(`
      if (process.cwd() !== '/' || process.env.PATH !== '/usr/bin:/bin' || process.env.HOME !== undefined) process.exit(2);
      const bytes = require('node:fs').readFileSync(0);
      if (bytes.toString('base64') !== '${encodeSandboxWriteRequest(request).toString('base64')}') process.exit(1);
      console.log(JSON.stringify({ok: true}));
    `);
    await write();
    expect(executionLaunch).toHaveBeenCalledWith(expect.any(String), [
      '/installed/file-worker.js',
    ]);
  });

  it('propagates the worker permission error', async () => {
    simulate(`
      require('node:fs').readFileSync(0);
      console.log(JSON.stringify({ok: false, code: 'EACCES', error: 'denied'}));
      process.exitCode = 1;
    `);
    await expect(write()).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('requires a configured launcher when there is no sandbox', async () => {
    launcher.enabled = false;
    try {
      await expect(write()).rejects.toThrow('Missing execution launcher.');
      expect(executionLaunch).not.toHaveBeenCalled();
    } finally {
      launcher.enabled = true;
    }
  });

  it('rejects an absent launcher executable without retrying', async () => {
    vi.mocked(executionLaunch).mockReturnValueOnce({
      command: '/missing/launcher',
      args: [],
    });
    await expect(write()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(executionLaunch).toHaveBeenCalledTimes(1);
  });

  it('rejects a failed reply even when the launcher exits zero', async () => {
    simulate(`
      require('node:fs').readFileSync(0);
      console.log(JSON.stringify({ok: false, error: 'write failed'}));
    `);
    await expect(write()).rejects.toThrow('write failed');
  });

  it('rejects a zero exit without a worker reply', async () => {
    simulate("require('node:fs').readFileSync(0)");
    await expect(write()).rejects.toThrow('Invalid sandbox file worker reply');
  });
});
