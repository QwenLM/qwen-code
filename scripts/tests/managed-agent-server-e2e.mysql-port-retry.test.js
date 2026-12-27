/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scriptSource = readFileSync(
  resolve(repoRoot, 'scripts/run-managed-agent-server-e2e.ts'),
  'utf8',
);

describe('managed-agent-server-e2e MySQL ephemeral port startup', () => {
  it('allocates mysqlPort only after --initialize-insecure completes', () => {
    const initIndex = scriptSource.indexOf("'--initialize-insecure'");
    const allocIndex = scriptSource.indexOf('mysqlPort = await freePort()');

    expect(initIndex).toBeGreaterThan(-1);
    expect(allocIndex).toBeGreaterThan(initIndex);
    expect(scriptSource).not.toContain('const mysqlPort = await freePort()');
  });

  it('retries MySQL startup with a fresh ephemeral port on MY-010262 bind collision', () => {
    const startIdx = scriptSource.indexOf('const isMysqlPortInUse =');
    const endIdx = scriptSource.indexOf(
      'CREATE DATABASE qwen_managed_agent CHARACTER SET utf8mb4',
    );
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);

    const block = scriptSource.slice(startIdx, endIdx);
    expect(block).toContain('MY-010262');
    expect(block).toContain('Bind on TCP\\/IP port: Address already in use');
    expect(block).toContain('if (attempt < 3 && isMysqlPortInUse(error))');
    expect(block).toContain('await stopChild(mysqlServer.child)');
    expect(block).toContain('rmSync(mysqlError, { force: true })');
    expect(block).toContain('rmSync(mysqlSocket, { force: true })');
    expect(block).toContain('rmSync(mysqlPidFile, { force: true })');
  });
});
