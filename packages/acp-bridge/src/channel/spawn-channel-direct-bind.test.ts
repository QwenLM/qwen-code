/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: mockSpawn,
  };
});

import {
  createSpawnChannelFactory,
  prepareAcpChildLaunch,
} from './spawnChannel.js';
import {
  isProtectedStandbyEnvKey,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
  type StandbyChannelPool,
} from './standby-channel-pool.js';

function createFakeChildProcess(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 23456,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  }) as unknown as ChildProcess;
}

describe('createSpawnChannelFactory direct-bind cold fallback bootstrap', () => {
  const sha = 'a'.repeat(64);

  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it('forwards compiledIndexPath, extensionPins, and lightweight bootstrap via private env when standby claim misses', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());
    const standbyPool = {
      snapshot: () => ({ state: 'ready' }),
      waitForReady: vi.fn(async () => true),
      tryClaim: vi.fn(async () => undefined),
      hasActiveStandby: () => false,
      notifyColdSpawnSucceeded: vi.fn(),
    } as unknown as StandbyChannelPool;
    const pin = { name: 'ext-one', version: '1.0.0', sha256: sha };
    const factory = createSpawnChannelFactory({
      standbyPool,
      sourceEnv: {
        PATH: '/usr/bin',
        [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: '{"stale":true}',
      },
      consumeDirectBindRequest: () => ({
        standbyOnlyLightweightBootstrap: true,
        compiledIndexPath: '/store/compiled-index.rev1.json',
        extensionPins: [pin],
      }),
    });

    await factory('/tmp/workspace');

    expect(standbyPool.tryClaim).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const spawnEnv = mockSpawn.mock.calls[0]![2].env as Record<string, string>;
    expect(JSON.parse(spawnEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]!)).toEqual({
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: '/store/compiled-index.rev1.json',
      extensionPins: [pin],
    });
  });

  it('scrubs ambient and override PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV and marks it protected for standby', async () => {
    expect(isProtectedStandbyEnvKey(PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV)).toBe(
      true,
    );

    const launch = prepareAcpChildLaunch({
      sourceEnv: {
        PATH: '/usr/bin',
        [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: '{"compiledIndexPath":"/bad"}',
      },
      childEnvOverrides: {
        [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]:
          '{"compiledIndexPath":"/smuggled"}',
      },
    });
    expect(launch.childEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();

    mockSpawn.mockReturnValue(createFakeChildProcess());
    const factory = createSpawnChannelFactory({
      sourceEnv: {
        PATH: '/usr/bin',
        [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]:
          '{"compiledIndexPath":"/inherited"}',
      },
    });
    await factory('/tmp/workspace');
    const spawnEnv = mockSpawn.mock.calls[0]![2].env as Record<string, string>;
    expect(spawnEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
  });

  it('forwards compiledIndexPath and extensionPins on cold spawn when standbyPool is undefined', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());
    const pin = { name: 'ext-one', version: '1.0.0', sha256: sha };
    const consumeDirectBindRequest = vi.fn(() => ({
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: '/store/compiled-index.rev1.json',
      extensionPins: [pin],
    }));
    const factory = createSpawnChannelFactory({
      sourceEnv: { PATH: '/usr/bin' },
      consumeDirectBindRequest,
    });

    await factory('/tmp/workspace');

    expect(consumeDirectBindRequest).toHaveBeenCalledWith('/tmp/workspace');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const spawnEnv = mockSpawn.mock.calls[0]![2].env as Record<string, string>;
    expect(JSON.parse(spawnEnv[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]!)).toEqual({
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: '/store/compiled-index.rev1.json',
      extensionPins: [pin],
    });
  });
});
