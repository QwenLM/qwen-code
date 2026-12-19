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
  runDaemonNodeAdd,
  runDaemonNodeList,
  runDaemonNodeProbe,
  runDaemonNodeRemove,
  runDaemonNodeSetStatus,
} from './daemon-node.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function createDiscoveryFixture(): Promise<{
  discoveryDir: string;
  deps: {
    discoveryDir: string;
    isAlive: (pid: number) => boolean;
    pidNamespace: () => string | undefined;
    processStartedAt: (pid: number) => number | undefined;
    identityVerified: () => boolean;
    readToken: () => string;
  };
}> {
  const discoveryDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-daemon-node-test-'),
  );
  tempDirs.push(discoveryDir);
  const startedAt = '2026-12-19T12:00:00.000Z';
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
    deps: {
      discoveryDir,
      isAlive: (pid) => pid === 4242,
      pidNamespace: () => undefined,
      processStartedAt: () => Date.parse(startedAt),
      identityVerified: () => true,
      readToken: () => 'secret-token',
    },
  };
}

describe('qwen daemon node helpers', () => {
  it('auto-detects remote paths and calls register/list/probe/drain/remove APIs', async () => {
    const { deps } = await createDiscoveryFixture();
    const calls: Array<{ url: string; body: unknown; auth: string | null }> =
      [];
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          auth: headers.get('authorization'),
        });
        if (url.endsWith('/runtime-nodes/query')) {
          return new Response(
            JSON.stringify({
              supported: true,
              data: [
                {
                  nodeId: 'build-01',
                  displayName: 'Build 01',
                  source: 'dynamic',
                  status: 'ONLINE',
                  maxSessions: 24,
                  maxConcurrentTurns: 12,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/runtime-nodes/remove')) {
          return new Response(
            JSON.stringify({ nodeId: 'build-01', removed: true }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            nodeId: 'build-01',
            displayName: 'Build 01',
            source: 'dynamic',
            status: url.endsWith('/update') ? 'DRAINING' : 'ONLINE',
            maxSessions: 24,
            maxConcurrentTurns: 12,
          }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;

    const added = await runDaemonNodeAdd(
      {
        nodeId: 'build-01',
        ssh: 'dev@10.0.0.21',
        root: ['/data/work'],
        name: 'Build 01',
        'max-sessions': 24,
        'max-turns': 12,
      },
      {
        ...deps,
        fetchImpl,
        detectRemotePaths: () => ({
          nodeExecutable: '/usr/local/bin/node',
          qwenEntry: '/usr/local/bin/qwen',
          homeDir: '/home/dev',
        }),
      },
    );
    expect(added.nodeId).toBe('build-01');
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:4177/api/agent/web-shell/v1/runtime-nodes/register',
      auth: 'Bearer secret-token',
      body: {
        nodeId: 'build-01',
        displayName: 'Build 01',
        sshHost: 'dev@10.0.0.21',
        nodeExecutable: '/usr/local/bin/node',
        qwenEntry: '/usr/local/bin/qwen',
        stateDirectory: '/home/dev/.qwen/managed-ssh-state/build-01',
        allowedRoots: ['/data/work'],
        maxSessions: 24,
        maxConcurrentTurns: 12,
      },
    });

    const page = await runDaemonNodeList({}, { ...deps, fetchImpl });
    expect(page.supported).toBe(true);
    expect(page.data).toHaveLength(1);

    const probed = await runDaemonNodeProbe(
      { nodeId: 'build-01' },
      { ...deps, fetchImpl },
    );
    expect(probed.status).toBe('ONLINE');

    const drained = await runDaemonNodeSetStatus(
      { nodeId: 'build-01' },
      'DRAINING',
      { ...deps, fetchImpl },
    );
    expect(drained.status).toBe('DRAINING');

    const removed = await runDaemonNodeRemove(
      { nodeId: 'build-01' },
      { ...deps, fetchImpl },
    );
    expect(removed.removed).toBe(true);
  });

  it('surfaces structured API error codes on failure', async () => {
    const { deps } = await createDiscoveryFixture();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'runtime_node_in_use',
              message: 'Compute node still has active Workspaces.',
            },
          }),
          { status: 409 },
        ),
    ) as unknown as typeof fetch;

    await expect(
      runDaemonNodeRemove({ nodeId: 'build-01' }, { ...deps, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'runtime_node_in_use',
      status: 409,
    });
  });
});
