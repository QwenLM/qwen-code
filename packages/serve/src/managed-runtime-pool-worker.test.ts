/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { MANAGED_RUNTIME_TERMINAL_ROUTE } from './managed-runtime-terminal.js';
import { MANAGED_SHELL_PUBLISHER_ROUTE } from './managed-shell-publisher.js';
import { PUBLICATION_INSTALL_ROUTE } from './remote-shell-result-publication.js';
import {
  MANAGED_RUNTIME_POOL_ATTEST_PATH,
  MANAGED_RUNTIME_POOL_REGISTER_PATH,
  MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
  MAX_MANAGED_RUNTIME_POOL_SLOTS,
  parseManagedRuntimePoolBoot,
  startManagedRuntimePoolWorker,
  type ManagedRuntimePoolBoot,
  type ManagedRuntimePoolWorkerHandle,
} from './managed-runtime-pool-worker.js';
import {
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  MEASURED_WORKSPACE_EXECUTION_PROFILE,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';

const POOL_BOOT: ManagedRuntimePoolBoot = {
  type: 'pool-boot',
  version: 1,
  token: 'pool-control-token-secret',
  physicalWorkerId: 'phys-worker-1',
  physicalWorkerIncarnation: 'phys-inc-1',
};

const openPools = new Set<ManagedRuntimePoolWorkerHandle>();
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all([...openPools].map((pool) => pool.close()));
  openPools.clear();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeWorkspaceDir(
  label: string,
  content: string,
): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), `qwen-pool-ws-${label}-`)),
  );
  tempDirs.push(dir);
  await writeFile(path.join(dir, 'marker.txt'), content, 'utf8');
  return dir;
}

function makeSlotBoot(suffix: string, mountRoot: string): ManagedContextBoot {
  return {
    type: 'boot',
    version: 2,
    managedContext: MANAGED_CONTEXT_PROTOCOL,
    token: `slot-token-${suffix}`,
    runtimeInstanceId: `rt-${suffix}`,
    runtimeIncarnation: `inc-${suffix}`,
    leaseId: `lease-${suffix}`,
    epoch: 1,
    provisionRequestId: `req-${suffix}`,
    tenantId: 'tenant-1',
    workspaceId: `ws-${suffix}`,
    workspaceGeneration: '1',
    storageId: `storage://local/ws-${suffix}`,
    mountRoot,
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    isolationClass: 'workspace',
  };
}

