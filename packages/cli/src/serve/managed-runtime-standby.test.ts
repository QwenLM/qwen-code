/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL,
  readStandbyManagedRuntimeWorkerBoot,
  runManagedRuntimeAttestationWorker,
  type ManagedRuntimeWorkerBoot,
  type ManagedRuntimeWorkerReady,
} from './managed-runtime-attestation-worker.js';

const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url));
const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

const BASE_BOOT: ManagedRuntimeWorkerBoot = Object.freeze({
  type: 'boot',
  version: 1,
  token: 'standby-worker-secret',
  runtimeInstanceId: 'runtime-standby-1',
  runtimeIncarnation: 'incarnation-standby-1',
  leaseId: 'lease-standby-1',
  epoch: 3,
  provisionRequestId: 'provision-standby-1',
  tenantId: 'tenant-standby',
  workspaceId: 'workspace-standby',
  workspaceGeneration: '1',
  workspaceCwd: '/workspace/standby',
  capabilityDigest: `sha256:${'b'.repeat(64)}`,
  isolationClass: 'workspace',
});

afterEach(() => {
  vi.restoreAllMocks();
});

class LineReader {
  private buffer = '';
  private readonly lines: string[] = [];
  private readonly waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private ended = false;

  constructor(child: ChildProcess) {
    child.stdout?.on('data', (chunk: Buffer | string) => {
      this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      let newline = this.buffer.indexOf('\n');
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter.resolve(line);
        } else {
          this.lines.push(line);
        }
        newline = this.buffer.indexOf('\n');
      }
    });
    child.once('exit', (code, signal) => {
      this.ended = true;
      const error = new Error(
        `Worker exited before emitting expected line (code=${code}, signal=${signal}).`,
      );
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(error);
      }
    });
  }

  nextLine(timeoutMs = 20_000): Promise<string> {
    if (this.lines.length > 0) {
      return Promise.resolve(this.lines.shift()!);
    }
    if (this.ended) {
      return Promise.reject(
        new Error('Worker already exited before emitting next line.'),
      );
    }
    return new Promise<string>((resolve, reject) => {
      const waiter = {
        resolve: (line: string) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for worker line (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

function spawnStandbyWorker(): ChildProcess {
  return spawn(
    process.execPath,
    ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker', '--standby'],
    {
      cwd: packageRoot,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
}

function killIfAlive(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
}

describe('Managed Runtime standby mode (unit)', () => {
  it('does not trigger boot timeout while waiting for the first stdin byte, then arms it once bytes arrive', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const input = new Readable({ read() {} });
    const result = readStandbyManagedRuntimeWorkerBoot(input).catch(
      (error: unknown) => error,
    );

    // Stay idle well beyond the 30s boot timeout (e.g. 5 minutes).
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(input.destroyed).toBe(false);

    // Deliver a partial first chunk: the 30s boot timeout must now arm.
    input.push('{"type":"boot",');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(input.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(
      new Error('Managed Runtime worker boot payload is invalid.'),
    );
    expect(input.destroyed).toBe(true);
  }, 5_000);

  it('ignores zero-byte chunks without arming boot timeout and returns undefined on clean EOF', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const input = new Readable({ read() {} });
    const result = readStandbyManagedRuntimeWorkerBoot(input);

    input.push(Buffer.alloc(0));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(input.destroyed).toBe(false);

    input.push(null);
    await expect(result).resolves.toBeUndefined();
  }, 5_000);

  it('resolves undefined and destroys stdin when aborted by shutdown signal', async () => {
    const controller = new AbortController();
    const input = new Readable({ read() {} });
    const result = readStandbyManagedRuntimeWorkerBoot(
      input,
      controller.signal,
    );

    controller.abort();
    await expect(result).resolves.toBeUndefined();
    expect(input.destroyed).toBe(true);
  });

  it('rejects oversized boot payload in standby mode', async () => {
    const input = new Readable({ read() {} });
    const result = readStandbyManagedRuntimeWorkerBoot(input);
    const serialized = JSON.stringify(BASE_BOOT);
    input.push(serialized);
    input.push(' '.repeat(32 * 1024 + 1 - Buffer.byteLength(serialized)));

    await expect(result).rejects.toThrow(
      'Managed Runtime worker boot payload is invalid.',
    );
    expect(input.destroyed).toBe(true);
  });

  it('rejects non-empty invalid JSON even if stdin closes immediately', async () => {
    await expect(
      readStandbyManagedRuntimeWorkerBoot(Readable.from(['   '])),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });

  it('refuses combining standby mode with a container boot path', async () => {
    await expect(
      runManagedRuntimeAttestationWorker('/boot.json', undefined, {
        standby: true,
      }),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });

  it('parses boot v2 (managed-context/1) payloads received in standby mode', async () => {
    const bootV2 = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      token: 'standby-v2-secret',
      runtimeInstanceId: 'runtime-v2-1',
      runtimeIncarnation: 'incarnation-v2-1',
      leaseId: 'lease-v2-1',
      epoch: 1,
      provisionRequestId: 'provision-v2-1',
      tenantId: 'tenant-v2',
      workspaceId: 'workspace-v2',
      workspaceGeneration: '1',
      storageId: 'storage-v2',
      mountRoot: '/workspace/mount',
      capabilityDigest: `sha256:${'c'.repeat(64)}`,
      isolationClass: 'session',
    };
    await expect(
      readStandbyManagedRuntimeWorkerBoot(
        Readable.from([JSON.stringify(bootV2)]),
      ),
    ).resolves.toEqual(bootV2);
  });
});

describe('Managed Runtime standby mode (real process)', () => {
  it.concurrent(
    'emits standby signal and exits cleanly with code 0 when stdin closes at EOF',
    async () => {
      const child = spawnStandbyWorker();
      try {
        const reader = new LineReader(child);
        const standbyLine = await reader.nextLine();
        expect(JSON.parse(standbyLine)).toEqual(
          MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL,
        );

        const exited = new Promise<[number | null, string | null]>((resolve) =>
          child.once('exit', (code, signal) => resolve([code, signal])),
        );
        child.stdin?.end();

        const [code, signal] = await exited;
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        killIfAlive(child);
      }
    },
    30_000,
  );

  it.concurrent.each(['SIGTERM', 'SIGINT'] as const)(
    'emits standby signal and exits quietly with code 0 on %s while waiting',
    async (stopSignal) => {
      const child = spawnStandbyWorker();
      try {
        const reader = new LineReader(child);
        const standbyLine = await reader.nextLine();
        expect(JSON.parse(standbyLine)).toEqual(
          MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL,
        );

        const exited = new Promise<[number | null, string | null]>((resolve) =>
          child.once('exit', (code, signal) => resolve([code, signal])),
        );
        child.kill(stopSignal);

        const [code] = await exited;
        expect(code).toBe(process.platform === 'win32' ? null : 0);
      } finally {
        killIfAlive(child);
      }
    },
    30_000,
  );

  it.concurrent(
    'activates on stdin boot JSON, emits ready, and serves attest and read_file tool calls',
    async () => {
      const workspace = await mkdtemp(path.join(tmpdir(), 'qwen-standby-ws-'));
      const child = spawnStandbyWorker();
      try {
        const sampleFile = path.join(workspace, 'hello.txt');
        await writeFile(sampleFile, 'hello from standby worker\n', 'utf8');

        const reader = new LineReader(child);
        const standbyLine = await reader.nextLine();
        expect(JSON.parse(standbyLine)).toEqual(
          MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL,
        );

        const boot: ManagedRuntimeWorkerBoot = {
          ...BASE_BOOT,
          workspaceCwd: workspace,
        };
        const activateStart = performance.now();
        child.stdin?.end(JSON.stringify(boot));
        const readyLine = await reader.nextLine();
        const activateMs = performance.now() - activateStart;
        const ready = JSON.parse(readyLine) as ManagedRuntimeWorkerReady;

        expect(ready).toMatchObject({
          type: 'ready',
          version: 1,
          runtimeInstanceId: boot.runtimeInstanceId,
          runtimeIncarnation: boot.runtimeIncarnation,
          leaseId: boot.leaseId,
          epoch: boot.epoch,
        });
        expect(ready.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        // Warm activation skips Node startup and module loading; sanity-check bound.
        expect(activateMs).toBeLessThan(5_000);

        const headers = {
          authorization: `Bearer ${boot.token}`,
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': boot.leaseId,
          'x-qwen-managed-lease-epoch': String(boot.epoch),
        };

        const attestResponse = await fetch(
          `${ready.url}/internal/managed-runtime/v2/attest`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              protocolVersion: 2,
              provisionRequestId: boot.provisionRequestId,
              tenantId: boot.tenantId,
              workspaceId: boot.workspaceId,
              workspaceGeneration: boot.workspaceGeneration,
              workspaceCwd: boot.workspaceCwd,
              capabilityDigest: boot.capabilityDigest,
              isolationClass: boot.isolationClass,
            }),
          },
        );
        expect(attestResponse.status).toBe(200);
        expect(await attestResponse.json()).toMatchObject({
          protocolVersion: 2,
          runtimeInstanceId: boot.runtimeInstanceId,
          leaseId: boot.leaseId,
          epoch: boot.epoch,
        });

        const toolResponse = await fetch(
          `${ready.url}/internal/managed-runtime/v2/execute`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              protocolVersion: 2,
              reference: {
                sessionId: 'standby-session-1',
                promptId: 'prompt-1',
                callId: 'call-1',
                argsDigest: 'digest-1',
              },
              toolName: 'read_file',
              input: { file_path: sampleFile },
            }),
          },
        );
        expect(toolResponse.status).toBe(200);
        const settled = await toolResponse.json();
        expect(settled).toMatchObject({
          state: 'settled',
          result: { executionStatus: 'success' },
        });
        expect(JSON.stringify(settled)).toContain('hello from standby worker');

        const exited = new Promise<number | null>((resolve) =>
          child.once('exit', resolve),
        );
        child.kill('SIGTERM');
        expect(await exited).toBe(process.platform === 'win32' ? null : 0);
      } finally {
        killIfAlive(child);
        await rm(workspace, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
