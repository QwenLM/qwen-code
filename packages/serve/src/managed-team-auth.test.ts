/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

const admin: TeamUser = {
  actorId: 'a',
  username: 'admin',
  role: 'ADMIN',
  enabled: true,
};
const member: TeamUser = {
  actorId: 'b',
  username: 'alice',
  role: 'MEMBER',
  enabled: true,
};
const password = 'example-password';
const credentials = { username: member.username, password };

function fixture(needsSetup = false) {
  const accounts = new Map([
    ['a', admin],
    ['b', member],
  ]);
  const users = {
    needsSetup: () => needsSetup,
    setup: vi.fn(async () => {
      needsSetup = false;
      return admin;
    }),
    get: (id: string) => accounts.get(id),
    list: () => [...accounts.values()],
    authenticate: vi.fn(async (name: string, secret: string) =>
      secret === password
        ? [...accounts.values()].find((u) => u.username === name)
        : undefined,
    ),
    create: vi.fn(async () => member),
    changePassword: vi.fn(async () => {}),
    resetPassword: vi.fn(async () => {}),
    setEnabled: vi.fn(async (id: string, enabled: boolean) => {
      const user = accounts.get(id);
      if (!user) throw new Error('not_found');
      accounts.set(id, { ...user, enabled });
    }),
  };
  const { router, resolve, trackSocket } = createTeamAuth(
    users as TeamUsers,
    'initial',
  );
  const api = request(express().use('/team', router));
  async function login(user = member): Promise<string> {
    const res = await api
      .post('/team/auth/login')
      .send({ username: user.username, password })
      .expect(200);
    expect(res.body).toEqual({ user, token: expect.any(String) });
    return res.body.token;
  }
  return { api, users, resolve, login, accounts, trackSocket };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('closes idle sockets at session expiry without another request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { login, trackSocket } = fixture();
  const token = await login(admin);
  const socket = new PassThrough();
  expect(trackSocket(token, socket)).toBe(true);
  vi.advanceTimersByTime(12 * 3600_000 - 1);
  expect(socket.destroyed).toBe(false);
  vi.advanceTimersByTime(1);
  expect(socket.destroyed).toBe(true);
  expect(trackSocket(token, new PassThrough())).toBe(false);
});

it('closes only the logged-out session, then all remaining sockets on password change', async () => {
  const { api, login, trackSocket } = fixture();
  const first = await login(admin);
  const second = await login(admin);
  const sockets = [new PassThrough(), new PassThrough(), new PassThrough()];
  trackSocket(first, sockets[0]);
  trackSocket(second, sockets[1]);
  trackSocket(second, sockets[2]);
  await api
    .post('/team/auth/logout')
    .auth(first, { type: 'bearer' })
    .expect(204);
  expect(sockets.map((s) => s.destroyed)).toEqual([true, false, false]);
  await api
    .put('/team/auth/password')
    .auth(second, { type: 'bearer' })
    .send({ currentPassword: password, password: 'replacement' })
    .expect(204);
  expect(sockets.every((s) => s.destroyed)).toBe(true);
});

