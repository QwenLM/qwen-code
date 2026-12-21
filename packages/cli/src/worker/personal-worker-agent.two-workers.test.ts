/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';

const WORKSPACE_CAPABILITY_DIGEST = `sha256:${createHash('sha256')
  .update('qwen-code/managed-workspace-execution/1')
  .digest('hex')}`;

describe('Personal NAT Worker same-device peers', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return fs.realpath(dir);
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a second worker on the same device from reporting another worker runtime absent', async () => {
    const base = await makeTempDir('pw-two-workers-');
    const allowedDir = path.join(base, 'work');
    const repoDir = path.join(allowedDir, 'demo');
    await fs.mkdir(repoDir, { recursive: true });
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://cloud.example.com',
      nodeId: 'pwn_two_workers',
      deviceToken: 'qw_wrk_pwn_two_workers.token',
      displayName: 'Shared Box',
      allowedRoots: [allowedDir],
      allowShell: false,
    };
    const first = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    const second = new PersonalWorkerAgent({
      config: { ...config, allowShell: true },
      clientVersion: '0.31.0',
    });
    const runtimeInstanceId = 'rt-two-workers-1';
    const runtimeIncarnation = 'inc-two-workers-1';
    const boot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId,
      runtimeIncarnation,
      leaseId: 'lease-two-workers-1',
      provisionRequestId: 'prov-two-workers-1',
      epoch: 1,
      token: 'secret-lease-token-two-workers',
      tenantId: 'tenant-two-workers',
      workspaceId: 'ws-two-workers',
      workspaceGeneration: '1',
      storageId: 'pw-two-workers',
      isolationClass: 'session',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      mountRoot: repoDir,
    };
    try {
      const provisioned = await first.handleRequest({
        requestId: 'req-two-1',
        kind: 'PROVISION',
        method: 'POST',
        path: '/provision',
        headers: {},
        body: JSON.stringify({ canonicalRoot: repoDir, boot }),
      });
      expect(provisioned.status).toBe(200);

      const duplicate = await second.handleRequest({
        requestId: 'req-two-2',
        kind: 'PROVISION',
        method: 'POST',
        path: '/provision',
        headers: {},
        body: JSON.stringify({ canonicalRoot: repoDir, boot }),
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.errorCode).toBe('runtime_instance_not_available');

      const observedBySecond = await second.handleRequest({
        requestId: 'req-two-3',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(observedBySecond.status).toBe(200);
      expect(JSON.parse(observedBySecond.body ?? '{}')).toMatchObject({
        state: 'alive',
        runtimeInstanceId,
        runtimeIncarnation,
      });

      const attestBySecond = await second.handleRequest({
        requestId: 'req-two-3a',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v3/attest',
        headers: {
          Authorization: `Bearer ${boot.token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': boot.leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          provisionRequestId: boot.provisionRequestId,
          tenantId: boot.tenantId,
          workspaceId: boot.workspaceId,
          workspaceGeneration: boot.workspaceGeneration,
          storageId: boot.storageId,
          mountRoot: repoDir,
          isolationClass: 'session',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        }),
      });
      expect(attestBySecond.status).toBe(200);
      expect(attestBySecond.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(attestBySecond.body ?? '{}')).toMatchObject({
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId: boot.leaseId,
      });

      const shellDeniedByOwner = await second.handleRequest({
        requestId: 'req-two-3b',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v2/tools/execute',
        headers: {
          Authorization: `Bearer ${boot.token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': boot.leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          toolName: 'run_shell_command',
          input: { command: 'id' },
        }),
      });
      expect(shellDeniedByOwner.status).toBe(403);
      expect(shellDeniedByOwner.errorCode).toBe('local_policy_denied');

      const stopFromSecond = await second.handleRequest({
        requestId: 'req-two-4',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(stopFromSecond.status).toBe(200);
      expect(JSON.parse(stopFromSecond.body ?? '{}')).toMatchObject({
        stopped: true,
        runtimeInstanceId,
      });

      const retryStopFromSecond = await second.handleRequest({
        requestId: 'req-two-4b',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(retryStopFromSecond.status).toBe(200);
      expect(JSON.parse(retryStopFromSecond.body ?? '{}')).toMatchObject({
        stopped: true,
        runtimeInstanceId,
      });

      const observedByOwner = await first.handleRequest({
        requestId: 'req-two-5',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(observedByOwner.status).toBe(200);
      expect(JSON.parse(observedByOwner.body ?? '{}')).toMatchObject({
        state: 'absent',
        runtimeInstanceId,
      });

      const absentAfterOwnerStop = await second.handleRequest({
        requestId: 'req-two-6',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(absentAfterOwnerStop.status).toBe(200);
      expect(JSON.parse(absentAfterOwnerStop.body ?? '{}')).toMatchObject({
        state: 'absent',
        runtimeInstanceId,
      });
    } finally {
      await first.close();
      await second.close();
    }
  });
});
