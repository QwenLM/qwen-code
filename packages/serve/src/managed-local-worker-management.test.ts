/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { createPrimaryRuntimeCredentialGate } from './auth.js';
import {
  isManagedLocalWorkerManagementUrl,
  isSameWorkspacePath,
  mountManagedLocalWorkerManagement,
} from './managed-local-worker-management.js';

const base = '/v1/personal-workers';
const auth = 'Bearer primary-test';
const options = {
  publicUrl: 'https://gateway.example/',
  managementToken: 'management-test',
  tenantId: 'installation',
  actorId: 'local-user',
  authorized: createPrimaryRuntimeCredentialGate('primary-test'),
  java: {
    url: 'http://127.0.0.1:18881',
    internalUrl: 'http://127.0.0.1:18882',
    signingKey: 'java-signing-test',
    operatorToken: 'java-operator-test',
  },
};
const router = express();
mountManagedLocalWorkerManagement(router, options);
const app = createServer(router);
beforeAll(async () => {
  // Supertest always connects to 127.0.0.1, even when it listens on a wildcard.
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
});
afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
});
const upstream = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', upstream.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('requires the primary credential and loopback host before parsing', async () => {
  await request(app).get(`${base}/nodes?token=primary-test`).expect(403);
  await request(app)
    .post(`${base}/workspaces`)
    .set('Authorization', 'Bearer secondary')
    .type('json')
    .send('{')
    .expect(403);
  await request(app)
    .get(`${base}/nodes`)
    .set('Authorization', auth)
    .set('Host', 'remote.example')
    .expect(404);
  expect(upstream).not.toHaveBeenCalled();
});

const revision = '7318dd32-6230-456c-8336-e8a148d1e745';
const runner = `${base}/nodes/pwn_1/runner`;

it.each([true, false])(
  'projects runner enabled=%s for the server owner',
  async (enabled) => {
    upstream.mockResolvedValueOnce(
      Response.json({ enabled, internal: 'hidden' }),
    );
    await request(app)
      .post(`${runner}?actorId=other`)
      .set('Authorization', auth)
      .set('X-Qwen-Actor-Id', 'other')
      .send({ enabled, revision, tenantId: 'other', actorId: 'other' })
      .expect(200, { enabled });
    expect(upstream.mock.calls).toHaveLength(1);
    expect(upstream.mock.calls[0]).toMatchObject([
      `https://gateway.example${runner}`,
      {
        method: 'POST',
        headers: {
          'X-Qwen-Tenant-Id': options.tenantId,
          'X-Qwen-Actor-Id': options.actorId,
          'X-Qwen-Management-Token': options.managementToken,
        },
        body: JSON.stringify(enabled ? { enabled, revision } : { enabled }),
      },
    ]);
  },
);

it('rejects invalid runner responses instead of confirming a change', async () => {
  for (const result of [{}, { enabled: 'true' }]) {
    upstream.mockResolvedValueOnce(Response.json(result));
    await request(app)
      .post(runner)
      .set('Authorization', auth)
      .send({ enabled: true, revision })
      .expect(502);
  }
});

it('rejects unauthorized or malformed runner requests before forwarding', async () => {
  await request(app).post(runner).send({ enabled: false }).expect(403);
  for (const body of [
    { enabled: 'false' },
    { enabled: true },
    { enabled: true, revision: 1 },
  ]) {
    await request(app)
      .post(runner)
      .set('Authorization', auth)
      .send(body)
      .expect(400);
  }
  await request(app)
    .post(`${base}/nodes/pwn_1/runner-report`)
    .set('Authorization', auth)
    .expect(404);
  expect(upstream).not.toHaveBeenCalled();
});

