/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS } from './managed-local-worker-gateway.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { runManagedLocalServe } from './managed-local-serve.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  signedManagedHeaders: vi.fn(() => ({})),
  startWeb: vi.fn(),
  startGateway: vi.fn(),
  prewarmServeRuntimeModules: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
  loadModels: vi.fn(),
  prepareJavaLaunch: vi.fn(),
  startCdsTraining: vi.fn(),
  invalidateRuntimeCache: vi.fn(async (_dir?: string) => {}),
  onCaptureLogOffset: undefined as (() => void) | undefined,
  runtimeServerJar: undefined as string | undefined,
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: async () => ({
    java: '/package/jre/bin/java',
    serverJar: mocks.runtimeServerJar ?? '/package/server.jar',
    cliEntry: '/package/cli.js',
    serverSha256: 'c'.repeat(64),
  }),
  readManagedLocalRuntimeMetadata: async () => ({}),
}));
vi.mock('./managed-local-runtime-cache.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-runtime-cache.js')>();
  return {
    ...actual,
    prepareManagedLocalJavaLaunch: mocks.prepareJavaLaunch,
    startManagedLocalCdsTraining: mocks.startCdsTraining,
    invalidateManagedLocalRuntimeCache: mocks.invalidateRuntimeCache,
  };
});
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
vi.mock('./managed-local-storage-doctor.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-storage-doctor.js')>();
  return {
    ...actual,
    captureLogOffset: async (logPath: string) => {
      mocks.onCaptureLogOffset?.();
      return actual.captureLogOffset(logPath);
    },
  };
});
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: mocks.startGateway,
}));
vi.mock('./run-qwen-serve.js', () => ({
  prewarmServeRuntimeModules: mocks.prewarmServeRuntimeModules,
  runQwenServe: mocks.startWeb,
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: mocks.stderr,
}));

const sampleState = {
  installationId: 'install-cache-test',
  publicToken: 'p'.repeat(64),
  harnessToken: 'h'.repeat(64),
  brokerToken: 'b'.repeat(64),
  signingKey: 's'.repeat(64),
  writerBindingKey: 'w'.repeat(64),
  runtimeCredentialKey: Buffer.alloc(32, 7).toString('base64'),
  capabilityDigest: `sha256:${'d'.repeat(64)}`,
  javaPort: 45111,
  harnessPort: 45112,
};

function setupMockSpawn(children: ChildProcess[]): void {
  mocks.spawn.mockImplementation((_command, _args, options) => {
    const pid = 410_000 + children.length;
    const child = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(() => {
        Object.assign(child, { signalCode: 'SIGTERM' });
        child.emit('exit', null, 'SIGTERM');
        return true;
      }),
    }) as unknown as ChildProcess;
    if (children.length === 0) {
      const runtimeDir = (options as { env?: NodeJS.ProcessEnv } | undefined)
        ?.env?.['QWEN_RUNTIME_DIR'];
      if (runtimeDir) {
        mkdirSync(runtimeDir, { recursive: true });
        writeFileSync(
          path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
          JSON.stringify({
            format: HOSTED_HARNESS_HEALTH_FORMAT,
            pid,
            instanceId: 'managed-local',
            bootId: '11111111-1111-4111-8111-111111111111',
            state: 'ACCEPTING',
            pollStatus: 'ok',
            startedAt: Date.now(),
            lastPollAt: Date.now(),
            updatedAt: Date.now(),
          }),
        );
      }
    }
    children.push(child);
    return child;
  });
}

function writeMinimalAotJar(filePath: string): void {
  const entries = [
    {
      name: 'META-INF/MANIFEST.MF',
      data: Buffer.from(
        'Manifest-Version: 1.0\r\nQwen-Managed-Local-Aot: true\r\n\r\n',
      ),
    },
    {
      name: 'BOOT-INF/classes/com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication__ApplicationContextInitializer.class',
      data: Buffer.from('aot'),
    },
  ];
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(entry.data.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    local.push(header, name, entry.data);
    central.push(cd, name);
    offset += header.length + name.length + entry.data.length;
  }
  const centralDir = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  writeFileSync(filePath, Buffer.concat([...local, centralDir, eocd]));
}

