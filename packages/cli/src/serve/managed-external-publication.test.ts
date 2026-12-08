/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Server } from 'node:http';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { ManagedExternalPublication } from './managed-external-publication.js';
import {
  readManagedExternalBoot,
  activateManagedExternalStorage,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import {
  readManagedRuntimeContainerBoot,
  startManagedRuntimeAttestationWorker,
} from './managed-runtime-attestation-worker.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { MANAGED_MONITOR_WORKER_ROUTE } from './managed-monitor-routes.js';
import { MANAGED_SHELL_WORKER_ROUTE } from './managed-shell-routes.js';

let root: string;
let boot: ManagedExternalContextBoot;
let publication: ManagedExternalPublication | undefined;
const closers: Array<() => Promise<void>> = [];
const captureId = 'capture-a';
const request = {
  reference: {
    sessionId: 'runtime-session-a',
    promptId: 'prompt-a',
    callId: 'call-a',
    argsDigest: 'a'.repeat(64),
  },
  capture: {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    turnId: 'turn-a',
    executionCallId: 'execution-a',
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
  },
};

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'external-worker-')),
  );
  boot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    token: 'private-boot-token',
    leaseId: 'lease-a',
    epoch: 1,
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    workspaceGeneration: '1',
    runtimeInstanceId: 'runtime-a',
    runtimeIncarnation: 'incarnation-a',
    provisionRequestId: 'provision-a',
    isolationClass: 'session',
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    storageId: 'external-storage-a',
    mountRoot: path.join(root, 'workspace'),
    storage: {
      kind: 'external',
      physicalKey: 'physical-a',
      aliasPath: '/external/workspace-a',
      mountRoot: path.join(root, 'workspace'),
      registrationRevision: 1,
    },
  };
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await publication?.close();
  publication = undefined;
  vi.restoreAllMocks();
  // root is the canonical mkdtemp path allocated by this test.
  await fs.rm(root, { recursive: true, force: true });
});

async function descriptor(overrides: Record<string, unknown> = {}) {
  const { kind: _, ...storage } = boot.storage;
  await fs.writeFile(
    path.join(root, 'registration.json'),
    JSON.stringify({ providerId: 'external-a', ...storage, ...overrides }),
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(boot), {
    mode: 0o600,
  });
}

async function admitted() {
  await descriptor();
  return readManagedExternalBoot(boot, path.join(root, 'boot.json'));
}

