/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createWorkerGateway,
  type WorkerGatewayInstance,
} from './gateway-server.js';
import { TERMINAL_LOST_CLOSE_CODE } from './stream-registry.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('Worker Gateway Terminal & Security E2E', () => {
  it('bridges WebSocket /internal/managed-runtime/v3/terminal upgrades over WSS multiplex and guards invalid base64 & disconnect', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-term',
    });
    activeCleanups.push(() => gateway.close());

    const issued = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'Terminal Host' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: issued.json['enrollmentToken'],
        platform: 'darwin',
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    const realRoot = '/Users/alice/My Project';
    let lastOpenFrame: Record<string, unknown> | null = null;
    const workerTerminalInputs: Array<Record<string, unknown>> = [];
    let workerCloseReceived: Record<string, unknown> | null = null;

    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'term-conn-1',
      onRequest: (req) => {
        const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
          string,
          unknown
        >;
        if (req['kind'] === 'REGISTER_STORAGE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ allowed: true, canonicalRoot: realRoot }),
          };
        }
        if (req['kind'] === 'PROVISION') {
          const boot = bodyObj['boot'] as Record<string, unknown>;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: boot['runtimeInstanceId'],
              runtimeIncarnation: boot['runtimeIncarnation'],
              leaseId: boot['leaseId'],
              epoch: boot['epoch'],
              url: 'http://127.0.0.1:41235',
            }),
          };
        }
        return { status: 200, headers: {}, body: '{}' };
      },
      onTerminalFrame: (frame, send) => {
        if (frame['type'] === 'terminal.open') {
          lastOpenFrame = frame;
          send({ type: 'terminal.opened', channelId: frame['channelId'] });
          return;
        }
        if (frame['type'] === 'terminal.data') {
          workerTerminalInputs.push(frame);
          if (
            frame['encoding'] === 'utf8' &&
            frame['data'] === 'TRIGGER_BAD_B64'
          ) {
            send({
              type: 'terminal.data',
              channelId: frame['channelId'],
              encoding: 'base64',
              data: '!!!not-valid-base64!!!',
            });
            return;
          }
          send({
            type: 'terminal.data',
            channelId: frame['channelId'],
            encoding: frame['encoding'],
            data: frame['data'],
          });
          return;
        }
        if (frame['type'] === 'terminal.close') {
          workerCloseReceived = frame;
        }
      },
    });
    activeCleanups.push(() => worker.close());

    const wsRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/workspaces`,
      { path: realRoot },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const workspaceId = String(wsRes.json['workspaceId']);
    const virtualMountRoot = String(wsRes.json['virtualMountRoot']);
    const physicalKey = String(wsRes.json['physicalKey']);

    const provRes = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-1',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'term-handle-1',
        leaseId: 'lease-term-1',
        leaseToken: 'lease-secret-term-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-term-1',
        runtimeIncarnation: 'inc-term-1',
        provisionRequestId: 'prov-term-1',
      }),
      { Authorization: 'Bearer prov-secret-term' },
    );
    expect(provRes.status).toBe(200);

    // 1. Unauthorized WS upgrade fails with HTTP 401
    const wsProxyOrigin = gateway.proxyOrigin.replace(/^http/, 'ws');
    const unauthStatus = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(
        `${wsProxyOrigin}/internal/managed-runtime/v3/terminal?terminalId=t1`,
        {
          headers: {
            Authorization: 'Bearer wrong',
            'X-Qwen-Managed-Lease-Id': 'lease-term-1',
            'X-Qwen-Managed-Lease-Epoch': '1',
          },
        },
      );
      badWs.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
    });
    expect(unauthStatus).toBe(401);

    // 2. Valid terminal upgrade bridges utf8 + binary and translates virtual cwd -> real cwd
    const termWs = new WebSocket(
      `${wsProxyOrigin}/internal/managed-runtime/v3/terminal?terminalId=term-42&sessionId=sess-1&cwd=${encodeURIComponent(`${virtualMountRoot}/subdir`)}&replay=1`,
      {
        headers: {
          Authorization: 'Bearer lease-secret-term-1',
          'X-Qwen-Managed-Lease-Id': 'lease-term-1',
          'X-Qwen-Managed-Lease-Epoch': '1',
        },
      },
    );

    const termClosed = new Promise<{ code: number; reason: string }>(
      (resolve) => {
        termWs.on('close', (code, reasonBuf) => {
          resolve({ code, reason: reasonBuf.toString('utf8') });
        });
      },
    );

    await new Promise<void>((resolve, reject) => {
      termWs.once('error', reject);
      termWs.once('open', () => resolve());
    });

    const waitNextMessage = () =>
      new Promise<{ isBinary: boolean; data: string | Buffer }>((resolve) => {
        termWs.once('message', (data, isBinary) => {
          resolve({
            isBinary,
            data: isBinary
              ? Buffer.isBuffer(data)
                ? data
                : Buffer.from(data as ArrayBuffer)
              : data.toString('utf8'),
          });
        });
      });

    const textReplyPromise = waitNextMessage();
    termWs.send('ls -la\n');
    const textReply = await textReplyPromise;
    expect(textReply.isBinary).toBe(false);
    expect(textReply.data).toBe('ls -la\n');

    expect(lastOpenFrame).not.toBeNull();
    expect(lastOpenFrame!['terminalId']).toBe('term-42');
    expect(lastOpenFrame!['sessionId']).toBe('sess-1');
    expect(lastOpenFrame!['cwd']).toBe('/Users/alice/My Project/subdir');
    expect(lastOpenFrame!['replay']).toBe('1');
    expect(lastOpenFrame!['runtimeInstanceId']).toBe('rt-term-1');

    const binaryPayload = Buffer.from([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xff]);
    const binReplyPromise = waitNextMessage();
    termWs.send(binaryPayload, { binary: true });
    const binReply = await binReplyPromise;
    expect(binReply.isBinary).toBe(true);
    expect(Buffer.compare(binReply.data as Buffer, binaryPayload)).toBe(0);

    // Invalid base64 from worker closes both sides with 4003 invalid_base64
    termWs.send('TRIGGER_BAD_B64');
    const closeInfo = await termClosed;
    expect(closeInfo.code).toBe(TERMINAL_LOST_CLOSE_CODE);
    expect(closeInfo.reason).toBe('invalid_base64');
    expect(workerCloseReceived).toMatchObject({
      type: 'terminal.close',
      code: TERMINAL_LOST_CLOSE_CODE,
      reason: 'invalid_base64',
    });

    // 3. Open second terminal and drop worker WSS -> upstream terminal closed with 4003
    const termWs2 = new WebSocket(
      `${wsProxyOrigin}/internal/managed-runtime/v3/terminal?terminalId=term-43`,
      {
        headers: {
          Authorization: 'Bearer lease-secret-term-1',
          'X-Qwen-Managed-Lease-Id': 'lease-term-1',
          'X-Qwen-Managed-Lease-Epoch': '1',
        },
      },
    );
    await new Promise<void>((resolve, reject) => {
      termWs2.once('error', reject);
      termWs2.once('open', () => resolve());
    });
    const term2Closed = new Promise<{ code: number; reason: string }>(
      (resolve) => {
        termWs2.on('close', (code, reasonBuf) => {
          resolve({ code, reason: reasonBuf.toString('utf8') });
        });
      },
    );
    await worker.close();
    const dropClose = await term2Closed;
    expect(dropClose.code).toBe(TERMINAL_LOST_CLOSE_CODE);
  });

  it('enforces cross-actor 404 isolation, body size & JSON guards, and SQLite persistence across gateway restart', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'worker-gateway-restart-'),
    );
    activeCleanups.push(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const dbPath = path.join(tmpDir, 'state.db');

    let gateway: WorkerGatewayInstance = await createWorkerGateway({
      dbPath,
      providerToken: 'persist-prov-secret',
    });
    const proxyPort = gateway.proxyPort;
    let gatewayClosed = false;
    activeCleanups.push(async () => {
      if (!gatewayClosed) {
        await gateway.close();
      }
    });

    // 1. Body limit & malformed JSON guards on public worker endpoints
    const oversized = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      { displayName: 'x'.repeat(20 * 1024) },
    );
    expect(oversized.status).toBe(413);

    const malformed = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      '{not-valid-json',
    );
    expect(malformed.status).toBe(400);
    expect((malformed.json['error'] as Record<string, unknown>)['code']).toBe(
      'invalid_json',
    );

    // 2. Alice enrolls a node and registers a workspace
    const enr = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'Alice Box' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enr.json['enrollmentToken'],
        platform: 'linux',
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    const realRoot = '/home/alice/my repo';
    const workerHandler = (req: Record<string, unknown>) => {
      const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
        string,
        unknown
      >;
      if (req['kind'] === 'REGISTER_STORAGE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allowed: true, canonicalRoot: realRoot }),
        };
      }
      if (req['kind'] === 'PROVISION') {
        const boot = bodyObj['boot'] as Record<string, unknown>;
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'ready',
            version: 2,
            managedContext: 'managed-context/1',
            runtimeInstanceId: boot['runtimeInstanceId'],
            runtimeIncarnation: boot['runtimeIncarnation'],
            leaseId: boot['leaseId'],
            epoch: boot['epoch'],
            url: 'http://127.0.0.1:42000',
          }),
        };
      }
      if (req['kind'] === 'OBSERVE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: 'alive',
            runtimeInstanceId: bodyObj['runtimeInstanceId'],
            runtimeIncarnation: bodyObj['runtimeIncarnation'],
          }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          afterRestart: true,
          mountRoot: bodyObj['mountRoot'],
        }),
      };
    };

    const w1 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'persist-conn-1',
      onRequest: workerHandler,
    });

    const wsRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/workspaces`,
      { path: realRoot, displayName: 'Alice Repo' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    expect(wsRes.status).toBe(200);
    const workspaceId = String(wsRes.json['workspaceId']);
    const virtualMountRoot = String(wsRes.json['virtualMountRoot']);
    const physicalKey = String(wsRes.json['physicalKey']);

    // 3. Cross-actor and cross-tenant isolation: all folded to 404 (or empty list)
    for (const outsider of [
      actorHeaders('tenant-1', 'actor-bob'),
      actorHeaders('tenant-2', 'actor-alice'),
    ]) {
      const listRes = await fetch(
        `${gateway.publicUrl}/v1/personal-workers/nodes`,
        { headers: outsider },
      );
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as { nodes: unknown[] }).nodes).toEqual(
        [],
      );

      const getRes = await fetch(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}`,
        { headers: outsider },
      );
      expect(getRes.status).toBe(404);

      const patchRes = await fetch(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}`,
        {
          method: 'PATCH',
          headers: { ...outsider, 'Content-Type': 'application/json' },
          body: JSON.stringify({ displayName: 'Hijacked' }),
        },
      );
      expect(patchRes.status).toBe(404);

      const revokeRes = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/revoke`,
        {},
        outsider,
      );
      expect(revokeRes.status).toBe(404);

      const rotateRes = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/rotate-token`,
        {},
        outsider,
      );
      expect(rotateRes.status).toBe(404);

      const probeRes = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/probe-directory`,
        { path: realRoot },
        outsider,
      );
      expect(probeRes.status).toBe(404);

      const wsGetRes = await fetch(
        `${gateway.publicUrl}/v1/personal-workers/workspaces/${workspaceId}`,
        { headers: outsider },
      );
      expect(wsGetRes.status).toBe(404);
    }

    // 4. Provision a lease before restart
    const provRes = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-1',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'persist-handle-1',
        leaseId: 'lease-persist-1',
        leaseToken: 'lease-secret-persist-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-persist-1',
        runtimeIncarnation: 'inc-persist-1',
        provisionRequestId: 'prov-persist-1',
      }),
      { Authorization: 'Bearer persist-prov-secret' },
    );
    expect(provRes.status).toBe(200);

    // 5. Shut down gateway #1 and start gateway #2 from the same SQLite DB & proxyPort
    await w1.close();
    await gateway.close();
    gatewayClosed = true;

    gateway = await createWorkerGateway({
      dbPath,
      providerToken: 'persist-prov-secret',
      proxyPort,
    });
    gatewayClosed = false;

    const w2 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'persist-conn-2',
      onRequest: workerHandler,
    });
    activeCleanups.push(() => w2.close());

    const reattachAfterRestart = await postJson(
      `${gateway.providerUrl}/reattach`,
      {
        protocolVersion: 1,
        handle: 'persist-handle-1',
        endpoint: gateway.proxyOrigin,
      },
      { Authorization: 'Bearer persist-prov-secret' },
    );
    expect(reattachAfterRestart.status).toBe(200);
    expect(reattachAfterRestart.json['state']).toBe('RUNNING');
    expect(reattachAfterRestart.json['endpoint']).toBe(gateway.proxyOrigin);

    const attestAfterRestart = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
      { protocolVersion: 3, mountRoot: virtualMountRoot },
      {
        Authorization: 'Bearer lease-secret-persist-1',
        'X-Qwen-Managed-Lease-Id': 'lease-persist-1',
        'X-Qwen-Managed-Lease-Epoch': '1',
      },
    );
    expect(attestAfterRestart.status).toBe(200);
    expect(attestAfterRestart.json).toEqual({
      afterRestart: true,
      mountRoot: virtualMountRoot,
    });
  });

  it('guards aborted long-poll waiters, offline fast-fail 503, handle conflicts 409, and malformed worker replies', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'guard-prov-secret',
    });
    activeCleanups.push(() => gateway.close());

    const enr = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'Guard Box' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enr.json['enrollmentToken'],
        platform: 'linux',
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    const offlineProbe = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/probe-directory`,
      { path: '/tmp/repo' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    expect(offlineProbe.status).toBe(503);

    let returnBadStatus = false;
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'guard-ws-1',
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
              canonicalRoot: '/tmp/guard-repo',
            }),
          };
        }
        if (req['kind'] === 'PROVISION') {
          const boot = bodyObj['boot'] as Record<string, unknown>;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: boot['runtimeInstanceId'],
              runtimeIncarnation: boot['runtimeIncarnation'],
              leaseId: boot['leaseId'],
              epoch: boot['epoch'],
              url: 'http://127.0.0.1:42111',
            }),
          };
        }
        if (returnBadStatus) {
          return {
            status: 9999,
            headers: {
              'bad header\r\n': 'x',
              'content-type': 'application/json',
            },
            body: '{}',
          };
        }
        return {
          status: 200,
          headers: {
            'bad header': 'ignored',
            'x-good-header': 'preserved',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ ok: true }),
        };
      },
    });
    activeCleanups.push(() => worker.close());

    const wsRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/workspaces`,
      { path: '/tmp/guard-repo' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const workspaceId = String(wsRes.json['workspaceId']);
    const virtualMountRoot = String(wsRes.json['virtualMountRoot']);
    const physicalKey = String(wsRes.json['physicalKey']);

    const prov1 = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-1',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'shared-handle-1',
        leaseId: 'lease-guard-1',
        leaseToken: 'lease-secret-guard-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-guard-1',
        runtimeIncarnation: 'inc-guard-1',
        provisionRequestId: 'prov-guard-1',
      }),
      { Authorization: 'Bearer guard-prov-secret' },
    );
    expect(prov1.status).toBe(200);

    const provConflict = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-1',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'shared-handle-1',
        leaseId: 'lease-guard-2',
        leaseToken: 'lease-secret-guard-2',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-guard-2',
        runtimeIncarnation: 'inc-guard-2',
        provisionRequestId: 'prov-guard-2',
      }),
      { Authorization: 'Bearer guard-prov-secret' },
    );
    expect(provConflict.status).toBe(409);

    const leaseHeaders = {
      Authorization: 'Bearer lease-secret-guard-1',
      'X-Qwen-Managed-Lease-Id': 'lease-guard-1',
      'X-Qwen-Managed-Lease-Epoch': '1',
    };

    const cleanHeadersRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/status`,
      {},
      leaseHeaders,
    );
    expect(cleanHeadersRes.status).toBe(200);
    expect(cleanHeadersRes.headers.get('x-good-header')).toBe('preserved');

    returnBadStatus = true;
    const badStatusRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/status`,
      {},
      leaseHeaders,
    );
    expect(badStatusRes.status).toBe(502);
    returnBadStatus = false;

    await worker.close();
    const abortCtrl = new AbortController();
    const abortedPoll = fetch(`${gateway.publicUrl}/v1/worker/v1/poll`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        connectionId: 'aborted-poll-conn',
        waitMillis: 5000,
      }),
      signal: abortCtrl.signal,
    }).catch(() => undefined);

    await new Promise((r) => setTimeout(r, 40));
    abortCtrl.abort();
    await abortedPoll;
    await new Promise((r) => setTimeout(r, 40));

    const pendingProxyPromise = postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/execute`,
      { cmd: 'echo ok' },
      leaseHeaders,
    );
    await new Promise((r) => setTimeout(r, 20));

    const livePoll = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      { connectionId: 'live-poll-conn', waitMillis: 1000 },
      { Authorization: `Bearer ${deviceToken}` },
    );
    expect(livePoll.status).toBe(200);
    const liveReqs = livePoll.json['requests'] as Array<
      Record<string, unknown>
    >;
    expect(liveReqs).toHaveLength(1);

    await postJson(
      `${gateway.publicUrl}/v1/worker/v1/requests/${String(liveReqs[0]!['requestId'])}:reply`,
      {
        connectionId: 'live-poll-conn',
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recovered: true }),
      },
      { Authorization: `Bearer ${deviceToken}` },
    );

    const recoveredRes = await pendingProxyPromise;
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.json).toEqual({ recovered: true });
  });
});
