/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  standaloneArchiveName,
  writeManifest,
} from '../create-standalone-package.js';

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

it.skipIf(process.platform === 'win32')(
  'writes manifest.json with world-readable 0644 mode even under umask 077',
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qwen-manifest-mode-'));
    const previousUmask = process.umask(0o077);
    try {
      writeManifest(dir, {
        version: '0.30.8',
        target: 'linux-x64',
        runtime: 'bun',
        nodeArchive: 'bun.tgz',
        flavor: 'bun-aot-preview',
      });
      expect(statSync(path.join(dir, 'manifest.json')).mode & 0o777).toBe(
        0o644,
      );
    } finally {
      process.umask(previousUmask);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
