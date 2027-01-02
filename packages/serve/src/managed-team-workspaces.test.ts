/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { parseTeamModels } from './managed-team-catalog.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

const { debugLogger } = vi.hoisted(() => ({
  debugLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLogger,
}));

function setup(models?: ReturnType<typeof parseTeamModels>) {
  const admin: TeamUser = {
    actorId: randomUUID(),
    username: 'admin',
    enabled: true,
    role: 'ADMIN',
  };
  const member: TeamUser = {
    actorId: randomUUID(),
    username: 'alice',
    enabled: true,
    role: 'MEMBER',
  };
  const users: TeamUsers = {
    needsSetup: () => false,
    get: (id) => [admin, member].find((u) => u.actorId === id),
    authenticate: async (name) => (name === 'admin' ? admin : member),
    setup: vi.fn(),
    list: vi.fn(),
    create: vi.fn(),
    changePassword: vi.fn(),
    resetPassword: vi.fn(),
    setEnabled: vi.fn(),
  };
  let settings:
    | { directory: string; models: ReturnType<typeof parseTeamModels> }
    | undefined;
  if (models) {
    const directory = mkdtempSync(path.join(tmpdir(), 'team-ws-models-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    settings = { directory, models };
  }
  const { router } = createTeamAuth(
    users,
    'setup',
    {
      actorId: admin.actorId,
      tenantId: 'tenant',
      signingKey: 'test',
      javaUrl: 'http://127.0.0.1:12345',
      agentId: 'qwen-code',
    },
    settings,
  );
  const api = request(express().use('/team', router));
  const post = (route: string, token: string, body: object) =>
    api
      .post('/team/workspaces/' + route)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
  async function login(username: string) {
    const r = await api
      .post('/team/auth/login')
      .send({ username, password: 'example-password' })
      .expect(200);
    return r.body.token as string;
  }
  return { member, admin, post, api, login };
}

it('signs discovery and explicit empty creation as the member, and restricts grant writes to the owner', async () => {
  const { member, admin, post, api, login } = setup();
  const a = await login('admin');
  const m = await login('alice');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ data: [] }));
  try {
    const grant = { workspaceId: 'w', actorId: member.actorId, role: 'READER' };
    await post('members/set', m, grant).expect(403);
    await post('members/set', a, { ...grant, role: 'OWNER' }).expect(400);
    await post('members/set', a, { ...grant, actorId: admin.actorId }).expect(
      400,
    );
    const idempotencyKey = randomUUID();
    await post('sessions/create', m, { idempotencyKey }).expect(400);
    await post('sessions/create', m, {
      idempotencyKey,
      workspaceId: 'w',
      input: 'not allowed',
    }).expect(400);
    const session = { workspaceId: 'w', sessionId: randomUUID() };
    await post('sessions/query', m, { limit: 20 }).expect(400);
    await post('sessions/read', m, {
      ...session,
      limit: 20,
      actorId: admin.actorId,
    }).expect(400);
    await post('sessions/share', m, { ...session, shared: 'false' }).expect(
      400,
    );
    await post('sessions/create', m, {
      idempotencyKey,
      workspaceId: 'w',
      cwdRelative: '.',
    }).expect(400);
    expect(fetch).not.toHaveBeenCalled();
    await post('members/set', a, grant).expect(200);
    await post('query', m, { limit: 50 }).expect(200);
    const selection = { workspaceId: 'w', idempotencyKey };
    fetch.mockResolvedValueOnce(
      Response.json({ workspaceId: 'w', defaultCwdRelative: 'example' }),
    );
    await post('sessions/create', m, selection).expect(200);
    expect(String(fetch.mock.calls[2][0])).toBe(
      'http://127.0.0.1:12345/api/agent/web-shell/v1/workspaces/get',
    );
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      workspaceId: 'w',
    });
    expect(
      fetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get('X-Qwen-Actor-Id'),
      ),
    ).toEqual([admin.actorId, member.actorId, member.actorId, member.actorId]);
    expect(String(fetch.mock.calls[3][0])).toContain('/sessions/create');
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({
      agentId: 'qwen-code',
      workspace: { workspaceId: 'w', cwdRelative: 'example' },
      idempotencyKey,
    });
    fetch.mockResolvedValueOnce(
      Response.json({ detail: 'private' }, { status: 403 }),
    );
    await post('members/set', a, { ...grant, role: 'NONE' }).expect(403);
    const audit = await api
      .get('/team/audit')
      .auth(a, { type: 'bearer' })
      .expect(200);
    const timestamp = expect.any(String);
    const target = {
      timestamp,
      actorId: admin.actorId,
      targetActorId: member.actorId,
      workspaceId: 'w',
    };
    expect(audit.body.records.slice(0, 3)).toEqual([
      {
        ...target,
        operation: 'members.revoke',
        status: 403,
        outcome: 'rejected',
      },
      {
        timestamp,
        actorId: member.actorId,
        workspaceId: 'w',
        operation: 'sessions.create',
        status: 200,
        outcome: 'allowed',
      },
      {
        ...target,
        operation: 'members.grantReader',
        status: 200,
        outcome: 'allowed',
      },
    ]);
    expect(audit.text).not.toContain('not allowed');
    expect(audit.text).not.toContain(idempotencyKey);
    for (const [action, body] of Object.entries({
      query: { workspaceId: 'w', limit: 20 },
      read: { ...session, limit: 20 },
      share: { ...session, shared: true },
    })) {
      await post(`sessions/${action}`, m, body).expect(200);
      const [url, init] = fetch.mock.calls.at(-1)!;
      expect(String(url)).toBe(
        `http://127.0.0.1:12345/internal/managed-workspaces/v1/sessions/${action}`,
      );
      expect(new Headers(init?.headers).get('X-Qwen-Actor-Id')).toBe(
        member.actorId,
      );
      expect(JSON.parse(String(init?.body))).toEqual(body);
    }
    await post('sessions/share', m, { ...session, shared: false }).expect(200);
    const page = {
      items: [
        {
          itemId: 'u',
          role: 'user',
          content: [{ type: 'input_text', text: 'Question' }],
        },
        {
          itemId: 'a',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Answer' }],
        },
      ],
      hasMore: true,
      nextCursor: 'older',
    };
    fetch.mockResolvedValueOnce(Response.json(page));
    await post('sessions/read', m, { ...session, limit: 20 }).expect(200, page);
    const recent = await api
      .get('/team/audit')
      .auth(a, { type: 'bearer' })
      .expect(200);
    const sharing = {
      timestamp,
      actorId: member.actorId,
      workspaceId: 'w',
      status: 200,
      outcome: 'allowed',
    };
    expect(recent.body.records.slice(0, 2)).toEqual([
      { ...sharing, operation: 'sessions.unshare' },
      { ...sharing, operation: 'sessions.share' },
    ]);
    expect(recent.body.records).toContainEqual(
      expect.objectContaining({
        operation: 'sessions.setSharing',
        status: 400,
      }),
    );
    expect(recent.text).not.toContain(session.sessionId);

    debugLogger.error.mockClear();
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await post('query', m, { limit: 50 }).expect(502);
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await post('sessions/create', m, selection).expect(502);
    fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    await post('query', m, { limit: 50 }).expect(502);
    fetch.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await post('query', m, { limit: 50 }).expect(502);
    fetch.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await post('sessions/create', m, selection).expect(502);
    expect(debugLogger.error).toHaveBeenCalledTimes(5);

    fetch.mockClear();
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await post('sessions/create', m, selection).expect(404);
    for (const result of [
      { workspaceId: 'other', defaultCwdRelative: '.' },
      { workspaceId: 'w' },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(result));
      await post('sessions/create', m, selection).expect(502);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockImplementationOnce(async () => {
      await api
        .post('/team/auth/logout')
        .auth(m, { type: 'bearer' })
        .send({})
        .expect(204);
      return Response.json({ workspaceId: 'w', defaultCwdRelative: 'example' });
    });
    await post('sessions/create', m, selection).expect(401);
    expect(fetch).toHaveBeenCalledTimes(4);
    member.enabled = false;
    fetch.mockClear();
    await post('members/set', a, { ...grant, role: 'READER' }).expect(400);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json({ members: [] }));
    await post('members/set', a, { ...grant, role: 'NONE' }).expect(200);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      ...grant,
      role: 'NONE',
    });
  } finally {
    fetch.mockRestore();
  }
});

