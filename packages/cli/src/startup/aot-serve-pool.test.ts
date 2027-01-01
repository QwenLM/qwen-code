/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAotServePool } from './aot-serve-pool.js';

describe('AOT serve worker pool', () => {
  const execve = vi.fn<NonNullable<typeof process.execve>>();
  const binary = '/test install/lib/qwen-aot';
  const args = ['serve', '--workspace', '/work tree'];

  beforeEach(() => {
    execve.mockReset();
    vi.stubGlobal('Bun', { isStandaloneExecutable: true });
    vi.stubGlobal('process', {
      ...process,
      platform: 'linux',
      arch: 'x64',
      versions: { bun: '1.5.0' },
      execPath: binary,
      argv: ['bun', '/$bunfs/root/cli.js', ...args],
      env: { HOME: '/test' },
      execve,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['x64', 'arm64'])(
    'replaces only the linux %s server and consumes its own default before spawning tools',
    (arch) => {
      Object.assign(process, { arch });
      configureAotServePool();
      expect(execve).toHaveBeenCalledWith(binary, [binary, ...args], {
        HOME: '/test',
        UV_THREADPOOL_SIZE: '16',
        QWEN_CODE_PRIVATE_AOT_POOL_PID: String(process.pid),
      });
      process.env = { ...execve.mock.calls[0][2] };
      configureAotServePool();
      expect(execve).toHaveBeenCalledTimes(1);
      expect(process.env).toEqual({ HOME: '/test' });
    },
  );

  it('keeps the original environment when execve is unavailable', () => {
    Object.assign(process, { execve: undefined });
    configureAotServePool();
    expect(process.env).toEqual({ HOME: '/test' });
  });

  it.each(['', '8', '16'])(
    'preserves an explicit pool size of "%s"',
    (size) => {
      process.env['UV_THREADPOOL_SIZE'] = size;
      configureAotServePool();
      expect(execve).not.toHaveBeenCalled();
      expect(process.env['UV_THREADPOOL_SIZE']).toBe(size);
    },
  );

  it.each([
    { platform: 'darwin' },
    { platform: 'darwin', arch: 'arm64' },
    { arch: 'ia32' },
    { versions: { node: '22' } },
    { execPath: '/bin/bun' },
    { argv: ['bun', 'cli.js', '--acp'] },
  ])('leaves other invocations alone (%j)', (overrides) => {
    Object.assign(process, overrides);
    configureAotServePool();
    expect(execve).not.toHaveBeenCalled();
  });
});
