/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createWorkerGateway } from './index.js';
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

describe('Worker Gateway guard & regression pins', () => {
  it('fails closed when publicHost is non-loopback and managementToken is unset', async () => {
    for (const host of ['0.0.0.0', '::', '10.0.0.5', 'gw.example.com']) {
      await expect(
        createWorkerGateway({
          dbPath: ':memory:',
          providerToken: 'prov-secret',
          publicHost: host,
          sweepIntervalMs: 0,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_config' });
    }

    // Loopback bindings remain permitted without managementToken for local dev/tests.
    const localGw = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret',
      publicHost: '127.0.0.1',
      sweepIntervalMs: 0,
    });
    cleanups.push(() => localGw.close());
    expect(localGw.publicPort).toBeGreaterThan(0);
  });

  it('enforces wire-level guards for UNC canonical roots, non-canonical/deep reserved call IDs, __proto__ handles, strict observe identity, location stripping, default no-store, and STOPPED-lease fencing', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    const tok = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'GuardBox' },
      actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: tok.json['enrollmentToken'],
        protocolVersion: 1,
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    let registerCanonicalRoot = '//attacker/share';
    let observeReply: Record<string, unknown> = { state: 'alive' };
    const seenProxyPaths: string[] = [];

    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'guard-conn-1',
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
              canonicalRoot: registerCanonicalRoot,
            }),
          };
        }
        if (req['kind'] === 'PROVISION') {
          const bootObj = bodyObj['boot'] as Record<string, unknown>;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: bootObj['runtimeInstanceId'],
              runtimeIncarnation: bootObj['runtimeIncarnation'],
              leaseId: bootObj['leaseId'],
              epoch: bootObj['epoch'],
            }),
          };
        }
        if (req['kind'] === 'OBSERVE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(observeReply),
          };
        }
        seenProxyPaths.push(String(req['path']));
        if (
          req['path'] ===
          '/internal/managed-runtime/v2/publication:stop-drained'
        ) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ protocolVersion: 2, state: 'drained' }),
          };
        }
        return {
          status: 201,
          headers: {
            'content-type': 'application/json',
            location: 'https://evil.example/redirect',
          },
          body: JSON.stringify({ ok: true }),
        };
      },
    });
    cleanups.push(() => worker.close());

    // Hostile canonical roots returned by worker are rejected with 502.
    for (const badRoot of [
      '//attacker/share',
      '/\\attacker\\share',
      '\\\\attacker\\share',
      '/home/alice/../etc',
    ]) {
      registerCanonicalRoot = badRoot;
      const badWs = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/workspaces`,
        { nodeId, path: '/home/alice/repo' },
        actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
      );
      expect(badWs.status).toBe(502);
    }

    // Valid canonical root registers cleanly.
    registerCanonicalRoot = '/home/alice/repo';
    const wsReg = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces`,
      { nodeId, path: '/home/alice/repo', displayName: 'GuardRepo' },
      actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
    );
    expect(wsReg.status).toBe(200);
    const workspaceId = String(wsReg.json['workspaceId']);
    const virtualMountRoot = String(wsReg.json['virtualMountRoot']);
    const physicalKey = String(wsReg.json['physicalKey']);

    // Provision handle A and verify __proto__ handle does not collide with it.
    const handleA = { requestId: 'proto-probe' };
    const provA = await postJson(
      `${gateway.providerUrl}/provision`,
      {
        ...buildJavaProvisionBody({
          tenantId: 'tenant-g',
          workspaceId,
          virtualMountRoot,
          physicalKey,
          handle: 'placeholder',
          leaseId: 'lease-proto-a',
          leaseToken: 'lease-tok-proto-a',
          leaseEpoch: 1,
          runtimeInstanceId: 'rt-proto-a',
          runtimeIncarnation: 'inc-proto-a',
          provisionRequestId: 'prov-proto-a',
        }),
        handle: handleA,
      },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(provA.status).toBe(200);

    const rawProtoObserve = await fetch(`${gateway.providerUrl}/observe`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer java-provider-secret',
      },
      body: '{"protocolVersion":1,"handle":{"__proto__":{"polluted":true},"requestId":"proto-probe"}}',
    });
    expect(rawProtoObserve.status).toBe(200);
    expect((await rawProtoObserve.json())['state']).toBe('GONE');

    // Provisioning a distinct lease with the __proto__ handle succeeds without 409 handle_conflict.
    const rawProtoProvision = await fetch(`${gateway.providerUrl}/provision`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer java-provider-secret',
      },
      body: JSON.stringify({
        ...buildJavaProvisionBody({
          tenantId: 'tenant-g',
          workspaceId,
          virtualMountRoot,
          physicalKey,
          handle: 'placeholder',
          leaseId: 'lease-proto-b',
          leaseToken: 'lease-tok-proto-b',
          leaseEpoch: 1,
          runtimeInstanceId: 'rt-proto-b',
          runtimeIncarnation: 'inc-proto-b',
          provisionRequestId: 'prov-proto-b',
        }),
      }).replace(
        '"handle":"placeholder"',
        '"handle":{"__proto__":{"polluted":true},"requestId":"proto-probe"}',
      ),
    });
    expect(rawProtoProvision.status).toBe(200);

    // Percent-encoded, double-slash, dot-segment, and deeply nested (depth 12) reserved call IDs are blocked.
    const leaseHeaders = {
      Authorization: 'Bearer lease-tok-proto-a',
      'X-Qwen-Managed-Lease-Id': 'lease-proto-a',
      'X-Qwen-Managed-Lease-Epoch': '1',
    };
    let deepPayload: Record<string, unknown> = {
      executionCallId: '  terminal-attach:deep-wire',
    };
    for (let i = 0; i < 12; i++) {
      deepPayload = { layer: deepPayload };
    }
    for (const [route, payload] of [
      [
        '/internal/managed-runtime/v3/%65xecute',
        { executionCallId: 'terminal-attach:encoded' },
      ],
      [
        '/internal/managed-runtime/v3//execute',
        { executionCallId: 'terminal-attach:dbl' },
      ],
      [
        '/internal/managed-runtime/v3/foo/../execute',
        { executionCallId: 'terminal-attach:dotdot' },
      ],
      ['/internal/managed-runtime/v3/execute', deepPayload],
    ] as const) {
      const blocked = await postJson(
        `${gateway.proxyOrigin}${route}`,
        payload,
        leaseHeaders,
      );
      expect(blocked.status).toBe(400);
      expect((blocked.json['error'] as Record<string, unknown>)['code']).toBe(
        'reserved_execution_call_id',
      );
    }
    expect(seenProxyPaths).toEqual([]);

    // Non-3xx response strips `location` and defaults `Cache-Control: no-store`.
    const normalRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-clean-1' },
      leaseHeaders,
    );
    expect(normalRes.status).toBe(201);
    expect(normalRes.headers.get('location')).toBeNull();
    expect(normalRes.headers.get('cache-control')).toBe('no-store');

    // `observe` fails closed to GONE when worker returns `alive` without runtime identity.
    observeReply = { state: 'alive' };
    const obsMissingId = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: handleA },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(obsMissingId.status).toBe(200);
    expect(obsMissingId.json['state']).toBe('GONE');

    // Lease B: drained stop fences subsequent proxy requests with 403 lease_fenced.
    const leaseBHeaders = {
      Authorization: 'Bearer lease-tok-proto-b',
      'X-Qwen-Managed-Lease-Id': 'lease-proto-b',
      'X-Qwen-Managed-Lease-Epoch': '1',
    };
    const drained = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:stop-drained`,
      { protocolVersion: 2, channel: 'all' },
      leaseBHeaders,
    );
    expect(drained.status).toBe(200);
    const fencedAfterStop = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'after-stop' },
      leaseBHeaders,
    );
    expect(fencedAfterStop.status).toBe(403);
    expect(
      (fencedAfterStop.json['error'] as Record<string, unknown>)['code'],
    ).toBe('lease_fenced');
  });
});