it('requires the bootstrap bearer, serializes setup and never accepts it as a session', async () => {
  const { api, users, resolve } = fixture(true);
  await api.get('/team/auth/status').expect(200, { needsSetup: true });
  await api.post('/team/auth/login').send(credentials).expect(401);
  expect(users.authenticate).not.toHaveBeenCalled();
  const setup = () => api.post('/team/auth/setup').send({ password });
  await setup().expect(401, { error: 'invalid_credentials' });
  await setup().auth('invalid', { type: 'bearer' }).expect(401);
  expect(users.setup).not.toHaveBeenCalled();
  const results = await Promise.all(
    [setup(), setup()].map((r) => r.auth('initial', { type: 'bearer' })),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(users.setup).toHaveBeenCalledExactlyOnceWith(password);
  const body = results.find((r) => r.status === 200)!.body;
  expect(body.user).toEqual(admin);
  expect(resolve(body.token)).toEqual(admin);
  expect(resolve('initial')).toBeUndefined();
  await api.get('/team/auth/status').expect(200, { needsSetup: false });
});

it('checks origin, JSON types, parsing and size before authenticating', async () => {
  const { api, users } = fixture();
  const post = () => api.post('/team/auth/login').set('Host', 'local:1234');
  await post()
    .set('Origin', 'https://local:1234')
    .send(credentials)
    .expect(403);
  await post()
    .set('Sec-Fetch-Site', 'cross-site')
    .send(credentials)
    .expect(403);
  await post().type('form').send(credentials).expect(400);
  await post().type('json').send('{').expect(400, { error: 'invalid_input' });
  await post()
    .send({ ...credentials, password: ['x'] })
    .expect(400);
  await post()
    .send({ ...credentials, password: 'x'.repeat(9000) })
    .expect(400);
  expect(users.authenticate).not.toHaveBeenCalled();
  for (const site of ['same-origin', 'none'] as const) {
    await post()
      .set('Origin', 'http://local:1234')
      .set('Sec-Fetch-Site', site)
      .send(credentials)
      .expect('Cache-Control', 'no-store')
      .expect(200);
  }
  await api
    .post('/team/auth/login')
    .set('Host', 'LOCAL:1234')
    .set('Origin', 'http://local:1234')
    .set('Sec-Fetch-Site', 'same-origin')
    .send(credentials)
    .expect(200);
});

it('requires a bearer, logs out one session, rechecks enabled and expires sessions', async () => {
  const { api, resolve, login, accounts } = fixture();
  const first = await login();
  const second = await login();
  expect(first).not.toBe(second);
  await api.get('/team/auth/me').query({ token: first }).expect(401);
  await api
    .get('/team/auth/me')
    .auth(first, { type: 'bearer' })
    .expect(200, { user: member });
  await api
    .post('/team/auth/logout')
    .auth(first, { type: 'bearer' })
    .expect(204);
  expect(resolve(first)).toBeUndefined();
  expect(resolve(second)).toEqual(member);
  accounts.set('b', { ...member, enabled: false });
  expect(resolve(second)).toBeUndefined();
  await api.post('/team/auth/login').send(credentials).expect(401);
  const token = await login(admin);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 12 * 3600_000);
  expect(resolve(token)).toBeUndefined();
});

it('restricts every management route and returns only public user fields', async () => {
  const { api, login, users } = fixture();
  const token = await login();
  for (const route of [
    api.get('/team/users'),
    api.post('/team/users').send(credentials),
    api.patch('/team/users/b').send({ enabled: false }),
    api.post('/team/users/b/reset-password').send({ password }),
  ]) {
    await route
      .auth(token, { type: 'bearer' })
      .expect(403, { error: 'forbidden' });
  }
  const root = await login(admin);
  await api
    .get('/team/users')
    .auth(root, { type: 'bearer' })
    .expect(200, { users: [admin, member] });
  users.create.mockResolvedValueOnce({
    ...member,
    privateField: 'hidden',
  } as TeamUser);
  await api
    .post('/team/users')
    .auth(root, { type: 'bearer' })
    .send(credentials)
    .expect(200, { user: member });
  expect(users.create).toHaveBeenCalledExactlyOnceWith('alice', password);
  await api
    .patch('/team/users/b')
    .auth(root, { type: 'bearer' })
    .send({ enabled: 'false' })
    .expect(400);
  await api
    .patch('/team/users/unknown')
    .auth(root, { type: 'bearer' })
    .send({ enabled: false })
    .expect(404, { error: 'not_found' });
});

