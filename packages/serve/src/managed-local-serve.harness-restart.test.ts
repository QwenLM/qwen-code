/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { runManagedLocalServe } from './managed-local-serve.js';
import type { ManagedLocalState } from './managed-local-state.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  signedManagedHeaders: vi.fn(() => ({})),
  startWeb: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
  loadModels: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: async () => ({
    java: '/package/jre/bin/java',
    serverJar: '/package/server.jar',
    cliEntry: '/package/cli.js',
  }),
  readManagedLocalRuntimeMetadata: async () => ({}),
}));
vi.mock('./managed-local-state.js', () => ({
  openManagedLocalState: mocks.openState,
  readManagedLocalStateFile: vi.fn(async () => undefined),
  resolveManagedLocalStateDirectory: (directory?: string) =>
    directory ?? '/tmp/managed-local-default',
  resetManagedLocalStorageBeforeStartup: vi.fn(),
}));
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: mocks.signedManagedHeaders,
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
// The gateway reaches managed-local-process-rss, which promisifies execFile at
// module scope — unavailable under the spawn-only child_process mock above.
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: vi.fn(),
}));
vi.mock('./run-qwen-serve.js', async () => {
  const fs = await import('node:fs');
  const nodePath = await import('node:path');
  return {
    prewarmServeRuntimeModules: vi.fn(),
    runQwenServe: mocks.startWeb,
    validateAndCanonicalizeWorkspaceInput: (raw: string) => {
      if (!nodePath.isAbsolute(raw)) {
        throw new Error(`Invalid --workspace "${raw}": must be absolute.`);
      }
      if (!fs.existsSync(raw)) {
        throw new Error(`Invalid --workspace "${raw}": does not exist.`);
      }
      return raw;
    },
  };
});
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: mocks.stderr,
}));

interface FakeChild extends ChildProcess {
  kill: ReturnType<typeof vi.fn>;
}

async function setupRunningManagedLocal(opts?: {
  preSeedStaleHealth?: boolean;
  healthPresentAtHarnessSpawn?: boolean[];
}) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), 'managed-harness-restart-'),
  );
  await mkdir(path.join(directory, 'logs'), { recursive: true });
  if (opts?.preSeedStaleHealth) {
    const harnessDir = path.join(directory, 'harness');
    await mkdir(harnessDir, { recursive: true });
    writeFileSync(
      path.join(harnessDir, HOSTED_HARNESS_HEALTH_FILENAME),
      JSON.stringify({
        format: HOSTED_HARNESS_HEALTH_FORMAT,
        pid: 999_999,
        instanceId: 'managed-local',
        bootId: 'boot-stale',
        state: 'ACCEPTING',
        pollStatus: 'ok',
        startedAt: 1,
        lastPollAt: 1,
        updatedAt: 1,
      }),
    );
  }
  const release = vi.fn(async () => {});
  const frontDoorClose = vi.fn(async () => {});
  const state: ManagedLocalState = {
    schemaVersion: 1,
    installationId: 'install-restart-test',
    publicToken: 'p'.repeat(64),
    signingKey: 's'.repeat(64),
    harnessToken: 'h'.repeat(64),
    brokerToken: 'b'.repeat(64),
    writerBindingKey: 'w'.repeat(64),
    runtimeCredentialKey: Buffer.alloc(32, 5).toString('base64'),
    capabilityDigest: `sha256:${'e'.repeat(64)}`,
    javaPort: 45321,
    harnessPort: 45322,
  };
  const harnessChildren: FakeChild[] = [];
  const serverChildren: FakeChild[] = [];
  let nextPid = 310_000;

  mocks.spawn.mockReset();
  mocks.stdout.mockReset();
  mocks.stderr.mockReset();
  mocks.startWeb.mockReset();
  mocks.openState.mockReset();
  mocks.loadModels.mockReturnValue({ models: [] });
  mocks.openState.mockResolvedValue({
    state,
    directory,
    storageBackup: { backupCreated: false, prunedBackups: [] },
    release,
  });

  mocks.spawn.mockImplementation((_command, args: string[], options) => {
    const pid = nextPid++;
    const child = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn((signal?: NodeJS.Signals) => {
        Object.assign(child, { signalCode: signal ?? 'SIGTERM' });
        child.emit('exit', null, signal ?? 'SIGTERM');
        return true;
      }),
    }) as unknown as FakeChild;

    const isHarness = args.includes('hosted-harness');
    if (isHarness) {
      harnessChildren.push(child);
      const runtimeDir = (options as { env?: NodeJS.ProcessEnv } | undefined)
        ?.env?.['QWEN_RUNTIME_DIR'];
      if (runtimeDir && opts?.healthPresentAtHarnessSpawn) {
        opts.healthPresentAtHarnessSpawn.push(
          existsSync(path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME)),
        );
      }
      if (runtimeDir) {
        mkdirSync(runtimeDir, { recursive: true });
        writeFileSync(
          path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
          JSON.stringify({
            format: HOSTED_HARNESS_HEALTH_FORMAT,
            pid,
            instanceId: 'managed-local',
            bootId: `boot-${pid}`,
            state: 'ACCEPTING',
            pollStatus: 'ok',
            startedAt: Date.now(),
            lastPollAt: Date.now(),
            updatedAt: Date.now(),
          }),
        );
      }
    } else {
      serverChildren.push(child);
    }
    return child;
  });

  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('ready'))
      .mockResolvedValueOnce(new Response('{}')),
  );

  let capturedManagedLocalWeb: ManagedLocalWebOptions | undefined;
  mocks.startWeb.mockImplementation(
    async (
      _opts: unknown,
      deps?: { managedLocalWeb?: ManagedLocalWebOptions },
    ) => {
      capturedManagedLocalWeb = deps?.managedLocalWeb;
      return {
        url: 'http://127.0.0.1:4170',
        server: new EventEmitter(),
        close: frontDoorClose,
      };
    },
  );

  const handle = await runManagedLocalServe({ port: 4170 });
  return {
    directory,
    handle,
    harnessChildren,
    serverChildren,
    frontDoorClose,
    release,
    managedLocalWeb: capturedManagedLocalWeb!,
    harnessLogPath: path.join(directory, 'logs', 'harness.log'),
    serverLogPath: path.join(directory, 'logs', 'server.log'),
    harnessHealthFile: path.join(
      directory,
      'harness',
      HOSTED_HARNESS_HEALTH_FILENAME,
    ),
  };
}

