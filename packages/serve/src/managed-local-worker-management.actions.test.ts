/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountManagedLocalWorkerManagement } from './managed-local-worker-management.js';

const app = express();
const tenantId = 'installation';
const actorId = 'local-user';
const gateway = 'https://gateway.example';
const java = {
  url: 'http://127.0.0.1:18881',
  internalUrl: 'http://127.0.0.1:18882',
  signingKey: 'signing-test',
  operatorToken: 'operator-test',
};
mountManagedLocalWorkerManagement(app, {
  publicUrl: gateway,
  managementToken: 'management-test',
  tenantId,
  actorId,
  authorized: (req) => req.headers.authorization === 'Bearer test',
  java,
});
const workspaceId = 'pw_64839b025a3f353f';
const workspace = {
  tenantId,
  actorId,
  workspaceId,
  nodeId: 'pwn_1',
  canonicalRoot: '/project',
  virtualMountRoot: `/personal/${workspaceId}`,
  aliasPath: `/personal/${workspaceId}`,
  providerId: 'worker-gateway',
  physicalKey: 'pwk_ebcd8389b7e0a1bd41fdba8734187296e95fddf19c80854f',
  registrationRevision: 7,
  displayName: 'demo',
  isolationClass: 'workspace',
};
const path = `/v1/personal-workers/workspaces/${workspaceId}`;
const upstream = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', upstream.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
});
function visible(state = 'active') {
  upstream
    .mockResolvedValueOnce(
      Response.json(workspace, {
        headers: { 'X-Qwen-Workspace-Management': '1' },
      }),
    )
    .mockImplementationOnce(async (_url, init) => {
      const body: unknown = JSON.parse(String(init?.body ?? '{}'));
      const includeRemoved =
        !!body && typeof body === 'object' && 'includeRemoved' in body
          ? (body as { includeRemoved?: unknown }).includeRemoved === true
          : false;
      if (state === 'removed' && !includeRemoved) {
        return new Response(null, { status: 404 });
      }
      return Response.json({ workspaceId, state });
    });
}
function expectStateQuery(includeRemoved: boolean) {
  const [url, init] = upstream.mock.calls[1]!;
  expect(url).toBe(`${java.url}/api/agent/web-shell/v1/workspaces/get`);
  expect(JSON.parse(String(init?.body))).toEqual(
    includeRemoved ? { workspaceId, includeRemoved: true } : { workspaceId },
  );
}
function post(route: string, body: object) {
  return request(app)
    .post(`${path}/${route}`)
    .set('Authorization', 'Bearer test')
    .set('X-Qwen-Workspace-Revision', '999')
    .send(body);
}

