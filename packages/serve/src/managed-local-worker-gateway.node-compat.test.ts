/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({
    status: 1,
    stderr: Buffer.from('node:sqlite is unavailable'),
  })),
}));

import { resolveManagedLocalWorkerGatewayConfig } from './managed-local-worker-gateway.js';

const bundledEntry = path.resolve(
  process.cwd(),
  '..',
  'worker-gateway',
  'dist',
  'cli.js',
);

describe('implicit bundled gateway without node:sqlite', () => {
  it('degrades the implicit default to disabled, keeping the daemon usable', () => {
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'sqlite',
    });
  });

  it('still fails an explicit opt-in instead of silently skipping it', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        { enabled: true, entryPath: bundledEntry },
        {},
      ),
    ).toThrow(/sqlite/i);
  });

  it('fails closed when EXTERNAL_SHELL=true is set and node:sqlite is unavailable', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        { defaultEnabled: true },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL: 'true' },
      ),
    ).toThrow(/sqlite/i);
  });
});
