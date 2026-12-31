/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

it('signs discovery and explicit empty creation as the member, and restricts grant writes to the owner', async () => {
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
  const { router } = createTeamAuth(users, 'setup', {
    actorId: admin.actorId,
    tenantId: 'tenant',
    signingKey: 'test',
    javaUrl: 'http://127.0.0.1:12345',
    agentId: 'qwen-code',
  });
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
    expect(fetch).not.toHaveBeenCalled();
    await post('members/set', a, grant).expect(200);
    await post('query', m, { limit: 50 }).expect(200);
    await post('sessions/create', m, {
      idempotencyKey,
      workspaceId: 'w',
    }).expect(200);
    expect(
      fetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get('X-Qwen-Actor-Id'),
      ),
    ).toEqual([admin.actorId, member.actorId, member.actorId]);
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      agentId: 'qwen-code',
      workspace: { workspaceId: 'w' },
      idempotencyKey,
    });
  } finally {
    fetch.mockRestore();
  }
});
