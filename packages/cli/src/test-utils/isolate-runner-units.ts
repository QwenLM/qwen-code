/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';

// Keep real filesystem semantics for all fixture units, while excluding
// the login user's and system-wide units from these tests.
export function isolateRunnerUnits(fixtures: readonly string[]) {
  const check = (file: unknown) => {
    if (
      typeof file !== 'string' ||
      (!file.includes('/systemd/') && !file.endsWith('/.qwen/worker-runners'))
    )
      return;
    if (!fixtures.some((dir) => file.startsWith(dir + path.sep))) {
      throw Object.assign(new Error('No fixture unit'), { code: 'ENOENT' });
    }
  };
  const { realpath, readdir } = fs;
  vi.spyOn(fs, 'realpath').mockImplementation(async (file, options) => {
    check(file);
    return realpath(file, options);
  });
  vi.spyOn(fs, 'readdir').mockImplementation(async (file, options) => {
    check(file);
    return readdir(file, options);
  });
}