beforeEach(() => {
  for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
    vi.stubEnv(key, '');
  }
  vi.stubEnv(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled, 'false');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  mocks.runtimeServerJar = undefined;
});

describe('runManagedLocalServe runtime cache & prewarm integration', () => {
  it('uses prepared Java launch args, prewarms front-door modules, starts CDS training after ready, and cancels training before releasing state lock', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-wire-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const events: string[] = [];
    const cancelTraining = vi.fn(async () => {
      events.push('cancel-training');
    });
    const release = vi.fn(async () => {
      events.push('release-state');
    });
    const frontDoorClose = vi.fn(async () => {
      events.push('close-frontdoor');
    });
    const children: ChildProcess[] = [];

    const extractedPlan = {
      args: [
        '-jar',
        path.join(directory, 'runtime-cache', 'k', 'app', 'server.jar'),
      ],
      mode: 'extracted' as const,
      needsCdsTraining: true,
      cacheDir: path.join(directory, 'runtime-cache', 'k'),
      extractedJar: path.join(
        directory,
        'runtime-cache',
        'k',
        'app',
        'server.jar',
      ),
      jsaPath: path.join(directory, 'runtime-cache', 'k', 'application.jsa'),
    };
    mocks.prepareJavaLaunch.mockResolvedValue(extractedPlan);
    mocks.startCdsTraining.mockImplementation(() => {
      events.push('start-training');
      return { done: Promise.resolve(false), cancel: cancelTraining };
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    setupMockSpawn(children);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startWeb.mockImplementation(async () => {
      events.push('frontdoor-ready');
      return {
        url: 'http://127.0.0.1:4190',
        server: new EventEmitter(),
        close: frontDoorClose,
      };
    });

    try {
      const handle = await runManagedLocalServe({
        port: 4190,
        dataDirectory: directory,
      });

      expect(mocks.spawn.mock.calls[1]?.[1]).toEqual(extractedPlan.args);
      expect(mocks.prewarmServeRuntimeModules).toHaveBeenCalledTimes(1);
      expect(mocks.startCdsTraining).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['frontdoor-ready', 'start-training']);

      await handle.close();
      expect(cancelTraining).toHaveBeenCalledTimes(1);
      expect(events.indexOf('cancel-training')).toBeLessThan(
        events.indexOf('release-state'),
      );
      expect(events.indexOf('close-frontdoor')).toBeLessThan(
        events.indexOf('cancel-training'),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('skips CDS training on AppCDS cache hit and skips legacy serve prewarm in --managed-only mode', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-hit-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const gatewayClose = vi.fn(async () => {});
    const children: ChildProcess[] = [];

    const cdsArgs = [
      '-Xshare:auto',
      `-XX:SharedArchiveFile=${path.join(directory, 'runtime-cache', 'k', 'application.jsa')}`,
      '-jar',
      path.join(directory, 'runtime-cache', 'k', 'app', 'server.jar'),
    ];
    mocks.prepareJavaLaunch.mockResolvedValue({
      args: cdsArgs,
      mode: 'cds',
      needsCdsTraining: false,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    setupMockSpawn(children);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startGateway.mockResolvedValue({
      url: 'http://127.0.0.1:4191',
      port: 4191,
      server: new EventEmitter(),
      close: gatewayClose,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 4191,
        managedOnly: true,
        dataDirectory: directory,
      });

      expect(mocks.spawn.mock.calls[1]?.[1]).toEqual(cdsArgs);
      expect(mocks.prewarmServeRuntimeModules).not.toHaveBeenCalled();
      expect(mocks.startCdsTraining).not.toHaveBeenCalled();

      await handle.close();
      expect(gatewayClose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('passes enabled=false to prepareManagedLocalJavaLaunch when QWEN_MANAGED_LOCAL_RUNTIME_CACHE=0', async () => {
    vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_CACHE', '0');
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-off-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', '/package/server.jar'],
      mode: 'fat-jar',
      needsCdsTraining: false,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    setupMockSpawn(children);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startGateway.mockResolvedValue({
      url: 'http://127.0.0.1:4192',
      port: 4192,
      server: new EventEmitter(),
      close: vi.fn(async () => {}),
    });

    try {
      const handle = await runManagedLocalServe({
        port: 4192,
        managedOnly: true,
        dataDirectory: directory,
      });
      expect(mocks.prepareJavaLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false }),
      );
      await handle.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('invalidates cached runtime and retries once with verified fat JAR when cached Java fails startup', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-retry-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const gatewayClose = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    const cacheDir = path.join(directory, 'runtime-cache', 'corrupt-key');
    const aotJar = path.join(directory, 'aot-server.jar');
    writeMinimalAotJar(aotJar);
    mocks.runtimeServerJar = aotJar;

    const cachedArgs = [
      '-Xshare:auto',
      `-XX:SharedArchiveFile=${path.join(cacheDir, 'application.jsa')}`,
      '-jar',
      path.join(cacheDir, 'app', 'server.jar'),
    ];
    mocks.prepareJavaLaunch.mockResolvedValue({
      args: cachedArgs,
      mode: 'cds',
      needsCdsTraining: false,
      cacheDir,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    mocks.spawn.mockImplementation((_command, _args, options) => {
      const index = children.length;
      const pid = 510_000 + index;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (index === 0) {
        const runtimeDir = (options as { env?: NodeJS.ProcessEnv } | undefined)
          ?.env?.['QWEN_RUNTIME_DIR'];
        if (runtimeDir) {
          mkdirSync(runtimeDir, { recursive: true });
          writeFileSync(
            path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
            JSON.stringify({
              format: HOSTED_HARNESS_HEALTH_FORMAT,
              pid,
              instanceId: 'managed-local',
              bootId: '11111111-1111-4111-8111-111111111111',
              state: 'ACCEPTING',
              pollStatus: 'ok',
              startedAt: Date.now(),
              lastPollAt: Date.now(),
              updatedAt: Date.now(),
            }),
          );
        }
      } else if (index === 1) {
        // First Java attempt (using corrupt cached JAR) exits with code 1.
        queueMicrotask(() => {
          Object.assign(child, { exitCode: 1 });
          child.emit('exit', 1, null);
        });
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
        .mockResolvedValueOnce(new Response('ready'))
        .mockResolvedValueOnce(new Response('{}')),
    );
    mocks.startGateway.mockResolvedValue({
      url: 'http://127.0.0.1:4193',
      port: 4193,
      server: new EventEmitter(),
      close: gatewayClose,
    });

    try {
      const handle = await runManagedLocalServe({
        port: 4193,
        managedOnly: true,
        dataDirectory: directory,
      });

      expect(mocks.invalidateRuntimeCache).toHaveBeenCalledWith(cacheDir);
      // Spawn #0 = harness, #1 = cached java (failed), #2 = fallback fat JAR.
      expect(mocks.spawn).toHaveBeenCalledTimes(3);
      expect(mocks.spawn.mock.calls[1]?.[1]).toEqual([
        '-Dspring.aot.enabled=true',
        ...cachedArgs,
      ]);
      expect(mocks.spawn.mock.calls[2]?.[1]).toEqual([
        '-Dspring.aot.enabled=true',
        '-jar',
        aotJar,
      ]);
      expect(mocks.startGateway.mock.calls[0]?.[0]).toMatchObject({
        managedLocalWeb: {
          localOps: {
            javaPid: 510_002,
          },
        },
      });
      expect(mocks.startCdsTraining).not.toHaveBeenCalled();

      await handle.close();
      expect(gatewayClose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not blindly retry with fat JAR when Java startup fails with a structured schema diagnosis', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-schema-fail-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    const cacheDir = path.join(directory, 'runtime-cache', 'valid-key');

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', path.join(cacheDir, 'app', 'server.jar')],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
      diagnoseJavaFailure: vi.fn(async () => ({
        formattedMessage: 'flyway-checksum-mismatch: schema drift detected',
      })),
    });
    mocks.spawn.mockImplementation(() => {
      const index = children.length;
      const child = Object.assign(new EventEmitter(), {
        pid: 520_000 + index,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (index === 1) {
        queueMicrotask(() => {
          Object.assign(child, { exitCode: 1 });
          child.emit('exit', 1, null);
        });
      }
      children.push(child);
      return child;
    });

    try {
      await expect(
        runManagedLocalServe({
          port: 4194,
          managedOnly: true,
          dataDirectory: directory,
        }),
      ).rejects.toThrow('flyway-checksum-mismatch');
      expect(mocks.invalidateRuntimeCache).not.toHaveBeenCalled();
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('waits for an in-flight extraction to finish cleanup before releasing the data directory lock on SIGTERM', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-sigterm-extract-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const extractDir = path.join(directory, 'runtime-cache', '.extract-active');
    await mkdir(extractDir, { recursive: true });
    let extractExited = false;
    let releaseObservedExited = false;
    let releaseObservedExtractDirPresent = true;
    const events: string[] = [];

    let markExtractionStarted!: () => void;
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });

    mocks.prepareJavaLaunch.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          markExtractionStarted();
          signal?.addEventListener(
            'abort',
            () => {
              // Simulate a child that takes ~120ms to exit after SIGTERM and remove .extract-*
              setTimeout(() => {
                void rm(extractDir, { recursive: true, force: true }).then(
                  () => {
                    extractExited = true;
                    events.push('extract-cleaned');
                    resolve({
                      args: ['-jar', '/package/server.jar'],
                      mode: 'fat-jar',
                      needsCdsTraining: false,
                    });
                  },
                );
              }, 120);
            },
            { once: true },
          );
        }),
    );
    const release = vi.fn(async () => {
      releaseObservedExited = extractExited;
      const { existsSync } = await import('node:fs');
      releaseObservedExtractDirPresent = existsSync(extractDir);
      events.push('release-state');
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });

    try {
      const servePromise = runManagedLocalServe({
        port: 4195,
        managedOnly: true,
        dataDirectory: directory,
      });
      await extractionStarted;
      process.emit('SIGTERM');
      await expect(servePromise).rejects.toThrow(
        'Managed startup interrupted.',
      );

      expect(release).toHaveBeenCalledTimes(1);
      expect(releaseObservedExited).toBe(true);
      expect(releaseObservedExtractDirPresent).toBe(false);
      expect(events).toEqual(['extract-cleaned', 'release-state']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('waits for fallback server stop and cache invalidation before releasing the lock on SIGTERM', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-fallback-sigterm-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const cacheDir = path.join(directory, 'runtime-cache', 'stale-key');
    await mkdir(cacheDir, { recursive: true });
    const events: string[] = [];
    let staleServerExited = false;
    let releaseObservedServerExited = false;
    let releaseObservedInvalidated = false;
    let invalidated = false;
    const children: ChildProcess[] = [];

    let markFallbackStopStarted!: () => void;
    const fallbackStopStarted = new Promise<void>((resolve) => {
      markFallbackStopStarted = resolve;
    });

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', path.join(cacheDir, 'app', 'server.jar')],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
    });
    mocks.invalidateRuntimeCache.mockImplementation(async (dir) => {
      events.push('invalidate-cache');
      invalidated = true;
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    });
    const release = vi.fn(async () => {
      releaseObservedServerExited = staleServerExited;
      releaseObservedInvalidated = invalidated;
      events.push('release-state');
      // Simulate a second launcher immediately acquiring the lock and writing a
      // fresh marker file inside the same cacheDir path.
      await mkdir(cacheDir, { recursive: true });
      writeFileSync(path.join(cacheDir, 'new-owner-marker.txt'), 'fresh');
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    mocks.spawn.mockImplementation(() => {
      const index = children.length;
      const pid = 530_000 + index;
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn((sig?: NodeJS.Signals) => {
          if (index === 1) {
            markFallbackStopStarted();
            // Simulate a slow-exiting cached JVM (~150ms after SIGTERM).
            setTimeout(() => {
              staleServerExited = true;
              events.push('stale-server-exited');
              Object.assign(child, { signalCode: sig ?? 'SIGTERM' });
              child.emit('exit', null, sig ?? 'SIGTERM');
            }, 150);
            return true;
          }
          Object.assign(child, { signalCode: sig ?? 'SIGTERM' });
          child.emit('exit', null, sig ?? 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      children.push(child);
      return child;
    });
    // Force Java readiness probe to fail immediately with a synthetic timeout
    // while the cached Java child is still alive (exitCode === null).
    const realDateNow = Date.now;
    let fakeNow = realDateNow();
    let probeCalls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        probeCalls += 1;
        if (probeCalls >= 1) {
          fakeNow += 125_000;
        }
        throw new Error('connect ECONNREFUSED');
      }),
    );

    try {
      const servePromise = runManagedLocalServe({
        port: 4196,
        managedOnly: true,
        dataDirectory: directory,
      });
      await fallbackStopStarted;
      process.emit('SIGTERM');
      await expect(servePromise).rejects.toThrow(
        'Managed startup interrupted.',
      );

      expect(release).toHaveBeenCalledTimes(1);
      expect(releaseObservedServerExited).toBe(true);
      expect(releaseObservedInvalidated).toBe(true);
      expect(events).toEqual([
        'stale-server-exited',
        'invalidate-cache',
        'release-state',
      ]);
      // Wait past any stray async timer and verify the second launcher's marker survived.
      await new Promise((r) => setTimeout(r, 200));
      const { existsSync } = await import('node:fs');
      expect(existsSync(path.join(cacheDir, 'new-owner-marker.txt'))).toBe(
        true,
      );
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves harness startup failure and skips Java retry when Java and Harness exit sequentially', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-harness-exit-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const cacheDir = path.join(directory, 'runtime-cache', 'corrupt-key');
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', path.join(cacheDir, 'app', 'server.jar')],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    mocks.spawn.mockImplementation(() => {
      const index = children.length;
      const child = Object.assign(new EventEmitter(), {
        pid: 540_000 + index,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (index === 1) {
        // Cached Java exits first (taking shared failure), then Harness exits
        // right afterward before the readiness probe yields.
        queueMicrotask(() => {
          Object.assign(child, { exitCode: 1 });
          child.emit('exit', 1, null);
          const harness = children[0]!;
          Object.assign(harness, { exitCode: 2 });
          harness.emit('exit', 2, null);
        });
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    );

    try {
      await expect(
        runManagedLocalServe({
          port: 4197,
          managedOnly: true,
          dataDirectory: directory,
        }),
      ).rejects.toThrow(/harness exited \(2\)/u);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      expect(mocks.invalidateRuntimeCache).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('aborts fallback before spawning a second JVM if Harness exits during fallback cleanup', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-harness-mid-fallback-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const cacheDir = path.join(directory, 'runtime-cache', 'corrupt-key');
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', path.join(cacheDir, 'app', 'server.jar')],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
    });
    mocks.invalidateRuntimeCache.mockImplementation(async () => {
      // Harness exits while fallback cleanup is running.
      const harness = children[0]!;
      Object.assign(harness, { exitCode: 3 });
      harness.emit('exit', 3, null);
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    mocks.spawn.mockImplementation(() => {
      const index = children.length;
      const child = Object.assign(new EventEmitter(), {
        pid: 550_000 + index,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (index === 1) {
        queueMicrotask(() => {
          Object.assign(child, { exitCode: 1 });
          child.emit('exit', 1, null);
        });
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    );

    try {
      await expect(
        runManagedLocalServe({
          port: 4198,
          managedOnly: true,
          dataDirectory: directory,
        }),
      ).rejects.toThrow(/harness exited \(3\)/u);
      // Cleanup ran, then Harness failure prevented spawning a second JVM.
      expect(mocks.invalidateRuntimeCache).toHaveBeenCalledWith(cacheDir);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('runs markStartupReady, workspace bootstrap, and Harness readiness wait concurrently after Java is ready', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-parallel-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    let bootstrapStartedWhileMarkPending = false;
    let markPending = false;

    let releaseMark!: () => void;
    const markGate = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    const markStartupReady = vi.fn(async () => {
      markPending = true;
      await markGate;
      markPending = false;
      return { schemaVersion: 1 as const };
    });

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', '/package/server.jar'],
      mode: 'fat-jar',
      needsCdsTraining: false,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      markStartupReady,
      release,
    });
    setupMockSpawn(children);
    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response('ready');
        }
        // Workspace bootstrap must start while markStartupReady is still in flight.
        bootstrapStartedWhileMarkPending = markPending;
        releaseMark();
        return new Response('{}');
      }),
    );
    mocks.startGateway.mockResolvedValue({
      url: 'http://127.0.0.1:4199',
      port: 4199,
      server: new EventEmitter(),
      close: vi.fn(async () => {}),
    });

    try {
      const handle = await runManagedLocalServe({
        port: 4199,
        managedOnly: true,
        dataDirectory: directory,
      });
      expect(markStartupReady).toHaveBeenCalledTimes(1);
      expect(bootstrapStartedWhileMarkPending).toBe(true);
      await handle.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not spawn a retry JVM when Harness exits during fallback log-offset capture', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'managed-cache-harness-capture-'),
    );
    await mkdir(path.join(directory, 'logs'), { recursive: true });
    const cacheDir = path.join(directory, 'runtime-cache', 'corrupt-key');
    const release = vi.fn(async () => {});
    const children: ChildProcess[] = [];
    let captureCalls = 0;

    mocks.onCaptureLogOffset = () => {
      if (++captureCalls !== 2) return;
      Object.assign(children[0]!, { exitCode: 4 });
      children[0]!.emit('exit', 4, null);
    };
    mocks.prepareJavaLaunch.mockResolvedValue({
      args: ['-jar', path.join(cacheDir, 'app', 'server.jar')],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
    });
    mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
    mocks.openState.mockResolvedValue({
      state: sampleState,
      directory,
      release,
    });
    mocks.spawn.mockImplementation(() => {
      const index = children.length;
      const child = Object.assign(new EventEmitter(), {
        pid: 560_000 + index,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => {
          Object.assign(child, { signalCode: 'SIGTERM' });
          child.emit('exit', null, 'SIGTERM');
          return true;
        }),
      }) as unknown as ChildProcess;
      if (index === 1) {
        queueMicrotask(() => child.emit('exit', 1, null));
      }
      children.push(child);
      return child;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    );

    try {
      await expect(
        runManagedLocalServe({
          port: 4200,
          managedOnly: true,
          dataDirectory: directory,
        }),
      ).rejects.toThrow(/harness exited \(4\)/u);
      expect(mocks.invalidateRuntimeCache).toHaveBeenCalledWith(cacheDir);
      // Harness and the cached server only; the retry JVM is never spawned.
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      mocks.onCaptureLogOffset = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