describe.skipIf(process.platform === 'win32')('external boot admission', () => {
  it('admits a registered container boot, creates a private mount and keeps bare v2 rejected', async () => {
    await descriptor();
    const parsed = await readManagedRuntimeContainerBoot(
      path.join(root, 'boot.json'),
    );
    expect(parsed).toEqual(boot);
    const mounted = await activateManagedExternalStorage(
      parsed as ManagedExternalContextBoot,
    );
    await mounted.verify();
    expect((await fs.stat(boot.mountRoot)).mode & 0o777).toBe(0o700);
    await expect(activateManagedExternalStorage(boot)).rejects.toThrow(
      'admission failed',
    );
    const { storage: _, ...bare } = boot;
    await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(bare));
    await expect(
      readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
    ).rejects.toThrow('boot payload is invalid');
  });

  it.each(['physicalKey', 'aliasPath', 'mountRoot', 'registrationRevision'])(
    'rejects a mismatched registration %s without creating a mount',
    async (key) => {
      await descriptor({
        [key]: key === 'registrationRevision' ? 2 : 'different',
      });
      await expect(
        readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
      ).rejects.toThrow('boot payload is invalid');
      await expect(fs.stat(boot.mountRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('admits an ephemeral boot without a registration journal and fences its identity', async () => {
    boot = {
      ...boot,
      storage: {
        kind: 'ephemeral',
        workspaceId: 'workspace-a',
        mountRoot: boot.mountRoot,
        registrationRevision: 1,
        provisionRequestId: 'provision-a',
        runtimeIncarnation: 'incarnation-a',
      },
    } as ManagedExternalContextBoot;
    await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(boot), {
      mode: 0o600,
    });
    const parsed = await readManagedRuntimeContainerBoot(
      path.join(root, 'boot.json'),
    );
    expect(parsed).toEqual(boot);
    const mounted = await activateManagedExternalStorage(
      parsed as ManagedExternalContextBoot,
    );
    await mounted.verify();
    // Identity substitution against the trusted boot envelope is refused.
    for (const drift of [
      { workspaceId: 'workspace-b' },
      { provisionRequestId: 'provision-b' },
      { runtimeIncarnation: 'incarnation-b' },
    ]) {
      const drifted = {
        ...boot,
        storage: { ...boot.storage, ...drift },
      };
      await fs.writeFile(
        path.join(root, 'boot.json'),
        JSON.stringify(drifted),
        { mode: 0o600 },
      );
      await expect(
        readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
      ).rejects.toThrow('boot payload is invalid');
    }
  });

  it.each(['/', '/a/../b', '/a//b', '/a/./b', '/a/', 'relative'])(
    'rejects noncanonical mount %s',
    async (mountRoot) => {
      boot = { ...boot, mountRoot, storage: { ...boot.storage, mountRoot } };
      await descriptor();
      await expect(
        readManagedExternalBoot(boot, path.join(root, 'boot.json')),
      ).rejects.toThrow('admission failed');
    },
  );

  it('fails closed for missing, public, symlinked and incomplete descriptors', async () => {
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await descriptor();
    await fs.chmod(path.join(root, 'registration.json'), 0o644);
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await fs.chmod(path.join(root, 'registration.json'), 0o600);
    const externalStorage = boot.storage;
    if (externalStorage.kind !== 'external') {
      throw new Error('expected an external storage boot');
    }
    await fs.writeFile(
      path.join(root, 'registration.json'),
      JSON.stringify({
        providerId: 'external-a',
        physicalKey: 'physical-a',
        aliasPath: externalStorage.aliasPath,
        mountRoot: boot.mountRoot,
      }),
    );
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await fs.rename(
      path.join(root, 'registration.json'),
      path.join(root, 'other.json'),
    );
    await fs.symlink(
      path.join(root, 'other.json'),
      path.join(root, 'registration.json'),
    );
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
  });

  it('rejects writable-by-others and symlinked mount roots', async () => {
    const parsed = await admitted();
    await fs.mkdir(boot.mountRoot, { mode: 0o755 });
    await expect(activateManagedExternalStorage(parsed)).rejects.toThrow(
      'admission failed',
    );
    await fs.rename(boot.mountRoot, path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), boot.mountRoot);
    await expect(activateManagedExternalStorage(parsed)).rejects.toThrow(
      'admission failed',
    );
  });

  async function startWorker() {
    const original = Server.prototype.listen;
    const listen = vi
      .spyOn(Server.prototype, 'listen')
      .mockImplementation(function (this: Server, ...args: unknown[]) {
        const callback = args.find((arg) => typeof arg === 'function') as
          | (() => void)
          | undefined;
        return Reflect.apply(original, this, [0, '127.0.0.1', callback]);
      } as typeof Server.prototype.listen);
    const parsed = await admitted();
    const worker = await startManagedRuntimeAttestationWorker(
      parsed,
      undefined,
      undefined,
      true,
    );
    closers.push(worker.close);
    expect(listen).toHaveBeenNthCalledWith(1, 43190, '0.0.0.0');
    expect(listen).toHaveBeenNthCalledWith(
      2,
      43191,
      '0.0.0.0',
      expect.any(Function),
    );
    expect(worker.ready.publication?.paths).toEqual([
      '/internal/managed-runtime/v2/publication:begin',
      '/internal/managed-runtime/v2/publication:read',
      '/internal/managed-runtime/v2/publication:renew',
      '/internal/managed-runtime/v2/publication:stop-drained',
    ]);
    expect(worker.ready.publication?.url).toBeDefined();
    expect(worker.ready.publication?.url).not.toBe(worker.ready.url);
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'X-Qwen-Managed-Lease-Id': boot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': '1',
      'X-Qwen-Managed-Storage-Revision': '1',
      'X-Qwen-Managed-Runtime-Incarnation': boot.runtimeIncarnation,
    };
    return { worker, headers };
  }

  it('registers Shell and Monitor for the external extension Worker', async () => {
    boot = {
      ...boot,
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory: path.join(root, 'extension-cache'),
      },
    };
    const { worker, headers } = await startWorker();

    for (const [route, code] of [
      [MANAGED_SHELL_WORKER_ROUTE, 'managed_shell_invalid'],
      [MANAGED_MONITOR_WORKER_ROUTE, 'managed_monitor_invalid'],
    ] as const) {
      const response = await fetch(worker.ready.url + route.path, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code });
    }
  });

  it('shares publication channels across main and legacy listeners with closed identity checks', async () => {
    const { worker, headers } = await startWorker();
    const origins = [worker.ready.url, worker.ready.publication!.url];
    const body = JSON.stringify({
      protocolVersion: 2,
      ...request,
      expiresAt: Date.now() + 60_000,
      captureId,
    });
    let channelId: string | undefined;
    for (const origin of origins) {
      const endpoint = `${origin}/internal/managed-runtime/v2/publication:begin`;
      for (const [header, value, status] of [
        ['authorization', 'Bearer incorrect', 401],
        ['X-Qwen-Managed-Lease-Id', 'unknown', 409],
        ['X-Qwen-Managed-Lease-Epoch', '2', 409],
        ['X-Qwen-Managed-Storage-Revision', '2', 409],
        ['X-Qwen-Managed-Runtime-Incarnation', 'stale', 409],
      ] as const) {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { ...headers, [header]: value },
          body,
        });
        expect(response.status).toBe(status);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).not.toContain(root);
      }
      const response = await fetch(endpoint, { method: 'POST', headers, body });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toEqual({
        protocolVersion: 2,
        channelId: channelId ?? expect.any(String),
      });
      channelId = result.channelId;
      const read = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:read`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 2,
            channelId,
            streamId: 'stdout',
            sequence: 0,
            acknowledgedSequence: -1,
          }),
        },
      );
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        protocolVersion: 2,
        state: 'pending',
      });
    }
  });

  it('replays the same zero-channel drain proof on both listeners and closes main execution', async () => {
    const { worker, headers } = await startWorker();
    let proof: unknown;
    for (const origin of [worker.ready.url, worker.ready.publication!.url]) {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:stop-drained`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const result = await response.json();
      expect(result).toEqual({
        protocolVersion: 2,
        state: 'drained',
        proof:
          proof ??
          expect.objectContaining({
            kind: 'external-publication',
            digest: expect.any(String),
            byteLength: expect.any(Number),
          }),
        receipts: [],
      });
      proof = result.proof;
    }
    const input = { file_path: 'late.txt', content: 'must not be written' };
    const late = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            ...request.reference,
            argsDigest: managedToolDigest(input),
          },
          toolName: 'write_file',
          input,
        }),
      },
    );
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({
      code: 'managed_context_unavailable',
      error: 'Managed Runtime worker is closing.',
    });
    await expect(
      fs.stat(path.join(boot.mountRoot, 'late.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe.skipIf(process.platform === 'win32')(
  'external publication capture',
  () => {
    beforeEach(async () => {
      publication = new ManagedExternalPublication(root, boot);
    });

    it('requires a live preinstalled channel and fixes the captured input on retry', async () => {
      await expect(publication!.prepare(request)).rejects.toThrow(
        'publication is closed',
      );
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(request, expiresAt, captureId);
      expect(await publication!.begin(request, expiresAt, captureId)).toBe(id);
      await expect(
        publication!.begin(
          {
            ...request,
            reference: { ...request.reference, argsDigest: 'b'.repeat(64) },
          },
          expiresAt,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
      await expect(
        publication!.read('unknown', 'stdout', 0, -1),
      ).rejects.toThrow('publication is closed');
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
      await expect(publication!.prepare(request)).rejects.toThrow(
        'publication is closed',
      );
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
    });

    it("revives a lapsed channel on the owning dispatch's re-begin and renewal", async () => {
      const expiresAt = Date.now() + 1_000;
      const id = await publication!.begin(request, expiresAt, captureId);
      // A lapsed horizon is the state a Broker outage leaves behind: the
      // channel's own drain paths now refuse.
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
      // The recovered dispatch re-runs begin on the same execution with the
      // identical captured input and its own fresh horizon, which revives the
      // channel instead of refusing it.
      const fresh = expiresAt + 2;
      expect(await publication!.begin(request, fresh + 60_000, captureId)).toBe(
        id,
      );
      // Renewal revives a lapsed channel the same way.
      vi.spyOn(Date, 'now').mockReturnValue(fresh + 60_001);
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
      await publication!.renew(id, fresh + 120_000);
      // A different captured input on the same execution is still the
      // closed-lane refusal.
      await expect(
        publication!.begin(
          {
            ...request,
            capture: { ...request.capture, bindingGeneration: '2' },
          },
          fresh + 120_000,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
    });

    it('captures real binary stdout/stderr with bounded replay and refuses drain until acknowledged EOF', async () => {
      const channelId = await publication!.begin(
        request,
        Date.now() + 60_000,
        captureId,
      );
      const { sink, identity } = await publication!.prepare(request);
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write(Buffer.alloc(70000, 255)); process.stderr.write(Buffer.from([0,192,255]));',
          ],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 1024 },
        { rawCapture: sink },
      );
      sink.setStarted(handle.pid!);
      sink.setProcessResult(await handle.result);
      const envelope = await sink.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      await publication!.finish(identity, envelope);
      const executor = new ManagedToolExecutor(async () => undefined);
      closers.push(() => executor.close());
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [channelId],
      });
      for (const [streamId, expected] of [
        ['stdout', Buffer.alloc(70000, 255)],
        ['stderr', Buffer.from([0, 192, 255])],
      ] as const) {
        const chunks: Buffer[] = [];
        let sequence = 0;
        for (;;) {
          const response = await publication!.read(
            channelId,
            streamId,
            sequence,
            sequence - 1,
          );
          expect(response.state).toBe('ready');
          if (response.state !== 'ready')
            throw new Error('capture not settled');
          expect(response.receipt.byteLength).toBeLessThanOrEqual(32 * 1024);
          expect(
            await publication!.read(
              channelId,
              streamId,
              sequence,
              sequence - 1,
            ),
          ).toEqual(response);
          chunks.push(Buffer.from(response.bytes, 'base64'));
          if (response.receipt.eof) {
            await publication!.read(channelId, streamId, sequence, sequence);
            break;
          }
          sequence++;
        }
        expect(Buffer.concat(chunks)).toEqual(expected);
      }
      // Empty buffers alone cannot prove physical drain without the executor ledger.
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'unknown',
      });
      await expect(
        publication!.begin(
          {
            ...request,
            capture: { ...request.capture, executionCallId: 'later' },
          },
          Date.now() + 60_000,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'external publication channel capacity',
  () => {
    let executor: ManagedToolExecutor;
    beforeEach(() => {
      publication = new ManagedExternalPublication(root, boot);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(root, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          hostPid: process.ppid,
          incarnation: boot.runtimeIncarnation,
          startedAt: Date.now(),
        },
      });
      executor = new ManagedToolExecutor(
        async () => createManagedToolSet(root, 'runtime-session-a'),
        publication,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true },
      );
      closers.push(() => executor.close());
    });

    function shellCall(index: number, command: string) {
      const input = { command };
      return {
        input,
        toolName: 'run_shell_command',
        reference: {
          ...request.reference,
          callId: `call-${index}`,
          argsDigest: managedToolDigest(input),
        },
        capture: { ...request.capture, executionCallId: `execution-${index}` },
      };
    }

    async function settle(call: ReturnType<typeof shellCall>) {
      await executor.executeV3(call);
      await vi.waitFor(
        () => expect(executor.statusV3(call.reference).state).toBe('settled'),
        { timeout: 10_000, interval: 5 },
      );
      return executor.statusV3(call.reference).result!;
    }

    it('keeps accepting sequential Shell calls past 64 and answers retries of reclaimed ones', async () => {
      const total = 66;
      const expiresAt = Date.now() + 600_000;
      const runs = path.join(root, 'runs');
      const command = `printf x >> '${runs}'`;
      const ids: string[] = [];
      for (let index = 0; index < total; index++) {
        const call = shellCall(index, command);
        const id = await publication!.begin(call, expiresAt, captureId);
        ids.push(id);
        expect((await settle(call)).capture?.captureStatus).toBe('complete');
        for (const streamId of ['stdout', 'stderr'] as const) {
          await publication!.read(id, streamId, 0, -1);
          await publication!.read(id, streamId, 0, 0);
        }
      }
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(64);

      const reclaimed = shellCall(0, command);
      expect(await publication!.begin(reclaimed, expiresAt, captureId)).toBe(
        ids[0],
      );
      await settle(reclaimed);
      expect(await fs.readFile(runs, 'utf8')).toHaveLength(total);
      await expect(
        publication!.begin(
          { ...shellCall(0, 'printf other') },
          expiresAt,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');

      // Every horizon has lapsed by the time a long-lived worker is stopped.
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      const drained = await publication!.stopDrained(executor);
      if (drained.state !== 'drained') throw new Error(drained.state);
      expect(drained.receipts.map(({ channelId }) => channelId)).toEqual(
        ids.slice(-64),
      );
      const proof = JSON.parse(
        (await publication!['proofResources'].read(drained.proof)).toString(),
      );
      expect(proof.channels.map(({ id }: { id: string }) => id)).toEqual(ids);
      expect(await publication!.stopDrained(executor)).toEqual(drained);
    }, 60_000);

    it('never reclaims an undrained channel, even after its horizon lapses', async () => {
      const expiresAt = Date.now() + 60_000;
      const ids: string[] = [];
      for (let index = 0; index < 64; index++)
        ids.push(
          await publication!.begin(shellCall(index, ':'), expiresAt, captureId),
        );
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      await expect(
        publication!.begin(shellCall(64, ':'), expiresAt + 60_000, captureId),
      ).rejects.toThrow('publication is closed');
      await expect(publication!.stopDrained(executor)).rejects.toThrow(
        'publication is closed',
      );
      vi.mocked(Date.now).mockReturnValue(expiresAt - 1);
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: ids,
      });
    });

    it('releases the channel of a Shell that never started', async () => {
      const call = shellCall(0, '');
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      expect(await settle(call)).toMatchObject({
        executionStatus: 'not_started',
        capture: null,
      });
      expect(await publication!.begin(call, expiresAt, captureId)).toBe(id);
      expect(await publication!.stopDrained(executor)).toMatchObject({
        state: 'drained',
        receipts: [],
      });
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'persists replayable drain proof after real executor capture without an acknowledgement',
  async () => {
    publication = new ManagedExternalPublication(root, boot);
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(root, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        hostPid: process.ppid,
        incarnation: boot.runtimeIncarnation,
        startedAt: Date.now(),
      },
    });
    const executor = new ManagedToolExecutor(
      async () => createManagedToolSet(root, 'runtime-session-a'),
      publication,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ledger, sshForegroundOnly: true },
    );
    closers.push(() => executor.close());
    const input = { command: 'printf publication-witness' };
    const reference = {
      ...request.reference,
      argsDigest: managedToolDigest(input),
    };
    const channelId = await publication.begin(
      { ...request, reference },
      Date.now() + 60_000,
      captureId,
    );
    await executor.executeV3({
      reference,
      input,
      toolName: 'run_shell_command',
      capture: request.capture,
    });
    await vi.waitFor(
      () => expect(executor.statusV3(reference).state).toBe('settled'),
      { timeout: 10_000 },
    );
    const result = executor.statusV3(reference).result!;
    expect(result.capture?.captureStatus).toBe('complete');
    for (const streamId of ['stdout', 'stderr'] as const) {
      let sequence = 0;
      for (;;) {
        const read = await publication.read(
          channelId,
          streamId,
          sequence,
          sequence - 1,
        );
        if (read.state !== 'ready') throw new Error('capture not ready');
        if (streamId === 'stdout' && sequence === 0)
          expect(Buffer.from(read.bytes, 'base64').toString()).toBe(
            'publication-witness',
          );
        if (read.receipt.eof) {
          await publication.read(channelId, streamId, sequence, sequence);
          break;
        }
        sequence++;
      }
    }
    // This lane retires on the drained stop itself. Its worker holds no
    // control-plane credential, so no ACK ever reaches its journal and waiting
    // for one would refuse every close; the acknowledged EOF sequences above
    // are the whole proof it needs.
    const drained = await publication.stopDrained(executor);
    expect(drained).toMatchObject({
      state: 'drained',
      proof: { digest: expect.any(String), byteLength: expect.any(Number) },
    });
    expect(await publication.stopDrained(executor)).toEqual(drained);
    expect((await publication.read(channelId, 'stdout', 0, 1)).state).toBe(
      'ready',
    );
    await expect(
      publication.prepare({ ...request, reference }),
    ).rejects.toThrow('publication is closed');
  },
);
