/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { buildConfigFromEnv } from './cli.js';
import { isLoopbackHost } from './http-utils.js';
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
  it('fails closed when publicHost is non-loopback and managementToken is unset or whitespace, while permitting loopback variants', async () => {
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
    await expect(
      createWorkerGateway({
        dbPath: ':memory:',
        providerToken: 'prov-secret',
        publicHost: '0.0.0.0',
        managementToken: '   ',
        sweepIntervalMs: 0,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_config' });

    // Loopback classification covers IPv4 127/8, localhost (case-insensitive), and IPv6 ::1 / [::1].
    for (const loopback of [
      '127.0.0.1',
      ' 127.0.0.1 ',
      '127.255.0.1',
      'localhost',
      'LOCALHOST',
      '::1',
      '[::1]',
    ]) {
      expect(isLoopbackHost(loopback)).toBe(true);
    }
    for (const nonLoopback of ['0.0.0.0', '::', '10.0.0.5', '127.999.0.1']) {
      expect(isLoopbackHost(nonLoopback)).toBe(false);
    }

    // Loopback bindings remain permitted without managementToken (IPv4 & localhost safe on IPv4-only CI).
    for (const loopbackHost of ['127.0.0.1', ' 127.0.0.1 ', 'localhost']) {
      const localGw = await createWorkerGateway({
        dbPath: ':memory:',
        providerToken: 'prov-secret',
        publicHost: loopbackHost,
        sweepIntervalMs: 0,
      });
      cleanups.push(() => localGw.close());
      expect(localGw.publicPort).toBeGreaterThan(0);
    }

    // Half-configured Java Workspace API env fails closed instead of silently skipping registration.
    expect(() =>
      buildConfigFromEnv({
        WORKER_GATEWAY_PROVIDER_TOKEN: 'prov-secret',
        WORKER_GATEWAY_JAVA_API_URL: 'http://127.0.0.1:8080',
      }),
    ).toThrow(/WORKER_GATEWAY_JAVA_API_URL/);
    expect(() =>
      buildConfigFromEnv({
        WORKER_GATEWAY_PROVIDER_TOKEN: 'prov-secret',
        WORKER_GATEWAY_JAVA_OPERATOR_TOKEN: 'op-secret',
      }),
    ).toThrow(/WORKER_GATEWAY_JAVA_OPERATOR_TOKEN/);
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
    let registerStatus: unknown = 200;
    let observeReply: Record<string, unknown> = { state: 'alive' };
    let observeStatus: unknown = 200;
    let provisionStatus: unknown = 200;
    let probeStatus: unknown = 200;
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
            ...(registerStatus !== undefined ? { status: registerStatus } : {}),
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
            ...(provisionStatus !== undefined
              ? { status: provisionStatus }
              : {}),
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
            ...(observeStatus !== undefined ? { status: observeStatus } : {}),
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(observeReply),
          };
        }
        if (req['kind'] === 'PROBE_DIR') {
          return {
            ...(probeStatus !== undefined ? { status: probeStatus } : {}),
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              allowed: true,
              exists: true,
              canonicalPath: '/home/alice/repo',
            }),
          };
        }
        seenProxyPaths.push(String(req['path']));
        if (req['path'] === '/internal/managed-runtime/v3/no-status-proxy') {
          return {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ok: true }),
          };
        }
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
            'x-oversized': 'a'.repeat(10 * 1024),
          },
          body: JSON.stringify({ ok: true }),
        };
      },
    });
    cleanups.push(() => worker.close());

    // /v1/worker/v1/poll rejects missing, oversized, or control-char connectionId with 400.
    for (const badConnId of ['', 'a'.repeat(65), 'bad\nid']) {
      const badPoll = await postJson(
        `${gateway.publicUrl}/v1/worker/v1/poll`,
        { connectionId: badConnId, waitMillis: 0 },
        { Authorization: `Bearer ${deviceToken}` },
      );
      expect(badPoll.status).toBe(400);
      expect((badPoll.json['error'] as Record<string, unknown>)['code']).toBe(
        'invalid_connection_id',
      );
    }

    // Use a valid canonical root so these assertions fail purely on the worker status code.
    registerCanonicalRoot = '/home/alice/repo';
    // Missing, non-integer, 3xx, or out-of-range worker reply statuses fail closed to 502 instead of 200 or writeHead crash.
    for (const badStatus of [undefined, 'bad', 302, 999, 600, 400.5]) {
      registerStatus = badStatus;
      const clampedRes = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/workspaces`,
        { nodeId, path: '/home/alice/repo' },
        actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
      );
      expect(clampedRes.status).toBe(502);
    }
    registerStatus = 200;

    // Valid worker error statuses (404/503) are preserved rather than collapsed to 502.
    for (const validErrorStatus of [404, 503]) {
      registerStatus = validErrorStatus;
      const preservedErr = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/workspaces`,
        { nodeId, path: '/home/alice/repo' },
        actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
      );
      expect(preservedErr.status).toBe(validErrorStatus);
      expect(
        (preservedErr.json['error'] as Record<string, unknown>)['code'],
      ).toBe('personal_worker_register_failed');
    }
    registerStatus = 200;

    // Non-2xx PROBE_DIR replies fail closed with 502 personal_worker_probe_failed;
    // 302 exercises the clamp fallback rather than a preserved error status.
    for (const badProbeStatus of [502, 302]) {
      probeStatus = badProbeStatus;
      const badProbe = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/probe-directory`,
        { path: '/home/alice/repo' },
        actorHeaders('tenant-g', 'alice', 'mgmt-secret'),
      );
      expect(badProbe.status).toBe(502);
      expect((badProbe.json['error'] as Record<string, unknown>)['code']).toBe(
        'personal_worker_probe_failed',
      );
    }
    probeStatus = 200;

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
    // Missing, non-2xx, or out-of-range worker provision statuses fail closed;
    // 999 exercises the provision-specific 503 fallback rather than the 502 fallback.
    for (const [badProvisionStatus, expectedStatus] of [
      [undefined, 502],
      [502, 502],
      [999, 503],
    ] as const) {
      provisionStatus = badProvisionStatus;
      const provFailed = await postJson(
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
      expect(provFailed.status).toBe(expectedStatus);
      expect(
        (provFailed.json['error'] as Record<string, unknown>)['code'],
      ).toBe('personal_worker_provision_failed');
    }
    provisionStatus = 200;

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
      [
        '/internal/managed-runtime/v3%5Cexecute',
        { executionCallId: 'terminal-attach:backslash' },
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

    // Non-3xx response strips `location`, drops oversized headers, and defaults `Cache-Control: no-store`.
    const normalRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-clean-1' },
      leaseHeaders,
    );
    expect(normalRes.status).toBe(201);
    expect(normalRes.headers.get('location')).toBeNull();
    expect(normalRes.headers.get('x-oversized')).toBeNull();
    expect(normalRes.headers.get('cache-control')).toBe('no-store');

    // Proxy path fails closed to 502 when the worker omits a reply status.
    const leaseBHeaders = {
      Authorization: 'Bearer lease-tok-proto-b',
      'X-Qwen-Managed-Lease-Id': 'lease-proto-b',
      'X-Qwen-Managed-Lease-Epoch': '1',
    };
    const proxyMissingStatus = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/no-status-proxy`,
      {},
      leaseBHeaders,
    );
    expect(proxyMissingStatus.status).toBe(502);

    // `observe` fails closed to UNKNOWN when worker omits a reply status, and to GONE on non-2xx or missing identity.
    observeStatus = undefined;
    observeReply = {
      state: 'alive',
      runtimeInstanceId: 'rt-proto-a',
      runtimeIncarnation: 'inc-proto-a',
    };
    const obsMissingStatus = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: handleA },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(obsMissingStatus.status).toBe(200);
    expect(obsMissingStatus.json['state']).toBe('UNKNOWN');

    observeStatus = 502;
    const obsNon2xx = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: handleA },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(obsNon2xx.status).toBe(200);
    expect(obsNon2xx.json['state']).toBe('UNKNOWN');

    observeStatus = 200;
    observeReply = { state: 'alive' };
    const obsMissingId = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: handleA },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(obsMissingId.status).toBe(200);
    expect(obsMissingId.json['state']).toBe('GONE');

    // Lease B: drained stop fences subsequent proxy requests with 403 lease_fenced.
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