it.each(['granted', 'ungranted', 'legacy', 'disabled'] as const)(
  'filters chat capability and models on query and share when mode=%s',
  async (mode) => {
    const catalog =
      mode === 'disabled'
        ? undefined
        : mode === 'legacy'
          ? [{ id: 'default', model: 'Fast', port: 11434, legacy: true }]
          : [{ id: 'small', model: 'Fast', port: 11434, legacy: false }];
    const { member, login, post, api } = setup(catalog);
    const adminToken = await login('admin');
    const aliceToken = await login('alice');
    if (mode === 'granted') {
      await api
        .put('/team/models')
        .auth(adminToken, { type: 'bearer' })
        .send({
          actorId: member.actorId,
          modelIds: ['small'],
          expectedModelIds: [],
        })
        .expect(204);
    }
    const fetch = vi.spyOn(globalThis, 'fetch');
    onTestFinished(() => {
      fetch.mockRestore();
    });
    const exposed = [
      mode === 'legacy'
        ? { id: 'default', model: 'Fast' }
        : { id: 'small', model: 'Fast' },
    ];
    const upstreamModels = [{ id: 'java-upstream', model: 'upstream' }];
    for (const [user, token] of [
      ['alice', aliceToken],
      ['admin', adminToken],
    ] as const) {
      const active = {
        sessionId: randomUUID(),
        mine: true,
        shared: false,
        canShare: true,
      };
      const closed = { ...active, sessionId: randomUUID() };
      const data = [
        { ...active, canChat: true, models: upstreamModels },
        { ...closed, canChat: false, models: upstreamModels },
      ];
      fetch.mockResolvedValueOnce(Response.json({ data }));
      const expectedQuery =
        mode === 'disabled' || user === 'admin'
          ? [active, closed]
          : mode === 'granted' || mode === 'legacy'
            ? [
                { ...active, canChat: true, models: exposed },
                { ...closed, canChat: false },
              ]
            : [
                { ...active, canChat: false },
                { ...closed, canChat: false },
              ];
      await post('sessions/query', token, {
        workspaceId: 'w',
        limit: 50,
      }).expect(200, { data: expectedQuery });
      fetch.mockResolvedValueOnce(
        Response.json({ shared: false, canChat: true, models: upstreamModels }),
      );
      const expectedShare =
        mode === 'disabled' || user === 'admin'
          ? { shared: false }
          : mode === 'granted' || mode === 'legacy'
            ? { shared: false, canChat: true, models: exposed }
            : { shared: false, canChat: false };
      await post('sessions/share', token, {
        workspaceId: 'w',
        sessionId: active.sessionId,
        shared: false,
      }).expect(200, expectedShare);
    }
    if (mode === 'granted') {
      fetch.mockResolvedValueOnce(
        Response.json({
          shared: false,
          canChat: false,
          models: upstreamModels,
        }),
      );
      await post('sessions/share', aliceToken, {
        workspaceId: 'w',
        sessionId: randomUUID(),
        shared: false,
      }).expect(200, { shared: false, canChat: false });
    }
  },
);

