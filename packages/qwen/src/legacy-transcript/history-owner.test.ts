/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getProjectHash, sanitizeLegacyCwd } from './legacy-paths.js';
import { holdCliHistoryOwner } from './history-owner.js';

it('publishes the plain workspace claim even if realpath fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-owner-'));
  const cwd = path.join(root, 'missing');
  const listeners = new Set(process.listeners('exit'));
  try {
    holdCliHistoryOwner(root, cwd);
    const prefix =
      '.history-' + getProjectHash(sanitizeLegacyCwd(cwd)) + '.owner-';
    expect(fs.readdirSync(root)).toEqual([expect.stringContaining(prefix)]);
    expect(fs.existsSync(cwd)).toBe(false);
  } finally {
    for (const listener of process.listeners('exit')) {
      if (!listeners.has(listener)) process.off('exit', listener);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
