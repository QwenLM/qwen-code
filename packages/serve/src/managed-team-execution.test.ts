/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished } from 'vitest';
import { startManagedLocalGateway } from './managed-local-gateway.js';
import { openManagedLocalState } from './managed-local-state.js';
import { createTeamAuth } from './managed-team-auth.js';
import { createTeamUsers } from './managed-team-users.js';

const web = '/api/agent/web-shell/v1';
const team = '/team/workspaces';
const workspaceId = 'project';
const sessionId = 'empty-session';

async function operatorSession() {
  const root = await mkdtemp(path.join(tmpdir(), 'team-execution-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const handle = await openManagedLocalState(root, {
    team: true,
    cliVersion: '1.0.0',
    runtimeFingerprint: 'sha256:test',
  });
  onTestFinished(() => handle.release());
  const users = createTeamUsers(handle.directory, handle.state);
  const password = 'example-password';
  const admin = await users.setup(password);
  const member = await users.create('alice', password);

  const calls: unknown[] = [];
  let granted = false;
  const java = express();
  java.use(express.json(), (req, _res, next) => {
    calls.push({
      path: req.path,
      actor: req.get('X-Qwen-Actor-Id'),
      body: req.body,
    });
    next();
  });
  java.post('/internal/managed-workspaces/v1/members/set', (req, res) => {
    if (
      req.get('X-Qwen-Actor-Id') !== admin.actorId ||
      req.body.actorId !== member.actorId ||
      req.body.workspaceId !== workspaceId
    )
      return res.sendStatus(403);
    granted = req.body.role === 'OPERATOR';
    return res.json({});
  });
  java.post(`${web}/workspaces/query`, (req, res) => {
    const visible = granted && req.get('X-Qwen-Actor-Id') === member.actorId;
    res.json({ data: visible ? [{ workspaceId }] : [] });
  });
  java.post(`${web}/workspaces/get`, (req, res) => {
    if (
      !granted ||
      req.get('X-Qwen-Actor-Id') !== member.actorId ||
      req.body.workspaceId !== workspaceId
    )
      return res.sendStatus(404);
    return res.json({ workspaceId, defaultCwdRelative: 'example' });
  });
  java.post(`${web}/sessions/create`, (req, res) => {
    if (
      granted &&
      req.get('X-Qwen-Actor-Id') === member.actorId &&
      req.body.workspace?.workspaceId === workspaceId
    )
      res.json({ sessionId });
    else res.sendStatus(403);
  });
  const server = java.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const managedLocalWeb = {
    javaUrl: `http://127.0.0.1:${address.port}`,
    signingKey: '0123456789abcdef0123456789abcdef',
    tenantId: 'tenant',
    actorId: admin.actorId,
    productScope: 'local:test',
    agentId: 'qwen-code',
  };
  const gateway = await startManagedLocalGateway({
    hostname: '127.0.0.1',
    port: 0,
    token: 'fixed',
    dataDirectory: root,
    discoveryDir: root,
    webShellDir: root,
    teamAuth: createTeamAuth(users, 'setup', managedLocalWeb),
    managedLocalWeb,
  });
  onTestFinished(() => gateway.close());
  const api = request(gateway.url);
  const login = (username: string) =>
    api.post('/team/auth/login').send({ username, password });
  const ownerToken: string = (await login(admin.username).expect(200)).body
    .token;
  const token: string = (await login(member.username).expect(200)).body.token;
  const grant = (role: 'OPERATOR' | 'NONE') =>
    api
      .post(`${team}/members/set`)
      .auth(ownerToken, { type: 'bearer' })
      .send({ workspaceId, actorId: member.actorId, role })
      .expect(200);
  await grant('OPERATOR');
  const post = (route: string, body: object) =>
    api.post(route).auth(token, { type: 'bearer' }).send(body);
  return { api, calls, grant, login, member, ownerToken, post };
}

it('keeps an operator on the empty-session flow without forwarding execution or administration requests', async () => {
  const { calls, member, post } = await operatorSession();
  calls.length = 0;
  const create = { workspaceId, idempotencyKey: randomUUID() };
  const shell = { sessionId, command: 'pwd' };
  const turn = {
    sessionId,
    requestId: randomUUID(),
    idempotencyKey: randomUUID(),
    input: [{ type: 'input_text', text: 'hello' }],
  };
  await post(`${team}/sessions/create`, {
    ...create,
    command: shell.command,
  }).expect(400);
  await post(`${team}/sessions/create`, create).expect(200, { sessionId });
  await post(`${team}/members/query`, { workspaceId }).expect(403);
  await post(`${web}/workspaces/query`, { limit: 10 }).expect(401);
  await post(`${web}/sessions/create`, create).expect(401);
  await post(`${web}/sessions/shell`, shell).expect(401);
  await post(`${web}/turns/submit`, turn).expect(401);
  await post(`${web}/sessions/terminal-ticket`, { sessionId }).expect(401);
  await post(`${web}/acp/ticket`, {}).expect(401);
  expect(calls).toEqual([
    {
      path: `${web}/workspaces/get`,
      actor: member.actorId,
      body: { workspaceId },
    },
    {
      path: `${web}/sessions/create`,
      actor: member.actorId,
      body: {
        agentId: 'qwen-code',
        workspace: { workspaceId, cwdRelative: 'example' },
        idempotencyKey: create.idempotencyKey,
      },
    },
  ]);
});

it('keeps login valid after grant removal but stops workspace traffic locally after account disablement', async () => {
  const { api, calls, grant, login, member, ownerToken, post } =
    await operatorSession();
  const query = () => post(`${team}/query`, { limit: 10 });
  const create = () =>
    post(`${team}/sessions/create`, {
      workspaceId,
      idempotencyKey: randomUUID(),
    });
  await query().expect(200, { data: [{ workspaceId }] });
  await grant('NONE');
  await query().expect(200, { data: [] });
  calls.length = 0;
  await create().expect(404, { error: 'workspace_request_failed' });
  expect(calls).toEqual([
    {
      path: `${web}/workspaces/get`,
      actor: member.actorId,
      body: { workspaceId },
    },
  ]);
  await grant('OPERATOR');
  await create().expect(200, { sessionId });
  await api
    .patch(`/team/users/${member.actorId}`)
    .auth(ownerToken, { type: 'bearer' })
    .send({ enabled: false })
    .expect(204);
  calls.length = 0;
  await query().expect(401, { error: 'invalid_credentials' });
  await create().expect(401, { error: 'invalid_credentials' });
  await login(member.username).expect(401);
  expect(calls).toEqual([]);
});
