/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('executeSshBootstrap node-probe', () => {
  it('returns host telemetry, canonical roots, and active worker count', async () => {
    const base = await makeTempDir('qwen-node-probe-');
    const stateDir = path.join(base, 'state');
    const rootDir = path.join(base, 'work');
    await fs.mkdir(path.join(stateDir, 'resources', 'res-1'), {
      recursive: true,
    });
    await fs.mkdir(path.join(stateDir, 'resources', 'res-2'), {
      recursive: true,
    });
    await fs.mkdir(rootDir, { recursive: true });

    const result = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'node-probe',
      nodeId: 'build-01',
      stateDirectory: stateDir,
      allowedRoots: [rootDir],
    });

    expect(result['nodeId']).toBe('build-01');
    expect(result['platform']).toBe(process.platform);
    expect(result['nodeVersion']).toBe(process.version);
    expect(typeof result['qwenVersion']).toBe('string');
    expect(Number(result['cpuCount'])).toBeGreaterThan(0);
    expect(Number(result['totalMemBytes'])).toBeGreaterThan(0);
    expect(result['activeWorkers']).toBe(2);
    const roots = result['roots'] as Array<{
      path: string;
      freeBytes?: number;
      totalBytes?: number;
    }>;
    expect(roots).toHaveLength(1);
    expect(roots[0]?.path).toBe(await fs.realpath(rootDir));
    expect(Number(roots[0]?.freeBytes ?? 0)).toBeGreaterThanOrEqual(0);
  });

  it('refuses overlapping stateDirectory and allowedRoots', async () => {
    const base = await makeTempDir('qwen-node-probe-overlap-');
    const rootDir = path.join(base, 'work');
    const stateDir = path.join(rootDir, 'state');
    await fs.mkdir(stateDir, { recursive: true });

    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        operation: 'node-probe',
        nodeId: 'build-01',
        stateDirectory: stateDir,
        allowedRoots: [rootDir],
      }),
    ).rejects.toThrow(/must not overlap/i);
  });

  it('refuses empty allowedRoots', async () => {
    const base = await makeTempDir('qwen-node-probe-empty-');
    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        operation: 'node-probe',
        nodeId: 'build-01',
        stateDirectory: path.join(base, 'state'),
        allowedRoots: [],
      }),
    ).rejects.toThrow(/at least one path/i);
  });
});
