/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { workerCommand } from './worker.js';

const service = vi.hoisted(() => vi.fn().mockResolvedValue('ok'));
vi.mock('../worker/runner-service.js', () => ({
  manageRunnerService: service,
}));

function parse(...args: string[]) {
  return yargs(['worker', 'runner', ...args])
    .command(workerCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
}

describe.runIf(process.platform === 'linux')('worker runner', () => {
  const originalArgv = process.argv;
  let dir: string;
  let args: string[];
  let worker: string;
  let manager: string;
  const pairing = {
    version: 1,
    serverUrl: 'https://gateway.example',
    nodeId: 'worker',
    deviceToken: 'private-device',
    allowShell: false,
  };
  const settings = {
    poolId: 'ci-a',
    image: `sha256:${'a'.repeat(64)}`,
    runnerGroupId: 1,
    slots: 1,
    repo: 'org/repo',
    labels: ['linux'],
    cpus: 1,
    memory: '2g',
    pidsLimit: 256,
    ttlSeconds: 600,
    shutdownGraceSeconds: 30,
    minDiskBytes: 1000,
  };
  beforeEach(async () => {
    service.mockClear();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'runner unit ')));
    vi.stubEnv('QWEN_CODE_CLI', undefined);
    process.argv = [process.execPath, join(dir, 'cli.js')];
    await writeFile(process.argv[1], '');
    worker = join(dir, 'worker.json');
    manager = join(dir, 'manager.json');
    args = ['--config', worker, '--manager-config', manager];
    await writeFile(worker, JSON.stringify(pairing));
    await writeFile(
      manager,
      JSON.stringify({
        ...settings,
        stateDir: join(dir, 'state'),
        logDir: join(dir, 'log'),
      }),
    );
  });
  afterEach(async () => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  it('installs with explicit paths and overrides, not the paired token', async () => {
    await parse(
      'enable',
      ...args,
      '--repo',
      'test/demo',
      '--slots',
      '3',
      '--labels',
      'linux,x64',
    );
    expect(service).toHaveBeenCalledWith(
      'enable',
      [
        process.execPath,
        join(dir, 'cli.js'),
        'worker',
        'runner',
        'start',
        ...args,
        '--repo',
        'test/demo',
        '--slots',
        '3',
        '--labels',
        'linux,x64',
      ],
      30,
    );
  });
  it('points to runner enable when launched from TypeScript', async () => {
    process.argv[1] = join(dir, 'cli.ts');
    await writeFile(process.argv[1], '');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /TypeScript.*qwen worker runner enable/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it('explains how to pair even when the config directory is missing', async () => {
    args[1] = join(dir, 'missing', 'worker.json');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /qwen worker connect --no-shell/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it.each(['start', 'enable'])(
    'reports a missing manager configuration for %s',
    async (action) => {
      await rm(manager);
      await expect(parse(action, ...args)).rejects.toThrow(
        /^Cannot read the paired worker or runner manager configuration\.$/,
      );
      expect(service).not.toHaveBeenCalled();
    },
  );
  it('accepts the full label set supported by the manager and gateway', async () => {
    const labels = Array.from({ length: 100 }, (_, i) => `label-${i}`);
    await parse('enable', ...args, '--labels', labels.join(','));
    expect(service).toHaveBeenCalledOnce();
  });
  it.each(['status', 'resume', 'drain', 'disable'])(
    'routes %s without requiring the paired file',
    async (action) => {
      await parse(action);
      expect(service).toHaveBeenCalledWith(action);
    },
  );
  it.each([
    ['--slots', '0'],
    ['--slots', '65'],
    ['--repo', 'invalid'],
    ['--labels', 'a,,b'],
  ])('rejects invalid %s %s before service creation', async (key, value) => {
    await expect(parse('enable', ...args, key, value)).rejects.toThrow(
      /manager configuration/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it.each([
    { allowShell: true },
    { serverUrl: 'http://example.org', allowInsecureHttp: true },
  ])('rejects unsuitable pairings before starting', async (change) => {
    await writeFile(worker, JSON.stringify({ ...pairing, ...change }));
    await expect(parse('start', ...args)).rejects.toThrow(/no-shell|plaintext/);
  });
  it('protects the manager configuration from workspace access', async () => {
    await writeFile(
      worker,
      JSON.stringify({ ...pairing, allowedRoots: [dir] }),
    );
    await expect(parse('enable', ...args)).rejects.toThrow(
      /outside worker roots/,
    );
  });
  it('does not expose malformed credential contents', async () => {
    await writeFile(worker, 'private-device-not-json');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /^Cannot read the paired worker or runner manager configuration\.$/,
    );
  });
});
