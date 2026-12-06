/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executePrivateRootBwrap,
  PrivateRootPreparationError,
} from '@qwen-code/qwen-code-core/sandbox/private-root-bwrap.js';
import type { SandboxStatus } from '@qwen-code/qwen-code-core/sandbox/sandbox-status.js';
import {
  CONFINEMENT_UNAVAILABLE,
  runPrivateRootShell,
} from './managed-private-root.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  realpath: async (file: string) => file,
  stat: async () => ({ dev: 1n, ino: 2n }),
}));
vi.mock(
  '@qwen-code/qwen-code-core/sandbox/private-root-bwrap.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/sandbox/private-root-bwrap.js')
    >()),
    executePrivateRootBwrap: vi.fn(),
  }),
);

const launch = vi.mocked(executePrivateRootBwrap);
const recipe = {
  version: 1,
  rootfs: '/image',
  rootfsIdentity: '1:2',
  bwrapIdentity: '1:2',
} as const;

describe('runPrivateRootShell', () => {
  beforeEach(() => {
    launch.mockReset();
  });

  it('settles a proven preparation failure as not started', async () => {
    const cause = Object.assign(new Error('No space left'), { code: 'ENOSPC' });
    const error = new PrivateRootPreparationError(cause);
    expect(error).toMatchObject({ code: 'ENOSPC', cause });
    launch.mockRejectedValue(error);
    await expect(run()).resolves.toEqual({
      executionStatus: 'not_started',
      responseParts: [],
      error: {
        type: CONFINEMENT_UNAVAILABLE,
        message: 'Private-root confinement is unavailable.',
      },
    });
  });

  it('keeps an unclassified launch rejection unknown', async () => {
    launch.mockRejectedValue(
      Object.assign(new Error('No space left'), { code: 'ENOSPC' }),
    );
    await expect(run()).resolves.toBeUndefined();
  });

  it('keeps a rejected result unknown even when the error has a preparation type', async () => {
    const error = new PrivateRootPreparationError(new Error('Result lost'));
    launch.mockResolvedValue({
      pid: 123,
      settled: Promise.resolve({ state: 'unconfirmed' }),
      get result() {
        return Promise.reject(error);
      },
    });
    await expect(run()).resolves.toBeUndefined();
  });

  it('settles an attested failure before execution', async () => {
    mockLaunch({ state: 'unconfirmed', payloadExitObserved: false });
    await expect(run()).resolves.toMatchObject({
      executionStatus: 'not_started',
      responseParts: [],
    });
  });

  it('settles an abort when the Shell service did not spawn a process', async () => {
    mockLaunch({ state: 'interrupted' }, true);
    await expect(run()).resolves.toMatchObject({
      executionStatus: 'not_started',
      responseParts: [],
    });
  });

  it('settles a started cancellation only after the original namespace stops', async () => {
    mockLaunch({ state: 'interrupted', namespaceStopped: true });
    await expect(run()).resolves.toEqual({
      executionStatus: 'cancelled',
      responseParts: [],
      error: { message: 'Shell was cancelled. Partial changes may remain.' },
    });
  });

  it('returns the confirmed output on a successful exit', async () => {
    mockLaunch({ state: 'confirmed', exitCode: 0 }, false, 'workspace');
    await expect(run()).resolves.toEqual({
      executionStatus: 'success',
      responseParts: [{ type: 'text', text: 'workspace' }],
    });
  });

  it('returns confirmed output and the exit code on failure', async () => {
    mockLaunch({ state: 'confirmed', exitCode: 2 }, false, 'bad input');
    await expect(run()).resolves.toEqual({
      executionStatus: 'error',
      responseParts: [{ type: 'text', text: 'bad input' }],
      error: { message: 'Shell exited with code 2.' },
    });
  });

  it.each([
    { state: 'unconfirmed' },
    { state: 'unconfirmed', payloadExitObserved: true },
    { state: 'interrupted' },
  ] as const)('keeps a possible execution unknown for %j', async (status) => {
    mockLaunch(status);
    await expect(run()).resolves.toBeUndefined();
  });
});

function run() {
  return runPrivateRootShell(
    recipe,
    '/workspace',
    'pwd',
    new AbortController().signal,
  );
}

function mockLaunch(
  sandboxStatus: SandboxStatus,
  cancelledBeforeSpawn = false,
  output = '',
) {
  const pid = cancelledBeforeSpawn ? undefined : 123;
  launch.mockResolvedValue({
    pid,
    settled: Promise.resolve(sandboxStatus),
    result: Promise.resolve({
      rawOutput: Buffer.from(output),
      output,
      exitCode:
        sandboxStatus.state === 'confirmed' ? sandboxStatus.exitCode : null,
      signal: null,
      error: null,
      aborted: sandboxStatus.state === 'interrupted',
      pid,
      executionMethod: cancelledBeforeSpawn ? 'none' : 'child_process',
      sandboxStatus,
    }),
  });
}
