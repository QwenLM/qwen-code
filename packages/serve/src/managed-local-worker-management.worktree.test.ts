/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountManagedLocalWorkerManagement } from './managed-local-worker-management.js';

const app = express();
const tenantId = 'installation';
const actorId = 'local-user';
const gateway = 'https://gateway.example';
const mgmtToken = 'management-wt-secret';
const java = {
  url: 'http://127.0.0.1:18881',
  internalUrl: 'http://127.0.0.1:18882',
  signingKey: 'signing-test',
  operatorToken: 'operator-test',
};

mountManagedLocalWorkerManagement(app, {
  publicUrl: gateway,
  managementToken: mgmtToken,
  tenantId,
  actorId,
  authorized: (req) => req.headers.authorization === 'Bearer test',
  java,
});

function makeWorkspace(
  canonicalRoot: string,
  registrationRevision = 1,
  extra?: Record<string, unknown>,
) {
  const physicalKey = `pwk_${createHash('sha256')
    .update(
      `personal-worker-storage/1\0${tenantId}\0${actorId}\0pwn_1\0${canonicalRoot}`,
    )
    .digest('hex')
    .slice(0, 48)}`;
  const workspaceId = `pw_${createHash('sha256')
    .update(
      registrationRevision === 1
        ? `personal-worker-workspace/1\0${physicalKey}`
        : `personal-worker-workspace/2\0${physicalKey}\0${registrationRevision}`,
    )
    .digest('hex')
    .slice(0, 16)}`;
  return {
    tenantId,
    actorId,
    workspaceId,
    nodeId: 'pwn_1',
    canonicalRoot,
    virtualMountRoot: `/personal/${workspaceId}`,
    aliasPath: `/personal/${workspaceId}`,
    providerId: 'worker-gateway',
    physicalKey,
    registrationRevision,
    displayName: 'demo',
    isolationClass: 'session' as const,
    ...extra,
  };
}

const sourceWs = makeWorkspace('/Users/dev/demo', 3, {
  isolationClass: 'workspace',
});
const worktreeWs = makeWorkspace(
  '/Users/dev/.qwen-worker-worktrees/demo/feat-wt',
  1,
  {
    displayName: 'demo (feat/wt)',
    isolationClass: 'session',
    sourceWorkspaceId: sourceWs.workspaceId,
    foregroundShellSupported: true,
  },
);
const sourcePath = `/v1/personal-workers/workspaces/${sourceWs.workspaceId}`;
const wtPath = `/v1/personal-workers/workspaces/${worktreeWs.workspaceId}`;
const BASE_COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const upstream = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal('fetch', upstream.mockReset());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockOwnedAndVisible(
  ws = sourceWs,
  state: 'active' | 'removed' = 'active',
) {
  upstream
    .mockResolvedValueOnce(
      Response.json(ws, {
        headers: { 'X-Qwen-Workspace-Management': '1' },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ workspaceId: ws.workspaceId, state }),
    );
}

function post(routePath: string, body: object) {
  return request(app)
    .post(routePath)
    .set('Authorization', 'Bearer test')
    .send(body);
}

it('enforces auth and input validation on /worktree before touching Gateway or Java', async () => {
  await request(app)
    .post(`${sourcePath}/worktree`)
    .send({ operation: 'inspect' })
    .expect(403);
  await post(`${sourcePath}/worktree`, { operation: 'unknown' }).expect(400);
  await post(`${sourcePath}/worktree`, {
    operation: 'create',
    branchName: '--inject',
  }).expect(400);
  await post(`${sourcePath}/worktree`, {
    operation: 'create',
    branchName: 'feat/ok',
    isolationClass: 'invalid',
  }).expect(400);
  await post(`${sourcePath}/worktree`, {
    operation: 'remove',
    force: 'yes',
  }).expect(400);
  expect(upstream).not.toHaveBeenCalled();
});

it('forwards optional boolean isWorktree on git status and rejects malformed non-boolean isWorktree', async () => {
  mockOwnedAndVisible(worktreeWs);
  upstream.mockResolvedValueOnce(
    Response.json({ branch: 'feat/wt', changed: 1, isWorktree: true }),
  );
  await post(`${wtPath}/git`, { operation: 'status' }).expect(200, {
    branch: 'feat/wt',
    changed: 1,
    isWorktree: true,
  });

  mockOwnedAndVisible(worktreeWs);
  upstream.mockResolvedValueOnce(
    Response.json({ branch: 'feat/wt', changed: 1, isWorktree: 'true' }),
  );
  await post(`${wtPath}/git`, { operation: 'status' }).expect(502);
});