it('rejects unauthenticated or invalid operations before discovery', async () => {
  await request(app)
    .post(`${path}/git`)
    .send({ operation: 'diff' })
    .expect(403);
  await post('git', { operation: 'rename' }).expect(400);
  await post('manage', { operation: 'status' }).expect(400);
  for (const displayName of ['', '  ', 9, 'bad\nname', 'x'.repeat(129)]) {
    await post('manage', { operation: 'rename', displayName }).expect(400);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it('checks the owned binding and signed Java visibility before Git and projects only the selected data', async () => {
  visible();
  const data = { branch: null, changed: 1, diff: '+hey' };
  upstream.mockResolvedValueOnce(Response.json({ ...data, internal: true }));
  await post('git', {
    operation: 'diff',
    path: '/elsewhere',
    actorId: 'other',
  }).expect(200, data);
  expect(upstream.mock.calls[0]).toMatchObject([
    gateway + path,
    {
      method: 'GET',
      headers: {
        'X-Qwen-Actor-Id': actorId,
        'X-Qwen-Tenant-Id': tenantId,
        'X-Qwen-Management-Token': 'management-test',
      },
    },
  ]);
  expectStateQuery(false);
  expect(
    new Headers(upstream.mock.calls[1]?.[1]?.headers).get('X-Qwen-Signature'),
  ).toMatch(/^v1=/);
  expect(upstream.mock.calls[2]).toMatchObject([
    `${gateway}${path}/git`,
    { method: 'POST', body: JSON.stringify({ operation: 'diff' }) },
  ]);
  visible();
  upstream.mockResolvedValueOnce(Response.json(data));
  await post('git', { operation: 'status' }).expect(200, {
    branch: null,
    changed: 1,
  });
});

it('bounds the decoded diff independently of JSON escapes', async () => {
  const diff = '\\'.repeat(512 * 1024);
  visible();
  const data = { branch: 'main', changed: 1, diff };
  upstream.mockResolvedValueOnce(Response.json(data));
  await post('git', { operation: 'diff' }).expect(200, data);
  visible();
  upstream.mockResolvedValueOnce(Response.json({ ...data, diff: diff + 'x' }));
  await post('git', { operation: 'diff' }).expect(502);
});

it('never reports malformed or unavailable Git as a clean tree', async () => {
  visible();
  upstream.mockResolvedValueOnce(Response.json({ branch: null, changed: 0 }));
  await post('git', { operation: 'diff' }).expect(502);
  visible();
  upstream.mockResolvedValueOnce(
    Response.json({ error: 'worker_offline' }, { status: 503 }),
  );
  const response = await post('git', { operation: 'status' }).expect(503);
  expect(response.body.error.code).toBe('worker_offline');
});

it('blocks foreign bindings, missing grants and archived Git', async () => {
  upstream.mockResolvedValueOnce(
    Response.json({ ...workspace, actorId: 'other' }),
  );
  await post('manage', { operation: 'remove' }).expect(502);
  upstream
    .mockResolvedValueOnce(
      Response.json(workspace, {
        headers: { 'X-Qwen-Workspace-Management': '1' },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await post('manage', { operation: 'remove' }).expect(404);
  visible('removed');
  await post('git', { operation: 'status' }).expect(404);
  expect(upstream).toHaveBeenCalledTimes(5);
});

it.each(['gateway', 'legacy', 'conflict'])(
  'checks the storage receipt before backfilling revision 7 (%s)',
  async (prior) => {
    const hash = '4df27e7d55ee88634c6c279d0d067609';
    const conflict = (code: string) =>
      Response.json({ error: { code } }, { status: 409 });
    upstream
      .mockResolvedValueOnce(Response.json(workspace))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    if (prior !== 'gateway') {
      upstream.mockResolvedValueOnce(conflict('alias_conflict'));
    }
    upstream
      .mockResolvedValueOnce(
        prior === 'conflict'
          ? conflict('idempotency_conflict')
          : Response.json({}),
      )
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ workspaceId, state: 'active' }));
    await request(app)
      .post('/v1/personal-workers/workspaces')
      .set('Authorization', 'Bearer test')
      .send({ nodeId: workspace.nodeId, path: workspace.canonicalRoot })
      .expect(prior === 'conflict' ? 409 : 200);
    const body = (index: number) =>
      JSON.parse(String(upstream.mock.calls[index]?.[1]?.body)) as Record<
        string,
        unknown
      >;
    expect(body(2)).toMatchObject({
      idempotencyKey: `pw-storage-${hash}`,
      identity: { registrationRevision: 7 },
    });
    if (prior !== 'gateway') {
      expect(body(3)).toMatchObject({
        idempotencyKey: `pw-reg-${workspaceId}:storage`,
        identity: body(2)['identity'],
        alias: body(2)['alias'],
      });
    }
    if (prior === 'conflict') {
      expect(upstream).toHaveBeenCalledTimes(4);
      return;
    }
    expect(body(prior === 'gateway' ? 3 : 4)).toMatchObject({
      registeredAliasId: workspaceId,
      idempotencyKey: `pw-workspace-${hash}`,
    });
  },
);

it('finishes interrupted removal on explicit rebind without reusing the old ID', async () => {
  const id = 'pw_48d13e299c41507e';
  const next = {
    ...workspace,
    workspaceId: id,
    registrationRevision: 8,
    virtualMountRoot: `/personal/${id}`,
    aliasPath: `/personal/${id}`,
  };
  visible('removed');
  upstream
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(next))
    .mockResolvedValueOnce(Response.json({ workspaceId: id, state: 'active' }));
  const list = '/v1/personal-workers/workspaces';
  await request(app)
    .post(list)
    .set('Authorization', 'Bearer test')
    .send({ nodeId: workspace.nodeId, path: workspace.canonicalRoot })
    .expect(200, next);
  expectStateQuery(true);
  expect(upstream.mock.calls[2]).toMatchObject([
    `${gateway}${path}/manage`,
    {
      headers: { 'X-Qwen-Workspace-Revision': '7' },
      body: JSON.stringify({ operation: 'remove' }),
    },
  ]);
  expect(upstream.mock.calls[3]?.[0]).toBe(upstream.mock.calls[0]?.[0]);
  expect((upstream.mock.calls[3]?.[1] as RequestInit | undefined)?.body).toBe(
    (upstream.mock.calls[0]?.[1] as RequestInit | undefined)?.body,
  );
});

it('cleans Java-removed leftover Gateway rows on failed re-adds, offline or online', async () => {
  const listUrl = '/v1/personal-workers/workspaces';
  upstream
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'node_offline' } }, { status: 503 }),
    )
    .mockResolvedValueOnce(Response.json({ workspaces: [workspace] }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId, state: 'removed' }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'node_offline' } }, { status: 503 }),
    );
  await request(app)
    .post(listUrl)
    .set('Authorization', 'Bearer test')
    .send({ nodeId: workspace.nodeId, path: workspace.canonicalRoot })
    .expect(503);
  expect(upstream).toHaveBeenCalledTimes(5);
  expect(upstream.mock.calls[3]?.[0]).toBe(`${gateway}${path}/manage`);
  expect(upstream.mock.calls[4]?.[0]).toBe(`${gateway}${listUrl}`);

  upstream.mockReset();
  upstream
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'node_offline' } }, { status: 503 }),
    )
    .mockResolvedValueOnce(Response.json({ workspaces: [workspace] }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId, state: 'removed' }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(workspace))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId, state: 'active' }),
    );
  await request(app)
    .post(listUrl)
    .set('Authorization', 'Bearer test')
    .send({ nodeId: workspace.nodeId, path: workspace.canonicalRoot })
    .expect(200);
});

