/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { resolveWorkerRole } from './worker-roles.js';

const mocks = vi.hoisted(() => ({
  runManagedRuntimeAttestationWorker: vi.fn(async () => {}),
  runSeedExtensionCacheCli: vi.fn(async () => {}),
}));

vi.mock('./managed-runtime-attestation-worker.js', () => ({
  runManagedRuntimeAttestationWorker: mocks.runManagedRuntimeAttestationWorker,
}));

vi.mock('./managed-extension-cache-seed.js', () => ({
  runSeedExtensionCacheCli: mocks.runSeedExtensionCacheCli,
}));

describe('resolveWorkerRole', () => {
  it.each([
    [['managed-runtime-bootstrap']],
    [['managed-runtime-bootstrap', '--help']],
    [['managed-runtime-bootstrap', '--workspace-file-upload']],
    [['managed-runtime-bootstrap-worker', '/runtime']],
    [['--workspace-recovery-worker']],
    [['managed-runtime-worker', 'seed-extension-cache']],
    [
      [
        'managed-runtime-worker',
        'seed-extension-cache',
        '--cache-dir',
        '/cache',
        '--stdin',
      ],
    ],
  ])('runs %j before the startup of the entry point', (argv) => {
    expect(resolveWorkerRole(argv)?.skipsStartup).toBe(true);
  });

  // Their environment still holds credentials the entry point removes first.
  it.each([
    [['managed-runtime-worker']],
    [['managed-runtime-worker', '--container-boot', '/boot.json']],
    // The role itself rejects arguments it does not know.
    [['managed-runtime-worker', '--unknown']],
    [['agents', 'session-send-mcp']],
    [['agents', 'session-send-mcp', '--url', 'http://127.0.0.1/send']],
  ])('runs %j after the startup of the entry point', (argv) => {
    expect(resolveWorkerRole(argv)?.skipsStartup).toBe(false);
  });

  it.each([
    [[]],
    [['serve']],
    [['agents']],
    [['agents', 'join']],
    [['managed-runtime-bootstrap', '--other']],
    [['managed-runtime-bootstrap', '--help', 'extra']],
    [['managed-runtime-bootstrap-worker']],
    [['managed-runtime-bootstrap-worker', '/runtime', 'extra']],
    [['--workspace-recovery-worker', 'extra']],
    [['prompt', 'managed-runtime-worker']],
  ])('names no role for %j', (argv) => {
    expect(resolveWorkerRole(argv)).toBeUndefined();
  });

  // The role, not the entry point, turns parsed arguments into the worker call,
  // so dropping the third argument here silently disables the operator opt-in.
  it('forwards the passthrough allowlist to the Runtime worker', async () => {
    const runWorker = mocks.runManagedRuntimeAttestationWorker;
    runWorker.mockClear();
    await resolveWorkerRole([
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
      '--passthrough-env',
      'XDG_CONFIG_HOME',
    ])!.run();
    expect(runWorker).toHaveBeenCalledWith('/boot.json', undefined, {
      passthroughEnv: ['XDG_CONFIG_HOME'],
    });

    runWorker.mockClear();
    await resolveWorkerRole([
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
      '--port',
      '4096',
      '--publication-port',
      '4097',
    ])!.run();
    expect(runWorker).toHaveBeenCalledWith('/boot.json', 4096, {
      publicationPort: 4097,
    });

    runWorker.mockClear();
    await resolveWorkerRole([
      'managed-runtime-worker',
      '--standby',
      '--passthrough-env',
      'CARGO_HOME',
    ])!.run();
    expect(runWorker).toHaveBeenCalledWith(undefined, undefined, {
      standby: true,
      passthroughEnv: ['CARGO_HOME'],
    });
  });

  it('forwards seed-extension-cache arguments to the seed CLI', async () => {
    mocks.runSeedExtensionCacheCli.mockClear();
    await resolveWorkerRole([
      'managed-runtime-worker',
      'seed-extension-cache',
      '--cache-dir',
      '/var/cache/ext',
      '--manifest',
      '/tmp/seed.json',
    ])!.run();
    expect(mocks.runSeedExtensionCacheCli).toHaveBeenCalledWith([
      '--cache-dir',
      '/var/cache/ext',
      '--manifest',
      '/tmp/seed.json',
    ]);
  });
});
