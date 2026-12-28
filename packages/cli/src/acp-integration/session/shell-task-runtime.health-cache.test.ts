/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sampleMock } = vi.hoisted(() => ({
  sampleMock: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/shell-process-probe.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/shell-process-probe.js')
      >();
    return { ...actual, sampleShellProcessHealth: sampleMock };
  },
);

const {
  buildShellTaskRuntimeStatus,
  resetShellTaskRuntimeHealthCacheForTests,
} = await import('./shell-task-runtime.js');

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  resetShellTaskRuntimeHealthCacheForTests();
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('buildShellTaskRuntimeStatus health sample cache', () => {
  beforeEach(() => {
    sampleMock.mockReset();
    resetShellTaskRuntimeHealthCacheForTests();
  });

  it('reuses the process-tree sample inside the minimum probe interval and resamples after it expires', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    sampleMock.mockResolvedValue({
      memoryBytes: 1024,
      processState: 'R',
      cpuTimeMs: 10,
      childProcesses: [{ pid: 11, command: 'node x', state: 'R' }],
      childProcessCount: 1,
    });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-rt-cache-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'shell-bg_cache.output');
    await fs.writeFile(outputFile, 'ok', 'utf8');
    const registry = new BackgroundShellRegistry();
    const entry = registry.register({
      shellId: 'bg_cache',
      command: 'node x',
      cwd: dir,
      status: 'running',
      startTime: t0 - 1_000,
      outputPath: outputFile,
      abortController: new AbortController(),
    });
    entry.pid = 4242;
    const config = {
      getBackgroundShellRegistry: () => registry,
      getSessionId: () => 'session-1',
      storage: { getProjectTempDir: () => dir },
    } as unknown as Config;

    const first = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_cache',
    );
    expect(first.runtime).toMatchObject({
      memoryBytes: 1024,
      processState: 'R',
      cpuTimeMs: 10,
      childProcessCount: 1,
      processSampledAt: t0,
    });
    // A second immediate read (e.g. detail panel + download click) reuses
    // the process probe sample and its sample timestamp instead of spawning `ps` again.
    const second = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_cache',
    );
    expect(second.runtime?.cpuTimeMs).toBe(10);
    expect(second.runtime?.processSampledAt).toBe(t0);
    expect(sampleMock).toHaveBeenCalledTimes(1);

    // Strictly inside the 2 s TTL window (t0 + 1999ms) must still hit the cache.
    vi.setSystemTime(t0 + 1_999);
    const mid = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_cache',
    );
    expect(mid.runtime?.processSampledAt).toBe(t0);
    expect(sampleMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 2_000);
    const third = await buildShellTaskRuntimeStatus(
      'session-1',
      config,
      'bg_cache',
    );
    expect(third.runtime?.cpuTimeMs).toBe(10);
    expect(third.runtime?.processSampledAt).toBe(t0 + 2_000);
    expect(sampleMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight probes for the same task and timestamps after completion', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    let resolveProbe!: (value: {
      memoryBytes: number;
      processState: string;
      cpuTimeMs: number;
    }) => void;
    sampleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-rt-sf-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'shell-bg_sf.output');
    await fs.writeFile(outputFile, 'ok', 'utf8');
    const registry = new BackgroundShellRegistry();
    const entry = registry.register({
      shellId: 'bg_sf',
      command: 'node sf.js',
      cwd: dir,
      status: 'running',
      startTime: t0 - 1_000,
      outputPath: outputFile,
      abortController: new AbortController(),
    });
    entry.pid = 5151;
    const config = {
      getBackgroundShellRegistry: () => registry,
      getSessionId: () => 'session-1',
      storage: { getProjectTempDir: () => dir },
    } as unknown as Config;

    const p1 = buildShellTaskRuntimeStatus('session-1', config, 'bg_sf');
    const p2 = buildShellTaskRuntimeStatus('session-1', config, 'bg_sf');
    expect(sampleMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 600);
    resolveProbe({ memoryBytes: 2048, processState: 'R', cpuTimeMs: 42 });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.runtime?.processSampledAt).toBe(t0 + 600);
    expect(r2.runtime?.processSampledAt).toBe(t0 + 600);
    expect(sampleMock).toHaveBeenCalledTimes(1);
  });
});