it('treats remove of a workspace already removed in both stores as idempotent 200', async () => {
  upstream
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId, state: 'removed' }),
    );
  await post('manage', { operation: 'remove' }).expect(200, { ok: true });
  expectStateQuery(true);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('still returns 404 on remove when Gateway 404 is not backed by Java removed state', async () => {
  upstream
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ workspaceId: workspace.workspaceId, state: 'active' }),
    );
  await post('manage', { operation: 'remove' }).expect(404);
});

it('uses a fresh timeout signal for the second remove forward attempt', async () => {
  visible();
  upstream
    .mockResolvedValueOnce(
      Response.json({
        workspaceId: workspace.workspaceId,
        operation: 'remove',
      }),
    )
    .mockRejectedValueOnce(new Error('socket reset'))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await post('manage', { operation: 'remove' }).expect(200, { ok: true });
  expect(upstream).toHaveBeenCalledTimes(5);
  const firstSignal = (upstream.mock.calls[3]?.[1] as RequestInit | undefined)
    ?.signal;
  const secondSignal = (upstream.mock.calls[4]?.[1] as RequestInit | undefined)
    ?.signal;
  expect(firstSignal).toBeInstanceOf(AbortSignal);
  expect(secondSignal).toBeInstanceOf(AbortSignal);
  expect(secondSignal).not.toBe(firstSignal);
  expect(secondSignal?.aborted).toBe(false);
});