it('strips extra fields on inspect, projects response, and confirms Java + capability sync on create', async () => {
  mockOwnedAndVisible(sourceWs);
  upstream.mockResolvedValueOnce(
    Response.json({
      isGitRepo: true,
      isLinkedWorktree: false,
      mainRepoRoot: '/Users/dev/demo',
      currentBranch: 'main',
      branches: ['main'],
      defaultTargetParent: '/Users/dev',
      canCreate: true,
      suggestedParents: ['/Users/dev'],
      leakedInternal: 'strip-me',
    }),
  );
  const inspected = await post(`${sourcePath}/worktree`, {
    operation: 'inspect',
    path: '/etc/passwd',
    actorId: 'other',
  }).expect(200);
  expect(inspected.body).not.toHaveProperty('leakedInternal');
  expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body))).toEqual({
    operation: 'inspect',
  });

  // Create on standalone gateway: confirms Java registration + syncs foregroundShellSupported.
  upstream.mockReset();
  mockOwnedAndVisible(sourceWs);
  upstream
    // Gateway create response
    .mockResolvedValueOnce(
      Response.json({
        workspace: worktreeWs,
        branch: 'feat/wt',
        baseCommit: BASE_COMMIT,
        sourceWorkspaceId: sourceWs.workspaceId,
      }),
    )
    // Java lookup: absent -> register -> materialize -> visible
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: worktreeWs.workspaceId, state: 'active' }),
    )
    // Java capability sync
    .mockResolvedValueOnce(Response.json({}));

  const created = await post(`${sourcePath}/worktree`, {
    operation: 'create',
    branchName: 'feat/wt',
    baseRef: 'main',
    actorId: 'spoofed',
  }).expect(200);

  expect(created.body).toMatchObject({
    branch: 'feat/wt',
    baseCommit: BASE_COMMIT,
    sourceWorkspaceId: sourceWs.workspaceId,
    workspace: {
      workspaceId: worktreeWs.workspaceId,
      sourceWorkspaceId: sourceWs.workspaceId,
    },
  });
  expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body))).toEqual({
    operation: 'create',
    branchName: 'feat/wt',
    baseRef: 'main',
  });
  expect(upstream.mock.calls[4]?.[0]).toBe(
    `${java.internalUrl}/internal/managed-workspaces/v1/storage:register-external`,
  );
  expect(upstream.mock.calls[5]?.[0]).toBe(
    `${java.internalUrl}/internal/managed-workspaces/v1/workspace:materialize-external`,
  );
  expect(upstream.mock.calls[7]?.[0]).toBe(
    `${java.internalUrl}/internal/managed-workspaces/v1/storage:update-capabilities`,
  );
});

it('projects D1 error details on create failure while scrubbing managementToken', async () => {
  mockOwnedAndVisible(sourceWs);
  upstream.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'worktree_parent_outside_allowed_roots',
          message: `outside roots ${mgmtToken}`,
          details: {
            parentDir: '/Users/dev',
            suggestedParents: ['/Users/other'],
            hint: 'qwen worker roots add "/Users/dev"',
          },
        },
      },
      { status: 409 },
    ),
  );
  const resp = await post(`${sourcePath}/worktree`, {
    operation: 'create',
    branchName: 'feat/blocked',
  }).expect(409);
  expect(resp.body.error.code).toBe('worktree_parent_outside_allowed_roots');
  expect(resp.body.error.message).not.toContain(mgmtToken);
  expect(resp.body.error.details).toEqual({
    parentDir: '/Users/dev',
    suggestedParents: ['/Users/other'],
    hint: 'qwen worker roots add "/Users/dev"',
  });
});

it.each([
  { compensation: 'retained' },
  { compensation: 'failed', compensationErrorCode: 'worktree_dirty' },
])(
  'reports registration recovery details for $compensation checkouts',
  async (outcome) => {
    mockOwnedAndVisible();
    const details = { ...outcome, canonicalRoot: worktreeWs.canonicalRoot };
    upstream.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 'worktree_registration_failed',
            details: { ...details, extra: 'drop' },
          },
        },
        { status: 503 },
      ),
    );
    const response = await post(`${sourcePath}/worktree`, {
      operation: 'create',
      branchName: 'feat/wt',
    }).expect(503);
    expect(response.body.error.details).toEqual(details);
  },
);

