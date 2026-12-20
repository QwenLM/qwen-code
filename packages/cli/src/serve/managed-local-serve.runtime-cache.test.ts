/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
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
  invalidateRuntimeCache: vi.fn(async () => {}),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: async () => ({
    java: '/package/jre/bin/java',
    serverJar: '/package/server.jar',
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
}));
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: mocks.signedManagedHeaders,
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: mocks.startGateway,
}));
vi.mock('./run-qwen-serve.js', () => ({
  prewarmServeRuntimeModules: mocks.prewarmServeRuntimeModules,
  runQwenServe: mocks.startWeb,
  validateAndCanonicalizeWorkspaceInput: (raw: string) => raw,
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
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

    mocks.prepareJavaLaunch.mockResolvedValue({
      args: [
        '-Xshare:auto',
        `-XX:SharedArchiveFile=${path.join(cacheDir, 'application.jsa')}`,
        '-jar',
        path.join(cacheDir, 'app', 'server.jar'),
      ],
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
      expect(mocks.spawn.mock.calls[2]?.[1]).toEqual([
        '-jar',
        '/package/server.jar',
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
});
