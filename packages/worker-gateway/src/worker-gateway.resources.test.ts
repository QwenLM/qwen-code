/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { createWorkerGateway } from './gateway-server.js';
import {
  actorHeaders,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  let now = Date.now();
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'test',
    now: () => now,
  });
  cleanups.push(() => gateway.close());
  const { workerService, publicUrl } = gateway;
  const { nodeId, deviceToken } = workerService.enrollWithToken(
    workerService.createEnrollmentToken('tenant', 'actor'),
  );
  const headers = actorHeaders('tenant', 'actor');
  const url = `${publicUrl}/v1/personal-workers/nodes/${nodeId}`;
  const node = async () => {
    const res = await fetch(url, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  return {
    publicUrl,
    deviceToken,
    node,
    url,
    headers,
    sampledAt: () => new Date(now).toISOString(),
    advance: (ms = 1000) => {
      now += ms;
    },
  };
}

it('timestamps WS hello and replaces the snapshot on heartbeat, ignoring untrusted fields and multi-root estimates', async () => {
  const { publicUrl, deviceToken, node, sampledAt, advance } = await setup();
  const connectionId = 'stream';
  const worker = await connectSimulatedWorker({
    publicUrl,
    deviceToken,
    connectionId,
    resources: {
      arch: 'arm64',
      cpuCount: 8,
      cpuPercent: 18.5,
      totalMemoryBytes: 4096,
      availableMemoryBytes: 0,
      singleRootFreeBytes: 99,
      sampledAt: 'future',
      extra: true,
    },
  });
  cleanups.push(() => worker.close());
  expect((await node())['resources']).toEqual({
    arch: 'arm64',
    cpuCount: 8,
    cpuPercent: 18.5,
    totalMemoryBytes: 4096,
    availableMemoryBytes: 0,
    sampledAt: sampledAt(),
  });
  advance();
  const ack = once(worker.ws, 'message');
  worker.sendFrame({
    type: 'heartbeat',
    connectionId,
    allowedRoots: ['/tmp'],
    resources: { cpuPercent: 100, singleRootFreeBytes: 0 },
  });
  await ack;
  expect((await node())['resources']).toEqual({
    cpuPercent: 100,
    singleRootFreeBytes: 0,
    sampledAt: sampledAt(),
  });
});

it('accepts malformed and legacy polls without carrying stale fields across polls or credential rotation', async () => {
  const { publicUrl, deviceToken, node, headers, url, sampledAt, advance } =
    await setup();
  const poll = async (resources?: unknown) => {
    const response = await postJson(
      `${publicUrl}/v1/worker/v1/poll`,
      {
        connectionId: 'poll',
        waitMillis: 0,
        allowedRoots: ['/tmp'],
        resources,
      },
      { Authorization: `Bearer ${deviceToken}` },
    );
    expect(response.status).toBe(200);
    return node();
  };
  expect(
    (
      await poll({
        arch: 'bad\narch',
        cpuCount: 1.5,
        cpuPercent: 101,
        totalMemoryBytes: 1024,
        availableMemoryBytes: 2048,
        singleRootFreeBytes: Number.MAX_SAFE_INTEGER + 1,
      })
    )['resources'],
  ).toEqual({ totalMemoryBytes: 1024, sampledAt: sampledAt() });
  expect(await poll()).not.toHaveProperty('resources');
  expect(
    await poll({
      arch: 'wasm32',
      cpuCount: '4',
      cpuPercent: -1,
      totalMemoryBytes: 0,
      availableMemoryBytes: -2,
      singleRootFreeBytes: 1.5,
    }),
  ).not.toHaveProperty('resources');
  const bounded = (
    await poll({ arch: 'x64', cpuCount: 65537, singleRootFreeBytes: -1 })
  )['resources'];
  expect(bounded).toMatchObject({ arch: 'x64', sampledAt: sampledAt() });
  expect(bounded).not.toHaveProperty('cpuCount');
  expect(bounded).not.toHaveProperty('singleRootFreeBytes');
  expect(await poll([])).not.toHaveProperty('resources');
  const lastSample = { arch: 'x64', cpuPercent: 0, sampledAt: sampledAt() };
  expect((await poll({ arch: 'x64', cpuPercent: 0 }))['resources']).toEqual(
    lastSample,
  );
  advance(100_000);
  expect(await node()).toMatchObject({ online: false, resources: lastSample });
  expect((await postJson(`${url}/rotate-token`, {}, headers)).status).toBe(200);
  expect(await node()).not.toHaveProperty('resources');
});

it('forwards only valid disk space for authorized list and probe results', async () => {
  const { publicUrl, deviceToken, url, headers } = await setup();
  const result = {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: '/tmp',
    directories: [],
    truncated: false,
    diskFreeBytes: 0,
  };
  const worker = await connectSimulatedWorker({
    publicUrl,
    deviceToken,
    connectionId: 'disk',
    capabilities: ['files/list-dir/1'],
    onRequest: () => ({
      status: 200,
      headers: {},
      body: JSON.stringify(result),
    }),
  });
  cleanups.push(() => worker.close());
  for (const action of ['list-directory', 'probe-directory']) {
    const request = async (allowed: boolean, diskFreeBytes: number) => {
      Object.assign(result, { allowed, diskFreeBytes });
      const res = await postJson(`${url}/${action}`, { path: '/tmp' }, headers);
      expect(res.status).toBe(200);
      return res.json;
    };
    expect((await request(true, 0))['diskFreeBytes']).toBe(0);
    expect(await request(false, 42)).not.toHaveProperty('diskFreeBytes');
    expect(await request(true, -1)).not.toHaveProperty('diskFreeBytes');
  }
  const probe = async (patch: Record<string, unknown>) => {
    Object.assign(result, { allowed: true, diskFreeBytes: 42 }, patch);
    const res = await postJson(
      `${url}/probe-directory`,
      { path: '/tmp' },
      headers,
    );
    expect(res.status).toBe(200);
    return res.json;
  };
  expect(await probe({ exists: false })).not.toHaveProperty('diskFreeBytes');
  expect(await probe({ exists: true, isDirectory: false })).not.toHaveProperty(
    'diskFreeBytes',
  );
  Object.assign(result, { exists: false, isDirectory: true, allowed: true });
  const contradictoryList = await postJson(
    `${url}/list-directory`,
    { path: '/tmp' },
    headers,
  );
  expect(contradictoryList.status).toBe(502);
});
