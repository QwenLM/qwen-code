/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeExternalStorageOption,
} from './managed-runtime-attestation-worker.js';
import {
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PERSONAL_WORKER_SHELL_RUNTIME_PATHS,
  SHELL_RESTRICTED_WORKER_ROUTES,
  resolveManagedRuntimeWorkerRoutePlan,
} from './managed-runtime-worker-routes.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { MANAGED_RUNTIME_TERMINAL_ROUTE } from './managed-runtime-terminal.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

const handles: ManagedRuntimeAttestationWorkerHandle[] = [];
const tempDirs: string[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createWorkspaceDir(): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ext-worker-ws-')),
  );
  tempDirs.push(dir);
  return dir;
}

function makeBoot(
  mountRoot: string,
  overrides: Partial<ManagedContextBoot> = {},
): ManagedContextBoot {
  return {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: `rt-${randomUUID().slice(0, 8)}`,
    runtimeIncarnation: `inc-${randomUUID().slice(0, 8)}`,
    leaseId: `lease-${randomUUID().slice(0, 8)}`,
    provisionRequestId: `prov-${randomUUID().slice(0, 8)}`,
    epoch: 1,
    token: 't'.repeat(43),
    tenantId: 'tenant-1',
    workspaceId: 'ws-personal-1',
    workspaceGeneration: '1',
    storageId: 'ws-personal-1',
    mountRoot,
    capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
    isolationClass: 'session',
    ...overrides,
  };
}

function makeExternalStorage(
  overrides: Partial<ManagedRuntimeExternalStorageOption> = {},
): ManagedRuntimeExternalStorageOption {
  return {
    kind: 'external',
    physicalKey: 'pk-personal-1',
    aliasPath: '/personal/ws-personal-1',
    mountRoot: '/personal/ws-personal-1',
    registrationRevision: 1,
    ...overrides,
  };
}

function authHeaders(boot: ManagedContextBoot): Record<string, string> {
  return {
    authorization: `Bearer ${boot.token}`,
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': boot.leaseId,
    'x-qwen-managed-lease-epoch': String(boot.epoch),
  };
}

async function openTerminalWs(
  baseUrl: string,
  boot: ManagedContextBoot,
  terminalId: string,
  sessionId: string,
): Promise<WebSocket> {
  const wsUrl = new URL(MANAGED_RUNTIME_TERMINAL_ROUTE.path, baseUrl);
  wsUrl.protocol = 'ws:';
  wsUrl.searchParams.set('terminalId', terminalId);
  wsUrl.searchParams.set('cwd', sessionId);
  wsUrl.searchParams.set('replay', '1');
  const ws = new WebSocket(wsUrl.toString(), {
    headers: {
      Authorization: `Bearer ${boot.token}`,
      'Cache-Control': 'no-store',
      'X-Qwen-Managed-Lease-Id': boot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
    },
  });
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('terminal ws open timeout'));
    }, 10_000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error(`upgrade refused ${res.statusCode}`), {
          status: res.statusCode,
        }),
      );
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return ws;
}

describe('Personal worker route allowlists and disableShell route plan', () => {
  it('explicitly includes EXTERNAL_PUBLICATION_ROUTES in PERSONAL_WORKER_BASE_RUNTIME_PATHS without shell routes', () => {
    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      expect(PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(route.path)).toBe(true);
      expect(PERSONAL_WORKER_SHELL_RUNTIME_PATHS.has(route.path)).toBe(false);
    }
    for (const shellPath of PERSONAL_WORKER_SHELL_RUNTIME_PATHS) {
      expect(PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(shellPath)).toBe(false);
    }
  });

  it('omits shell-restricted routes when disableShell is true without altering default plans', () => {
    const enabled = resolveManagedRuntimeWorkerRoutePlan({
      bootVersion: 2,
      capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      managedExtensions: false,
      csi: false,
      capturePublisher: false,
      remotePublishers: false,
      publication: true,
    });
    const disabled = resolveManagedRuntimeWorkerRoutePlan({
      bootVersion: 2,
      capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      managedExtensions: false,
      csi: false,
      capturePublisher: false,
      remotePublishers: false,
      publication: true,
      disableShell: true,
    });

    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      expect(enabled.routes).toContain(route);
      expect(disabled.routes).toContain(route);
    }
    for (const restricted of SHELL_RESTRICTED_WORKER_ROUTES) {
      expect(disabled.routes).not.toContain(restricted);
    }
  });
});