it.each(['READER', 'NONE'])(
  'stops a pending chat when an operator grant changes to %s',
  async (role) => {
    let seen = false;
    let aborted = false;
    const server = createServer((_req, res) => {
      seen = true;
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const { port } = server.address() as AddressInfo;
    const { member, login, post, api } = setup([
      { id: 'default', model: 'm', port, legacy: true },
    ]);
    const admin = await login('admin');
    const alice = await login('alice');
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ members: [] }));
    onTestFinished(() => {
      fetch.mockRestore();
    });
    fetch.mockResolvedValueOnce(Response.json({ version: 'v1', messages: [] }));
    const running = post('sessions/chat', alice, {
      workspaceId: 'w',
      sessionId: randomUUID(),
      requestId: randomUUID(),
      text: 'Hello',
    }).then((response) => response);
    await vi.waitFor(() => expect(seen).toBe(true));
    const grant = { workspaceId: 'w', actorId: member.actorId };
    await post('members/set', admin, { ...grant, role: 'OPERATOR' }).expect(
      200,
    );
    expect(aborted).toBe(false);
    await post('members/set', admin, { ...grant, role }).expect(200);
    const revoked = await running;
    expect(revoked.status).toBe(409);
    expect(revoked.body).toEqual({ error: 'session_not_chattable' });
    await api.get('/team/auth/me').auth(alice, { type: 'bearer' }).expect(200);
    await vi.waitFor(() => expect(aborted).toBe(true));
  },
);

