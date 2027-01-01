/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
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
  markerId?: string | null;
  duringRead?: () => void;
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
  const fileRequests: Array<Record<string, unknown>> = [];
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
            ...(options?.markerId === null
              ? {}
              : { markerId: options?.markerId ?? 'bound-directory' }),
            displayName: 'qwen-code',
          }),
        };
      }
      if (request['kind'] === 'WORKSPACE_FILES') {
        fileRequests.push(request);
        options?.duringRead?.();
        return {
          status: 200,
          body: JSON.stringify({
            files: {
              protocolVersion: 1,
              directory: '.',
              entries: [],
              truncated: false,
            },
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
    fileRequests,
    providerHeaders: {
      Authorization: 'Bearer git-provider-token-1234',
    },
  };
}

describe('Worker Gateway Provider POST /workspace-files', () => {
  const files = {
    protocolVersion: 1,
    operation: 'query',
    query: '',
    directory: '.',
    scopeRevision: 'a'.repeat(64),
  };
  function request(workspace: Record<string, unknown>) {
    return {
      protocolVersion: 1,
      scope: {
        tenantId: 'tenant-git',
        actorId: 'actor-git',
        workspaceId: workspace['workspaceId'],
        cwdRelative: 'src',
      },
      storage: {
        providerId: workspace['providerId'],
        physicalKey: workspace['physicalKey'],
        registrationRevision: workspace['registrationRevision'],
        mountRoot: workspace['virtualMountRoot'],
      },
      files,
    };
  }
  it('requires a new capability, not list-dir or Git', async () => {
    const { gateway, workspace, providerHeaders, fileRequests } =
      await setupBoundWorkspace();
    const result = await postJson(
      `${gateway.providerUrl}/workspace-files`,
      request(workspace),
      providerHeaders,
    );
    expect(result.status).toBe(409);
    expect(result.json['error']).toMatchObject({
      code: 'workspace_files_unsupported',
    });
    expect(fileRequests).toHaveLength(0);
  });
  it('derives the physical root from registration and checks scope before and after relay', async () => {
    const change = vi.fn<() => void>();
    const { gateway, workspace, providerHeaders, fileRequests, worker } =
      await setupBoundWorkspace({
        capabilities: ['workspace/files/1'],
        duringRead: change,
      });
    const url = `${gateway.providerUrl}/workspace-files`;
    const body = request(workspace);
    const send = (fields: Record<string, unknown> = {}) =>
      postJson(url, { ...body, ...fields }, providerHeaders);
    expect((await postJson(url, body)).status).toBe(401);
    for (const scope of [
      { actorId: 'other' },
      { tenantId: 'other' },
      { workspaceId: 'missing' },
    ]) {
      const denied = await send({ scope: { ...body.scope, ...scope } });
      expect(denied.status).toBe(404);
      expect(denied.json['error']).toMatchObject({
        code: 'external_storage_registration_not_found',
      });
    }
    const badCwd = await send({
      scope: { ...body.scope, cwdRelative: '../secret' },
    });
    expect(badCwd.status).toBe(400);
    expect(badCwd.json['error']).toMatchObject({
      code: 'invalid_request',
    });
    for (const storage of [
      { registrationRevision: 2 },
      { mountRoot: '/x' },
      { providerId: 'other' },
      { physicalKey: 'other' },
    ]) {
      expect(
        (await send({ storage: { ...body.storage, ...storage } })).status,
      ).toBe(409);
    }
    for (const operation of ['save', 'upload', 'read-editor', 'instructions']) {
      expect((await send({ files: { ...files, operation } })).status).toBe(400);
    }
    expect(fileRequests).toHaveLength(0);
    expect((await send({ canonicalRoot: '/x' })).status).toBe(200);
    expect(JSON.parse(String(fileRequests[0]!['body']))).toEqual({
      protocolVersion: 1,
      canonicalRoot: '/Users/alice/qwen-code',
      markerId: 'bound-directory',
      cwdRelative: 'src',
      files,
    });
    const original = gateway.store.findWorkspaceById(
      'tenant-git',
      String(workspace['workspaceId']),
    )!;
    const lookup = vi.spyOn(gateway.store, 'findWorkspaceById');
    change.mockImplementationOnce(() => {
      lookup.mockReturnValueOnce({ ...original, registrationRevision: 2 });
    });
    const stale = await send();
    expect(stale.status).toBe(409);
    expect(stale.json['error']).toMatchObject({
      code: 'external_storage_registration_mismatch',
    });
    expect(stale.json['files']).toBeUndefined();
    lookup.mockReturnValueOnce({ ...original, markerId: null });
    expect((await send()).status).toBe(409);
    expect(fileRequests).toHaveLength(2);
    change.mockImplementationOnce(() => {
      lookup.mockReturnValueOnce({ ...original, markerId: 'replaced' });
    });
    expect((await send()).status).toBe(409);
    lookup.mockRestore();
    await worker.close();
    expect((await send()).status).toBe(503);
  });
});

describe('Worker Gateway Provider POST /workspace-git', () => {
  it('keeps legacy marker-less git registrations working without relaying markerId', async () => {
    const { gateway, workspace, gitRequests, providerHeaders } =
      await setupBoundWorkspace({ markerId: null });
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
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ workspaceGit: 1 });
    expect(gitRequests).toHaveLength(1);
    expect(JSON.parse(String(gitRequests[0]!['body']))).toEqual({
      protocolVersion: 1,
      canonicalRoot: '/Users/alice/qwen-code',
      cwdRelative: '.',
      git: { protocolVersion: 1, operation: 'capabilities' },
    });
  });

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
