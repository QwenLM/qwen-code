/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPrimaryRuntimeCredentialGate } from './auth.js';
import { mountManagedLocalWorkerManagement } from './managed-local-worker-management.js';

const base = '/v1/personal-workers';
const auth = 'Bearer primary-test';
const options = {
  publicUrl: 'https://gateway.example/',
  managementToken: 'management-test',
  tenantId: 'installation',
  actorId: 'local-user',
  authorized: createPrimaryRuntimeCredentialGate('primary-test'),
};
const app = express();
mountManagedLocalWorkerManagement(app, options);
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

it('uses only server credentials and the supported discovery query', async () => {
  const result = { nodes: [{ nodeId: 'pwn_1' }] };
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
    upstream.mockResolvedValueOnce(Response.json({}));
    await request(app)
      .get(`${base}${path}?includeRevoked=true`)
      .set('Authorization', auth)
      .expect(200);
    expect(upstream.mock.calls[0]?.[0]).toBe(
      `https://gateway.example${base}${path}`,
    );
  },
);

it.each(['/probe-directory', '/workspaces'])(
  'projects the client fields for %s',
  async (path) => {
    const probe = { nodeId: 'pwn_1', path: '/project' };
    const workspace = {
      ...probe,
      displayName: 'demo',
      isolationClass: 'workspace',
      idempotencyKey: 'key',
    };
    upstream.mockResolvedValueOnce(Response.json({ allowed: true }));
    await request(app)
      .post(base + path)
      .set('Authorization', auth)
      .send({
        ...workspace,
        tenantId: 'other',
        actorId: 'other',
        token: 'client',
      })
      .expect(200, { allowed: true });
    expect(upstream).toHaveBeenCalledWith(
      `https://gateway.example${base}${path}`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(path === '/workspaces' ? workspace : probe),
      }),
    );
  },
);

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

it('maps a gateway timeout to 504', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  upstream.mockImplementationOnce(async (_, init) => {
    init?.signal?.throwIfAborted();
    return Response.json({});
  });
  await request(app)
    .get(`${base}/nodes`)
    .set('Authorization', auth)
    .expect(504);
});
