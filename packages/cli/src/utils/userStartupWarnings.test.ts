/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getUserStartupWarnings } from './userStartupWarnings.js';
import { canUseRipgrep } from '@qwen-code/qwen-code-core/utils/ripgrepUtils.js';
import * as os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';

vi.mock('@qwen-code/qwen-code-core/utils/ripgrepUtils.js', () => ({
  canUseRipgrep: vi.fn(),
}));

describe('getUserStartupWarnings', () => {
  let testRootDir: string;
  let startupOptions: {
    workspaceRoot: string;
    useRipgrep: boolean;
    useBuiltinRipgrep: boolean;
  };

  beforeEach(async () => {
    vi.mocked(canUseRipgrep).mockReset().mockResolvedValue(true);
    testRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'warnings-test-'));
    startupOptions = {
      workspaceRoot: testRootDir,
      useRipgrep: true,
      useBuiltinRipgrep: true,
    };
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
  });

  describe('root directory check', () => {
    it('should return a warning when running in a root directory', async () => {
      const rootDir = path.parse(testRootDir).root;
      const warnings = await getUserStartupWarnings({
        ...startupOptions,
        workspaceRoot: rootDir,
      });
      expect(warnings).toContainEqual(
        expect.stringContaining('root directory'),
      );
      expect(warnings).toContainEqual(
        expect.stringContaining('folder structure will be used'),
      );
    });

    it('should not return a warning when running in a non-root directory', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);
      const warnings = await getUserStartupWarnings({
        ...startupOptions,
        workspaceRoot: projectDir,
      });
      expect(warnings).not.toContainEqual(
        expect.stringContaining('root directory'),
      );
    });
  });

  it('reports a single fallback line without leaking probe stderr', async () => {
    vi.mocked(canUseRipgrep).mockRejectedValueOnce(
      new Error(
        'Command failed: /local/rg --version\n<jemalloc>: Unsupported system page size',
      ),
    );
    const warnings = await getUserStartupWarnings(startupOptions);
    expect(warnings).toEqual([
      'Ripgrep could not run. Falling back to built-in grep. Install a working rg on PATH for faster searches.',
    ]);
  });

  it('does not probe when ripgrep is disabled', async () => {
    expect(
      await getUserStartupWarnings({ ...startupOptions, useRipgrep: false }),
    ).toEqual([]);
    expect(canUseRipgrep).not.toHaveBeenCalled();
  });

  it('keeps the missing binary warning distinct', async () => {
    vi.mocked(canUseRipgrep).mockResolvedValueOnce(false);
    expect(await getUserStartupWarnings(startupOptions)).toEqual([
      expect.stringContaining('Ripgrep not available'),
    ]);
  });

  describe('error handling', () => {
    it('should handle errors when checking directory', async () => {
      const nonExistentPath = path.join(testRootDir, 'non-existent');
      const warnings = await getUserStartupWarnings({
        ...startupOptions,
        workspaceRoot: nonExistentPath,
      });
      const expectedWarning =
        'Could not verify the current directory due to a file system error.';
      expect(warnings).toEqual([expectedWarning]);
    });
  });
});
