/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { TeamTextModel } from './managed-team-text-model.js';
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

function setup(model?: TeamTextModel) {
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
    model,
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

it.each([true, false])(
  'filters chat capability on query and share when enabled=%s',
  async (enabled) => {
    const { login, post } = setup(enabled ? vi.fn<TeamTextModel>() : undefined);
    const fetch = vi.spyOn(globalThis, 'fetch');
    onTestFinished(() => {
      fetch.mockRestore();
    });
    for (const user of ['alice', 'admin']) {
      const token = await login(user);
      const show = enabled && user === 'alice';
      const active = {
        sessionId: randomUUID(),
        mine: true,
        shared: false,
        canShare: true,
      };
      const closed = { ...active, sessionId: randomUUID() };
      const data = [
        { ...active, canChat: true },
        { ...closed, canChat: false },
      ];
      fetch.mockResolvedValueOnce(Response.json({ data }));
      await post('sessions/query', token, {
        workspaceId: 'w',
        limit: 50,
      }).expect(200, { data: show ? data : [active, closed] });
      fetch.mockResolvedValueOnce(
        Response.json({ shared: false, canChat: true }),
      );
      await post('sessions/share', token, {
        workspaceId: 'w',
        sessionId: active.sessionId,
        shared: false,
      }).expect(
        200,
        show ? { shared: false, canChat: true } : { shared: false },
      );
    }
  },
);

it.each(['READER', 'NONE'])(
  'stops a pending chat when an operator grant changes to %s',
  async (role) => {
    const model = vi.fn<TeamTextModel>(
      (_, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { member, login, post } = setup(model);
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
    await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
    const grant = { workspaceId: 'w', actorId: member.actorId };
    await post('members/set', admin, { ...grant, role: 'OPERATOR' }).expect(
      200,
    );
    expect(model.mock.calls[0][1].aborted).toBe(false);
    await post('members/set', admin, { ...grant, role }).expect(200);
    const revoked = await running;
    expect(revoked.status).toBe(409);
    expect(revoked.body).toEqual({ error: 'session_not_chattable' });
    expect(model.mock.calls[0][1].aborted).toBe(true);
  },
);

it('aborts an in-flight chat model when the member logs out', async () => {
  const model = vi.fn<TeamTextModel>(
    (_, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const { login, post, api } = setup(model);
  const alice = await login('alice');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ version: 'v1', messages: [] }));
  onTestFinished(() => {
    fetch.mockRestore();
  });
  const running = post('sessions/chat', alice, {
    workspaceId: 'w',
    sessionId: randomUUID(),
    requestId: randomUUID(),
    text: 'Hello',
  }).then((response) => response);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  await api
    .post('/team/auth/logout')
    .auth(alice, { type: 'bearer' })
    .send({})
    .expect(204);
  expect(model.mock.calls[0][1].aborted).toBe(true);
  const loggedOut = await running;
  expect(loggedOut.status).toBe(401);
  expect(loggedOut.body).toEqual({ error: 'invalid_credentials' });
  expect(fetch).toHaveBeenCalledOnce();
});

it('enforces the 32KB chat body parser only on accepted chat route spellings', async () => {
  const model = vi.fn<TeamTextModel>().mockResolvedValue('reply');
  const { api, login } = setup(model);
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
