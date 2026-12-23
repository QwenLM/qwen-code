/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const readPackageUp = vi.hoisted(() => vi.fn());
vi.mock('read-package-up', () => ({ readPackageUp }));

describe('getPackageJson', () => {
  let getPackageJson: typeof import('./package.js').getPackageJson;

  beforeEach(async () => {
    vi.resetModules();
    readPackageUp.mockReset();
    ({ getPackageJson } = await import('./package.js'));
  });

  it('looks the manifest up once', async () => {
    const packageJson = { name: 'cli', version: '1.2.3' };
    readPackageUp.mockResolvedValue({ packageJson, path: '/package.json' });

    await expect(getPackageJson()).resolves.toBe(packageJson);
    await expect(getPackageJson()).resolves.toBe(packageJson);
    expect(readPackageUp).toHaveBeenCalledTimes(1);
  });

  it('looks for a missing manifest once', async () => {
    readPackageUp.mockResolvedValue(undefined);

    await expect(getPackageJson()).resolves.toBeUndefined();
    await expect(getPackageJson()).resolves.toBeUndefined();
    expect(readPackageUp).toHaveBeenCalledTimes(1);
  });

  it('looks again after a failed read', async () => {
    const packageJson = { name: 'cli', version: '1.2.3' };
    readPackageUp
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockResolvedValue({ packageJson, path: '/package.json' });

    await expect(getPackageJson()).rejects.toThrow('unreadable');
    await expect(getPackageJson()).resolves.toBe(packageJson);
  });
});
