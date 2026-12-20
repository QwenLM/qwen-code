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
});