it.each(['change', 'reset', 'disable'])(
  'revokes all and only the target sessions on %s',
  async (action) => {
    const { api, login, users, resolve } = fixture();
    const root = await login(admin);
    const one = await login();
    const two = await login();
    if (action === 'change') {
      const change = () =>
        api
          .put('/team/auth/password')
          .auth(one, { type: 'bearer' })
          .send({ currentPassword: password, password: 'replacement' });
      users.changePassword.mockRejectedValueOnce(new Error('invalid_password'));
      await change().expect(400, { error: 'invalid_password' });
      expect(resolve(one)).toEqual(member);
      expect(resolve(two)).toEqual(member);
      await change().expect(204);
      expect(users.changePassword).toHaveBeenCalledWith(
        'b',
        password,
        'replacement',
      );
    } else if (action === 'reset') {
      await api
        .post('/team/users/b/reset-password')
        .auth(root, { type: 'bearer' })
        .send({ password })
        .expect(204);
      expect(users.resetPassword).toHaveBeenCalledWith('b', password);
    } else {
      for (const enabled of [false, true]) {
        await api
          .patch('/team/users/b')
          .auth(root, { type: 'bearer' })
          .send({ enabled })
          .expect(204);
      }
    }
    expect(resolve(one)).toBeUndefined();
    expect(resolve(two)).toBeUndefined();
    expect(resolve(root)).toEqual(admin);
  },
);

it('rechecks queued authorization after a concurrent password change', async () => {
  const { api, login, users } = fixture();
  const token = await login();
  const change = () =>
    api
      .put('/team/auth/password')
      .auth(token, { type: 'bearer' })
      .send({ currentPassword: password, password: 'replacement' });
  users.changePassword.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(resolve, 30)),
  );
  const results = await Promise.all([change(), change()]);
  expect(results.map((r) => r.status).sort()).toEqual([204, 401]);
  expect(users.changePassword).toHaveBeenCalledTimes(1);
});

it('limits failed logins per account and recovers after the window', async () => {
  const { api, login, users } = fixture();
  for (let i = 0; i < 10; i++) {
    await api
      .post('/team/auth/login')
      .send({ username: member.username, password: 'wrong-password' })
      .expect(401);
  }
  await api
    .post('/team/auth/login')
    .send(credentials)
    .expect(429, { error: 'rate_limited' });
  expect(users.authenticate).toHaveBeenCalledTimes(10);
  await login(admin);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  await login();
});

it('does not spend the account budget on passwords rejected before comparison', async () => {
  const { api, login, users } = fixture();
  for (let i = 0; i < 10; i++) {
    await api
      .post('/team/auth/login')
      .send({ username: admin.username, password: 'x' })
      .expect(401, { error: 'invalid_credentials' });
  }
  expect(users.authenticate).toHaveBeenCalledTimes(10);
  await login(admin);
  expect(users.authenticate).toHaveBeenCalledTimes(11);
});

it('caps concurrent logins per address without denying an active session', async () => {
  const { api, login, users } = fixture();
  const token = await login();
  users.authenticate.mockReset();
  let unblock: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  users.authenticate.mockImplementation(async () => {
    await blocked;
    return undefined;
  });
  let rejected = 0;
  let onRejected: () => void = () => {};
  const allRejected = new Promise<void>((resolve) => {
    onRejected = resolve;
  });
  const logins = Array.from({ length: 32 }, (_, index) =>
    api
      .post('/team/auth/login')
      .send({ username: `nobody-${index}`, password })
      .then((response) => {
        if (response.status === 429) {
          rejected++;
          if (rejected === 28) onRejected();
        }
        return response.status;
      }),
  );
  await allRejected;
  let meStatus: number | undefined;
  const me = api
    .get('/team/auth/me')
    .auth(token, { type: 'bearer' })
    .then((response) => {
      meStatus = response.status;
      return response;
    });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(meStatus).toBeUndefined();
  unblock();
  expect((await me).status).toBe(200);
  const statuses = await Promise.all(logins);
  expect(statuses.filter((status) => status === 401)).toHaveLength(4);
  expect(rejected).toBe(28);
  expect(users.authenticate).toHaveBeenCalledTimes(4);
});

