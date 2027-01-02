/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('node:child_process');
  return {
    ...actual,
    execFileSync: vi.fn(),
  };
});

import { execFileSync } from 'node:child_process';
import { resolveCommandPath } from './shell-utils.js';

const originalPlatform = process.platform;

describe('resolveCommandPath on Windows', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(execFileSync).mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('silences stderr of the where.exe probe so a miss stays quiet', () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error('where.exe exited with code 1');
    });

    expect(resolveCommandPath('rg')).toEqual({
      path: null,
      error: undefined,
    });
    // Without an explicit stdio, Node re-emits the child's stderr even
    // though the throw is caught, leaking where.exe's INFO line (#21826).
    expect(execFileSync).toHaveBeenCalledWith('where.exe', ['rg'], {
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  });

  it('still returns the resolved path from stdout on a hit', () => {
    vi.mocked(execFileSync).mockReturnValue(
      'C:\\Program Files\\ripgrep\\rg.exe\r\n' as never,
    );

    expect(resolveCommandPath('rg')).toEqual({
      path: 'C:\\Program Files\\ripgrep\\rg.exe',
    });
  });
});
