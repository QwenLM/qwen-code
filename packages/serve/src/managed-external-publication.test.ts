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
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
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

  it('uses an explicitly configured publication port', async () => {
    const { worker } = await startWorker(4097);
    expect(worker.ready.publication?.paths).toContain(
      '/internal/managed-runtime/v2/publication:begin',
    );
  });

  it('discards a begun never-started channel so stop-drained proves drained', async () => {
    const { worker, headers } = await startWorker();
    const post = async (route: string, body: unknown) => {
      const response = await fetch(`${worker.ready.publication!.url}${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const began = await post('/internal/managed-runtime/v2/publication:begin', {
      ...request,
      protocolVersion: 2,
      expiresAt: Date.now() + 60_000,
      captureId,
    });
    expect(typeof began.channelId).toBe('string');
    const publicationDirectory = path.join(
      root,
      (await fs.readdir(root)).find((name) => name.startsWith('publication-'))!,
    );
    const channels = async () =>
      (await fs.readdir(publicationDirectory)).filter((name) =>
        name.startsWith('channel-'),
      );
    expect(await channels()).toHaveLength(1);
    expect(
      await post('/internal/managed-runtime/v2/publication:discard', {
        protocolVersion: 2,
        executionCallId: request.capture.executionCallId,
      }),
    ).toEqual({ protocolVersion: 2, discarded: true });
    expect(await channels()).toHaveLength(0);
    expect(
      await post('/internal/managed-runtime/v2/publication:stop-drained', {
        protocolVersion: 2,
        channel: 'all',
      }),
    ).toMatchObject({ state: 'drained', receipts: [] });
  });

  it('rejects the reserved publication port before opening the external control listener', async () => {
    await descriptor();
    const parsed = await readManagedExternalBoot(
      boot,
      path.join(root, 'boot.json'),
    );
    const listen = vi.spyOn(Server.prototype, 'listen');
    await expect(
      startManagedRuntimeAttestationWorker(parsed, undefined, undefined, 43191),
    ).rejects.toThrow('boot payload is invalid');
    expect(listen).not.toHaveBeenCalled();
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

  async function startWorker(publicationPort = 43191) {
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
      4096,
      undefined,
      publicationPort === 43191 ? undefined : { publicationPort },
    );
    closers.push(worker.close);
    expect(listen).toHaveBeenNthCalledWith(1, 4096, '0.0.0.0');
    expect(listen).toHaveBeenNthCalledWith(
      2,
      publicationPort,
      '0.0.0.0',
      expect.any(Function),
    );
    expect(worker.ready.publication?.paths).toEqual([
      '/internal/managed-runtime/v2/publication:begin',
      '/internal/managed-runtime/v2/publication:read',
      '/internal/managed-runtime/v2/publication:renew',
      '/internal/managed-runtime/v2/publication:ack',
      '/internal/managed-runtime/v2/publication:discard',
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

  it('preserves the other Session directory when one shared external Workspace context is released', async () => {
    boot = { ...boot, isolationClass: 'workspace' };
    const { worker, headers: publicationHeaders } = await startWorker();
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    };
    const post = async (
      route: string,
      body: unknown,
      wireHeaders: Record<string, string> = headers,
    ) => {
      const response = await fetch(worker.ready.url + route, {
        method: 'POST',
        headers: wireHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const install = async (sessionId: string) => {
      const cwdRelative = `conversations/${sessionId}`;
      await fs.mkdir(path.join(boot.mountRoot, cwdRelative), {
        recursive: true,
      });
      const binding = {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        storageId: boot.storageId,
        cwdRelative,
        contextRevision: '1',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      };
      const contextDigest = computeManagedContextDigest(binding);
      await post('/internal/managed-runtime/v3/context', {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        operationId: `install-${sessionId}`,
        sessionId,
        binding,
        contextDigest,
      });
      const activation = {
        protocolVersion: 1,
        sessionId,
        contextDigest,
        contextConfigRef: binding.contextConfigRef,
        profile: WORKSPACE_EXECUTION_PROFILE,
      };
      await post(WORKSPACE_ACTIVATION_ROUTE.path, {
        ...activation,
        operation: 'activate',
      });
      return activation;
    };
    const references: Array<typeof request.reference> = [];
    const execute = async (
      sessionId: string,
      toolName: string,
      input: Record<string, string>,
    ) => {
      const reference = {
        sessionId,
        promptId: 'prompt',
        callId: `${toolName}-${sessionId}`,
        argsDigest: managedToolDigest(input),
      };
      const result = await post('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference,
        toolName,
        input,
      });
      expect(result.result.executionStatus).toBe('success');
      references.push(reference);
      return result;
    };
    const first = await install('alpha');
    const second = await install('bravo');
    for (const id of ['alpha', 'bravo']) {
      await execute(id, 'write_file', { file_path: 'note.txt', content: id });
      expect(
        await fs.readFile(
          path.join(boot.mountRoot, 'conversations', id, 'note.txt'),
          'utf8',
        ),
      ).toBe(id);
    }
    await post(WORKSPACE_ACTIVATION_ROUTE.path, {
      ...first,
      operation: 'release',
    });
    const remaining = await execute('bravo', 'read_file', {
      file_path: 'note.txt',
    });
    expect(JSON.stringify(remaining.result)).toContain('bravo');
    await post(WORKSPACE_ACTIVATION_ROUTE.path, {
      ...second,
      operation: 'release',
    });
    const stop = () =>
      post(
        '/internal/managed-runtime/v2/publication:stop-drained',
        { protocolVersion: 2, channel: 'all' },
        publicationHeaders,
      );
    expect(await stop()).toEqual({ protocolVersion: 2, state: 'unknown' });
    for (const reference of references) {
      expect(
        await post('/internal/managed-runtime/v2/acknowledge', {
          protocolVersion: 2,
          reference,
        }),
      ).toMatchObject({ state: 'acknowledged' });
    }
    const stopped = await stop();
    expect(stopped).toMatchObject({
      state: 'drained',
      proof: { kind: 'external-publication' },
      receipts: [],
    });
    expect(await stop()).toEqual(stopped);
  });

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

  it('routes foreground Shell on a shared external extension Worker through ManagedExternalPublication and retires cleanly', async () => {
    boot = {
      ...boot,
      isolationClass: 'workspace',
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory: path.join(root, 'extension-cache'),
      },
    };
    const { worker, headers: publicationHeaders } = await startWorker();
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    };
    const post = async (
      route: string,
      body: unknown,
      wireHeaders: Record<string, string> = headers,
    ) => {
      const response = await fetch(worker.ready.url + route, {
        method: 'POST',
        headers: wireHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const cwdRelative = 'conversations/ext-shell';
    await fs.mkdir(path.join(boot.mountRoot, cwdRelative), { recursive: true });
    const binding = {
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      storageId: boot.storageId,
      cwdRelative,
      contextRevision: '1',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    };
    const contextDigest = computeManagedContextDigest(binding);
    await post('/internal/managed-runtime/v3/context', {
      protocolVersion: 3,
      managedContext: 'managed-context/1',
      operationId: 'install-ext-shell',
      sessionId: 'runtime-session-ext',
      binding,
      contextDigest,
    });
    const activation = {
      protocolVersion: 1,
      sessionId: 'runtime-session-ext',
      contextDigest,
      contextConfigRef: binding.contextConfigRef,
      profile: WORKSPACE_EXECUTION_PROFILE,
    };
    await post(WORKSPACE_ACTIVATION_ROUTE.path, {
      ...activation,
      operation: 'activate',
    });

    const input = { command: 'printf broker-pull-ext-witness' };
    const reference = {
      sessionId: 'runtime-session-ext',
      promptId: 'prompt-ext',
      callId: 'call-ext',
      argsDigest: managedToolDigest(input),
    };
    const capture = {
      tenantId: boot.tenantId,
      sessionId: 'harness-session-ext',
      turnId: 'prompt-ext',
      executionCallId: 'exec-ext-1',
      bindingGeneration: '1',
      capturePolicy: 'complete_required' as const,
    };
    const began = await post(
      '/internal/managed-runtime/v2/publication:begin',
      {
        protocolVersion: 2,
        reference,
        capture,
        expiresAt: Date.now() + 60_000,
        captureId: 'capture-ext-1',
      },
      publicationHeaders,
    );
    const channelId = began.channelId as string;
    const executed = await post('/internal/managed-runtime/v3/execute', {
      protocolVersion: 3,
      toolResult: 'managed-tool-result/1',
      reference,
      toolName: 'run_shell_command',
      input,
      capture,
    });
    expect(['executing', 'settled']).toContain(executed.state);
    let settled = executed;
    await vi.waitFor(
      async () => {
        if (settled.state === 'settled') return;
        settled = await post('/internal/managed-runtime/v3/status', {
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          reference,
          afterSequence: 0,
        });
        expect(settled.state).toBe('settled');
      },
      { timeout: 10_000 },
    );
    expect(settled.result.capture?.captureStatus).toBe('complete');

    let stdout = '';
    for (const streamId of ['stdout', 'stderr'] as const) {
      let sequence = 0;
      for (;;) {
        const read = await post(
          '/internal/managed-runtime/v2/publication:read',
          {
            protocolVersion: 2,
            channelId,
            streamId,
            sequence,
            acknowledgedSequence: sequence - 1,
          },
          publicationHeaders,
        );
        expect(read.state).toBe('ready');
        if (streamId === 'stdout')
          stdout += Buffer.from(read.bytes as string, 'base64').toString();
        if (read.receipt.eof) {
          await post(
            '/internal/managed-runtime/v2/publication:read',
            {
              protocolVersion: 2,
              channelId,
              streamId,
              sequence,
              acknowledgedSequence: sequence,
            },
            publicationHeaders,
          );
          break;
        }
        sequence++;
      }
    }
    expect(stdout).toBe('broker-pull-ext-witness');

    await post(WORKSPACE_ACTIVATION_ROUTE.path, {
      ...activation,
      operation: 'release',
    });
    const stopped = await post(
      '/internal/managed-runtime/v2/publication:stop-drained',
      { protocolVersion: 2, channel: 'all' },
      publicationHeaders,
    );
    expect(stopped).toMatchObject({
      state: 'drained',
      proof: { kind: 'external-publication' },
    });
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
        const text = await response.text();
        expect(text).not.toContain(root);
        if (status === 409) {
          expect(JSON.parse(text).code).toBe(
            'managed_runtime_identity_conflict',
          );
        }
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
      const ackNoop = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:ack`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 2,
            channelId,
            acknowledged: { stdout: -1, stderr: -1 },
          }),
        },
      );
      expect(ackNoop.status).toBe(200);
      expect(await ackNoop.json()).toEqual({
        protocolVersion: 2,
        acknowledged: true,
      });
      const ackFuture = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:ack`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 2,
            channelId,
            acknowledged: { stdout: 0, stderr: -1 },
          }),
        },
      );
      expect(ackFuture.status).toBe(409);
      expect((await ackFuture.json()).code).toBe(
        'managed_runtime_publication_closed',
      );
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
            'process.stdout.write(Buffer.alloc(300000, 255)); process.stderr.write(Buffer.from([0,192,255]));',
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
      const finalSequences = { stdout: -1, stderr: -1 };
      for (const [streamId, expected] of [
        ['stdout', Buffer.alloc(300000, 255)],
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
          expect(response.receipt.byteLength).toBeLessThanOrEqual(256 * 1024);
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
            finalSequences[streamId] = sequence;
            break;
          }
          sequence++;
        }
        expect(Buffer.concat(chunks)).toEqual(expected);
      }
      expect(finalSequences).toEqual({ stdout: 1, stderr: 0 });
      // Acknowledging past delivered fails closed; valid ack drains both streams in one call.
      await expect(
        publication!.ack(channelId, { stdout: 2, stderr: 0 }),
      ).rejects.toThrow('publication is closed');
      await publication!.ack(channelId, finalSequences);
      // Replaying the same ack is idempotent.
      await publication!.ack(channelId, finalSequences);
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

    it('refuses prepare for a settled channel that has not yet been reclaimed', async () => {
      await publication!.begin(request, Date.now() + 60_000, captureId);
      const { sink, identity } = await publication!.prepare(request);
      sink.setStarted(1000);
      sink.setProcessResult({
        rawOutput: Buffer.from('ok'),
        output: 'ok',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 1000,
        executionMethod: 'child_process',
      });
      await sink.finish('stdout', true);
      await sink.finish('stderr', true);
      const envelope = await sink.finalize('success', []);
      await publication!.finish(identity, envelope);
      // Settled but still resident (not yet reclaimed): a recovered dispatch
      // must not be able to re-open the sealed sink.
      await expect(publication!.prepare(request)).rejects.toThrow(
        'publication is closed',
      );
    });

    it('reclaims drained channels past 64 sequential calls while keeping active capacity capped at 64', async () => {
      const drainCall = async (index: number, expiresAt: number) => {
        const executionCallId = `execution-${index}`;
        const callRequest = {
          reference: {
            ...request.reference,
            callId: `call-${index}`,
          },
          capture: {
            ...request.capture,
            executionCallId,
          },
        };
        const callCaptureId = `capture-${index}`;
        const channelId = await publication!.begin(
          callRequest,
          expiresAt,
          callCaptureId,
        );
        const { sink, identity } = await publication!.prepare(callRequest);
        sink.setStarted(1000 + index);
        await sink.write('stdout', Buffer.from(`ok-${index}`));
        await sink.finish('stdout', true);
        await sink.finish('stderr', true);
        sink.setProcessResult({
          rawOutput: Buffer.from(`ok-${index}`),
          output: `ok-${index}`,
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 1000 + index,
          executionMethod: 'child_process',
        });
        const envelope = await sink.finalize('success', []);
        await publication!.finish(identity, envelope);
        const lastSequences = { stdout: -1, stderr: -1 };
        for (const streamId of ['stdout', 'stderr'] as const) {
          let sequence = 0;
          for (;;) {
            const read = await publication!.read(
              channelId,
              streamId,
              sequence,
              sequence - 1,
            );
            if (read.state !== 'ready') throw new Error('capture not ready');
            if (read.receipt.eof) {
              lastSequences[streamId] = sequence;
              break;
            }
            sequence++;
          }
        }
        // Exercise both publication:ack and legacy re-read acknowledgement paths.
        if (index % 2 === 0) {
          await publication!.ack(channelId, lastSequences);
        } else {
          await publication!.read(
            channelId,
            'stdout',
            lastSequences.stdout,
            lastSequences.stdout,
          );
          await publication!.read(
            channelId,
            'stderr',
            lastSequences.stderr,
            lastSequences.stderr,
          );
        }
        return { channelId, callRequest, callCaptureId };
      };

      const baseNow = Date.now();
      const first = await drainCall(0, baseNow + 60_000);
      for (let i = 1; i < 65; i++) {
        await drainCall(i, baseNow + 60_000);
      }
      // Replaying begin still returns the original ID, but cannot reopen the sink.
      await expect(
        publication!.begin(
          first.callRequest,
          baseNow + 120_000,
          first.callCaptureId,
        ),
      ).resolves.toBe(first.channelId);
      await expect(publication!.prepare(first.callRequest)).rejects.toThrow(
        'publication is closed',
      );
      const entries = (await fs.readdir(root)).filter((name) =>
        name.startsWith('channel-'),
      );
      expect(entries.length).toBeLessThanOrEqual(64);

      // The stop response must stay bounded as worker history grows.
      vi.spyOn(Date, 'now').mockReturnValue(baseNow + 120_000);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(root, 'reclaim-ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          hostPid: process.ppid,
          incarnation: boot.runtimeIncarnation,
          startedAt: baseNow,
        },
      });
      const executor = new ManagedToolExecutor(
        async () => undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true },
      );
      closers.push(() => executor.close());
      const stopped = await publication!.stopDrained(executor);
      expect(stopped.state).toBe('drained');
      if (stopped.state !== 'drained') throw new Error('expected drained');
      expect(stopped.receipts).toHaveLength(64);
      expect(stopped.receipts.map(({ channelId }) => channelId)).not.toContain(
        first.channelId,
      );
      expect(Buffer.byteLength(JSON.stringify(stopped))).toBeLessThan(
        64 * 1024,
      );
    }, 60_000);

    it('still refuses a 65th channel when 64 active channels remain undrained', async () => {
      const expiresAt = Date.now() + 60_000;
      for (let i = 0; i < 64; i++) {
        await publication!.begin(
          {
            reference: { ...request.reference, callId: `live-${i}` },
            capture: { ...request.capture, executionCallId: `live-${i}` },
          },
          expiresAt,
          `capture-live-${i}`,
        );
      }
      await expect(
        publication!.begin(
          {
            reference: { ...request.reference, callId: 'live-64' },
            capture: { ...request.capture, executionCallId: 'live-64' },
          },
          expiresAt,
          'capture-live-64',
        ),
      ).rejects.toThrow('publication is closed');
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'external publication not_started channel release',
  () => {
    let executor: ManagedToolExecutor;

    function createExecutor(
      capturePublisher: ManagedShellCapturePublisher | undefined = publication,
      toolsFor = async () => createManagedToolSet(root, 'runtime-session-a'),
    ) {
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(
          root,
          `ledger-${Math.random().toString(36).slice(2)}.json`,
        ),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          hostPid: process.ppid,
          incarnation: boot.runtimeIncarnation,
          startedAt: Date.now(),
        },
      });
      const instance = new ManagedToolExecutor(
        toolsFor,
        capturePublisher,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true },
      );
      closers.push(() => instance.close());
      return instance;
    }

    beforeEach(() => {
      publication = new ManagedExternalPublication(root, boot);
      executor = createExecutor();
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

    async function settle(
      call: ReturnType<typeof shellCall>,
      target = executor,
    ) {
      await target.executeV3(call);
      await vi.waitFor(
        () => expect(target.statusV3(call.reference).state).toBe('settled'),
        { timeout: 10_000, interval: 5 },
      );
      return target.statusV3(call.reference).result!;
    }

    it('releases the channel of a foreground Shell that never started', async () => {
      const call = shellCall(0, '');
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      expect(await settle(call)).toMatchObject({
        executionStatus: 'not_started',
        capture: null,
      });
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(0);
      expect(await publication!.begin(call, expiresAt, captureId)).toBe(id);
      await expect(
        publication!.begin(shellCall(0, 'printf other'), expiresAt, captureId),
      ).rejects.toThrow('publication is closed');
      await expect(publication!.prepare(call)).rejects.toThrow(
        'publication is closed',
      );
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
      await expect(publication!.renew(id, expiresAt + 10_000)).rejects.toThrow(
        'publication is closed',
      );

      vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      const drained = await publication!.stopDrained(executor);
      expect(drained).toMatchObject({
        state: 'drained',
        receipts: [],
      });
      if (drained.state !== 'drained') throw new Error(drained.state);
      const proof = JSON.parse(
        (await publication!['proofResources'].read(drained.proof)).toString(),
      );
      expect(
        proof.channels.map(({ id: channelId }: { id: string }) => channelId),
      ).toEqual([id]);
    });

    it('releases the external channel when a V3 Shell is cancelled during lazy tool loading', async () => {
      const call = shellCall(0, 'printf never-started');
      const base = createManagedToolSet(root, 'runtime-session-a');
      let entered!: () => void;
      let releaseGate!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const racing = createExecutor(publication, async () => ({
        ...base,
        tools: new Map(),
        resolveTool: async (name) => {
          entered();
          await gate;
          return base.tools.get(name);
        },
      }));
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      const pending = racing.executeV3(call);
      pending.catch(() => undefined);
      await enteredPromise;
      expect(racing.cancelV3(call.reference)).toEqual({ state: 'unknown' });
      releaseGate();
      const result = await pending;
      expect(result).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started', capture: null },
      });
      expect(publication!.hasExecution(call.capture.executionCallId)).toBe(
        false,
      );
      const stopped = await publication!.stopDrained(racing);
      expect(stopped.state).toBe('drained');
      if (stopped.state === 'drained') {
        expect(stopped.receipts).toEqual([]);
      }
      expect(id).toBeTruthy();
    });

    it('keeps the channel of a started foreground Shell that exits with an error', async () => {
      const call = shellCall(0, "printf 'before-fail'; exit 7");
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      expect(await settle(call)).toMatchObject({
        executionStatus: 'error',
        capture: { captureStatus: 'complete' },
      });
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      const read = await publication!.read(id, 'stdout', 0, -1);
      expect(read.state).toBe('ready');
      if (read.state !== 'ready') throw new Error('expected ready');
      expect(Buffer.from(read.bytes, 'base64').toString()).toBe('before-fail');
      expect(read.exitCode).toBe(7);
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('keeps the channel when a started foreground Shell crashes without a physical outcome', async () => {
      const crashingExecutor = createExecutor(publication, async () => {
        const tools = createManagedToolSet(root, 'runtime-session-a');
        return {
          ...tools,
          runShell: async (_params, _signal, sink) => {
            sink?.setStarted(1000);
            await sink?.write('stdout', Buffer.from('partial-bytes'));
            throw new Error('process crashed');
          },
        };
      });
      const call = shellCall(0, 'printf partial-bytes');
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      await crashingExecutor.executeV3(call);
      await vi.waitFor(
        () =>
          expect(crashingExecutor.statusV3(call.reference).state).toBe(
            'unknown',
          ),
        { timeout: 10_000, interval: 5 },
      );
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(await publication!.stopDrained(crashingExecutor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('refuses discardWorkerRun on a channel whose capture already started', async () => {
      const call = shellCall(0, 'printf started-bytes');
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      const { sink } = await publication!.prepare(call);
      sink.setStarted(1000);
      await sink.write('stdout', Buffer.from('started-bytes'));
      await publication!.discardWorkerRun(call.capture.executionCallId);
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(await publication!.read(id, 'stdout', 0, -1)).toEqual({
        state: 'pending',
      });
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('retires never-started channels during stopDrained', async () => {
      const call = shellCall(0, '');
      await publication!.begin(call, Date.now() + 60_000, captureId);
      expect(await publication!.stopDrained(executor)).toMatchObject({
        state: 'drained',
        receipts: [],
      });
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(0);
    });

    it('leaves a prepared channel intact on broker discard', async () => {
      const call = shellCall(0, '');
      const id = await publication!.begin(call, Date.now() + 60_000, captureId);
      await publication!.prepare(call);
      await publication!['discardBrokerChannel'](call.capture.executionCallId);
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('leaves a started channel intact on broker discard', async () => {
      const call = shellCall(0, 'printf started');
      const id = await publication!.begin(call, Date.now() + 60_000, captureId);
      const { sink } = await publication!.prepare(call);
      sink.setStarted(1000);
      await publication!['discardBrokerChannel'](call.capture.executionCallId);
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(await publication!.read(id, 'stdout', 0, -1)).toEqual({
        state: 'pending',
      });
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('leaves a finalized channel intact on broker discard', async () => {
      const call = shellCall(0, 'printf finalized');
      const id = await publication!.begin(call, Date.now() + 60_000, captureId);
      const { sink, identity } = await publication!.prepare(call);
      sink.setStarted(1000);
      await sink.write('stdout', Buffer.from('finalized'));
      await sink.finish('stdout', true);
      await sink.finish('stderr', true);
      sink.setProcessResult({
        rawOutput: Buffer.from('finalized'),
        output: 'finalized',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 1000,
        executionMethod: 'child_process',
      });
      const envelope = await sink.finalize('success', []);
      await publication!.finish(identity, envelope);
      await publication!['discardBrokerChannel'](call.capture.executionCallId);
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(await publication!.read(id, 'stdout', 0, -1)).toMatchObject({
        state: 'ready',
      });
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [id],
      });
    });

    it('refuses discardWorkerRun on a finalized channel', async () => {
      const call = shellCall(0, '');
      await publication!.begin(call, Date.now() + 60_000, captureId);
      const { sink, identity } = await publication!.prepare(call);
      const envelope = await sink.finalize('success', []);
      expect(envelope.executionStatus).toBe('not_started');
      await publication!.finish(identity, envelope);
      await publication!.discardWorkerRun(call.capture.executionCallId);
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(1);
      expect(publication!.hasExecution(call.capture.executionCallId)).toBe(
        true,
      );
    });

    it('gates executor discardWorkerRun strictly on executionStatus === not_started', async () => {
      const discardWorkerRun = vi.fn();
      let nextStatus: 'error' | 'not_started' = 'error';
      const publisher: ManagedShellCapturePublisher = {
        prepare: async (req) => {
          const identity = {
            tenantId: req.capture.tenantId,
            sessionId: req.capture.sessionId,
            turnId: req.capture.turnId,
            executionCallId: req.capture.executionCallId,
            callId: req.reference.callId,
            invocationDigest: `sha256:${req.reference.argsDigest}`,
            bindingGeneration: req.capture.bindingGeneration,
            captureId,
            revision: 1,
          } as const;
          return {
            identity,
            sink: {
              identity,
              setStarted: () => {},
              setProcessResult: () => {},
              setStopRequested: () => {},
              failCapture: () => {},
              write: async () => {},
              finish: async () => {},
              finalize: async () => ({
                executionStatus: nextStatus,
                responseParts: [],
                capture: null,
              }),
            },
          };
        },
        finish: async () => {},
        discardWorkerRun,
      };
      const gatedExecutor = createExecutor(publisher);

      const errorCall = shellCall(0, '');
      await settle(errorCall, gatedExecutor);
      expect(discardWorkerRun).not.toHaveBeenCalled();

      nextStatus = 'not_started';
      const notStartedCall = shellCall(1, '');
      await settle(notStartedCall, gatedExecutor);
      expect(discardWorkerRun).toHaveBeenCalledTimes(1);
      expect(discardWorkerRun).toHaveBeenCalledWith(
        notStartedCall.capture.executionCallId,
      );
    });

    it('releases the writer lease and channel slot even if store.close throws during discardWorkerRun', async () => {
      const call = shellCall(0, '');
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(call, expiresAt, captureId);
      const channel = publication!['channels'].get(id)!;
      const closeSpy = vi
        .spyOn(channel.store, 'close')
        .mockRejectedValueOnce(new Error('close failed'));
      const releaseSpy = vi.spyOn(channel.lease, 'release');

      await publication!.discardWorkerRun(call.capture.executionCallId);

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      await expect(releaseSpy.mock.results[0]!.value).resolves.toBeUndefined();
      await channel.store.close();
      expect(
        (await fs.readdir(root)).filter((name) => name.startsWith('channel-')),
      ).toHaveLength(0);

      const nextCall = shellCall(1, '');
      const nextId = await publication!.begin(nextCall, expiresAt, captureId);
      expect(nextId).not.toBe(id);
      expect(await settle(nextCall)).toMatchObject({
        executionStatus: 'not_started',
        capture: null,
      });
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
    const lastSequences = { stdout: -1, stderr: -1 };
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
          lastSequences[streamId] = sequence;
          break;
        }
        sequence++;
      }
    }
    await publication.ack(channelId, lastSequences);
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
    expect((await publication.read(channelId, 'stdout', 0, 0)).state).toBe(
      'ready',
    );
    await expect(
      publication.prepare({ ...request, reference }),
    ).rejects.toThrow('publication is closed');
  },
);

it.skipIf(process.platform === 'win32')(
  'allows stopDrained after an already-drained channel horizon lapses but still refuses an undrained lapsed channel',
  async () => {
    publication = new ManagedExternalPublication(root, {
      ...boot,
      isolationClass: 'workspace',
    });
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(root, 'ledger-expired.json'),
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
    const input = { command: 'printf drained-before-expiry' };
    const reference = {
      ...request.reference,
      argsDigest: managedToolDigest(input),
    };
    const horizon = Date.now() + 5_000;
    const channelId = await publication.begin(
      { ...request, reference },
      horizon,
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
        if (read.receipt.eof) {
          await publication.read(channelId, streamId, sequence, sequence);
          break;
        }
        sequence++;
      }
    }
    vi.spyOn(Date, 'now').mockReturnValue(horizon + 60_000);
    const drained = await publication.stopDrained(executor);
    expect(drained).toMatchObject({ state: 'drained' });

    const undrainedPublication = new ManagedExternalPublication(root, {
      ...boot,
      isolationClass: 'workspace',
    });
    const undrainedExecutor = new ManagedToolExecutor(
      async () => createManagedToolSet(root, 'runtime-session-a'),
      undrainedPublication,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ledger, sshForegroundOnly: true },
    );
    closers.push(() => undrainedExecutor.close());
    closers.push(() => undrainedPublication.close());
    vi.restoreAllMocks();
    const shortHorizon = Date.now() + 1_000;
    const undrainedCall = { ...request, reference };
    await undrainedPublication.begin(undrainedCall, shortHorizon, captureId);
    const { sink: undrainedSink } =
      await undrainedPublication.prepare(undrainedCall);
    undrainedSink.setStarted(1000);
    vi.spyOn(Date, 'now').mockReturnValue(shortHorizon + 60_000);
    await expect(
      undrainedPublication.stopDrained(undrainedExecutor),
    ).rejects.toThrow('publication is closed');
  },
);