it('aborts a pending chat and closes its upstream connection on router logout', async () => {
  let seen = false;
  let aborted = false;
  const server = createServer((_req, res) => {
    seen = true;
    res.on('close', () => {
      if (!res.writableEnded) aborted = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  const { login, post, api } = setup([
    { id: 'default', model: 'm', port, legacy: true },
  ]);
  const alice = await login('alice');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('chat-context')
          ? { version: 'v1', messages: [] }
          : { saved: true },
      ),
    );
  onTestFinished(() => {
    fetch.mockRestore();
  });
  const running = post('sessions/chat', alice, {
    workspaceId: 'w',
    sessionId: randomUUID(),
    requestId: randomUUID(),
    text: 'Hello',
  }).then((response) => response);
  await vi.waitFor(() => expect(seen).toBe(true));
  await api
    .post('/team/auth/logout')
    .auth(alice, { type: 'bearer' })
    .send({})
    .expect(204);
  expect(await running).toMatchObject({
    status: 401,
    body: { error: 'invalid_credentials' },
  });
  await vi.waitFor(() => expect(aborted).toBe(true));
  expect(fetch).toHaveBeenCalledOnce();
});

it('enforces the 32KB chat body parser only on accepted chat route spellings', async () => {
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'reply' } }],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  const { api, login } = setup([
    { id: 'default', model: 'm', port, legacy: true },
  ]);
  const alice = await login('alice');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('chat-context')
          ? { version: 'v1', messages: [] }
          : { saved: true },
      ),
    );
  onTestFinished(() => {
    fetch.mockRestore();
  });
  const text = '汉'.repeat(3500);
  for (const route of ['sessions/chat', 'sessions/chat/', 'SESSIONS/CHAT']) {
    const res = await api
      .post(`/team/workspaces/${route}`)
      .auth(alice, { type: 'bearer' })
      .send({
        workspaceId: 'w',
        sessionId: randomUUID(),
        requestId: randomUUID(),
        text,
      });
    expect(res.status).toBe(200);
  }
  const before = fetch.mock.calls.length;
  await api
    .post('/team/workspaces/sessions/chat')
    .auth(alice, { type: 'bearer' })
    .send({
      workspaceId: 'w',
      sessionId: randomUUID(),
      requestId: randomUUID(),
      text: 'a'.repeat(33_000),
    })
    .expect(400, { error: 'invalid_input' });
  await api
    .post('/team/auth/login')
    .send({ username: 'alice', password: 'x'.repeat(9000) })
    .expect(400, { error: 'invalid_input' });
  expect(fetch).toHaveBeenCalledTimes(before);
});
