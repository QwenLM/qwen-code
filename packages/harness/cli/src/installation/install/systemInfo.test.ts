/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { detectMusl } from './systemInfo.js';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  existsSync: vi.fn(),
}));
vi.mock('@qwen-code/core', () => ({ BRAND_CLI_BIN: 'qwen' }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.resetAllMocks();
});

describe('detectMusl', () => {
  it('keeps glibc when musl loaders are also installed', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(execSync).mockReturnValue('ldd (Debian GLIBC 2.41) 2.41\n');
    expect(detectMusl()).toBe(false);
  });

  it('recognizes musl from ldd without a known loader path', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(execSync).mockReturnValue('musl libc (aarch64)\nVersion 1.2.5\n');
    expect(detectMusl()).toBe(true);
  });

  it('does not probe libc outside Linux', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(detectMusl()).toBe(false);
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'falls back to loader presence=%s when ldd is unavailable',
    (present) => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.mocked(existsSync).mockReturnValue(present);
      vi.mocked(execSync).mockImplementation(() => {
        throw new Error('ldd unavailable');
      });
      expect(detectMusl()).toBe(present);
    },
  );
});
