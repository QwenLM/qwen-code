/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const key = 'QWEN_CODE_EXECUTION_LAUNCHER';
const original = Object.getOwnPropertyDescriptor(process, 'platform')!;

async function load(launcher?: string, platform = 'linux') {
  vi.resetModules();
  vi.stubEnv(key, launcher);
  Object.defineProperty(process, 'platform', { value: platform });
  return (await import('./execution-launcher.js')).executionLaunch;
}

afterEach(() => {
  Object.defineProperty(process, 'platform', original);
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('host execution launcher', () => {
  it.each(['linux', 'darwin', 'win32'])(
    'leaves unconfigured %s commands alone',
    async (platform) => {
      const launch = await load(undefined, platform);
      expect(launch('node', ['x'])).toEqual({ command: 'node', args: ['x'] });
    },
  );

  it('pins the host path and preserves argv without re-parsing', async () => {
    const launch = await load('/opt/test launcher');
    vi.stubEnv(key, '/other');
    const argv = ['-c', 'echo "two words"', '', '值'];
    expect(launch('/bin/sh', argv)).toEqual({
      command: '/opt/test launcher',
      args: ['/bin/sh', ...argv],
    });
  });

  it.each([
    ['', 'linux'],
    ['relative', 'linux'],
    ['/wrapper', 'darwin'],
    ['/wrapper', 'win32'],
  ])('refuses %s on %s', async (value, platform) => {
    const launch = await load(value, platform);
    expect(() => launch('node', [])).toThrow(key);
  });
});
