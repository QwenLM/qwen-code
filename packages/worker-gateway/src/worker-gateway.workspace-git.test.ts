/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createWorkerGateway } from './index.js';
import {
  actorHeaders,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupBoundWorkspace(options?: {
  capabilities?: readonly string[];
  onWorkspaceGit?: (request: Record<string, unknown>) => {
    status: number;
    headers?: Record<string, string>;
    body?: string;
    errorCode?: string;
  };
}) {
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'git-provider-token-1234',
  });
  cleanups.push(() => gateway.close());

  const issued = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'Git Laptop' },
    actorHeaders('tenant-git', 'actor-git'),
  );
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: issued.json['enrollmentToken'],
    platform: 'linux',
    clientVersion: '0.35.1',
    protocolVersion: 1,
  });
  const nodeId = String(enrolled.json['nodeId']);
  const deviceToken = String(enrolled.json['deviceToken']);

  const gitRequests: Array<Record<string, unknown>> = [];
  const worker = await connectSimulatedWorker({
    publicUrl: gateway.publicUrl,
    deviceToken,
    connectionId: 'git-conn-1',
    capabilities: options?.capabilities ?? [
      'files/1',
      'files/list-dir/1',
      'workspace/git/1',
    ],
    onRequest: (request) => {
      if (request['kind'] === 'REGISTER_STORAGE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: '/Users/alice/qwen-code',
            displayName: 'qwen-code',
          }),
        };
      }
      if (request['kind'] === 'WORKSPACE_GIT') {
        gitRequests.push(request);
        if (options?.onWorkspaceGit) {
          return options.onWorkspaceGit(request);
        }
        const payload = JSON.parse(String(request['body'] ?? '{}')) as {
          git?: { operation?: string };
        };
        if (payload.git?.operation === 'capabilities') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceGit: 1 }),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            qwenVersion: '0.35.1',
            git: {
              protocolVersion: 1,
              operation: payload.git?.operation ?? 'status',
              data: {
                v: 2,
                branch: 'main',
                detached: false,
                hasHead: true,
                staged: 0,
                unstaged: 1,
                untracked: 0,
                conflicted: 0,
              },
            },
          }),
        };
      }
      return { status: 404, body: JSON.stringify({ code: 'not_found' }) };
    },
  });
  cleanups.push(() => worker.close());

  const bound = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/workspaces`,
    {
      nodeId,
      path: '/Users/alice/qwen-code',
      displayName: 'qwen-code',
    },
    actorHeaders('tenant-git', 'actor-git'),
  );
  expect(bound.status).toBe(200);
  const workspace = bound.json as Record<string, unknown>;
  return {
    gateway,
    nodeId,
    deviceToken,
    worker,
    workspace,
    gitRequests,
    providerHeaders: {
      Authorization: 'Bearer git-provider-token-1234',
    },
  };
}

describe('Worker Gateway Provider POST /workspace-git', () => {
  it('relays capabilities and read operations when storage registration and worker capability match', async () => {
    const { gateway, workspace, gitRequests, providerHeaders } =
      await setupBoundWorkspace();

    const baseRequest = {
      protocolVersion: 1,
      scope: {
        tenantId: 'tenant-git',
        workspaceId: String(workspace['workspaceId']),
        cwdRelative: 'packages/cli',
      },
      storage: {
        providerId: String(workspace['providerId']),
        physicalKey: String(workspace['physicalKey']),
        registrationRevision: Number(workspace['registrationRevision']),
        mountRoot: String(workspace['virtualMountRoot']),
      },
    };

    const cap = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...baseRequest,
        git: { protocolVersion: 1, operation: 'capabilities' },
      },
      providerHeaders,
    );
    expect(cap.status).toBe(200);
    expect(cap.json).toEqual({ workspaceGit: 1 });

    const status = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...baseRequest,
        git: { protocolVersion: 1, operation: 'status' },
      },
      providerHeaders,
    );
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({
      qwenVersion: '0.35.1',
      git: {
        protocolVersion: 1,
        operation: 'status',
        data: { v: 2, branch: 'main', unstaged: 1 },
      },
    });

    expect(gitRequests).toHaveLength(2);
    expect(JSON.parse(String(gitRequests[0]!['body']))).toEqual({
      protocolVersion: 1,
      canonicalRoot: '/Users/alice/qwen-code',
      cwdRelative: 'packages/cli',
      git: { protocolVersion: 1, operation: 'capabilities' },
    });
  });

  it('rejects missing capability with 409 without relaying to older workers', async () => {
    const { gateway, workspace, gitRequests, providerHeaders } =
      await setupBoundWorkspace({
        capabilities: ['files/1', 'files/list-dir/1'],
      });

    const response = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        protocolVersion: 1,
        scope: {
          tenantId: 'tenant-git',
          workspaceId: String(workspace['workspaceId']),
          cwdRelative: '.',
        },
        storage: {
          providerId: String(workspace['providerId']),
          physicalKey: String(workspace['physicalKey']),
          registrationRevision: Number(workspace['registrationRevision']),
          mountRoot: String(workspace['virtualMountRoot']),
        },
        git: { protocolVersion: 1, operation: 'capabilities' },
      },
      providerHeaders,
    );
    expect(response.status).toBe(409);
    expect((response.json['error'] as Record<string, unknown>)['code']).toBe(
      'workspace_git_unsupported',
    );
    expect(gitRequests).toHaveLength(0);
  });

  it('enforces auth, registration validation, offline 503, and revoked 409 fail-closed semantics', async () => {
    const { gateway, nodeId, worker, workspace, providerHeaders } =
      await setupBoundWorkspace();

    const validBody = {
      protocolVersion: 1,
      scope: {
        tenantId: 'tenant-git',
        workspaceId: String(workspace['workspaceId']),
        cwdRelative: '.',
      },
      storage: {
        providerId: String(workspace['providerId']),
        physicalKey: String(workspace['physicalKey']),
        registrationRevision: Number(workspace['registrationRevision']),
        mountRoot: String(workspace['virtualMountRoot']),
      },
      git: { protocolVersion: 1, operation: 'capabilities' },
    };

    const unauth = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      validBody,
    );
    expect(unauth.status).toBe(401);

    const badCwd = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...validBody,
        scope: { ...validBody.scope, cwdRelative: '../escape' },
      },
      providerHeaders,
    );
    expect(badCwd.status).toBe(400);

    const badPhysicalKey = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...validBody,
        storage: { ...validBody.storage, physicalKey: 'pwk_wrong' },
      },
      providerHeaders,
    );
    expect(badPhysicalKey.status).toBe(409);
    expect(
      (badPhysicalKey.json['error'] as Record<string, unknown>)['code'],
    ).toBe('external_storage_registration_mismatch');

    const badMount = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...validBody,
        storage: { ...validBody.storage, mountRoot: '/personal/other' },
      },
      providerHeaders,
    );
    expect(badMount.status).toBe(409);
    expect((badMount.json['error'] as Record<string, unknown>)['code']).toBe(
      'external_storage_scope_mismatch',
    );

    const unknownWs = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      {
        ...validBody,
        scope: { ...validBody.scope, workspaceId: 'pw_missing' },
      },
      providerHeaders,
    );
    expect(unknownWs.status).toBe(404);
    expect((unknownWs.json['error'] as Record<string, unknown>)['code']).toBe(
      'external_storage_registration_not_found',
    );

    // Offline worker returns 503.
    await worker.close();
    const offline = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      validBody,
      providerHeaders,
    );
    expect(offline.status).toBe(503);
    expect((offline.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_offline',
    );

    // Revoked node returns 409 personal_worker_inactive.
    const revoked = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/revoke`,
      {},
      actorHeaders('tenant-git', 'actor-git'),
    );
    expect(revoked.status).toBe(200);
    const inactive = await postJson(
      `${gateway.providerUrl}/workspace-git`,
      validBody,
      providerHeaders,
    );
    expect(inactive.status).toBe(409);
    expect((inactive.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_inactive',
    );
  });
});