it('uses only server credentials and the supported discovery query', async () => {
  const result = {
    nodes: [{ nodeId: 'pwn_1', fleet: { enabled: false, revision } }],
  };
  upstream.mockResolvedValueOnce(
    Response.json(result, {
      headers: {
        'Set-Cookie': 'secret',
        'X-Qwen-Management-Token': options.managementToken,
      },
    }),
  );
  const response = await request(app)
    .get(`${base}/nodes?includeRevoked=true&token=client`)
    .set('Authorization', auth)
    .set('Cookie', 'client')
    .set('X-Qwen-Tenant-Id', 'other')
    .set('X-Qwen-Actor-Id', 'other')
    .set('X-Qwen-Management-Token', 'other')
    .expect('Cache-Control', 'no-store')
    .expect(200, result);
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(response.headers['x-qwen-management-token']).toBeUndefined();
  expect(upstream).toHaveBeenCalledWith(
    `https://gateway.example${base}/nodes?includeRevoked=true`,
    {
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
      headers: {
        'X-Qwen-Tenant-Id': options.tenantId,
        'X-Qwen-Actor-Id': options.actorId,
        'X-Qwen-Management-Token': options.managementToken,
      },
      body: undefined,
    },
  );
});

it.each(['/nodes/pwn_1', '/workspaces'])(
  'reads %s without extra query parameters',
  async (path) => {
    upstream.mockResolvedValueOnce(
      Response.json(path === '/workspaces' ? { workspaces: [] } : {}),
    );
    await request(app)
      .get(`${base}${path}?includeRevoked=true`)
      .set('Authorization', auth)
      .expect(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]?.[0]).toBe(
      `https://gateway.example${base}${path}`,
    );
  },
);

it('projects the client fields for /probe-directory', async () => {
  const probe = { nodeId: 'pwn_1', path: '/project' };
  upstream.mockResolvedValueOnce(Response.json({ allowed: true }));
  await request(app)
    .post(`${base}/probe-directory`)
    .set('Authorization', auth)
    .send({
      ...probe,
      tenantId: 'other',
      actorId: 'other',
      token: 'client',
    })
    .expect(200, { allowed: true });
  expect(upstream).toHaveBeenCalledWith(
    `https://gateway.example${base}/probe-directory`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify(probe) }),
  );
});

it('projects the client fields for /list-directory', async () => {
  const listing = { nodeId: 'pwn_1', path: '/project' };
  const payload = {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: '/project',
    directories: [{ name: 'repo', canonicalPath: '/project/repo' }],
    truncated: false,
  };
  upstream.mockResolvedValueOnce(Response.json(payload));
  await request(app)
    .post(`${base}/list-directory`)
    .set('Authorization', auth)
    .send({
      ...listing,
      tenantId: 'other',
      actorId: 'other',
      token: 'client',
    })
    .expect(200, payload);
  expect(upstream).toHaveBeenCalledWith(
    `https://gateway.example${base}/list-directory`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify(listing) }),
  );
});

const workspace = {
  tenantId: options.tenantId,
  actorId: options.actorId,
  workspaceId: 'pw_e3690eef6ced117d',
  nodeId: 'pwn_1',
  canonicalRoot: '/project',
  virtualMountRoot: '/personal/pw_e3690eef6ced117d',
  aliasPath: '/personal/pw_e3690eef6ced117d',
  providerId: 'worker-gateway',
  physicalKey: 'pwk_ebcd8389b7e0a1bd41fdba8734187296e95fddf19c80854f',
  registrationRevision: 1,
  storageRef: 'external:pwk_ebcd8389b7e0a1bd41fdba8734187296e95fddf19c80854f:1',
  displayName: 'demo',
  isolationClass: 'workspace',
  markerId: null,
  createdAt: 1,
  updatedAt: 1,
};
const input = {
  nodeId: 'pwn_1',
  path: '/project',
  displayName: 'demo',
  isolationClass: 'workspace',
  idempotencyKey: 'key',
};
const createWorkspace = () =>
  request(app)
    .post(`${base}/workspaces`)
    .set('Authorization', auth)
    .send({ ...input, tenantId: 'other', actorId: 'other', token: 'client' });