it('accepts workspace IDs derived by the Gateway contract for every revision', async () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL(
        './contracts/personal-worker-workspace-id.fixtures.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as {
    cases: Array<{
      canonicalRoot: string;
      physicalKey: string;
      registrationRevision: number;
      workspaceId: string;
    }>;
  };
  for (const item of vectors.cases) {
    const candidate = {
      ...workspace,
      workspaceId: item.workspaceId,
      canonicalRoot: item.canonicalRoot,
      physicalKey: item.physicalKey,
      registrationRevision: item.registrationRevision,
      virtualMountRoot: `/personal/${item.workspaceId}`,
      aliasPath: `/personal/${item.workspaceId}`,
    };
    upstream
      .mockResolvedValueOnce(
        Response.json(candidate, {
          headers: { 'X-Qwen-Workspace-Management': '1' },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ workspaceId: item.workspaceId, state: 'active' }),
      )
      .mockResolvedValueOnce(
        Response.json({ workspaceId: item.workspaceId, operation: 'remove' }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    await request(app)
      .post(`/v1/personal-workers/workspaces/${item.workspaceId}/manage`)
      .set('Authorization', 'Bearer test')
      .send({ operation: 'remove' })
      .expect(200, { ok: true });
  }
});

it('rejects a mismatched generation before consulting Java', async () => {
  upstream.mockResolvedValueOnce(
    Response.json({ ...workspace, registrationRevision: 8 }),
  );
  await post('manage', { operation: 'remove' }).expect(502);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('does not commit Java changes against a legacy gateway', async () => {
  upstream.mockResolvedValueOnce(Response.json(workspace));
  await post('manage', { operation: 'remove' }).expect(501);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('returns 501 for Git reads on a legacy gateway before consulting Java', async () => {
  upstream.mockResolvedValueOnce(Response.json(workspace));
  await post('git', { operation: 'status' }).expect(501);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('rejects concurrent mutations until both stores have acknowledged the first', async () => {
  visible();
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  upstream
    .mockResolvedValueOnce(Response.json({}))
    .mockReturnValueOnce(pending);
  const first = post('manage', { operation: 'rename', displayName: 'A' })
    .expect(200)
    .then(() => {});
  try {
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(4));
    await post('manage', { operation: 'rename', displayName: 'B' }).expect(409);
    expect(upstream).toHaveBeenCalledTimes(4);
  } finally {
    finish(Response.json({ ok: true }));
    await first;
  }
});

it('renames through the operator first, then forwards only server-fenced data', async () => {
  visible();
  upstream
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ ok: true, internal: true }));
  await post('manage', {
    operation: 'rename',
    displayName: ' New ',
    ownerActorId: 'other',
    requestId: 'other',
  }).expect(200, { ok: true });
  expectStateQuery(false);
  expect(upstream.mock.calls[2]).toMatchObject([
    `${java.internalUrl}/internal/managed-workspaces/v1/workspace:manage-external`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${java.operatorToken}`,
        'X-Qwen-Tenant-Id': tenantId,
      },
    },
  ]);
  expect(JSON.parse(String(upstream.mock.calls[2]?.[1]?.body))).toEqual({
    workspaceId,
    ownerActorId: actorId,
    operation: 'rename',
    displayName: 'New',
    requestId: expect.stringMatching(/^[\da-f-]{36}$/),
  });
  expect(upstream.mock.calls[3]).toMatchObject([
    `${gateway}${path}/manage`,
    {
      headers: { 'X-Qwen-Workspace-Revision': '7' },
      body: JSON.stringify({ operation: 'rename', displayName: 'New' }),
    },
  ]);
});

it.each([409, 404])(
  'does not modify Gateway when Java rejects removal with %s',
  async (status) => {
    visible();
    upstream.mockResolvedValueOnce(new Response(null, { status }));
    await post('manage', { operation: 'remove' }).expect(
      status === 409 ? 409 : 502,
    );
    expect(upstream).toHaveBeenCalledTimes(3);
  },
);

it('retries a transient removal failure without refreshing the binding revision', async () => {
  visible('removed');
  upstream
    .mockResolvedValueOnce(Response.json({}))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await post('manage', { operation: 'remove', displayName: 'ignored' }).expect(
    200,
    { ok: true },
  );
  expectStateQuery(true);
  expect(
    JSON.parse(String(upstream.mock.calls[2]?.[1]?.body)),
  ).not.toHaveProperty('displayName');
  expect(upstream.mock.calls.slice(3)).toEqual(
    Array(2).fill([
      `${gateway}${path}/manage`,
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Qwen-Workspace-Revision': '7' }),
        body: JSON.stringify({ operation: 'remove' }),
      }),
    ]),
  );
});
