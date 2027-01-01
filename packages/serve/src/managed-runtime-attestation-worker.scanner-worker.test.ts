/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  isSessionScannerWorkerEnabled,
  resetSessionScannerWorkersForTesting,
  type SessionScannerWorkerStats,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';
import {
  fingerprintCatalogDirWithRust,
  resolveSessionScanner,
  scanCatalogWithRust,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { scanSessionPromptTimesBatchWithRust } from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import { parseManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import * as csiFileWorker from './managed-csi-file-worker.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';

const workerMocks = vi.hoisted(() => ({
  acquireSpy: vi.fn(),
  shutdownSpy: vi.fn(),
  shutdownError: undefined as Error | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-scanner-worker.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-scanner-worker.js')
      >();
    return {
      ...actual,
      acquireSessionScannerWorkerMode: (
        ...args: Parameters<typeof actual.acquireSessionScannerWorkerMode>
      ) => {
        workerMocks.acquireSpy(...args);
        return actual.acquireSessionScannerWorkerMode(...args);
      },
      shutdownSessionScannerWorkers: (
        ...args: Parameters<typeof actual.shutdownSessionScannerWorkers>
      ) => {
        workerMocks.shutdownSpy(...args);
        if (workerMocks.shutdownError) {
          return Promise.reject(workerMocks.shutdownError);
        }
        return actual.shutdownSessionScannerWorkers(...args);
      },
    };
  },
);

const WORKER_ENV_KEYS = [
  'QWEN_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN',
  'QWEN_SESSION_SCAN_DISABLE',
] as const;

function makeBoot(
  workspaceCwd: string,
  suffix = '1',
): ManagedRuntimeWorkerBoot {
  return Object.freeze({
    type: 'boot',
    version: 1,
    token: `worker-secret-${suffix}`,
    runtimeInstanceId: `runtime-instance-${suffix}`,
    runtimeIncarnation: `runtime-incarnation-${suffix}`,
    leaseId: `lease-${suffix}`,
    epoch: 7,
    provisionRequestId: `provision-request-${suffix}`,
    tenantId: 'tenant-1',
    workspaceId: `workspace-${suffix}`,
    workspaceGeneration: `workspace-generation-${suffix}`,
    workspaceCwd,
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    isolationClass: 'workspace',
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('managed-runtime-attestation-worker scanner-worker lifecycle', () => {
  const savedEnv = new Map<string, string | undefined>();
  const tempDirs: string[] = [];
  const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();

  beforeEach(async () => {
    for (const key of WORKER_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    workerMocks.acquireSpy.mockClear();
    workerMocks.shutdownSpy.mockClear();
    workerMocks.shutdownError = undefined;
    await resetSessionScannerWorkersForTesting();
  });

  afterEach(async () => {
    await Promise.all(
      [...openWorkers].map((worker) => worker.close().catch(() => {})),
    );
    openWorkers.clear();
    await resetSessionScannerWorkersForTesting();
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedEnv.clear();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  function createWorkspaceDir(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-managed-worker-scanner-'),
    );
    tempDirs.push(dir);
    return dir;
  }

  it('acquires worker mode on start, remains lazy, and shuts down idempotently on close', async () => {
    const workspace = createWorkspaceDir();
    const worker = await startManagedRuntimeAttestationWorker(
      makeBoot(workspace),
    );
    openWorkers.add(worker);

    expect(workerMocks.acquireSpy).toHaveBeenCalledTimes(1);
    expect(isSessionScannerWorkerEnabled()).toBe(true);
    expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
    expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();

    await Promise.all([worker.close(), worker.close()]);
    openWorkers.delete(worker);

    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);

    await worker.close();
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps scanner worker mode enabled until all overlapping managed workers close', async () => {
    const workspace = createWorkspaceDir();
    const worker1 = await startManagedRuntimeAttestationWorker(
      makeBoot(workspace, '1'),
    );
    openWorkers.add(worker1);
    const worker2 = await startManagedRuntimeAttestationWorker(
      makeBoot(workspace, '2'),
    );
    openWorkers.add(worker2);

    expect(isSessionScannerWorkerEnabled()).toBe(true);

    await worker1.close();
    openWorkers.delete(worker1);

    expect(isSessionScannerWorkerEnabled()).toBe(true);
    expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();

    await worker2.close();
    openWorkers.delete(worker2);

    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('releases worker mode when server.listen fails during startup', async () => {
    const workspace = createWorkspaceDir();
    const listenSpy = vi
      .spyOn(Server.prototype, 'listen')
      .mockImplementation(function (this: Server) {
        queueMicrotask(() => {
          this.emit('error', new Error('EADDRINUSE simulated'));
        });
        return this;
      });

    await expect(
      startManagedRuntimeAttestationWorker(makeBoot(workspace)),
    ).rejects.toThrow('EADDRINUSE simulated');

    expect(listenSpy).toHaveBeenCalledTimes(1);
    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('does not acquire worker mode on rejected boot validation', async () => {
    const workspace = createWorkspaceDir();
    await expect(
      startManagedRuntimeAttestationWorker(
        { ...makeBoot(workspace), isolationClass: 'workspace' },
        undefined,
        undefined,
        43190,
      ),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');

    expect(workerMocks.acquireSpy).not.toHaveBeenCalled();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  it('acquires and releases scanner worker mode for CSI file worker delegations even when close fails', async () => {
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown };
    const csiBoot = parseManagedCsiFileBoot(fixtures.boot);
    const closeError = new Error('csi close failed');
    const stubClose = vi.fn().mockRejectedValue(closeError);
    vi.spyOn(csiFileWorker, 'startManagedCsiFileWorker').mockResolvedValue({
      ready: { type: 'ready' } as never,
      close: stubClose,
    });

    const worker = await startManagedRuntimeAttestationWorker(
      csiBoot,
      undefined,
      undefined,
      43190,
    );
    expect(isSessionScannerWorkerEnabled()).toBe(true);

    await expect(worker.close()).rejects.toBe(closeError);
    expect(stubClose).toHaveBeenCalledTimes(1);
    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);

    // Second close stays idempotent and returns the same settled rejection
    // without calling close or shutdown again.
    await expect(worker.close()).rejects.toBe(closeError);
    expect(stubClose).toHaveBeenCalledTimes(1);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('aggregates delegated close and scanner shutdown failures', async () => {
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown };
    const csiBoot = parseManagedCsiFileBoot(fixtures.boot);
    const closeError = new Error('csi close failed');
    const shutdownError = new Error('scanner shutdown failed');
    const stubClose = vi.fn().mockRejectedValue(closeError);
    vi.spyOn(csiFileWorker, 'startManagedCsiFileWorker').mockResolvedValue({
      ready: { type: 'ready' } as never,
      close: stubClose,
    });
    workerMocks.shutdownError = shutdownError;

    const worker = await startManagedRuntimeAttestationWorker(
      csiBoot,
      undefined,
      undefined,
      43190,
    );
    const error = await worker.close().then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      closeError,
      shutdownError,
    ]);
    expect(stubClose).toHaveBeenCalledTimes(1);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('does not acquire worker mode when a CSI boot is refused by the container guard', async () => {
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown };
    const csiBoot = parseManagedCsiFileBoot(fixtures.boot);
    const startSpy = vi.spyOn(csiFileWorker, 'startManagedCsiFileWorker');

    // No container port: the v4/v5/v6 guard must reject before any acquire.
    await expect(startManagedRuntimeAttestationWorker(csiBoot)).rejects.toThrow(
      'Managed Runtime worker boot payload is invalid.',
    );
    // A capture publisher is likewise refused for CSI boots.
    await expect(
      startManagedRuntimeAttestationWorker(
        csiBoot,
        {} as never,
        undefined,
        43190,
      ),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');

    expect(startSpy).not.toHaveBeenCalled();
    expect(workerMocks.acquireSpy).not.toHaveBeenCalled();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  it('releases worker mode when CSI file worker startup rejects', async () => {
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown };
    const csiBoot = parseManagedCsiFileBoot(fixtures.boot);
    vi.spyOn(csiFileWorker, 'startManagedCsiFileWorker').mockRejectedValue(
      new Error('csi startup failed'),
    );

    await expect(
      startManagedRuntimeAttestationWorker(
        csiBoot,
        undefined,
        undefined,
        43190,
      ),
    ).rejects.toThrow('csi startup failed');

    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('forwards a non-default container port to the CSI file worker', async () => {
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown };
    const csiBoot = parseManagedCsiFileBoot(fixtures.boot);
    const startSpy = vi
      .spyOn(csiFileWorker, 'startManagedCsiFileWorker')
      .mockResolvedValue({
        ready: { type: 'ready' } as never,
        close: vi.fn().mockResolvedValue(undefined),
      });

    const worker = await startManagedRuntimeAttestationWorker(
      csiBoot,
      undefined,
      undefined,
      43210,
    );

    expect(startSpy).toHaveBeenCalledWith(csiBoot, 43210);
    await worker.close();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  const nativeBinary = resolveSessionScanner();

  it.skipIf(!nativeBinary)(
    'reuses one real qwen-session-scan worker inside a managed worker and leaves zero orphan on close',
    async () => {
      const workspace = createWorkspaceDir();
      const chatsDir = path.join(workspace, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sessionId = '33333333-3333-4333-8333-333333333333';
      const sessionFile = path.join(chatsDir, `${sessionId}.jsonl`);
      const body = `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        cwd: workspace,
        version: '0.30.5',
        timestamp: '2026-12-17T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'managed worker scan' }] },
      })}\n`;
      fs.writeFileSync(sessionFile, body, 'utf8');

      const worker = await startManagedRuntimeAttestationWorker(
        makeBoot(workspace),
      );
      openWorkers.add(worker);
      const externalRelease = acquireSessionScannerWorkerMode();

      try {
        expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);

        const catalog = await scanCatalogWithRust(chatsDir, { maxFiles: 20 });
        const fp = await fingerprintCatalogDirWithRust(chatsDir, {
          maxFiles: 20,
        });
        const promptTimes = await scanSessionPromptTimesBatchWithRust(
          [
            {
              key: 'k1',
              filePath: sessionFile,
              expectedSessionId: sessionId,
              expectedSize: Buffer.byteLength(body, 'utf8'),
            },
          ],
          { maxLineBytes: 1024 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
        );

        expect(catalog?.entries).toHaveLength(1);
        expect(fp?.kind).toBe('fingerprinted');
        expect(promptTimes?.get('k1')?.status).toBe('ok');

        const stats = getSessionScannerWorkerStatsForTesting(nativeBinary!) as
          | SessionScannerWorkerStats
          | undefined;
        expect(stats?.alive).toBe(true);
        expect(stats?.spawnCount).toBe(1);
        expect(stats?.completedRequests).toBe(3);
        const workerPid = stats?.pid;
        expect(workerPid).toBeTruthy();
        expect(isPidAlive(workerPid!)).toBe(true);

        // Closing the managed worker while another owner holds worker mode must
        // keep the live worker alive.
        await worker.close();
        openWorkers.delete(worker);
        expect(isSessionScannerWorkerEnabled()).toBe(true);
        expect(isPidAlive(workerPid!)).toBe(true);

        // Now start a second managed worker, release the external owner, and
        // verify closing the last managed worker reaps the real child process.
        const worker2 = await startManagedRuntimeAttestationWorker(
          makeBoot(workspace, '2'),
        );
        openWorkers.add(worker2);
        externalRelease();

        expect(isSessionScannerWorkerEnabled()).toBe(true);
        expect(isPidAlive(workerPid!)).toBe(true);

        await worker2.close();
        openWorkers.delete(worker2);

        expect(isSessionScannerWorkerEnabled()).toBe(false);
        expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
        expect(isPidAlive(workerPid!)).toBe(false);
      } finally {
        externalRelease();
      }
    },
  );
});
