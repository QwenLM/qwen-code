/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from '../hosted-harness-health.js';
import {
  buildManagedLocalHarnessWorkerSpecs,
  createManagedLocalHarnessPool,
  isManagedLocalHarnessWorkerReady,
  type HarnessChildEntry,
} from './local-harness-pool.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class FakeChild extends EventEmitter {
  pid: number;
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
}

describe('managed-local-harness-pool (S5)', () => {
  it('preserves legacy single-worker naming for N=1 and isolates dirs/instanceIds for N=3', () => {
    const single = buildManagedLocalHarnessWorkerSpecs({
      directory: '/private/data',
      cliEntry: '/pkg/cli.js',
      javaUrl: 'http://127.0.0.1:5011',
      harnessToken: 'ht',
      brokerToken: 'bt',
      capabilityDigest: 'sha256:abc',
      workerCount: 1,
      baseEnv: {},
    });
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({
      index: 0,
      instanceId: 'managed-local',
      logName: 'harness',
      harnessDir: '/private/data/harness',
      healthFile: `/private/data/harness/${HOSTED_HARNESS_HEALTH_FILENAME}`,
    });

    const multi = buildManagedLocalHarnessWorkerSpecs({
      directory: '/private/data',
      cliEntry: '/pkg/cli.js',
      javaUrl: 'http://127.0.0.1:5011',
      harnessToken: 'ht',
      brokerToken: 'bt',
      capabilityDigest: 'sha256:abc',
      workerCount: 3,
      baseEnv: {},
    });
    expect(multi.map((s) => s.instanceId)).toEqual([
      'managed-local',
      'managed-local-2',
      'managed-local-3',
    ]);
    expect(multi.map((s) => s.logName)).toEqual([
      'harness',
      'harness-2',
      'harness-3',
    ]);
    expect(multi.map((s) => s.harnessDir)).toEqual([
      '/private/data/harness',
      '/private/data/harness-2',
      '/private/data/harness-3',
    ]);
    for (const spec of multi) {
      expect(spec.env['QWEN_HOSTED_HARNESS_INSTANCE_ID']).toBe(spec.instanceId);
      expect(spec.env['QWEN_RUNTIME_DIR']).toBe(spec.harnessDir);
      expect(spec.env['QWEN_MANAGED_HARNESS_WORK_URL']).toBe(
        'http://127.0.0.1:5011',
      );
    }
  });

  it('validates per-worker health files against pid and instanceId', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-harness-pool-'));
    tempDirs.push(dir);
    const specs = buildManagedLocalHarnessWorkerSpecs({
      directory: dir,
      cliEntry: '/pkg/cli.js',
      javaUrl: 'http://127.0.0.1:5011',
      harnessToken: 'ht',
      brokerToken: 'bt',
      capabilityDigest: 'sha256:abc',
      workerCount: 2,
      baseEnv: {},
    });
    await fs.mkdir(specs[1]!.harnessDir, { recursive: true });
    await fs.writeFile(
      specs[1]!.healthFile,
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        pid: 2222,
        instanceId: 'managed-local-2',
        state: 'ACCEPTING',
        pollStatus: 'ok',
      }),
      'utf8',
    );
    expect(isManagedLocalHarnessWorkerReady(specs[1]!, 2222)).toBe(true);
    expect(isManagedLocalHarnessWorkerReady(specs[1]!, 9999)).toBe(false);
    expect(isManagedLocalHarnessWorkerReady(specs[0]!, 2222)).toBe(false);
  });

  it('restarts a crashed worker independently without disrupting sibling workers and shuts down after exhausting restart budget', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-harness-sup-'));
    tempDirs.push(dir);
    const specs = buildManagedLocalHarnessWorkerSpecs({
      directory: dir,
      cliEntry: '/pkg/cli.js',
      javaUrl: 'http://127.0.0.1:5011',
      harnessToken: 'ht',
      brokerToken: 'bt',
      capabilityDigest: 'sha256:abc',
      workerCount: 2,
      baseEnv: {},
    });

    let nextPid = 1000;
    const spawned = new Map<string, FakeChild[]>();
    const registered: HarnessChildEntry[] = [];
    const onFatal = vi.fn();
    const abort = new AbortController();
    let ready = true;

    const pool = createManagedLocalHarnessPool({
      specs,
      spawnLoggedChild: (name) => {
        nextPid += 1;
        const fake = new FakeChild(nextPid);
        const list = spawned.get(name) ?? [];
        list.push(fake);
        spawned.set(name, list);
        return {
          child: fake as unknown as ChildProcess,
          logPath: path.join(dir, `${name}.log`),
        };
      },
      registerChild: (entry) => registered.push(entry),
      appendLifecycleLog: vi.fn(),
      writeStderr: vi.fn(),
      reapGroup: vi.fn(),
      waitForBackoff: async () => true,
      shutdownSignal: abort.signal,
      isClosing: () => false,
      isReady: () => ready,
      onStartupFailure: vi.fn(),
      onFatal,
      backoffMs: [1, 1],
      maxRestartsInWindow: 2,
      restartWindowMs: 60_000,
    });

    pool.startAll();
    expect(registered).toHaveLength(2);
    expect(pool.primaryPid()).toBe(1001);
    expect(pool.pids()).toEqual([1001, 1002]);

    // Crash worker 2 once -> only worker 2 restarts, worker 1 stays pid 1001
    spawned.get('harness-2')![0]!.emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.primaryPid()).toBe(1001);
    expect(pool.pids()).toEqual([1001, 1003]);
    expect(onFatal).not.toHaveBeenCalled();

    // Crash worker 2 a second time (attempt 2/2) -> restarts again
    spawned.get('harness-2')![1]!.emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.pids()).toEqual([1001, 1004]);
    expect(onFatal).not.toHaveBeenCalled();

    // Crash worker 2 a third time -> budget exhausted -> triggers onFatal
    spawned.get('harness-2')![2]!.emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.calls[0]![0].message).toContain(
      'harness-2 exited (1) (pid=1004); restart limit reached',
    );
    ready = false;
  });
});
