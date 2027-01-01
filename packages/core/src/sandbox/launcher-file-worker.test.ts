/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { executionLaunch } from '../utils/execution-launcher.js';
import { writeSandboxFile } from './file-worker-client.js';
import { encodeSandboxWriteRequest } from './file-worker-protocol.js';

vi.mock('../utils/execution-launcher.js', () => ({
  executionLauncherEnabled: true,
  executionLaunch: vi.fn(),
}));
vi.mock('./sandbox-execution.js', () => ({
  sandboxAsset: () => '/installed/file-worker.js',
}));
vi.mock('./execute-sandbox.js', () => ({ executeSandbox: vi.fn() }));

describe.skipIf(process.platform === 'win32')('file worker launcher', () => {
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

  it('rejects a missing launcher without attempting an unwrapped write', async () => {
    vi.mocked(executionLaunch).mockReturnValueOnce({
      command: '/missing/launcher',
      args: [],
    });
    await expect(write()).rejects.toThrow();
  });

  it('rejects a zero exit without a worker reply', async () => {
    simulate("require('node:fs').readFileSync(0)");
    await expect(write()).rejects.toThrow('Invalid sandbox file worker reply');
  });
});