it.each(['active', 'removed', 'unknown', undefined])(
  'only reports a confirmed binding on Serve sync failure (state %s)',
  async (state) => {
    mockOwnedAndVisible();
    upstream
      .mockResolvedValueOnce(
        Response.json({
          workspace: worktreeWs,
          branch: 'feat/wt',
          baseCommit: BASE_COMMIT,
          sourceWorkspaceId: sourceWs.workspaceId,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ workspaceId: worktreeWs.workspaceId, state }),
      )
      .mockResolvedValueOnce(
        Response.json({ message: mgmtToken }, { status: 503 }),
      );
    const response = await post(`${sourcePath}/worktree`, {
      operation: 'create',
      branchName: 'feat/wt',
    }).expect(502);
    expect(response.body.error.details).toEqual(
      state === 'active' ? { workspaceBound: true } : undefined,
    );
    expect(upstream).toHaveBeenCalledTimes(state === 'active' ? 5 : 4);
    expect(response.text).not.toContain(mgmtToken);
  },
);

const cleanPre = {
  supportsExpectedBranch: true,
  isLinkedWorktree: true,
  canonicalRoot: worktreeWs.canonicalRoot,
  branch: 'feat/wt',
  canRemove: true,
  forceOverridable: false,
  blockers: [],
  dirtyCount: 0,
  untrackedCount: 0,
  unpushedCount: 0,
  ignoredCount: 0,
};

it('blocks missing confirmation, old chains and branch changes before Java retirement', async () => {
  const route = `${wtPath}/worktree`;
  const input = {
    operation: 'remove',
    deleteBranch: true,
    force: true,
    forceDeleteBranch: true,
  };
  await post(route, input).expect(400);
  expect(upstream).not.toHaveBeenCalled();
  for (const supported of [undefined, true]) {
    upstream.mockReset();
    mockOwnedAndVisible(worktreeWs);
    upstream.mockResolvedValueOnce(
      Response.json({ ...cleanPre, supportsExpectedBranch: supported }),
    );
    const response = await post(route, {
      ...input,
      expectedBranch: supported ? 'other' : cleanPre.branch,
    }).expect(supported ? 409 : 501);
    expect(response.body.error.code).toBe(
      supported
        ? 'worktree_branch_changed'
        : 'worktree_branch_delete_unsupported',
    );
    expect(upstream).toHaveBeenCalledTimes(3);
  }
});

it('marks only confirmed unbinding across dirty errors and retries', async () => {
  const code = 'worktree_dirty';
  const details = {
    blockers: [{ code, overridable: true, message: 'Dirty' }],
    scanComplete: false,
    ignoredCount: 0,
  };
  const dirty = {
    ...cleanPre,
    ...details,
    canRemove: false,
    forceOverridable: true,
  };
  const route = `${wtPath}/worktree`;
  mockOwnedAndVisible(worktreeWs);
  upstream.mockResolvedValueOnce(Response.json(dirty));
  const pre = await post(route, { operation: 'preflightRemove' }).expect(200);
  expect(pre.body).toEqual(dirty);
  for (const state of ['active', 'removed'] as const) {
    mockOwnedAndVisible(worktreeWs, state);
    upstream.mockResolvedValueOnce(Response.json(dirty));
    const blocked = await post(route, { operation: 'remove' }).expect(409);
    expect(blocked.body.error.details).toMatchObject(details);
    expect(blocked.body.error.details.workspaceUnbound).toBe(
      state === 'removed' ? true : undefined,
    );
  }
  mockOwnedAndVisible(worktreeWs);
  upstream
    .mockResolvedValueOnce(Response.json(cleanPre))
    .mockResolvedValueOnce(Response.json({ operation: 'remove' }))
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code,
            message: mgmtToken,
            details: { ...details, extra: 'drop' },
          },
        },
        { status: 409 },
      ),
    );
  const late = await post(route, { operation: 'remove' }).expect(409);
  expect(late.body.error.code).toBe(code);
  expect(late.body.error.details).toEqual({
    ...details,
    workspaceUnbound: true,
  });
  expect(late.text).not.toContain(mgmtToken);
});

it('does not trust upstream unbinding claims or infer success from a timeout', async () => {
  const route = `${wtPath}/worktree`;
  mockOwnedAndVisible(worktreeWs);
  upstream.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'worktree_dirty',
          details: { workspaceUnbound: true },
        },
      },
      { status: 409 },
    ),
  );
  const early = await post(route, { operation: 'remove' }).expect(409);
  expect(early.body.error).not.toHaveProperty('details');
  for (const confirmed of [false, true]) {
    mockOwnedAndVisible(worktreeWs);
    upstream.mockResolvedValueOnce(Response.json(cleanPre));
    if (confirmed) upstream.mockResolvedValueOnce(Response.json({}));
    upstream.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    const failed = await post(route, { operation: 'remove' }).expect(504);
    expect(failed.body.error.details).toEqual(
      confirmed ? { workspaceUnbound: true } : undefined,
    );
  }
});