function crashChild(
  child: FakeChild,
  signal: NodeJS.Signals | null,
  code: number | null,
) {
  Object.assign(child, { exitCode: code, signalCode: signal });
  child.emit('exit', code, signal);
}

describe('Managed local harness supervision and lifecycle logging', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('restarts hosted-harness after an unexpected runtime exit, updates localOps.harnessPid, and logs to harness.log', async () => {
    const ctx = await setupRunningManagedLocal();
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      const firstHarness = ctx.harnessChildren[0]!;
      const javaServer = ctx.serverChildren[0]!;
      expect(ctx.managedLocalWeb.localOps?.harnessPid).toBe(firstHarness.pid);

      let settledCode: number | undefined;
      void ctx.handle.finished.then((code) => {
        settledCode = code;
      });

      crashChild(firstHarness, 'SIGQUIT', null);

      if (process.platform !== 'win32') {
        expect(killSpy).toHaveBeenCalledWith(-firstHarness.pid!, 'SIGKILL');
      }
      expect(existsSync(ctx.harnessHealthFile)).toBe(false);
      expect(ctx.frontDoorClose).not.toHaveBeenCalled();
      expect(javaServer.kill).not.toHaveBeenCalled();
      expect(ctx.harnessChildren).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(ctx.harnessChildren).toHaveLength(2);
      const secondHarness = ctx.harnessChildren[1]!;
      expect(ctx.managedLocalWeb.localOps?.harnessPid).toBe(secondHarness.pid);
      expect(settledCode).toBeUndefined();
      expect(ctx.frontDoorClose).not.toHaveBeenCalled();
      expect(javaServer.kill).not.toHaveBeenCalled();

      const harnessLog = readFileSync(ctx.harnessLogPath, 'utf8');
      expect(harnessLog).toContain(
        `harness exited (SIGQUIT) (pid=${firstHarness.pid}); restarting in 1000ms (attempt 1/3).`,
      );
      expect(harnessLog).toContain(
        `harness restarted (pid=${secondHarness.pid})`,
      );

      await ctx.handle.close();
      expect(await ctx.handle.finished).toBe(0);
      expect(secondHarness.kill).toHaveBeenCalledWith('SIGTERM');
      expect(firstHarness.kill).not.toHaveBeenCalled();
      expect(javaServer.kill).toHaveBeenCalledWith('SIGTERM');
      expect(ctx.release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('shuts down when hosted-harness exhausts its restart budget within the window', async () => {
    const ctx = await setupRunningManagedLocal();
    vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      // Attempts 1, 2, 3 with 1s -> 2s -> 4s backoff (assert boundaries).
      crashChild(ctx.harnessChildren[0]!, 'SIGQUIT', null);
      await vi.advanceTimersByTimeAsync(999);
      expect(ctx.harnessChildren).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.harnessChildren).toHaveLength(2);

      crashChild(ctx.harnessChildren[1]!, null, 1);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(ctx.harnessChildren).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.harnessChildren).toHaveLength(3);

      crashChild(ctx.harnessChildren[2]!, null, 1);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(ctx.harnessChildren).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.harnessChildren).toHaveLength(4);
      expect(ctx.frontDoorClose).not.toHaveBeenCalled();

      // 4th crash inside 60s window triggers circuit-breaker shutdown.
      crashChild(ctx.harnessChildren[3]!, null, 1);
      expect(await ctx.handle.finished).toBe(1);
      expect(ctx.frontDoorClose).toHaveBeenCalledTimes(1);
      expect(ctx.serverChildren[0]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(ctx.release).toHaveBeenCalledTimes(1);

      const harnessLog = readFileSync(ctx.harnessLogPath, 'utf8');
      expect(harnessLog).toContain('restart limit reached (3 restarts in 60s)');
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('resets the harness restart budget after the sliding window elapses', async () => {
    const ctx = await setupRunningManagedLocal();
    vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      crashChild(ctx.harnessChildren[0]!, null, 1);
      await vi.advanceTimersByTimeAsync(1_000);
      crashChild(ctx.harnessChildren[1]!, null, 1);
      await vi.advanceTimersByTimeAsync(2_000);
      crashChild(ctx.harnessChildren[2]!, null, 1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(ctx.harnessChildren).toHaveLength(4);

      // Advance past the 60s sliding window so earlier crashes age out.
      await vi.advanceTimersByTimeAsync(65_000);

      crashChild(ctx.harnessChildren[3]!, 'SIGQUIT', null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(ctx.harnessChildren).toHaveLength(5);
      expect(ctx.frontDoorClose).not.toHaveBeenCalled();

      await ctx.handle.close();
      expect(await ctx.handle.finished).toBe(0);
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('cancels a pending harness restart when shutdown begins during backoff', async () => {
    const ctx = await setupRunningManagedLocal();
    vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      crashChild(ctx.harnessChildren[0]!, 'SIGQUIT', null);
      await vi.advanceTimersByTimeAsync(400);
      expect(ctx.harnessChildren).toHaveLength(1);

      await ctx.handle.close();
      expect(await ctx.handle.finished).toBe(0);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(ctx.harnessChildren).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('still shuts down and persists the exit reason to server.log when the Java control plane exits', async () => {
    const ctx = await setupRunningManagedLocal();

    try {
      const javaServer = ctx.serverChildren[0]!;
      crashChild(javaServer, null, 137);

      expect(await ctx.handle.finished).toBe(1);
      expect(ctx.frontDoorClose).toHaveBeenCalledTimes(1);
      expect(ctx.harnessChildren[0]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(ctx.serverChildren).toHaveLength(1);

      const serverLog = readFileSync(ctx.serverLogPath, 'utf8');
      expect(serverLog).toContain(
        `server exited (137) (pid=${javaServer.pid})`,
      );
    } finally {
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('shuts down and logs when restarting hosted-harness throws synchronously on spawn', async () => {
    const ctx = await setupRunningManagedLocal();
    vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      mocks.spawn.mockImplementationOnce(() => {
        throw Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
      });

      crashChild(ctx.harnessChildren[0]!, 'SIGQUIT', null);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(await ctx.handle.finished).toBe(1);
      expect(ctx.frontDoorClose).toHaveBeenCalledTimes(1);
      expect(ctx.serverChildren[0]!.kill).toHaveBeenCalledWith('SIGTERM');
      expect(ctx.release).toHaveBeenCalledTimes(1);

      const harnessLog = readFileSync(ctx.harnessLogPath, 'utf8');
      expect(harnessLog).toContain('harness restart failed: spawn EAGAIN');
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('deduplicates error+exit on the same harness child and skips process-group reaping on spawn error', async () => {
    const ctx = await setupRunningManagedLocal();
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      const firstHarness = ctx.harnessChildren[0]!;
      firstHarness.emit(
        'error',
        Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
      );
      crashChild(firstHarness, null, 1);

      expect(killSpy).not.toHaveBeenCalledWith(-firstHarness.pid!, 'SIGKILL');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(ctx.harnessChildren).toHaveLength(2);

      // No duplicate restart scheduled from the trailing exit event.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ctx.harnessChildren).toHaveLength(2);

      const harnessLog = readFileSync(ctx.harnessLogPath, 'utf8');
      expect(harnessLog).toContain(
        `harness spawn ENOENT (pid=${firstHarness.pid}); restarting in 1000ms (attempt 1/3).`,
      );

      await ctx.handle.close();
      expect(await ctx.handle.finished).toBe(0);
    } finally {
      vi.useRealTimers();
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('reaps residual harness process group during shutdown if harness exits while front door is closing', async () => {
    const ctx = await setupRunningManagedLocal();
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true as never);

    try {
      const firstHarness = ctx.harnessChildren[0]!;
      let releaseFrontDoor!: () => void;
      ctx.frontDoorClose.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFrontDoor = resolve;
          }),
      );

      const closing = ctx.handle.close();
      // Harness dies externally while shutdown is awaiting frontDoor.close().
      crashChild(firstHarness, 'SIGKILL', null);
      releaseFrontDoor();
      await closing;

      expect(await ctx.handle.finished).toBe(0);
      if (process.platform !== 'win32') {
        expect(killSpy).toHaveBeenCalledWith(-firstHarness.pid!, 'SIGKILL');
      }
      expect(ctx.harnessChildren).toHaveLength(1);
    } finally {
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });

  it('fails fast and logs the exit reason to harness.log when hosted-harness exits during startup', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-harness-startup-fail-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true as never);
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'install-startup-fail',
      publicToken: 'p'.repeat(64),
      signingKey: 's'.repeat(64),
      harnessToken: 'h'.repeat(64),
      brokerToken: 'b'.repeat(64),
      writerBindingKey: 'w'.repeat(64),
      runtimeCredentialKey: Buffer.alloc(32, 7).toString('base64'),
      capabilityDigest: `sha256:${'f'.repeat(64)}`,
      javaPort: 45331,
      harnessPort: 45332,
    };
    mocks.spawn.mockReset();
    mocks.stdout.mockReset();
    mocks.stderr.mockReset();
    mocks.startWeb.mockReset();
    mocks.openState.mockReset();
    mocks.loadModels.mockReturnValue({ models: [] });
    mocks.openState.mockResolvedValue({
      state,
      directory,
      storageBackup: { backupCreated: false, prunedBackups: [] },
      release,
    });
    let harnessPid = 0;
    mocks.spawn.mockImplementation(() => {
      const pid = 320_000;
      harnessPid = pid;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => true),
      }) as unknown as FakeChild;
      queueMicrotask(() => crashChild(child, null, 2));
      return child;
    });

    try {
      await expect(runManagedLocalServe({ port: 4170 })).rejects.toThrow(
        /harness exited \(2\)/u,
      );
      expect(release).toHaveBeenCalledTimes(1);
      const harnessLog = readFileSync(
        path.join(directory, 'logs', 'harness.log'),
        'utf8',
      );
      expect(harnessLog).toContain(`harness exited (2) (pid=${harnessPid})`);
      expect(harnessLog).not.toContain('restarting in');
      if (process.platform !== 'win32') {
        expect(killSpy).toHaveBeenCalledWith(-harnessPid, 'SIGKILL');
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('clears a stale harness health file before spawning the harness', async () => {
    const healthPresentAtSpawn: boolean[] = [];
    const ctx = await setupRunningManagedLocal({
      preSeedStaleHealth: true,
      healthPresentAtHarnessSpawn: healthPresentAtSpawn,
    });
    try {
      // startHarness must delete the stale file before the child spawns; the
      // spawn probe observes the directory while the stale file would still be
      // there if the cleanup were missing.
      expect(healthPresentAtSpawn).toEqual([false]);
      expect(readFileSync(ctx.harnessHealthFile, 'utf8')).toContain(
        `"pid":${ctx.harnessChildren[0]!.pid}`,
      );
    } finally {
      await rm(ctx.directory, { recursive: true, force: true });
    }
  });
});
