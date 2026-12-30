/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import measurements from '../../../../../../scripts/tests/fixtures/runner-resources.json' with { type: 'json' };
import { jsonResponse } from './personal-worker-test-fixtures';
import { createWorkerGatewayClient } from './worker-gateway-client';

describe('worker gateway fleet reports', () => {
  it('discards invalid capacity and TTL but strips only the invalid measurements', async () => {
    const read = async (resources: object, remainingMs = 30_000) => {
      const fleet = {
        enabled: true,
        revision: 'r1',
        remainingMs,
        report: {
          runner: {
            repo: 'org/repo',
            poolId: 'ci',
            labels: ['x64'],
            state: 'draining',
          },
          resources,
        },
      };
      const client = createWorkerGatewayClient({
        request: async () => jsonResponse({ nodes: [{ nodeId: 'ci', fleet }] }),
      });
      return (await client.listNodes()).nodes[0].fleet;
    };
    const { valid } = measurements;
    expect((await read(valid))?.report?.resources).toEqual(valid);
    for (const ttl of [0, 0.5, 30_001, NaN]) {
      expect(await read(valid, ttl)).toEqual({ enabled: true });
    }
    for (const invalid of measurements.invalidCapacity) {
      expect(await read({ ...valid, ...invalid })).toEqual({ enabled: true });
    }
    for (const invalid of measurements.invalidMeasurements) {
      const expected: Record<string, unknown> = { ...valid };
      for (const key of Object.keys(invalid)) {
        delete expected[key];
        if (key.endsWith('MemoryBytes')) {
          delete expected['availableMemoryBytes'];
          delete expected['usedMemoryBytes'];
        }
      }
      const fleet = await read({ ...valid, ...invalid });
      expect(fleet?.report?.resources).toEqual(expected);
      expect(fleet?.enabled).toBe(true);
    }
  });

  it('keeps drain available but discards reports missing runner labels', async () => {
    const client = createWorkerGatewayClient({
      request: async () =>
        jsonResponse({
          nodes: [true, false].map((enabled) => ({
            nodeId: String(enabled),
            fleet: {
              enabled,
              revision: 'r1',
              report: {
                runner: { repo: 'org/repo', poolId: 'ci', state: 'running' },
                resources: {
                  cpuCount: 1,
                  memoryBytes: 1,
                  freeDiskBytes: 0,
                  slots: 1,
                },
              },
            },
          })),
        }),
    });
    const { nodes } = await client.listNodes();
    expect(nodes[0].fleet).toEqual({ enabled: true });
    expect(nodes[1].fleet).toBeUndefined();
  });

  it('discards runner reports that violate gateway identity constraints', async () => {
    const read = async (runner: Record<string, unknown>) => {
      const client = createWorkerGatewayClient({
        request: async () =>
          jsonResponse({
            nodes: [
              {
                nodeId: 'ci',
                fleet: {
                  enabled: true,
                  revision: 'r1',
                  report: {
                    runner: {
                      repo: 'org/repo',
                      poolId: 'ci',
                      labels: ['x64'],
                      state: 'running',
                      ...runner,
                    },
                    resources: {
                      cpuCount: 1,
                      memoryBytes: 1,
                      freeDiskBytes: 0,
                      slots: 1,
                    },
                  },
                },
              },
            ],
          }),
      });
      return (await client.listNodes()).nodes[0].fleet;
    };
    for (const runner of [
      { repo: '' },
      { repo: '../x' },
      { repo: 'org/.' },
      { repo: 'org/..' },
      { repo: 'org/repo/extra' },
      { repo: 'org/repo/..' },
      { poolId: 'bad/pool' },
      { labels: ['a b'] },
      { labels: ['a'.repeat(64)] },
      { labels: Array.from({ length: 101 }, (_, i) => `label-${i}`) },
    ]) {
      expect(await read(runner)).toEqual({ enabled: true });
    }
    const cleaned = await read({});
    expect(cleaned).toEqual({
      enabled: true,
      revision: 'r1',
      report: {
        runner: {
          repo: 'org/repo',
          poolId: 'ci',
          labels: ['x64'],
          state: 'running',
        },
        resources: {
          cpuCount: 1,
          memoryBytes: 1,
          freeDiskBytes: 0,
          slots: 1,
        },
      },
    });
  });

  it('drops disabled fleets whose remainingMs is invalid', async () => {
    const report = {
      runner: {
        repo: 'team/code',
        poolId: 'ci',
        labels: ['x'],
        state: 'running',
      },
      resources: { cpuCount: 1, memoryBytes: 1, freeDiskBytes: 0, slots: 1 },
    };
    const client = createWorkerGatewayClient({
      request: async () =>
        jsonResponse({
          nodes: [0, -1, 30_001, 30_000].map((remainingMs) => ({
            nodeId: `n${remainingMs}`,
            fleet: {
              enabled: false,
              revision: 'r1',
              remainingMs,
              report,
            },
          })),
        }),
    });
    const { nodes } = await client.listNodes();
    expect(nodes.slice(0, 3).map((node) => node.fleet)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(nodes[3].fleet).toMatchObject({
      enabled: false,
      revision: 'r1',
      remainingMs: 30_000,
    });
  });
});