describe('startManagedRuntimeAttestationWorker externalStorage & interactiveTerminal', () => {
  it('supports concurrent externalStorage workers over tmpdir spool, serves publication routes on main listener, and cleans up spool on close', async () => {
    const wsA = await createWorkspaceDir();
    const wsB = await createWorkspaceDir();
    const bootA = makeBoot(wsA);
    const bootB = makeBoot(wsB);
    const storageA = makeExternalStorage({ physicalKey: 'pk-a' });
    const storageB = makeExternalStorage({ physicalKey: 'pk-b' });

    const beforeSpools = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) =>
        name.startsWith('qwen-managed-external-pub-'),
      ),
    );

    const workerA = await startManagedRuntimeAttestationWorker(
      bootA,
      undefined,
      undefined,
      undefined,
      undefined,
      { externalStorage: storageA },
    );
    handles.push(workerA);
    const workerB = await startManagedRuntimeAttestationWorker(
      bootB,
      undefined,
      undefined,
      undefined,
      undefined,
      { externalStorage: storageB },
    );
    handles.push(workerB);

    expect(workerA.ready.publication).toEqual({
      url: workerA.ready.url,
      paths: EXTERNAL_PUBLICATION_ROUTES.map((route) => route.path),
    });
    expect(workerB.ready.publication?.url).toBe(workerB.ready.url);
    expect(workerA.ready.url).not.toBe(workerB.ready.url);

    const createdSpools = (await fs.readdir(os.tmpdir())).filter(
      (name) =>
        name.startsWith('qwen-managed-external-pub-') &&
        !beforeSpools.has(name),
    );
    expect(createdSpools.length).toBeGreaterThanOrEqual(2);

    const headers = authHeaders(bootA);
    const pubHeaders = {
      ...headers,
      'x-qwen-managed-storage-revision': String(storageA.registrationRevision),
      'x-qwen-managed-runtime-incarnation': bootA.runtimeIncarnation,
    };

    // Wrong revision must be rejected with 409.
    const badRev = await fetch(
      `${workerA.ready.url}/internal/managed-runtime/v2/publication:stop-drained`,
      {
        method: 'POST',
        headers: {
          ...pubHeaders,
          'x-qwen-managed-storage-revision': '99',
        },
        body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
      },
    );
    expect(badRev.status).toBe(409);

    // Install context, activate session, execute write_file & read_file, ack, then stop-drained.
    const sessionId = 'sess-ext-1';
    const binding = {
      tenantId: bootA.tenantId,
      workspaceId: bootA.workspaceId,
      workspaceGeneration: bootA.workspaceGeneration,
      storageId: bootA.storageId,
      cwdRelative: '.',
      contextRevision: '1',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    };
    const contextDigest = computeManagedContextDigest(binding);
    const ctxRes = await fetch(
      `${workerA.ready.url}/internal/managed-runtime/v3/context`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          operationId: 'op-install-1',
          sessionId,
          binding,
          contextDigest,
        }),
      },
    );
    expect(ctxRes.status).toBe(200);

    const actRes = await fetch(
      `${workerA.ready.url}${WORKSPACE_ACTIVATION_ROUTE.path}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 1,
          sessionId,
          contextDigest,
          contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
          profile: WORKSPACE_EXECUTION_PROFILE,
          operation: 'activate',
        }),
      },
    );
    expect(actRes.status).toBe(200);

    const writeInput = { file_path: 'hello.txt', content: 'from-external' };
    const writeRef = {
      sessionId,
      promptId: 'p1',
      callId: 'c1',
      argsDigest: managedToolDigest(writeInput),
    };
    const execRes = await fetch(
      `${workerA.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: writeRef,
          toolName: 'write_file',
          input: writeInput,
        }),
      },
    );
    expect(execRes.status).toBe(200);
    expect(await fs.readFile(path.join(wsA, 'hello.txt'), 'utf8')).toBe(
      'from-external',
    );

    const ackRes = await fetch(
      `${workerA.ready.url}/internal/managed-runtime/v2/acknowledge`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ protocolVersion: 2, reference: writeRef }),
      },
    );
    expect(ackRes.status).toBe(200);

    const drainedRes = await fetch(
      `${workerA.ready.url}/internal/managed-runtime/v2/publication:stop-drained`,
      {
        method: 'POST',
        headers: pubHeaders,
        body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
      },
    );
    expect(drainedRes.status).toBe(200);
    expect(await drainedRes.json()).toMatchObject({
      protocolVersion: 2,
      state: 'drained',
      proof: { kind: 'external-publication' },
    });

    await workerA.close();
    await workerB.close();
    handles.length = 0;

    for (const spool of createdSpools) {
      await expect(fs.stat(path.join(os.tmpdir(), spool))).rejects.toThrow();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'admits interactive terminal WS for EXTERNAL_SHELL and DEVELOPER digests, and refuses non-terminal digest or disableShell',
    async () => {
      const ws = await createWorkspaceDir();

      // 1. EXTERNAL_SHELL_CAPABILITY_DIGEST admits interactive terminal WS.
      const extBoot = makeBoot(ws, {
        capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      });
      const extWorker = await startManagedRuntimeAttestationWorker(
        extBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { externalStorage: makeExternalStorage() },
      );
      handles.push(extWorker);
      const extWs = await openTerminalWs(
        extWorker.ready.url,
        extBoot,
        'term-ext-1',
        'sess-ext-term',
      );
      const echoed = new Promise<string>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(
          () => reject(new Error('pty timeout')),
          10_000,
        );
        extWs.on('message', (data) => {
          buf += data.toString();
          if (buf.includes('ext-pty-marker')) {
            clearTimeout(timer);
            resolve(buf);
          }
        });
      });
      extWs.send('echo ext-pty-marker\r');
      expect(await echoed).toContain('ext-pty-marker');
      extWs.close();

      // 2. DEVELOPER_CAPABILITY_DIGEST admits interactive terminal WS.
      const devCache = await createWorkspaceDir();
      const devBoot = makeBoot(ws, {
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: devCache,
        },
      });
      const devWorker = await startManagedRuntimeAttestationWorker(
        devBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { externalStorage: makeExternalStorage() },
      );
      handles.push(devWorker);
      const devWs = await openTerminalWs(
        devWorker.ready.url,
        devBoot,
        'term-dev-1',
        'sess-dev-term',
      );
      expect(devWs.readyState).toBe(WebSocket.OPEN);
      devWs.close();

      // 3. Plain WORKSPACE_CAPABILITY_DIGEST does not register terminal WS.
      const plainBoot = makeBoot(ws, {
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const plainWorker = await startManagedRuntimeAttestationWorker(plainBoot);
      handles.push(plainWorker);
      await expect(
        openTerminalWs(
          plainWorker.ready.url,
          plainBoot,
          'term-plain-1',
          'sess-plain',
        ),
      ).rejects.toThrow();

      // 4. disableShell refuses interactive terminal WS even for EXTERNAL_SHELL_CAPABILITY_DIGEST.
      const noShellBoot = makeBoot(ws, {
        capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      });
      const noShellWorker = await startManagedRuntimeAttestationWorker(
        noShellBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { disableShell: true, externalStorage: makeExternalStorage() },
      );
      handles.push(noShellWorker);
      await expect(
        openTerminalWs(
          noShellWorker.ready.url,
          noShellBoot,
          'term-noshell-1',
          'sess-noshell',
        ),
      ).rejects.toThrow();
    },
    30_000,
  );

  it('rejects malformed externalStorage and invalid option combinations', async () => {
    const ws = await createWorkspaceDir();
    const boot = makeBoot(ws);

    // Extra field rejected.
    await expect(
      startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          externalStorage: {
            ...makeExternalStorage(),
            extra: 'bad',
          } as unknown as ManagedRuntimeExternalStorageOption,
        },
      ),
    ).rejects.toThrow(/invalid/i);

    // Traversal virtual path rejected.
    await expect(
      startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          externalStorage: makeExternalStorage({
            mountRoot: '/personal/../etc',
          }),
        },
      ),
    ).rejects.toThrow(/invalid/i);

    // Non-positive registrationRevision rejected.
    await expect(
      startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          externalStorage: makeExternalStorage({ registrationRevision: 0 }),
        },
      ),
    ).rejects.toThrow(/invalid/i);

    // EXTERNAL_SHELL_CAPABILITY_DIGEST with workspace isolation rejected.
    await expect(
      startManagedRuntimeAttestationWorker(
        makeBoot(ws, {
          capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
          isolationClass: 'workspace',
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        { externalStorage: makeExternalStorage() },
      ),
    ).rejects.toThrow(/invalid/i);

    // containerPort + options.externalStorage rejected.
    await expect(
      startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        0,
        undefined,
        { externalStorage: makeExternalStorage() },
      ),
    ).rejects.toThrow(/invalid/i);

    // disableShell + managedExtensions rejected.
    const devCache = await createWorkspaceDir();
    await expect(
      startManagedRuntimeAttestationWorker(
        makeBoot(ws, {
          capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
          managedExtensions: {
            enabled: true,
            mode: 'developer-process-group',
            cacheDirectory: devCache,
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        { disableShell: true },
      ),
    ).rejects.toThrow(/invalid/i);
  });

  it('blocks run_shell_command when disableShell is true while keeping read_file working', async () => {
    const ws = await createWorkspaceDir();
    await fs.writeFile(path.join(ws, 'readme.txt'), 'safe-content', 'utf8');
    const boot = makeBoot(ws, {
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      undefined,
      undefined,
      { disableShell: true, externalStorage: makeExternalStorage() },
    );
    handles.push(worker);
    const headers = authHeaders(boot);
    const sessionId = 'sess-noshell';
    const binding = {
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      storageId: boot.storageId,
      cwdRelative: '.',
      contextRevision: '1',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    };
    const contextDigest = computeManagedContextDigest(binding);
    expect(
      (
        await fetch(`${worker.ready.url}/internal/managed-runtime/v3/context`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 3,
            managedContext: 'managed-context/1',
            operationId: 'install-noshell',
            sessionId,
            binding,
            contextDigest,
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${worker.ready.url}${WORKSPACE_ACTIVATION_ROUTE.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 1,
            sessionId,
            contextDigest,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            profile: WORKSPACE_EXECUTION_PROFILE,
            operation: 'activate',
          }),
        })
      ).status,
    ).toBe(200);

    const readInput = { file_path: 'readme.txt' };
    const readRes = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            sessionId,
            promptId: 'p1',
            callId: 'c-read',
            argsDigest: managedToolDigest(readInput),
          },
          toolName: 'read_file',
          input: readInput,
        }),
      },
    );
    expect(readRes.status).toBe(200);
    expect(JSON.stringify(await readRes.json())).toContain('safe-content');

    const shellInput = { command: 'echo should-not-run' };
    const shellRes = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            sessionId,
            promptId: 'p1',
            callId: 'c-shell',
            argsDigest: managedToolDigest(shellInput),
          },
          toolName: 'run_shell_command',
          input: shellInput,
        }),
      },
    );
    expect(shellRes.status).not.toBe(200);
  });
});
