/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  HttpJavaWorkspaceClient,
  assertNoReservedTerminalCallId,
  createWorkerGateway,
  isValidCanonicalHostPath,
  translateAttestResponseBody,
  type WorkerGatewayInstance,
} from './index.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
});

async function startCustomHttpServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind server'));
        return;
      }
      resolve(addr.port);
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function setupProvisionedGateway(options?: {
  terminalOpenTimeoutMs?: number;
  maxTerminalChannelsPerNode?: number;
  onProxyHttp?: (
    req: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
  onTerminalFrame?: (
    frame: Record<string, unknown>,
    send: (reply: Record<string, unknown>) => void,
  ) => void;
  beforeRuntimeReply?: () => void;
  onStop?: (
    req: Record<string, unknown>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  readyOverride?: (bootObj: Record<string, unknown>) => Record<string, unknown>;
}): Promise<{
  gateway: WorkerGatewayInstance;
  nodeId: string;
  workspaceId: string;
  virtualMountRoot: string;
  physicalKey: string;
  leaseHeaders: Record<string, string>;
  worker: Awaited<ReturnType<typeof connectSimulatedWorker>>;
}> {
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'java-provider-secret',
    managementToken: 'mgmt-secret',
    sweepIntervalMs: 0,
    terminalOpenTimeoutMs: options?.terminalOpenTimeoutMs,
    maxTerminalChannelsPerNode: options?.maxTerminalChannelsPerNode,
  });
  cleanups.push(() => gateway.close());

  const enrollToken = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'HardeningBox' },
    actorHeaders('tenant-h', 'alice', 'mgmt-secret'),
  );
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: enrollToken.json['enrollmentToken'],
    platform: 'linux',
    clientVersion: '0.31.0',
    protocolVersion: 1,
  });
  const nodeId = String(enrolled.json['nodeId']);
  const deviceToken = String(enrolled.json['deviceToken']);

  const worker = await connectSimulatedWorker({
    publicUrl: gateway.publicUrl,
    deviceToken,
    connectionId: 'hardening-conn-1',
    onRequest: (req) => {
      const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
        string,
        unknown
      >;
      if (req['kind'] === 'REGISTER_STORAGE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: '/home/alice/repo',
            markerId: 'marker-h-1',
          }),
        };
      }
      if (req['kind'] === 'OBSERVE') {
        options?.beforeRuntimeReply?.();
        return {
          status: 200,
          body: JSON.stringify({ ...bodyObj, state: 'alive' }),
        };
      }
      if (req['kind'] === 'STOP') {
        return (
          options?.onStop?.(req) ?? {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              stopped: true,
              runtimeInstanceId: bodyObj['runtimeInstanceId'],
            }),
          }
        );
      }
      if (req['kind'] === 'PROVISION') {
        options?.beforeRuntimeReply?.();
        const bootObj = bodyObj['boot'] as Record<string, unknown>;
        const ready = options?.readyOverride
          ? options.readyOverride(bootObj)
          : {
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: bootObj['runtimeInstanceId'],
              runtimeIncarnation: bootObj['runtimeIncarnation'],
              leaseId: bootObj['leaseId'],
              epoch: bootObj['epoch'],
            };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ready),
        };
      }
      if (req['kind'] === 'RUNTIME_HTTP' && options?.onProxyHttp) {
        const custom = options.onProxyHttp(req);
        if (custom) {
          return custom;
        }
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, path: req['path'] }),
      };
    },
    onTerminalFrame: options?.onTerminalFrame,
  });
  cleanups.push(() => worker.close());

  const wsReg = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/workspaces`,
    { nodeId, path: '/home/alice/repo', displayName: 'Repo' },
    actorHeaders('tenant-h', 'alice', 'mgmt-secret'),
  );
  expect(wsReg.status).toBe(200);
  const workspaceId = String(wsReg.json['workspaceId']);
  const virtualMountRoot = String(wsReg.json['virtualMountRoot']);
  const physicalKey = String(wsReg.json['physicalKey']);

  const leaseHeaders = {
    Authorization: 'Bearer lease-tok-h-1',
    'X-Qwen-Managed-Lease-Id': 'lease-h-1',
    'X-Qwen-Managed-Lease-Epoch': '1',
  };

  if (!options?.readyOverride) {
    const prov = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-h',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'handle-h-1',
        leaseId: 'lease-h-1',
        leaseToken: 'lease-tok-h-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-h-1',
        runtimeIncarnation: 'inc-h-1',
        provisionRequestId: 'prov-h-1',
      }),
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(prov.status).toBe(200);
  }

  return {
    gateway,
    nodeId,
    workspaceId,
    virtualMountRoot,
    physicalKey,
    leaseHeaders,
    worker,
  };
}

describe('Worker Gateway #21807 contract & security hardening', () => {
  it.each(['provision', 'observe', 'reattach'])(
    'does not confirm %s after removal during relay',
    async (route) => {
      const stopRequests: Array<Record<string, unknown>> = [];
      const hooks: {
        beforeRuntimeReply?: () => void;
        onStop?: (
          req: Record<string, unknown>,
        ) => Record<string, unknown> | Promise<Record<string, unknown>>;
      } = {
        onStop: (req) => {
          stopRequests.push(req);
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stopped: true }),
          };
        },
      };
      const { gateway, workspaceId, virtualMountRoot, physicalKey } =
        await setupProvisionedGateway(hooks);
      hooks.beforeRuntimeReply = () =>
        gateway.workerService.manageWorkspace(
          'tenant-h',
          'alice',
          workspaceId,
          '1',
          null,
        );
      const body =
        route === 'provision'
          ? buildJavaProvisionBody({
              tenantId: 'tenant-h',
              workspaceId,
              virtualMountRoot,
              physicalKey,
              handle: 'handle-late',
              leaseId: 'lease-late',
              leaseToken: 'lease-tok-late',
              leaseEpoch: 1,
              runtimeInstanceId: 'rt-late',
              runtimeIncarnation: 'inc-late',
              provisionRequestId: 'prov-late',
            })
          : { protocolVersion: 1, handle: 'handle-h-1' };
      const result = await postJson(`${gateway.providerUrl}/${route}`, body, {
        Authorization: 'Bearer java-provider-secret',
      });
      expect(
        gateway.store.findWorkspaceById('tenant-h', workspaceId),
      ).toBeNull();
      expect(result.json['storage']).toBeUndefined();
      if (route === 'provision') {
        expect(result.status).toBe(409);
        expect((result.json['error'] as Record<string, unknown>)['code']).toBe(
          'workspace_changed',
        );
        expect(gateway.store.findLeaseById('lease-late')).toBeNull();
        expect(stopRequests).toHaveLength(1);
        expect(stopRequests[0]).toMatchObject({
          kind: 'STOP',
          method: 'POST',
          path: '/stop',
        });
        expect(JSON.parse(String(stopRequests[0]!['body']))).toEqual({
          runtimeInstanceId: 'rt-late',
        });
      } else {
        expect(result.json['state']).toBe('GONE');
        expect(gateway.store.findLeaseById('lease-h-1')?.state).toBe('STOPPED');
        expect(stopRequests).toHaveLength(0);
      }
    },
  );

  it('still returns 409 workspace_changed when the stop compensation relay fails', async () => {
    const hooks: {
      beforeRuntimeReply?: () => void;
      onStop?: (
        req: Record<string, unknown>,
      ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    } = {};
    const ctx = await setupProvisionedGateway(hooks);
    hooks.onStop = () => {
      ctx.worker.ws.terminate();
      return new Promise<Record<string, unknown>>(() => {});
    };
    hooks.beforeRuntimeReply = () =>
      ctx.gateway.workerService.manageWorkspace(
        'tenant-h',
        'alice',
        ctx.workspaceId,
        '1',
        null,
      );
    const result = await postJson(
      `${ctx.gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-h',
        workspaceId: ctx.workspaceId,
        virtualMountRoot: ctx.virtualMountRoot,
        physicalKey: ctx.physicalKey,
        handle: 'handle-late',
        leaseId: 'lease-late',
        leaseToken: 'lease-tok-late',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-late',
        runtimeIncarnation: 'inc-late',
        provisionRequestId: 'prov-late',
      }),
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(result.status).toBe(409);
    expect((result.json['error'] as Record<string, unknown>)['code']).toBe(
      'workspace_changed',
    );
    expect(ctx.gateway.store.findLeaseById('lease-late')).toBeNull();
  });
  it('refuses HTTP redirects and invalid baseUrls in HttpJavaWorkspaceClient, propagates 409 external_workspace_conflict, and recovers cleanly from partial materialization failure', async () => {
    expect(
      () =>
        new HttpJavaWorkspaceClient({
          baseUrl: 'https://user:pass@example.com',
          operatorAuth: { token: 'op-secret' },
        }),
    ).toThrow(/without credentials/i);

    let redirectTargetHit = false;
    const targetServer = await startCustomHttpServer((_req, res) => {
      redirectTargetHit = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    cleanups.push(() => targetServer.close());

    const redirectServer = await startCustomHttpServer((_req, res) => {
      res.writeHead(307, { location: `${targetServer.baseUrl}/steal` });
      res.end();
    });
    cleanups.push(() => redirectServer.close());

    const client = new HttpJavaWorkspaceClient({
      baseUrl: redirectServer.baseUrl,
      operatorAuth: { token: 'op-secret' },
    });
    await expect(
      client.registerExternalStorage({
        tenantId: 'tenant-a',
        providerId: 'worker-gateway',
        physicalKey: 'pwk_1234',
        registrationRevision: 1,
        tenantWorkspaceId: 'pw_1234',
        aliasPath: '/personal/pw_1234',
        mountRoot: '/personal/pw_1234',
        isolationClass: 'session',
        privateOwnerActorId: 'alice',
        ownerSelfRecovery: true,
        idempotencyKey: 'idem-1',
        requestId: 'req-1',
      }),
    ).rejects.toMatchObject({ status: 502, code: 'java_redirect_refused' });
    expect(redirectTargetHit).toBe(false);

    // Partial registration failure -> retry reuses deterministic workspaceId and idempotencyKey.
    const seenStoragePayloads: Array<Record<string, unknown>> = [];
    let materializeAttempts = 0;
    const flakyJava = await startCustomHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as Record<string, unknown>;
        if (
          req.url ===
          '/internal/managed-workspaces/v1/storage:register-external'
        ) {
          seenStoragePayloads.push(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        materializeAttempts++;
        if (materializeAttempts === 1) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'external_workspace_conflict',
                message: 'Workspace conflict on first attempt',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    cleanups.push(() => flakyJava.close());

    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      javaWorkspaceApi: {
        baseUrl: flakyJava.baseUrl,
        operatorAuth: { token: 'op-secret' },
      },
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    const tok = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      {},
      actorHeaders('tenant-a', 'alice', 'mgmt-secret'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: tok.json['enrollmentToken'],
        protocolVersion: 1,
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: String(enrolled.json['deviceToken']),
      connectionId: 'retry-conn',
      onRequest: () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/home/alice/retry-proj',
        }),
      }),
    });
    cleanups.push(() => worker.close());

    const firstAttempt = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces`,
      { nodeId, path: '/home/alice/retry-proj', displayName: 'RetryProj' },
      actorHeaders('tenant-a', 'alice', 'mgmt-secret'),
    );
    expect(firstAttempt.status).toBe(409);
    expect(
      (firstAttempt.json['error'] as Record<string, unknown>)['code'],
    ).toBe('external_workspace_conflict');

    const secondAttempt = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces`,
      { nodeId, path: '/home/alice/retry-proj', displayName: 'RetryProj' },
      actorHeaders('tenant-a', 'alice', 'mgmt-secret'),
    );
    expect(secondAttempt.status).toBe(200);
    expect(seenStoragePayloads).toHaveLength(2);
    expect(seenStoragePayloads[0]!['alias']).toEqual(
      seenStoragePayloads[1]!['alias'],
    );
    expect(seenStoragePayloads[0]!['idempotencyKey']).toBe(
      seenStoragePayloads[1]!['idempotencyKey'],
    );
  });

  it('blocks reserved terminal-attach: call IDs on ordinary tool paths, blocks worker 3xx redirects, and enforces lease incarnation/storage-revision headers', async () => {
    const seenPaths: string[] = [];
    const { gateway, leaseHeaders } = await setupProvisionedGateway({
      onProxyHttp: (req) => {
        seenPaths.push(String(req['path']));
        if (req['path'] === '/internal/managed-runtime/v2/redirect-me') {
          return {
            status: 302,
            headers: {
              location: 'http://169.254.169.254/latest/meta-data/',
              'set-cookie': 'evil=1',
            },
            body: '',
          };
        }
        return {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'set-cookie': 'sneaky=1',
          },
          body: JSON.stringify({ ok: true }),
        };
      },
    });

    // Reserved prefix rejected on ordinary execution paths without hitting worker.
    for (const [route, payload] of [
      [
        '/internal/managed-runtime/v2/execute',
        { executionCallId: 'terminal-attach:t1:process' },
      ],
      [
        '/internal/managed-runtime/v3/executions',
        { reference: { processOf: 'terminal-attach:t1' } },
      ],
      [
        '/internal/managed-runtime/v3/executions/',
        { executionCallId: 'terminal-attach:trailing-slash' },
      ],
      [
        '/internal/managed-runtime/v3/user-shell',
        { executionId: 'terminal-attach:t2' },
      ],
    ] as const) {
      const res = await postJson(
        `${gateway.proxyOrigin}${route}`,
        payload,
        leaseHeaders,
      );
      expect(res.status).toBe(400);
      expect((res.json['error'] as Record<string, unknown>)['code']).toBe(
        'reserved_execution_call_id',
      );
    }
    expect(seenPaths).toEqual([]);

    // Non-execution terminal/observation routes and normal tool call IDs remain permitted.
    const okTool = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-normal-1' },
      leaseHeaders,
    );
    expect(okTool.status).toBe(200);
    expect(okTool.headers.get('set-cookie')).toBeNull();

    const okTerminalCtrl = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/terminals`,
      { operationId: 'terminal-attach:term-1:process' },
      leaseHeaders,
    );
    expect(okTerminalCtrl.status).toBe(200);

    // Worker 3xx redirect is refused as 502 with no Location header leaked.
    const redirected = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/redirect-me`,
      {},
      leaseHeaders,
    );
    expect(redirected.status).toBe(502);
    expect((redirected.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_redirect_refused',
    );
    expect(redirected.headers.get('location')).toBeNull();

    // Optional runtime incarnation & storage revision fencing headers.
    const wrongInc = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-2' },
      { ...leaseHeaders, 'X-Qwen-Managed-Runtime-Incarnation': 'inc-wrong' },
    );
    expect(wrongInc.status).toBe(403);

    const wrongRev = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-3' },
      { ...leaseHeaders, 'X-Qwen-Managed-Storage-Revision': '99' },
    );
    expect(wrongRev.status).toBe(403);
    expect((wrongRev.json['error'] as Record<string, unknown>)['code']).toBe(
      'storage_revision_mismatch',
    );

    // Direct helper check for Windows-cased attest response normalization.
    const mapped = translateAttestResponseBody(
      JSON.stringify({ mountRoot: 'c:/users/alice/my repo' }),
      '/personal/pw_win',
      'C:\\Users\\alice\\My Repo',
    );
    expect(JSON.parse(mapped!)).toEqual({ mountRoot: '/personal/pw_win' });
    expect(() =>
      assertNoReservedTerminalCallId(
        '/internal/managed-runtime/v3/shells',
        JSON.stringify({ callId: 'terminal-attach:abc' }),
      ),
    ).toThrow(/terminal-attach:/);
  });

  it('rejects mismatched providerId, registrationRevision, scope.workspaceCwd, ready.epoch, and cross-handle leaseId reuse on /provision', async () => {
    const { gateway, workspaceId, virtualMountRoot, physicalKey } =
      await setupProvisionedGateway();

    const baseBody = buildJavaProvisionBody({
      tenantId: 'tenant-h',
      workspaceId,
      virtualMountRoot,
      physicalKey,
      handle: 'handle-h-2',
      leaseId: 'lease-h-2',
      leaseToken: 'lease-tok-h-2',
      leaseEpoch: 2,
      runtimeInstanceId: 'rt-h-2',
      runtimeIncarnation: 'inc-h-2',
      provisionRequestId: 'prov-h-2',
    });

    // Wrong storage providerId -> 409
    const badProvider = structuredClone(baseBody) as Record<string, unknown>;
    (
      (badProvider['boot'] as Record<string, unknown>)['storage'] as Record<
        string,
        unknown
      >
    )['providerId'] = 'other-provider';
    const badProviderRes = await postJson(
      `${gateway.providerUrl}/provision`,
      badProvider,
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(badProviderRes.status).toBe(409);

    // Wrong registrationRevision -> 409
    const badRev = structuredClone(baseBody) as Record<string, unknown>;
    (
      (badRev['boot'] as Record<string, unknown>)['storage'] as Record<
        string,
        unknown
      >
    )['registrationRevision'] = 9;
    const badRevRes = await postJson(
      `${gateway.providerUrl}/provision`,
      badRev,
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(badRevRes.status).toBe(409);

    // Wrong scope.workspaceCwd -> 409
    const badScope = structuredClone(baseBody) as Record<string, unknown>;
    (badScope['scope'] as Record<string, unknown>)['workspaceCwd'] =
      '/personal/other-ws';
    const badScopeRes = await postJson(
      `${gateway.providerUrl}/provision`,
      badScope,
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(badScopeRes.status).toBe(409);

    // Reusing existing leaseId under a different handle -> 409 lease_conflict
    const reuseLease = buildJavaProvisionBody({
      tenantId: 'tenant-h',
      workspaceId,
      virtualMountRoot,
      physicalKey,
      handle: 'handle-different',
      leaseId: 'lease-h-1',
      leaseToken: 'lease-tok-other',
      leaseEpoch: 1,
      runtimeInstanceId: 'rt-h-1',
      runtimeIncarnation: 'inc-h-1',
      provisionRequestId: 'prov-h-conflict',
    });
    const reuseRes = await postJson(
      `${gateway.providerUrl}/provision`,
      reuseLease,
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(reuseRes.status).toBe(409);
    expect((reuseRes.json['error'] as Record<string, unknown>)['code']).toBe(
      'lease_conflict',
    );

    // Worker returning mismatched ready.epoch -> 502
    const mismatchSetup = await setupProvisionedGateway({
      readyOverride: (bootObj) => ({
        type: 'ready',
        version: 2,
        managedContext: 'managed-context/1',
        runtimeInstanceId: bootObj['runtimeInstanceId'],
        runtimeIncarnation: bootObj['runtimeIncarnation'],
        leaseId: bootObj['leaseId'],
        epoch: 999,
      }),
    });
    const badEpochRes = await postJson(
      `${mismatchSetup.gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-h',
        workspaceId: mismatchSetup.workspaceId,
        virtualMountRoot: mismatchSetup.virtualMountRoot,
        physicalKey: mismatchSetup.physicalKey,
        handle: 'handle-epoch-1',
        leaseId: 'lease-epoch-1',
        leaseToken: 'lease-tok-epoch-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-epoch-1',
        runtimeIncarnation: 'inc-epoch-1',
        provisionRequestId: 'prov-epoch-1',
      }),
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(badEpochRes.status).toBe(502);
    expect((badEpochRes.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_attestation_mismatch',
    );
  });

  it('rejects hostile terminal upgrade query params, enforces per-node terminal channel cap, times out stalled terminal.open, and rejects invalid terminal encoding', async () => {
    const mode = { value: 'normal' as 'normal' | 'stall' | 'bad-encoding' };
    const { gateway, leaseHeaders } = await setupProvisionedGateway({
      terminalOpenTimeoutMs: 150,
      maxTerminalChannelsPerNode: 1,
      onTerminalFrame: (frame, send) => {
        if (frame['type'] !== 'terminal.open') {
          return;
        }
        if (mode.value === 'stall') {
          return;
        }
        send({ type: 'terminal.opened', channelId: frame['channelId'] });
        if (mode.value === 'bad-encoding') {
          send({
            type: 'terminal.data',
            channelId: frame['channelId'],
            encoding: 'hex',
            data: 'deadbeef',
          });
        }
      },
    });

    const wsBase = gateway.proxyOrigin.replace(/^http/, 'ws');
    const expectUpgradeStatus = (query: string, expectedStatus: number) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `${wsBase}/internal/managed-runtime/v3/terminal?${query}`,
          { headers: leaseHeaders },
        );
        ws.once('open', () => {
          ws.close();
          reject(new Error(`Expected HTTP ${expectedStatus} for ${query}`));
        });
        ws.once('unexpected-response', (_req, res) => {
          try {
            expect(res.statusCode).toBe(expectedStatus);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.once('error', () => {
          // Expected after unexpected-response.
        });
      });

    // Relative traversal cwd must NOT be smuggled into sessionId.
    await expectUpgradeStatus('terminalId=term-1&cwd=../../etc/passwd', 400);
    await expectUpgradeStatus(
      'terminalId=term-1&sessionId=sess-1&cwd=../../etc',
      400,
    );
    await expectUpgradeStatus('terminalId=term/bad&cwd=sess-1', 400);
    await expectUpgradeStatus('terminalId=term-1&cwd=sess-1&replay=yes', 400);

    // Channel cap (1) rejects concurrent second terminal with 429.
    const first = new WebSocket(
      `${wsBase}/internal/managed-runtime/v3/terminal?terminalId=term-cap-1&cwd=sess-cap`,
      { headers: leaseHeaders },
    );
    await new Promise<void>((resolve, reject) => {
      first.once('open', resolve);
      first.once('error', reject);
    });
    await expectUpgradeStatus('terminalId=term-cap-2&cwd=sess-cap', 429);
    const firstClosed = new Promise<void>((resolve) =>
      first.once('close', () => resolve()),
    );
    first.close(1000, 'done');
    await firstClosed;

    // Wait briefly for close cleanup on gateway before testing stall timeout.
    await new Promise((r) => setTimeout(r, 30));

    // Stalled terminal.open times out with 4003 terminal_open_timeout.
    mode.value = 'stall';
    const stalled = new WebSocket(
      `${wsBase}/internal/managed-runtime/v3/terminal?terminalId=term-stall&cwd=sess-stall`,
      { headers: leaseHeaders },
    );
    const stallResult = await new Promise<{ code: number; reason: string }>(
      (resolve, reject) => {
        stalled.once('error', reject);
        stalled.once('close', (code, reasonBuf) =>
          resolve({ code, reason: reasonBuf.toString('utf8') }),
        );
      },
    );
    expect(stallResult.code).toBe(4003);
    expect(stallResult.reason).toBe('terminal_open_timeout');

    // Invalid encoding closes channel cleanly with 4003 invalid_terminal_encoding.
    mode.value = 'bad-encoding';
    const badEnc = new WebSocket(
      `${wsBase}/internal/managed-runtime/v3/terminal?terminalId=term-enc&cwd=sess-enc`,
      { headers: leaseHeaders },
    );
    const badEncResult = await new Promise<{ code: number; reason: string }>(
      (resolve, reject) => {
        badEnc.once('error', reject);
        badEnc.once('close', (code, reasonBuf) =>
          resolve({ code, reason: reasonBuf.toString('utf8') }),
        );
      },
    );
    expect(badEncResult.code).toBe(4003);
    expect(badEncResult.reason).toBe('invalid_terminal_encoding');
  });

  it('rolls back pairing/enrollment consumption atomically when quotas are exceeded', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      maxNodesPerActor: 1,
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    const tok1 = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      {},
      actorHeaders('tenant-q', 'alice', 'mgmt-secret'),
    );
    expect(tok1.status).toBe(200);
    const tok2 = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      {},
      actorHeaders('tenant-q', 'alice', 'mgmt-secret'),
    );
    expect(tok2.status).toBe(200);

    const enroll1 = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
      enrollmentToken: tok1.json['enrollmentToken'],
      protocolVersion: 1,
    });
    expect(enroll1.status).toBe(200);

    // Second enrollment hits maxNodesPerActor=1 inside the transaction; token stays unconsumed.
    const enroll2 = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
      enrollmentToken: tok2.json['enrollmentToken'],
      protocolVersion: 1,
    });
    expect(enroll2.status).toBe(409);

    // After revoking node1, tok2 is still valid and enrolls cleanly (proving rollback).
    const revoked = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${enroll1.json['nodeId']}/revoke`,
      {},
      actorHeaders('tenant-q', 'alice', 'mgmt-secret'),
    );
    expect(revoked.status).toBe(200);

    const enroll2Retry = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: tok2.json['enrollmentToken'],
        protocolVersion: 1,
      },
    );
    expect(enroll2Retry.status).toBe(200);
  });

  it('rejects UNC/traversal canonical roots, invalid isolationClass, handle key collisions/deep nesting, oversized heartbeats, and unowned :reply', async () => {
    expect(isValidCanonicalHostPath('\\\\attacker\\share')).toBe(false);
    expect(isValidCanonicalHostPath('/home/alice/../etc')).toBe(false);
    expect(isValidCanonicalHostPath('C:\\Users\\alice\\..\\Windows')).toBe(
      false,
    );
    expect(isValidCanonicalHostPath('/home/alice/./repo')).toBe(false);
    expect(isValidCanonicalHostPath('/home/alice/repo')).toBe(true);

    const { gateway, nodeId, workspaceId, virtualMountRoot, physicalKey } =
      await setupProvisionedGateway();

    // Invalid isolationClass is rejected with 400 rather than silently coerced.
    const badIso = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces`,
      { nodeId, path: '/home/alice/repo', isolationClass: 'shared' },
      actorHeaders('tenant-h', 'alice', 'mgmt-secret'),
    );
    expect(badIso.status).toBe(400);

    // String handle `"json:{...}"` cannot collide with object handle `{...}`.
    const objHandle = { requestId: 'prov-col-1' };
    const strHandle = `json:${JSON.stringify(objHandle)}`;
    const provObj = await postJson(
      `${gateway.providerUrl}/provision`,
      {
        ...buildJavaProvisionBody({
          tenantId: 'tenant-h',
          workspaceId,
          virtualMountRoot,
          physicalKey,
          handle: 'placeholder',
          leaseId: 'lease-col-obj',
          leaseToken: 'lease-tok-col-obj',
          leaseEpoch: 1,
          runtimeInstanceId: 'rt-col-obj',
          runtimeIncarnation: 'inc-col-obj',
          provisionRequestId: 'prov-col-obj',
        }),
        handle: objHandle,
      },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(provObj.status).toBe(200);
    const obsStr = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: strHandle },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(obsStr.status).toBe(200);
    expect(obsStr.json['state']).toBe('GONE');
    expect(obsStr.json['handle']).toBe(strHandle);

    // Deeply nested handle object is rejected cleanly with 400 instead of stack overflow.
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 25; i++) {
      deep = { nested: deep };
    }
    const deepRes = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: deep },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(deepRes.status).toBe(400);

    // Oversized heartbeat capabilities/allowedRoots are capped before SQLite persistence.
    const node = gateway.store.findNodeById('tenant-h', nodeId)!;
    gateway.workerService.recordHeartbeat(
      {
        tenantId: node.tenantId,
        actorId: node.actorId,
        nodeId: node.nodeId,
        tokenGeneration: node.tokenGeneration,
      },
      {
        connectionId: 'cap-conn',
        capabilities: Array.from({ length: 200 }, (_, i) => `cap-${i}`),
        allowedRoots: Array.from({ length: 300 }, (_, i) => `/root/${i}`),
      },
    );
    const updatedNode = gateway.store.findNodeById('tenant-h', nodeId)!;
    expect(updatedNode.capabilities.length).toBe(64);
    expect(updatedNode.allowedRoots.length).toBe(128);

    // RelayCoordinator rejects submitReply before claim and when connectionId is missing or mismatched.
    const isolatedNode = 'pwn_relay_check';
    const pending = gateway.relayCoordinator.send('tenant-h', isolatedNode, {
      kind: 'RUNTIME_HTTP',
      method: 'GET',
      path: '/internal/managed-runtime/v2/status',
      headers: {},
      timeoutMs: 2_000,
    });
    const claimed = gateway.relayCoordinator.claimQueued(
      'tenant-h',
      isolatedNode,
      'owner-conn',
      1,
    );
    expect(claimed).toHaveLength(1);
    const reqId = claimed[0]!.requestId;
    expect(
      gateway.relayCoordinator.submitReply(
        'tenant-h',
        isolatedNode,
        reqId,
        null,
        {
          status: 200,
          headers: {},
          body: '{}',
        },
      ),
    ).toBe(false);
    expect(
      gateway.relayCoordinator.submitReply(
        'tenant-h',
        isolatedNode,
        reqId,
        'wrong-conn',
        { status: 200, headers: {}, body: '{}' },
      ),
    ).toBe(false);
    expect(
      gateway.relayCoordinator.submitReply(
        'tenant-h',
        isolatedNode,
        reqId,
        'owner-conn',
        { status: 200, headers: {}, body: '{"ok":true}' },
      ),
    ).toBe(true);
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });
});
