/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeDaemonDiscovery } from '../serve/daemon-discovery.js';
import {
  runDaemonPoolBind,
  runDaemonPoolList,
  runDaemonPoolSelect,
  runDaemonPoolUnbind,
} from './daemon-pool.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function createDiscoveryFixture() {
  const discoveryDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-daemon-pool-test-'),
  );
  tempDirs.push(discoveryDir);
  const startedAt = '2026-12-20T10:00:00.000Z';
  writeDaemonDiscovery(
    {
      v: 1,
      pid: 4242,
      port: 4177,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4177',
      workspaces: ['/tmp/ws'],
      startupWorkspaces: ['/tmp/ws'],
      primaryWorkspace: '/tmp/ws',
      startedAt,
      auth: 'bearer',
    },
    discoveryDir,
  );
  return {
    discoveryDir,
    isAlive: (pid: number) => pid === 4242,
    pidNamespace: () => undefined,
    processStartedAt: () => Date.parse(startedAt),
    identityVerified: () => true,
    readToken: () => 'secret-token',
  };
}

describe('qwen daemon pool helpers', () => {
  it('calls bind, list, select, and unbind endpoints with bearer auth', async () => {
    const deps = await createDiscoveryFixture();
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith('/workspace-pools/bind')) {
          return new Response(
            JSON.stringify({
              tenantId: 't1',
              poolWorkspaceId: 'ws-pool',
              memberId: 'pm_1',
              nodeId: 'build-01',
              memberWorkspaceId: 'ws-b1',
              repoUrl: 'https://example.com/repo.git',
              mirrorState: 'READY',
              priorityWeight: 200,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/workspace-pools/query')) {
          return new Response(
            JSON.stringify({
              poolWorkspaceId: 'ws-pool',
              data: [
                {
                  tenantId: 't1',
                  poolWorkspaceId: 'ws-pool',
                  memberId: 'pm_1',
                  nodeId: 'build-01',
                  memberWorkspaceId: 'ws-b1',
                  mirrorState: 'READY',
                  priorityWeight: 200,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/workspace-pools/select')) {
          return new Response(
            JSON.stringify({
              poolWorkspaceId: 'ws-pool',
              selectedNodeId: 'build-01',
              selectedWorkspaceId: 'ws-b1',
              score: 0.96,
              candidates: [
                {
                  nodeId: 'build-01',
                  memberWorkspaceId: 'ws-b1',
                  eligible: true,
                  score: 0.96,
                  activeSessions: 0,
                  maxSessions: 16,
                  activeTurns: 0,
                  maxConcurrentTurns: 8,
                  priorityWeight: 200,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            poolWorkspaceId: 'ws-pool',
            nodeId: 'build-01',
            unbound: true,
          }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;

    const bound = await runDaemonPoolBind(
      {
        poolWorkspaceId: 'ws-pool',
        node: 'build-01',
        workspace: 'ws-b1',
        'repo-url': 'https://example.com/repo.git',
        weight: 200,
      },
      { ...deps, fetchImpl },
    );
    expect(bound.nodeId).toBe('build-01');

    const page = await runDaemonPoolList(
      { poolWorkspaceId: 'ws-pool' },
      { ...deps, fetchImpl },
    );
    expect(page.data).toHaveLength(1);

    const decision = await runDaemonPoolSelect(
      { poolWorkspaceId: 'ws-pool' },
      { ...deps, fetchImpl },
    );
    expect(decision.selectedNodeId).toBe('build-01');

    const unbound = await runDaemonPoolUnbind(
      { poolWorkspaceId: 'ws-pool', node: 'build-01' },
      { ...deps, fetchImpl },
    );
    expect(unbound.unbound).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:4177/api/agent/web-shell/v1/workspace-pools/bind',
      'http://127.0.0.1:4177/api/agent/web-shell/v1/workspace-pools/query',
      'http://127.0.0.1:4177/api/agent/web-shell/v1/workspace-pools/select',
      'http://127.0.0.1:4177/api/agent/web-shell/v1/workspace-pools/unbind',
    ]);
  });

  it('surfaces 503 compute_node_capacity_exhausted cleanly', async () => {
    const deps = await createDiscoveryFixture();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'compute_node_capacity_exhausted',
              message: 'No compute node has available capacity.',
            },
          }),
          { status: 503 },
        ),
    ) as unknown as typeof fetch;

    await expect(
      runDaemonPoolSelect(
        { poolWorkspaceId: 'ws-pool' },
        { ...deps, fetchImpl },
      ),
    ).rejects.toMatchObject({
      code: 'compute_node_capacity_exhausted',
      status: 503,
    });
  });
});
