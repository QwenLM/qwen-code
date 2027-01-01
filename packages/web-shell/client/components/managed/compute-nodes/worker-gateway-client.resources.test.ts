/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { createWorkerGatewayClient } from './worker-gateway-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

it('maps only valid resource fields, including zero space, on nodes and directories', async () => {
  const valid = {
    arch: 'arm64',
    cpuCount: 8,
    cpuPercent: 0,
    totalMemoryBytes: 8192,
    availableMemoryBytes: 0,
    singleRootFreeBytes: 0,
    sampledAt: new Date().toISOString(),
  };
  const directory = {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: '/work',
    diskFreeBytes: 0,
  };
  const client = createWorkerGatewayClient({
    request: async () =>
      jsonResponse({
        nodes: [
          { nodeId: 'one', resources: { ...valid, extra: 'drop' } },
          {
            nodeId: 'two',
            resources: {
              arch: 'arm64',
              cpuCount: 0,
              cpuPercent: 101,
              totalMemoryBytes: 1,
              availableMemoryBytes: 2,
              singleRootFreeBytes: -1,
              sampledAt: 'invalid',
            },
          },
          { nodeId: 'legacy' },
        ],
        ...directory,
        directories: [],
      }),
  });
  const { nodes } = await client.listNodes();
  expect(nodes.map((n) => n.resources)).toEqual([
    valid,
    { arch: 'arm64', totalMemoryBytes: 1 },
    undefined,
  ]);
  expect(await client.probeDirectory('one', '/work')).toEqual(directory);
  expect(await client.listDirectory('one', '/work')).toEqual({
    ...directory,
    directories: [],
    truncated: false,
  });
});

it('drops disk space from contradictory probes and rejects non-object payloads', async () => {
  const probe = async (patch: Record<string, unknown>) => {
    const client = createWorkerGatewayClient({
      request: async () =>
        jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/work',
          diskFreeBytes: 42,
          ...patch,
        }),
    });
    return client.probeDirectory('one', '/work');
  };
  expect(await probe({ allowed: false })).not.toHaveProperty('diskFreeBytes');
  expect(await probe({ exists: false })).not.toHaveProperty('diskFreeBytes');
  expect(await probe({ isDirectory: false })).not.toHaveProperty(
    'diskFreeBytes',
  );
  expect(await probe({ diskFreeBytes: -1 })).not.toHaveProperty(
    'diskFreeBytes',
  );
  const malformed = createWorkerGatewayClient({
    request: async () => jsonResponse([1, 2]),
  });
  await expect(malformed.probeDirectory('one', '/work')).rejects.toMatchObject({
    status: 502,
  });
});