function postJson(
  url: string,
  route: string,
  token: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return fetch(`${url}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function postSlotJson(
  url: string,
  route: string,
  boot: ManagedContextBoot,
  body: unknown,
): Promise<Response> {
  return postJson(url, route, boot.token, body, {
    'X-Qwen-Managed-Lease-Id': boot.leaseId,
    'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
  });
}

async function installContext(
  url: string,
  boot: ManagedContextBoot,
  sessionId: string,
  cwdRelative: string,
) {
  const binding = {
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    workspaceGeneration: boot.workspaceGeneration,
    storageId: boot.storageId,
    cwdRelative,
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    contextRevision: '1',
  };
  const contextDigest = computeManagedContextDigest(binding);
  const install = await postSlotJson(
    url,
    '/internal/managed-runtime/v3/context',
    boot,
    {
      protocolVersion: 3,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      operationId: `op-${sessionId}`,
      sessionId,
      binding,
      contextDigest,
    },
  );
  expect(install.status).toBe(200);
  return async (operation: 'activate' | 'release') => {
    const response = await postSlotJson(
      url,
      WORKSPACE_ACTIVATION_ROUTE.path,
      boot,
      {
        protocolVersion: 1,
        operation,
        sessionId,
        contextDigest,
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        profile:
          boot.capabilityDigest ===
          MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST
            ? MEASURED_WORKSPACE_EXECUTION_PROFILE
            : WORKSPACE_EXECUTION_PROFILE,
      },
    );
    expect(response.status).toBe(200);
  };
}

function argsDigest(input: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`;
}

describe('managed-runtime-pool-worker', () => {
  it('validates pool boot shape strictly', () => {
    expect(parseManagedRuntimePoolBoot(POOL_BOOT)).toEqual(POOL_BOOT);
    expect(() =>
      parseManagedRuntimePoolBoot({ ...POOL_BOOT, extra: true }),
    ).toThrow();
    expect(() =>
      parseManagedRuntimePoolBoot({ ...POOL_BOOT, token: 'bad token' }),
    ).toThrow();
  });

  it('hosts two isolated workspaces in one worker process, enforces auth separation, and unregisters one without affecting the other', async () => {
    const dirA = await makeWorkspaceDir('a', 'ALPHA_CONTENT');
    const dirB = await makeWorkspaceDir('b', 'BETA_CONTENT');
    const bootA = makeSlotBoot('a', dirA);
    const bootB = makeSlotBoot('b', dirB);

    const pool = await startManagedRuntimePoolWorker(POOL_BOOT);
    openPools.add(pool);
    const url = pool.ready.url;

    const poolAttest = await postJson(
      url,
      MANAGED_RUNTIME_POOL_ATTEST_PATH,
      POOL_BOOT.token,
      {
        protocolVersion: 1,
        physicalWorkerId: POOL_BOOT.physicalWorkerId,
        physicalWorkerIncarnation: POOL_BOOT.physicalWorkerIncarnation,
      },
    );
    expect(poolAttest.status).toBe(200);
    await expect(poolAttest.json()).resolves.toMatchObject({
      physicalWorkerId: POOL_BOOT.physicalWorkerId,
      contextCount: 0,
    });

    // A slot whose bearer token collides with poolToken must be refused (409) —
    // otherwise the slot token would also authenticate to pool control routes.
    const tokenCollisionBoot = {
      ...makeSlotBoot('token-collision', dirA),
      token: POOL_BOOT.token,
    };
    const tokenCollisionRes = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: tokenCollisionBoot },
    );
    expect(tokenCollisionRes.status).toBe(409);
    await expect(tokenCollisionRes.json()).resolves.toMatchObject({
      code: 'managed_runtime_pool_conflict',
    });

    // Pool token cannot hit normal slot routes
    expect(
      (
        await postJson(
          url,
          '/internal/managed-runtime/v3/attest',
          POOL_BOOT.token,
          {},
        )
      ).status,
    ).toBe(401);

    // Register Workspace A and Workspace B on the same pool worker
    const regA = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: bootA },
    );
    expect(regA.status).toBe(200);
    await expect(regA.json()).resolves.toMatchObject({
      workspaceId: bootA.workspaceId,
      mountRoot: dirA,
      runtimeInstanceId: bootA.runtimeInstanceId,
    });

    // Idempotent replay succeeds
    const regAReplay = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: bootA },
    );
    expect(regAReplay.status).toBe(200);

    // Conflicting registration on same identity fails 409
    const regAConflict = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: { ...bootA, workspaceId: 'ws-forged' } },
    );
    expect(regAConflict.status).toBe(409);

    const regB = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: bootB },
    );
    expect(regB.status).toBe(200);
    await expect(regB.json()).resolves.toMatchObject({
      workspaceId: bootB.workspaceId,
      mountRoot: dirB,
      runtimeInstanceId: bootB.runtimeInstanceId,
    });

    // Two distinct slots must never share the same slot bearer token (409).
    const duplicateSlotTokenBoot = {
      ...makeSlotBoot('duplicate-slot-token', dirB),
      token: bootA.token,
    };
    const dupTokenRes = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: duplicateSlotTokenBoot },
    );
    expect(dupTokenRes.status).toBe(409);
    await expect(dupTokenRes.json()).resolves.toMatchObject({
      code: 'managed_runtime_pool_conflict',
    });

    // Slot token cannot call pool control routes
    expect(
      (
        await postJson(url, MANAGED_RUNTIME_POOL_REGISTER_PATH, bootA.token, {
          protocolVersion: 1,
          boot: bootB,
        })
      ).status,
    ).toBe(401);

    // Attest both slots independently through the same HTTP listener
    for (const boot of [bootA, bootB]) {
      const attest = await postSlotJson(
        url,
        '/internal/managed-runtime/v3/attest',
        boot,
        {
          protocolVersion: 3,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          provisionRequestId: boot.provisionRequestId,
          tenantId: boot.tenantId,
          workspaceId: boot.workspaceId,
          workspaceGeneration: boot.workspaceGeneration,
          storageId: boot.storageId,
          mountRoot: boot.mountRoot,
          capabilityDigest: boot.capabilityDigest,
          isolationClass: boot.isolationClass,
        },
      );
      expect(attest.status).toBe(200);
      await expect(attest.json()).resolves.toMatchObject({
        runtimeInstanceId: boot.runtimeInstanceId,
        workspaceId: boot.workspaceId,
        mountRoot: boot.mountRoot,
      });
    }

    // Cross-workspace attestation fails (token A presenting workspace B)
    const crossAttest = await postSlotJson(
      url,
      '/internal/managed-runtime/v3/attest',
      bootA,
      {
        protocolVersion: 3,
        managedContext: MANAGED_CONTEXT_PROTOCOL,
        provisionRequestId: bootB.provisionRequestId,
        tenantId: bootB.tenantId,
        workspaceId: bootB.workspaceId,
        workspaceGeneration: bootB.workspaceGeneration,
        storageId: bootB.storageId,
        mountRoot: bootB.mountRoot,
        capabilityDigest: bootB.capabilityDigest,
        isolationClass: bootB.isolationClass,
      },
    );
    expect(crossAttest.status).toBe(409);

    // Install context & activate sessions in Workspace A and Workspace B using the SAME sessionId
    for (const boot of [bootA, bootB]) {
      const activation = await installContext(url, boot, 'sess-shared-id', '.');
      await activation('activate');
    }

    // Execute read_file concurrently on BOTH workspaces using the SAME sessionId and callId
    const readInput = { file_path: 'marker.txt' };
    const [execA, execB] = await Promise.all([
      postSlotJson(url, '/internal/managed-runtime/v2/execute', bootA, {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-1',
          callId: 'call-1',
          argsDigest: argsDigest(readInput),
        },
        toolName: 'read_file',
        input: readInput,
      }),
      postSlotJson(url, '/internal/managed-runtime/v2/execute', bootB, {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-1',
          callId: 'call-1',
          argsDigest: argsDigest(readInput),
        },
        toolName: 'read_file',
        input: readInput,
      }),
    ]);

    expect(execA.status).toBe(200);
    expect(execB.status).toBe(200);
    const bodyA = (await execA.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    const bodyB = (await execB.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    const textA = JSON.stringify(bodyA.result.responseParts);
    const textB = JSON.stringify(bodyB.result.responseParts);
    expect(bodyA.result.executionStatus).toBe('success');
    expect(bodyB.result.executionStatus).toBe('success');
    expect(textA).toContain('ALPHA_CONTENT');
    expect(textA).not.toContain('BETA_CONTENT');
    expect(textB).toContain('BETA_CONTENT');
    expect(textB).not.toContain('ALPHA_CONTENT');

    // Workspace A cannot read Workspace B's file by absolute path
    const escapeInput = { file_path: path.join(dirB, 'marker.txt') };
    const escapeRes = await postSlotJson(
      url,
      '/internal/managed-runtime/v2/execute',
      bootA,
      {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-1',
          callId: 'call-escape',
          argsDigest: argsDigest(escapeInput),
        },
        toolName: 'read_file',
        input: escapeInput,
      },
    );
    expect(escapeRes.status).toBe(200);
    const escapeBody = (await escapeRes.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    expect(escapeBody.result.executionStatus).not.toBe('success');
    expect(JSON.stringify(escapeBody.result.responseParts)).not.toContain(
      'BETA_CONTENT',
    );

    // Concurrent shell commands run in their own workspace cwd
    const shellInput = { command: 'cat marker.txt' };
    const [shellA, shellB] = await Promise.all([
      postSlotJson(url, '/internal/managed-runtime/v2/execute', bootA, {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-shell',
          callId: 'call-shell-1',
          argsDigest: argsDigest(shellInput),
        },
        toolName: 'run_shell_command',
        input: shellInput,
      }),
      postSlotJson(url, '/internal/managed-runtime/v2/execute', bootB, {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-shell',
          callId: 'call-shell-1',
          argsDigest: argsDigest(shellInput),
        },
        toolName: 'run_shell_command',
        input: shellInput,
      }),
    ]);
    expect(shellA.status).toBe(200);
    expect(shellB.status).toBe(200);
    const shellBodyA = (await shellA.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    const shellBodyB = (await shellB.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    expect(shellBodyA.result.executionStatus).toBe('success');
    expect(shellBodyB.result.executionStatus).toBe('success');
    expect(JSON.stringify(shellBodyA.result.responseParts)).toContain(
      'ALPHA_CONTENT',
    );
    expect(JSON.stringify(shellBodyB.result.responseParts)).toContain(
      'BETA_CONTENT',
    );

    const fixtures = JSON.parse(
      await readFile(
        new URL(
          '../../core/src/managed-runtime/contracts/managed-tool-publication-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { cases: Array<{ id: string; value: Record<string, unknown> }> };
    const grant = fixtures.cases.find(
      (item) => item.id === 'distinct-model-runtime-ids',
    )!.value;
    for (const boot of [bootA, bootB]) {
      const publisher = await postSlotJson(
        url,
        MANAGED_SHELL_PUBLISHER_ROUTE.path,
        boot,
        {
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          sessionId: 'sess-shared-id',
          publisher: {
            url: 'http://127.0.0.1:43123/internal/hosted-shell-publisher/v1',
            token: 'A'.repeat(43),
          },
        },
      );
      expect(publisher.status).toBe(200);
      const publication = await postSlotJson(
        url,
        PUBLICATION_INSTALL_ROUTE.path,
        boot,
        {
          protocolVersion: 3,
          publication: 'managed-tool-publication/1',
          publicationId: grant['publicationId'],
          publicationToken: 'A'.repeat(43),
          serviceBaseUrl: 'http://127.0.0.1:1/',
          binding: {
            ...grant,
            sessionKey: {
              tenantId: boot.tenantId,
              workspaceId: boot.workspaceId,
              sessionId: 'sess-shared-id',
            },
          },
        },
      );
      expect(publication.status).toBe(200);
      await expect(publication.json()).resolves.toMatchObject({
        installed: true,
      });
    }

    // Pool rejects managedExtensions slots explicitly with profile_unsupported
    const extBoot = {
      ...makeSlotBoot('ext-unsupported', dirA),
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true as const,
        mode: 'developer-process-group' as const,
        cacheDirectory: '/private/extension-cache',
      },
    };
    const extReg = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: extBoot },
    );
    expect(extReg.status).toBe(400);
    await expect(extReg.json()).resolves.toMatchObject({
      code: 'managed_runtime_pool_profile_unsupported',
    });

    // Unregister Workspace A; A is immediately fenced (401), B stays live
    const unregA = await postJson(
      url,
      MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
      POOL_BOOT.token,
      {
        protocolVersion: 1,
        runtimeInstanceId: bootA.runtimeInstanceId,
        runtimeIncarnation: bootA.runtimeIncarnation,
        leaseId: bootA.leaseId,
        epoch: bootA.epoch,
      },
    );
    expect(unregA.status).toBe(200);
    await expect(unregA.json()).resolves.toMatchObject({
      stopped: true,
      remainingContexts: 1,
    });

    // Slot A is fenced immediately
    const afterUnregA = await postSlotJson(
      url,
      '/internal/managed-runtime/v3/attest',
      bootA,
      {
        protocolVersion: 3,
        managedContext: MANAGED_CONTEXT_PROTOCOL,
        provisionRequestId: bootA.provisionRequestId,
        tenantId: bootA.tenantId,
        workspaceId: bootA.workspaceId,
        workspaceGeneration: bootA.workspaceGeneration,
        storageId: bootA.storageId,
        mountRoot: bootA.mountRoot,
        capabilityDigest: bootA.capabilityDigest,
        isolationClass: bootA.isolationClass,
      },
    );
    expect(afterUnregA.status).toBe(401);

    // Slot B still executes cleanly on the same physical worker
    const readInputB2 = { file_path: 'marker.txt' };
    const execB2 = await postSlotJson(
      url,
      '/internal/managed-runtime/v2/execute',
      bootB,
      {
        protocolVersion: 2,
        reference: {
          sessionId: 'sess-shared-id',
          promptId: 'turn-2',
          callId: 'call-2',
          argsDigest: argsDigest(readInputB2),
        },
        toolName: 'read_file',
        input: readInputB2,
      },
    );
    expect(execB2.status).toBe(200);
    const bodyB2 = (await execB2.json()) as {
      result: { executionStatus: string; responseParts: unknown[] };
    };
    expect(bodyB2.result.executionStatus).toBe('success');
    expect(JSON.stringify(bodyB2.result.responseParts)).toContain(
      'BETA_CONTENT',
    );
  });

  // RuntimeBrokerServiceTest.terminalHoldAdmitsSettledAttachAndProcessRow: harness:term-1.
  const terminalSession =
    'terminal-210e28f2ac4d3e3b9b1d8bf7645f63fafd9495872194a2e7ea644c197a982f53';

  async function terminalSlot(origin: string, suffix: string) {
    const boot = {
      ...makeSlotBoot(suffix, await makeWorkspaceDir(suffix, suffix)),
      capabilityDigest: MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
    };
    const registration = await postJson(
      origin,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot },
    );
    expect(registration.status).toBe(200);
    return boot;
  }

  function connectTerminal(
    origin: string,
    boot: ManagedContextBoot,
    selector = 'harness',
  ) {
    const url = new URL(MANAGED_RUNTIME_TERMINAL_ROUTE.path, origin);
    url.protocol = 'ws:';
    url.search = `?terminalId=term-1&cwd=${encodeURIComponent(selector)}&replay=1&cwdRelative=.`;
    return new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${boot.token}`,
        'Cache-Control': 'no-store',
        'X-Qwen-Managed-Lease-Id': boot.leaseId,
        'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
      },
    });
  }

  it.skipIf(process.platform === 'win32')(
    'uses only the active terminal binding in the authenticated slot',
    async () => {
      const pool = await startManagedRuntimePoolWorker(POOL_BOOT);
      openPools.add(pool);
      const origin = pool.ready.url;
      const a = await terminalSlot(origin, 'a');
      const b = await terminalSlot(origin, 'b');
      const refused = async (
        boot: ManagedContextBoot,
        selector?: string,
        status = 409,
      ) => {
        const ws = connectTerminal(origin, boot, selector);
        try {
          await expect(once(ws, 'open')).rejects.toThrow(
            `Unexpected server response: ${status}`,
          );
        } finally {
          ws.terminate();
        }
      };
      const nested = path.join(a.mountRoot, 'nested');
      await mkdir(nested);
      await refused(a, nested, 400);
      const other = await installContext(origin, a, 'harness', '.');
      await other('activate');
      await refused(a);
      const activation = await installContext(
        origin,
        a,
        terminalSession,
        'nested',
      );
      await refused(a);
      await activation('activate');
      await refused(b);
      await refused(a, 'other-session');
      await rename(nested, `${nested}-moved`);
      await refused(a);
      await symlink(`${nested}-moved`, nested);
      await refused(a);
      await rm(nested);
      await rename(`${nested}-moved`, nested);
      const socket = connectTerminal(origin, a);
      try {
        await once(socket, 'open');
        let output = '';
        socket.on('message', (chunk) => {
          output += chunk.toString();
        });
        socket.send(`printf 'worker-pwd=%s;\\n' "$(pwd -P)"\r`);
        await vi.waitFor(
          () => expect(output).toContain(`worker-pwd=${nested};`),
          { timeout: 10_000 },
        );
        const closed = once(socket, 'close');
        socket.send('\x00{"type":"release"}');
        expect((await closed)[0]).toBe(4004);
      } finally {
        socket.terminate();
      }
      await activation('release');
      await refused(a);
    },
  );

  it('closes upgraded terminal sockets before waiting for the HTTP server', async () => {
    const pool = await startManagedRuntimePoolWorker(POOL_BOOT);
    openPools.add(pool);
    const boot = await terminalSlot(pool.ready.url, 'terminal');
    const activation = await installContext(
      pool.ready.url,
      boot,
      terminalSession,
      '.',
    );
    await activation('activate');
    const socket = connectTerminal(pool.ready.url, boot);
    try {
      await once(socket, 'open');
      const closed = once(socket, 'close', {
        signal: AbortSignal.timeout(5000),
      });
      await Promise.all([pool.close(), closed]);
    } finally {
      socket.terminate();
    }
  });

  it('enforces the per-worker slot cap, recycles capacity after unregister, and never replays a fenced identity', async () => {
    const pool = await startManagedRuntimePoolWorker({
      ...POOL_BOOT,
      physicalWorkerId: 'phys-cap-1',
      physicalWorkerIncarnation: 'phys-cap-inc-1',
    });
    openPools.add(pool);
    const url = pool.ready.url;

    const slots: ManagedContextBoot[] = [];
    for (let index = 0; index < MAX_MANAGED_RUNTIME_POOL_SLOTS; index += 1) {
      const dir = await makeWorkspaceDir(`cap-${index}`, `CAP_${index}`);
      const boot = makeSlotBoot(`cap-${index}`, dir);
      slots.push(boot);
      const reg = await postJson(
        url,
        MANAGED_RUNTIME_POOL_REGISTER_PATH,
        POOL_BOOT.token,
        { protocolVersion: 1, boot },
      );
      expect(reg.status).toBe(200);
      await expect(reg.json()).resolves.toMatchObject({
        contextCount: index + 1,
      });
    }

    const overflowDir = await makeWorkspaceDir('cap-overflow', 'OVERFLOW');
    const overflowBoot = makeSlotBoot('cap-overflow', overflowDir);
    const overflow = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: overflowBoot },
    );
    expect(overflow.status).toBe(503);
    await expect(overflow.json()).resolves.toMatchObject({
      code: 'managed_runtime_pool_full',
    });

    // Replaying an already-registered live identity at full capacity (16/16) must
    // still succeed idempotently with unchanged contextCount.
    const replayAtFull = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: slots[0] },
    );
    expect(replayAtFull.status).toBe(200);
    await expect(replayAtFull.json()).resolves.toMatchObject({
      runtimeInstanceId: slots[0]!.runtimeInstanceId,
      contextCount: MAX_MANAGED_RUNTIME_POOL_SLOTS,
    });

    const unregKey = (boot: ManagedContextBoot) => ({
      protocolVersion: 1,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
    });

    // Concurrent duplicate unregister calls are idempotent and both report the fenced count.
    const [unreg0A, unreg0B] = await Promise.all([
      postJson(
        url,
        MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
        POOL_BOOT.token,
        unregKey(slots[0]!),
      ),
      postJson(
        url,
        MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
        POOL_BOOT.token,
        unregKey(slots[0]!),
      ),
    ]);
    expect(unreg0A.status).toBe(200);
    expect(unreg0B.status).toBe(200);
    await expect(unreg0A.json()).resolves.toMatchObject({
      stopped: true,
      remainingContexts: MAX_MANAGED_RUNTIME_POOL_SLOTS - 1,
    });

    // Fenced identity is never re-issued via 200 until its close completes; once closed,
    // re-registering the same boot identity creates a fresh live slot.
    const reregister0 = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: slots[0] },
    );
    expect(reregister0.status).toBe(200);
    await expect(reregister0.json()).resolves.toMatchObject({
      contextCount: MAX_MANAGED_RUNTIME_POOL_SLOTS,
    });

    const unregOverflowCheck = await postJson(
      url,
      MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
      POOL_BOOT.token,
      unregKey(slots[0]!),
    );
    expect(unregOverflowCheck.status).toBe(200);

    const afterFree = await postJson(
      url,
      MANAGED_RUNTIME_POOL_REGISTER_PATH,
      POOL_BOOT.token,
      { protocolVersion: 1, boot: overflowBoot },
    );
    expect(afterFree.status).toBe(200);
    await expect(afterFree.json()).resolves.toMatchObject({
      contextCount: MAX_MANAGED_RUNTIME_POOL_SLOTS,
    });

    const attestOverflow = await postSlotJson(
      url,
      '/internal/managed-runtime/v3/attest',
      overflowBoot,
      {
        protocolVersion: 3,
        managedContext: MANAGED_CONTEXT_PROTOCOL,
        provisionRequestId: overflowBoot.provisionRequestId,
        tenantId: overflowBoot.tenantId,
        workspaceId: overflowBoot.workspaceId,
        workspaceGeneration: overflowBoot.workspaceGeneration,
        storageId: overflowBoot.storageId,
        mountRoot: overflowBoot.mountRoot,
        capabilityDigest: overflowBoot.capabilityDigest,
        isolationClass: overflowBoot.isolationClass,
      },
    );
    expect(attestOverflow.status).toBe(200);

    // Slot 0 remains fenced with 401 after the final unregister.
    expect(
      (
        await postSlotJson(
          url,
          '/internal/managed-runtime/v3/attest',
          slots[0]!,
          {},
        )
      ).status,
    ).toBe(401);
  });
});