it('projects workspace input and requires Java visibility before confirming creation', async () => {
  upstream
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId }),
    );
  await createWorkspace().expect(200, workspace);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream.mock.calls[0]).toEqual([
    `https://gateway.example${base}/workspaces`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }),
  ]);
  expect(upstream.mock.calls[1]?.[0]).toBe(
    `${options.java.url}/api/agent/web-shell/v1/workspaces/get`,
  );
  expect(upstream.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST',
    redirect: 'error',
    body: Buffer.from(
      JSON.stringify({
        workspaceId: workspace.workspaceId,
        includeRemoved: true,
      }),
    ),
  });
  const headers = new Headers(upstream.mock.calls[1]?.[1]?.headers);
  expect(headers.get('X-Qwen-Signature')).toMatch(/^v1=/);
  expect(headers.get('X-Qwen-Tenant-Id')).toBe(options.tenantId);
  expect(headers.get('X-Qwen-Actor-Id')).toBe(options.actorId);
});

it('matches canonical workspace paths across symlinks, dot segments and Windows case', async () => {
  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), 'pw-ws-path-')),
  );
  try {
    const actualPath = path.join(base, 'actual');
    const link = path.join(base, 'link');
    await mkdir(actualPath);
    const actual = await realpath(actualPath);
    await symlink(actual, link, 'dir');
    expect(await isSameWorkspacePath(link, actual)).toBe(true);
    expect(await isSameWorkspacePath(`${base}/./actual/..`, actual)).toBe(
      false,
    );
    expect(
      await isSameWorkspacePath('c:\\work\\project\\', 'C:\\Work\\Project'),
    ).toBe(true);
    expect(await isSameWorkspacePath('/other', '/project')).toBe(false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it('rejects a workspace response that does not match the requested node and path', async () => {
  for (const override of [{ nodeId: 'pwn_2' }, { path: '/other' }]) {
    upstream.mockReset();
    upstream.mockResolvedValueOnce(Response.json(workspace));
    await request(app)
      .post(`${base}/workspaces`)
      .set('Authorization', auth)
      .send({ ...input, ...override })
      .expect(502, {
        error: {
          code: 'worker_gateway_request_failed',
          message: 'Worker Gateway request failed',
        },
      });
    expect(upstream).toHaveBeenCalledTimes(1);
  }
});

const updateUrl = `${options.java.internalUrl}/internal/managed-workspaces/v1/storage:update-capabilities`;

it('syncs standalone gateway capabilities after backfill and on rebind without changing the registration digest', async () => {
  const standalone = { ...workspace, foregroundShellSupported: false };
  upstream
    .mockResolvedValueOnce(Response.json(standalone))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(Response.json({ updated: true }));
  await createWorkspace().expect(200, standalone);
  expect(
    JSON.parse(String(upstream.mock.calls[2]?.[1]?.body)).alias,
  ).not.toHaveProperty('foregroundShellSupported');
  expect(upstream.mock.calls[5]?.[0]).toBe(updateUrl);
  expect(JSON.parse(String(upstream.mock.calls[5]?.[1]?.body))).toEqual({
    providerId: workspace.providerId,
    tenantWorkspaceId: workspace.workspaceId,
    foregroundShellSupported: false,
    requestId: expect.any(String),
  });
  upstream
    .mockResolvedValueOnce(
      Response.json({ ...workspace, foregroundShellSupported: true }),
    )
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(Response.json({}, { status: 500 }));
  await createWorkspace().expect(502);
  expect(upstream.mock.calls[8]?.[0]).toBe(updateUrl);
  expect(
    JSON.parse(String(upstream.mock.calls[8]?.[1]?.body))
      .foregroundShellSupported,
  ).toBe(true);
});

it('reconciles changed standalone capabilities, retries failures and stops at shutdown', async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  let supported = true;
  const updates: boolean[] = [];
  const list = `${options.publicUrl}v1/personal-workers/workspaces`;
  upstream.mockImplementation(async (url, init) => {
    if (url === list) {
      return Response.json({
        workspaces: [{ ...workspace, foregroundShellSupported: supported }],
      });
    }
    if (url === updateUrl) {
      updates.push(JSON.parse(String(init?.body)).foregroundShellSupported);
      return Response.json({}, { status: updates.length === 2 ? 500 : 200 });
    }
    return Response.json({ data: [workspace], hasMore: false });
  });
  try {
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      capabilitySyncSignal: shutdown.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toEqual([true]);
    expect(upstream.mock.calls[0]).toEqual([
      list,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: {
          'X-Qwen-Tenant-Id': options.tenantId,
          'X-Qwen-Actor-Id': options.actorId,
          'X-Qwen-Management-Token': options.managementToken,
        },
      }),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([true]);
    supported = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(updates).toEqual([true, false, false]);
    supported = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([true, false, false, true]);
    shutdown.abort();
    const calls = upstream.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(upstream).toHaveBeenCalledTimes(calls);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it('prunes capability cache entries for workspaces that leave the gateway snapshot', async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  let present = true;
  const updates: boolean[] = [];
  const list = `${options.publicUrl}v1/personal-workers/workspaces`;
  upstream.mockImplementation(async (url, init) => {
    if (url === list) {
      return Response.json({
        workspaces: present
          ? [{ ...workspace, foregroundShellSupported: true }]
          : [],
      });
    }
    if (url === updateUrl) {
      updates.push(JSON.parse(String(init?.body)).foregroundShellSupported);
      return Response.json({ updated: true });
    }
    return Response.json({ data: [workspace], hasMore: false });
  });
  try {
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      capabilitySyncSignal: shutdown.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toEqual([true]);
    // An unchanged snapshot reuses the cached entry without a redundant sync.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([true]);
    // The workspace leaves the snapshot (unbind/remove): its entry is pruned.
    present = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([true]);
    // Re-binding the same workspace re-syncs because the stale entry was pruned.
    present = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([true, true]);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it('never overlaps reconciliation ticks and waits 10s after completion', async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  let releasePost = () => {};
  const gate = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  const list = `${options.publicUrl}v1/personal-workers/workspaces`;
  let listCalls = 0;
  let postCalls = 0;
  upstream.mockImplementation(async (url) => {
    if (url === list) {
      listCalls += 1;
      return Response.json({
        workspaces: [{ ...workspace, foregroundShellSupported: false }],
      });
    }
    if (url === updateUrl) {
      postCalls += 1;
      if (postCalls === 1) await gate;
      return Response.json({ updated: true });
    }
    return Response.json({ data: [workspace], hasMore: false });
  });
  try {
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      capabilitySyncSignal: shutdown.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect({ listCalls, postCalls }).toEqual({ listCalls: 1, postCalls: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect({ listCalls, postCalls }).toEqual({ listCalls: 1, postCalls: 1 });
    releasePost();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(listCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect({ listCalls, postCalls }).toEqual({ listCalls: 2, postCalls: 1 });
    shutdown.abort();
    await vi.advanceTimersByTimeAsync(30_000);
    expect({ listCalls, postCalls }).toEqual({ listCalls: 2, postCalls: 1 });
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it('scopes capability reconciliation to our tenant and Java-visible workspaces', async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const secondRoot = '/project-two';
  const physicalKey = `pwk_${createHash('sha256')
    .update(
      `personal-worker-storage/1\0${options.tenantId}\0${options.actorId}\0pwn_2\0${secondRoot}`,
    )
    .digest('hex')
    .slice(0, 48)}`;
  const workspaceId = `pw_${createHash('sha256')
    .update(`personal-worker-workspace/1\0${physicalKey}`)
    .digest('hex')
    .slice(0, 16)}`;
  const second = {
    ...workspace,
    workspaceId,
    physicalKey,
    nodeId: 'pwn_2',
    canonicalRoot: secondRoot,
    virtualMountRoot: `/personal/${workspaceId}`,
    aliasPath: `/personal/${workspaceId}`,
  };
  const list = `${options.publicUrl}v1/personal-workers/workspaces`;
  let gatewayRows = [
    { ...workspace, foregroundShellSupported: false, tenantId: 'other-tenant' },
  ];
  let javaIds = [workspace.workspaceId];
  const updates: Array<{
    headers: Record<string, string>;
    body: { tenantWorkspaceId: string; foregroundShellSupported: boolean };
  }> = [];
  upstream.mockImplementation(async (url, init) => {
    if (url === list) return Response.json({ workspaces: gatewayRows });
    if (url === updateUrl) {
      updates.push({
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ updated: true });
    }
    return Response.json({
      data: javaIds.map((id) => ({ workspaceId: id })),
      hasMore: false,
    });
  });
  try {
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      capabilitySyncSignal: shutdown.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toEqual([]);

    javaIds = [workspaceId];
    gatewayRows = [
      { ...workspace, foregroundShellSupported: false },
      { ...second, foregroundShellSupported: true },
    ];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toEqual([
      {
        headers: expect.objectContaining({
          'X-Qwen-Tenant-Id': options.tenantId,
          Authorization: `Bearer ${options.java.operatorToken}`,
        }),
        body: expect.objectContaining({
          providerId: second.providerId,
          tenantWorkspaceId: workspaceId,
          foregroundShellSupported: true,
        }),
      },
    ]);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it('backfills Java registration when only the Gateway record exists', async () => {
  upstream
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(
      Response.json({ error: 'not_found' }, { status: 404 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId }),
    );
  await createWorkspace().expect(200, workspace);
  expect(upstream).toHaveBeenCalledTimes(5);
  const storageCall = upstream.mock.calls[2];
  expect(storageCall?.[0]).toBe(
    `${options.java.internalUrl}/internal/managed-workspaces/v1/storage:register-external`,
  );
  expect(storageCall?.[1]).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: expect.objectContaining({
      Authorization: `Bearer ${options.java.operatorToken}`,
      'X-Qwen-Tenant-Id': options.tenantId,
    }),
  });
  expect(JSON.parse(String(storageCall?.[1]?.body))).toMatchObject({
    identity: {
      providerId: workspace.providerId,
      physicalKey: workspace.physicalKey,
      registrationRevision: 1,
    },
    alias: {
      tenantWorkspaceId: workspace.workspaceId,
      aliasPath: workspace.virtualMountRoot,
      mountRoot: workspace.virtualMountRoot,
      isolationClass: workspace.isolationClass,
      privateOwnerActorId: options.actorId,
      ownerSelfRecovery: true,
    },
    idempotencyKey: 'pw-storage-020c3bd371c657963475731ba6e79d37',
  });
  const materializeCall = upstream.mock.calls[3];
  expect(materializeCall?.[0]).toBe(
    `${options.java.internalUrl}/internal/managed-workspaces/v1/workspace:materialize-external`,
  );
  expect(JSON.parse(String(materializeCall?.[1]?.body))).toMatchObject({
    registeredAliasId: workspace.workspaceId,
    displayName: workspace.displayName,
    ownerActorId: options.actorId,
    idempotencyKey: `pw-workspace-${createHash('sha256')
      .update(
        `${options.tenantId}\0${workspace.physicalKey}\0${workspace.workspaceId}`,
      )
      .digest('hex')
      .slice(0, 32)}`,
  });
  expect(upstream.mock.calls[4]?.[0]).toBe(
    `${options.java.url}/api/agent/web-shell/v1/workspaces/get`,
  );
});

it.each(['alias_conflict', 'idempotency_conflict'])(
  'stops backfill before materialization on a storage %s',
  async (code) => {
    upstream
      .mockResolvedValueOnce(Response.json(workspace))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({ error: { code } }, { status: 409 }),
      )
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(
        Response.json({ workspaceId: workspace.workspaceId }),
      );
    await createWorkspace().expect(409);
    expect(upstream).toHaveBeenCalledTimes(3);
  },
);

it('accepts a materialization replay conflict only after Java confirms visibility', async () => {
  upstream
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId }),
    );
  await createWorkspace().expect(200, workspace);
  expect(upstream).toHaveBeenCalledTimes(5);
});

it('fails closed when Java remains absent, fails, or returns an unexpected workspace', async () => {
  for (const replies of [
    [
      Response.json(workspace),
      new Response(null, { status: 404 }),
      Response.json({}),
      Response.json({}),
      new Response(null, { status: 404 }),
    ],
    [Response.json(workspace), new Response(null, { status: 503 })],
    [Response.json({ ...workspace, workspaceId: 'pw_other' })],
  ]) {
    upstream.mockReset();
    upstream.mockImplementation(async () => replies.shift()!);
    const response = await createWorkspace().expect(502);
    expect(response.text).not.toContain(options.java.operatorToken);
    expect(response.text).not.toContain(options.java.signingKey);
  }
  for (const malformed of [
    {
      ...workspace,
      workspaceId: workspace.workspaceId,
      nodeId: workspace.nodeId,
      canonicalRoot: workspace.canonicalRoot,
      virtualMountRoot: workspace.virtualMountRoot,
      providerId: workspace.providerId,
      physicalKey: workspace.physicalKey,
      registrationRevision: 1,
      displayName: workspace.displayName,
      isolationClass: 'invalid',
    },
    { ...workspace, virtualMountRoot: '/etc/passwd', aliasPath: '/etc/passwd' },
    { ...workspace, physicalKey: 'pwk_' + 'b'.repeat(48) },
    { ...workspace, aliasPath: '/personal/other' },
    { ...workspace, canonicalRoot: 'relative/path' },
    { ...workspace, canonicalRoot: '/project2' },
    { ...workspace, nodeId: 'pwn_2' },
    { ...workspace, tenantId: 'other-tenant' },
    { ...workspace, providerId: 'bad provider' },
  ]) {
    upstream.mockReset();
    upstream.mockResolvedValueOnce(Response.json(malformed));
    await createWorkspace().expect(502);
    expect(upstream).toHaveBeenCalledTimes(1);
  }
  upstream.mockReset();
  upstream
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(Response.json({ workspaceId: 'pw_wrong' }));
  await createWorkspace().expect(502);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('supports only root https or exact loopback http gateway management origins', () => {
  expect(isManagedLocalWorkerManagementUrl('https://gateway.example/')).toBe(
    true,
  );
  expect(
    isManagedLocalWorkerManagementUrl('https://gateway.example/qwen'),
  ).toBe(false);
  expect(isManagedLocalWorkerManagementUrl('http://127.0.0.1:8780')).toBe(true);
  expect(isManagedLocalWorkerManagementUrl('http://127.0.0.2:8780')).toBe(true);
  expect(() =>
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      publicUrl: 'https://gateway.example/qwen',
    }),
  ).toThrow('Invalid worker gateway origin');
  expect(() =>
    mountManagedLocalWorkerManagement(express(), {
      ...options,
      java: { ...options.java, url: 'http://127.0.0.2:18881' },
    }),
  ).not.toThrow();
});

it('issues only the one-time enrollment credential to the primary caller', async () => {
  const path = `${base}/enrollment-tokens`;
  await request(app).post(path).send({}).expect(403);
  const issued = {
    pairingId: 'pair',
    displayName: 'demo',
    enrollmentToken: 'qw_enr_example',
    expiresAt: 123,
  };
  for (const input of [{}, { displayName: 'demo' }]) {
    upstream.mockResolvedValueOnce(
      Response.json({
        ...issued,
        deviceToken: 'private',
        providerToken: 'private',
      }),
    );
    await request(app)
      .post(path)
      .set('Authorization', auth)
      .send({ ...input, tenantId: 'other', actorId: 'other', token: 'client' })
      .expect('Cache-Control', 'no-store')
      .expect(200, issued);
    expect(upstream.mock.lastCall?.[1]?.body).toBe(JSON.stringify(input));
  }
  upstream.mockResolvedValueOnce(
    Response.json({ ...issued, enrollmentToken: options.managementToken }),
  );
  await request(app).post(path).set('Authorization', auth).send({}).expect(502);
});

it.each([
  ['/device-codes/approve', { userCode: 'ABCD-EFGH', displayName: 'demo' }],
  ['/device-codes/deny', { userCode: 'ABCD-EFGH' }],
] as const)('limits %s to the owner decision', async (path, fields) => {
  upstream.mockResolvedValueOnce(
    Response.json({
      status: 'ok',
      deviceToken: 'private',
      enrollmentToken: 'private',
    }),
  );
  await request(app)
    .post(base + path)
    .set('Authorization', auth)
    .send({ ...fields, displayName: 'demo', deviceCode: 'private' })
    .expect(200, { status: 'ok' });
  expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toEqual(fields);
});

it('renames and revokes only a single node', async () => {
  const path = `${base}/nodes/pwn_1`;
  upstream.mockImplementation(async () => Response.json({ nodeId: 'pwn_1' }));
  await request(app)
    .patch(path)
    .set('Authorization', auth)
    .send({ displayName: 'new', actorId: 'other' })
    .expect(200);
  await request(app).delete(path).set('Authorization', auth).expect(200);
  expect(
    upstream.mock.calls.map(([, init]) => [init?.method, init?.body]),
  ).toEqual([
    ['PATCH', JSON.stringify({ displayName: 'new' })],
    ['DELETE', undefined],
  ]);
});

it('never forwards unlisted paths or methods', async () => {
  for (const path of [
    '/nodes',
    '/placement:preview',
    '/nodes/pwn_1/probe',
    '/nodes/pwn_1/drain',
    '/nodes/pwn_1/enable',
    '/nodes/pwn_1/rotate-token',
    '/device-codes',
    '/device-codes/poll',
  ]) {
    await request(app)
      .post(base + path)
      .set('Authorization', auth)
      .expect(404);
  }
  await request(app)
    .get(`${base}/nodes/a%2Fb`)
    .set('Authorization', auth)
    .expect(404);
  await request(app)
    .head(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(404);
  await request(app)
    .delete(`${base}/nodes/a%2Fb`)
    .set('Authorization', auth)
    .expect(404);
  await request(app)
    .patch(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(404);
  expect(upstream).not.toHaveBeenCalled();
});

it('rejects malformed, nested and oversized inputs before fetch', async () => {
  for (const input of [[], { displayName: {} }]) {
    await request(app)
      .post(`${base}/enrollment-tokens`)
      .set('Authorization', auth)
      .send(input)
      .expect(400);
  }
  await request(app)
    .post(`${base}/device-codes/approve`)
    .set('Authorization', auth)
    .send({ deviceCode: 'private' })
    .expect(400);
  await request(app)
    .patch(`${base}/nodes/pwn_1`)
    .set('Authorization', auth)
    .send({ displayName: [] })
    .expect(400);
  const post = () =>
    request(app).post(`${base}/workspaces`).set('Authorization', auth);
  await post().type('json').send('{').expect(400);
  await post()
    .send({ nodeId: 'n', path: { token: 'client' } })
    .expect(400);
  await post()
    .send({ nodeId: 'n', path: 'x'.repeat(65536) })
    .expect(413);
  expect(upstream).not.toHaveBeenCalled();
});

it('bounds streamed responses and hides redirects, errors and reflected secrets', async () => {
  upstream
    .mockResolvedValueOnce(Response.redirect('https://other.example'))
    .mockResolvedValueOnce(Response.json({ data: 'x'.repeat(1024 * 1024) }))
    .mockResolvedValueOnce(new Response('{"name":"management\\u002dtest"}'))
    .mockRejectedValueOnce(new Error(options.managementToken))
    .mockResolvedValueOnce(
      Response.json({ message: options.managementToken }, { status: 409 }),
    );
  for (const status of [502, 502, 502, 502, 409]) {
    const response = await request(app)
      .get(`${base}/nodes`)
      .set('Authorization', auth)
      .expect(status);
    expect(response.text).not.toContain(options.managementToken);
    expect(response.headers['location']).toBeUndefined();
  }
});

it('forwards only safe Gateway error codes without upstream messages or tokens', async () => {
  upstream.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'personal_worker_offline',
          message: `private ${options.managementToken}`,
        },
      },
      { status: 503 },
    ),
  );
  const response = await request(app)
    .get(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(503, {
      error: {
        code: 'personal_worker_offline',
        message: 'Worker Gateway request failed',
      },
    });
  expect(response.text).not.toContain(options.managementToken);
  upstream.mockResolvedValueOnce(
    Response.json(
      { error: { code: options.managementToken, message: 'private' } },
      { status: 400 },
    ),
  );
  const rejected = await request(app)
    .get(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(400, {
      error: {
        code: 'worker_gateway_request_failed',
        message: 'Worker Gateway request failed',
      },
    });
  expect(rejected.text).not.toContain(options.managementToken);
});

it('maps a gateway timeout to 504', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  upstream.mockImplementationOnce(async (_, init) => {
    init?.signal?.throwIfAborted();
    return Response.json({});
  });
  await request(app)
    .get(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(504, {
      error: {
        code: 'worker_gateway_timeout',
        message: 'Worker Gateway request failed',
      },
    });
});

it('proxies exact pairing node status lookups and preserves pairing error codes', async () => {
  const payload = { node: null, pairingId: 'pair_1', expiresAt: 123 };
  upstream.mockResolvedValueOnce(Response.json(payload));
  await request(app)
    .get(`${base}/pairings/pair_1/node?other=1`)
    .set('Authorization', auth)
    .expect(200, payload);
  expect(upstream.mock.calls[0]?.[0]).toBe(
    `https://gateway.example${base}/pairings/pair_1/node`,
  );

  upstream.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'personal_worker_pairing_not_found',
          message: `secret ${options.managementToken}`,
        },
      },
      { status: 404 },
    ),
  );
  const missing = await request(app)
    .get(`${base}/pairings/pair_1/node`)
    .set('Authorization', auth)
    .expect(404, {
      error: {
        code: 'personal_worker_pairing_not_found',
        message: 'Worker Gateway request failed',
      },
    });
  expect(missing.text).not.toContain(options.managementToken);

  await request(app)
    .get(`${base}/pairings/pair_1/extra`)
    .set('Authorization', auth)
    .expect(404);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('lists only Java-confirmed workspaces with one signed query per page', async () => {
  const unconfirmed = { ...workspace, workspaceId: 'pw_unconfirmed' };
  const listed = { workspaces: [workspace, unconfirmed] };
  const list = () =>
    request(app).get(`${base}/workspaces`).set('Authorization', auth);
  upstream
    .mockResolvedValueOnce(Response.json(listed))
    .mockResolvedValueOnce(Response.json({ data: [], hasMore: false }))
    .mockResolvedValueOnce(Response.json(listed))
    .mockResolvedValueOnce(
      Response.json({
        data: [{ workspaceId: 'other' }],
        hasMore: true,
        nextCursor: 'next',
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        data: [{ workspaceId: workspace.workspaceId }],
        hasMore: false,
      }),
    );
  await list().expect(200, { workspaces: [] });
  await list().expect(200, { workspaces: [workspace] });
  expect(upstream).toHaveBeenCalledTimes(5);
  const [url, init] = upstream.mock.calls[4]!;
  expect(url).toBe(
    `${options.java.url}/api/agent/web-shell/v1/workspaces/query`,
  );
  expect(JSON.parse(String(init?.body))).toEqual({
    limit: 100,
    cursor: 'next',
  });
  const headers = new Headers(init?.headers);
  expect(headers.get('X-Qwen-Signature')).toMatch(/^v1=/);
  expect(headers.get('X-Qwen-Tenant-Id')).toBe(options.tenantId);
  expect(headers.get('X-Qwen-Actor-Id')).toBe(options.actorId);
});

it('fails the workspace list when Java discovery is unavailable or incomplete', async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json({ data: [], hasMore: true }),
    Response.json({ data: [null], hasMore: false }),
  ]) {
    upstream
      .mockResolvedValueOnce(Response.json({ workspaces: [workspace] }))
      .mockResolvedValueOnce(response);
    await request(app)
      .get(`${base}/workspaces`)
      .set('Authorization', auth)
      .expect(502, {
        error: {
          code: 'worker_gateway_request_failed',
          message: 'Worker Gateway request failed',
        },
      });
  }
});
