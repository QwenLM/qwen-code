/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { standaloneArchiveName } from '../create-standalone-package.js';

it('keeps the AOT archive separate from both existing channels', () => {
  expect(standaloneArchiveName('linux-x64')).toBe('qwen-code-linux-x64.tar.gz');
  expect(standaloneArchiveName('linux-x64', 'bun')).toBe(
    'qwen-code-linux-x64-opentui-preview.tar.gz',
  );
  expect(standaloneArchiveName('linux-x64', 'bun', true)).toBe(
    'qwen-code-linux-x64-bun-aot-preview.tar.gz',
  );
});

it('rejects unsupported AOT targets before unpacking a runtime', () => {
  const script = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--runtime',
      'bun',
      '--bun-aot',
      '--target',
      'win-x64',
      '--node-archive',
      script,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('--bun-aot requires');
});