it('never turns an ordinary unbind into evidence of a disk removal', async () => {
  mockOwnedAndVisible(worktreeWs);
  upstream
    .mockResolvedValueOnce(Response.json({ operation: 'remove' }))
    .mockResolvedValueOnce(Response.json({ ok: true, worktreeRemoved: true }));
  await post(`${wtPath}/manage`, { operation: 'remove' }).expect(200, {
    ok: true,
  });
  for (const state of ['active', 'removed'] as const) {
    upstream
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({ workspaceId: worktreeWs.workspaceId, state }),
      );
    const retry = await post(`${wtPath}/worktree`, {
      operation: 'remove',
      force: true,
    }).expect(state === 'active' ? 404 : 200);
    expect(retry.body).not.toHaveProperty('worktreeRemoved');
    expect(retry.body.workspaceUnbound).toBe(
      state === 'removed' ? true : undefined,
    );
  }
});

it('rechecks a removed binding without repeating Java or claiming a deletion on absence', async () => {
  mockOwnedAndVisible(worktreeWs, 'removed');
  upstream
    .mockResolvedValueOnce(Response.json({ ...cleanPre, alreadyRemoved: true }))
    .mockResolvedValueOnce(
      Response.json({ ok: true, alreadyRemoved: true, branchDeleted: false }),
    );
  await post(`${wtPath}/worktree`, { operation: 'remove' }).expect(200, {
    ok: true,
    alreadyRemoved: true,
    workspaceUnbound: true,
    branchDeleted: false,
  });
  expect(upstream.mock.calls[3]?.[0]).toBe(`${gateway}${wtPath}/worktree`);
});

it('executes the four-step remove fence in Serve: aborts on dirty preflight, aborts on Java 409, and forwards revision on remove', async () => {
  // 1. Dirty preflight blocks BEFORE Java manage-external or Gateway remove.
  mockOwnedAndVisible(worktreeWs);
  upstream.mockResolvedValueOnce(
    Response.json({
      isLinkedWorktree: true,
      canonicalRoot: worktreeWs.canonicalRoot,
      branch: 'feat/wt',
      canRemove: false,
      forceOverridable: true,
      blockers: [
        { code: 'worktree_dirty', overridable: true, message: 'Dirty files' },
      ],
      dirtyCount: 2,
      untrackedCount: 0,
      unpushedCount: 0,
      ignoredCount: 0,
    }),
  );
  const dirty = await post(`${wtPath}/worktree`, {
    operation: 'remove',
  }).expect(409);
  expect(dirty.body.error.code).toBe('worktree_dirty');
  expect(upstream).toHaveBeenCalledTimes(3);

  // 2. Java 409 conflict blocks BEFORE Gateway remove.
  upstream.mockReset();
  mockOwnedAndVisible(worktreeWs);
  upstream
    .mockResolvedValueOnce(Response.json(cleanPre))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'external_workspace_conflict' } },
        { status: 409 },
      ),
    );
  await post(`${wtPath}/worktree`, { operation: 'remove' }).expect(409);
  expect(upstream).toHaveBeenCalledTimes(4);
  expect(upstream.mock.calls[3]?.[0]).toBe(
    `${java.internalUrl}/internal/managed-workspaces/v1/workspace:manage-external`,
  );

  // 3. Clean 4-step remove forwards X-Qwen-Workspace-Revision and D2 flags.
  upstream.mockReset();
  mockOwnedAndVisible(worktreeWs);
  upstream
    .mockResolvedValueOnce(Response.json(cleanPre))
    .mockResolvedValueOnce(
      Response.json({
        workspaceId: worktreeWs.workspaceId,
        operation: 'remove',
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        worktreeRemoved: true,
        branchDeleted: true,
      }),
    );
  await post(`${wtPath}/worktree`, {
    operation: 'remove',
    deleteBranch: true,
    expectedBranch: 'feat/wt',
    forceDeleteBranch: false,
  }).expect(200, {
    ok: true,
    workspaceUnbound: true,
    worktreeRemoved: true,
    branchDeleted: true,
  });
  expect(upstream.mock.calls[4]).toMatchObject([
    `${gateway}${wtPath}/worktree`,
    {
      method: 'POST',
      headers: {
        'X-Qwen-Workspace-Revision': String(worktreeWs.registrationRevision),
      },
      body: JSON.stringify({
        operation: 'remove',
        deleteBranch: true,
        forceDeleteBranch: false,
        expectedBranch: 'feat/wt',
      }),
    },
  ]);

  // 4. Repeated remove when Gateway already deleted row and Java state is removed -> idempotent 200.
  upstream.mockReset();
  upstream
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: worktreeWs.workspaceId, state: 'removed' }),
    );
  await post(`${wtPath}/worktree`, { operation: 'remove' }).expect(200, {
    ok: true,
    workspaceUnbound: true,
    branchDeleted: false,
    alreadyRemoved: true,
  });
});