it('limits bootstrap setup attempts and keeps constant-time rejection', async () => {
  const { api, users } = fixture(true);
  const attempt = (token: string) =>
    api.post('/team/auth/setup').auth(token, { type: 'bearer' }).send({
      password,
    });
  for (let i = 0; i < 10; i++) {
    await attempt('wrong').expect(401, { error: 'invalid_credentials' });
  }
  await attempt('initial').expect(429, { error: 'rate_limited' });
  expect(users.setup).not.toHaveBeenCalled();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  await attempt('initial').expect(200);
  expect(users.setup).toHaveBeenCalledOnce();
});

it('reports full team state distinctly from a username conflict', async () => {
  const { api, login, users } = fixture();
  const root = await login(admin);
  users.create.mockRejectedValueOnce(new Error('state_full'));
  await api
    .post('/team/users')
    .auth(root, { type: 'bearer' })
    .send({ username: 'new-user', password })
    .expect(507, { error: 'state_full' });
});

it('limits audit to admins and only records verified identities and operation outcomes', async () => {
  const { api, login, users } = fixture(true);
  const setup = await api
    .post('/team/auth/setup')
    .auth('initial', { type: 'bearer' })
    .send({ password })
    .expect(200);
  const root = setup.body.token as string;
  const token = await login();
  await api.get('/team/audit').expect(401);
  await api.get('/team/audit').auth(token, { type: 'bearer' }).expect(403);
  await api
    .post('/team/users')
    .auth(token, { type: 'bearer' })
    .send(credentials)
    .expect(403);
  await api
    .post('/team/users')
    .auth(root, { type: 'bearer' })
    .send(credentials)
    .expect(200);
  await api
    .post('/team/users/b/reset-password')
    .auth(root, { type: 'bearer' })
    .send({ password })
    .expect(204);
  for (const enabled of [false, true]) {
    await api
      .patch('/team/users/b')
      .auth(root, { type: 'bearer' })
      .send({ enabled })
      .expect(204);
  }
  await api
    .patch('/team/users/private-input')
    .auth(root, { type: 'bearer' })
    .send({ enabled: false })
    .expect(404);
  users.authenticate.mockRejectedValueOnce(new Error(password));
  await api.post('/team/auth/login').send(credentials).expect(500);
  const result = await api
    .get('/team/audit')
    .auth(root, { type: 'bearer' })
    .expect('Cache-Control', 'no-store')
    .expect(200);
  const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
  const change = {
    timestamp,
    actorId: 'a',
    targetActorId: 'b',
    status: 204,
    outcome: 'allowed',
  };
  expect(result.body.records).toEqual([
    { timestamp, operation: 'auth.login', status: 500, outcome: 'error' },
    {
      timestamp,
      operation: 'users.disable',
      actorId: 'a',
      status: 404,
      outcome: 'rejected',
    },
    { ...change, operation: 'users.enable' },
    { ...change, operation: 'users.disable' },
    { ...change, operation: 'users.resetPassword' },
    { ...change, operation: 'users.create', status: 200 },
    {
      timestamp,
      operation: 'users.create',
      actorId: 'b',
      status: 403,
      outcome: 'rejected',
    },
    {
      timestamp,
      operation: 'auth.login',
      actorId: 'b',
      status: 200,
      outcome: 'allowed',
    },
    {
      timestamp,
      operation: 'auth.setup',
      actorId: 'a',
      status: 200,
      outcome: 'allowed',
    },
  ]);
});

it('does not expose unexpected error messages', async () => {
  const { api, users } = fixture();
  users.authenticate.mockRejectedValueOnce(new Error(password));
  await api
    .post('/team/auth/login')
    .send(credentials)
    .expect(500, { error: 'internal_error' });
});
