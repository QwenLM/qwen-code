/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({
    status: 1,
    stderr: Buffer.from('node:sqlite is unavailable'),
  })),
}));

import {
  resetWorkerGatewaySqliteProbeForTesting,
  resolveManagedLocalWorkerGatewayConfig,
} from './managed-local-worker-gateway.js';

const bundledEntry = path.resolve(
  process.cwd(),
  '..',
  'worker-gateway',
  'dist',
  'cli.js',
);

const probe = vi.mocked(spawnSync);

describe('implicit bundled gateway without node:sqlite', () => {
  beforeEach(() => {
    resetWorkerGatewaySqliteProbeForTesting();
    probe.mockReset();
    probe.mockReturnValue({ status: 1 } as never);
  });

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

  it('reports a probe failure as probe instead of claiming node:sqlite is absent', () => {
    probe.mockReturnValueOnce({
      error: Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }),
    } as never);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'probe',
    });

    resetWorkerGatewaySqliteProbeForTesting();
    probe.mockReturnValueOnce({ status: null, signal: 'SIGKILL' } as never);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'probe',
    });
  });

  it('memoizes a failed probe so two resolves in one startup agree', () => {
    probe.mockReturnValueOnce({
      error: Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }),
    } as never);
    probe.mockReturnValue({ status: 0 } as never);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'probe',
    });
    // Without a reset the memoized failure must win; a success here would make
    // the second resolve ask for spawn ports that were never allocated.
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'probe',
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('re-probes after a test-only reset instead of trusting the memo', () => {
    probe.mockReturnValue({ status: 0 } as never);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}).mode,
    ).toBe('spawn');
    resetWorkerGatewaySqliteProbeForTesting();
    probe.mockReturnValue({ status: 1 } as never);
    expect(
      resolveManagedLocalWorkerGatewayConfig({ defaultEnabled: true }, {}),
    ).toEqual({
      mode: 'disabled',
      enabled: false,
      defaultUnavailable: 'sqlite',
    });
  });
});
