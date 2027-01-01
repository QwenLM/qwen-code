/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

it('requires a grant, routes to the selected model and persists advisory usage without revealing other accounts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'team-models-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const users: TeamUser[] = ['admin', 'alice', 'bob'].map((username, i) => ({
    username,
    actorId: randomUUID(),
    enabled: true,
    role: i ? 'MEMBER' : 'ADMIN',
  }));
  const accounts: TeamUsers = {
    get: (id) => users.find((u) => u.actorId === id),
    authenticate: async (name) => users.find((u) => u.username === name),
    list: () => users,
    needsSetup: () => false,
    setup: vi.fn(),
    create: vi.fn(),
    setEnabled: vi.fn(),
    changePassword: vi.fn(),
    resetPassword: vi.fn(),
  };
  const seen: string[] = [];
  const local = express();
  local.use(express.json());
  local.post('/v1/chat/completions', (req, res) => {
    seen.push(req.body.model);
    res.json({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: req.body.model === 'one' ? { total_tokens: 18 } : undefined,
    });
  });
  const server = local.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const models = ['one', 'two'].map((id) => ({
    id,
    model: id,
    legacy: false,
    port: address.port,
  }));
  const java = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('chat-context')
          ? { version: 'v1', messages: [] }
          : { saved: true },
      ),
    );
  onTestFinished(() => {
    java.mockRestore();
  });
  function open() {
    return request(
      express().use(
        '/team',
        createTeamAuth(
          accounts,
          'setup',
          {
            tenantId: 't',
            actorId: users[0].actorId,
            signingKey: 'test',
            agentId: 'test',
            javaUrl: 'http://127.0.0.1:1',
          },
          { directory, models },
        ).router,
      ),
    );
  }
  let api = open();
  const login = async (username: string) =>
    (
      await api
        .post('/team/auth/login')
        .send({ username, password: 'example-password' })
        .expect(200)
    ).body.token as string;
  const admin = await login('admin');
  const alice = await login('alice');
  const bob = await login('bob');
  const actorId = users[1].actorId;
  const update = (token: string, modelIds: string[]) =>
    api
      .put('/team/models')
      .auth(token, { type: 'bearer' })
      .send({ actorId, modelIds });
  const chat = (token: string, modelId?: string) =>
    api
      .post('/team/workspaces/sessions/chat')
      .auth(token, { type: 'bearer' })
      .send({
        workspaceId: 'w',
        sessionId: randomUUID(),
        requestId: randomUUID(),
        text: 'hello',
        modelId,
      });
  await update(alice, ['one']).expect(403);
  await chat(alice, 'one').expect(403);
  expect(java).not.toHaveBeenCalled();
  await update(admin, ['one', 'two']).expect(204);
  for (const target of [actorId, null])
    await api
      .put('/team/usage/budget')
      .auth(admin, { type: 'bearer' })
      .send({ actorId: target, tokens: 5 })
      .expect(204);
  await chat(alice).expect(200);
  await chat(alice, 'two').expect(200);
  await update(admin, ['one']).expect(204);
  await chat(alice, 'two').expect(403);
  await chat(alice, 'one').expect(200);
  expect(seen).toEqual(['one', 'two', 'one']);
  const usage = async (token: string) =>
    (await api.get('/team/usage').auth(token, { type: 'bearer' }).expect(200))
      .body;
  expect(await usage(bob)).toMatchObject({ rows: [], budgets: [] });
  expect((await usage(admin)).budgets).toHaveLength(2);
  const records = (
    await api.get('/team/audit').auth(admin, { type: 'bearer' }).expect(200)
  ).body.records as Array<{
    operation: string;
    status: number;
    outcome: string;
    actorId?: string;
    targetActorId?: string;
  }>;
  const assigns = records.filter(
    ({ operation }) => operation === 'models.assign',
  );
  expect(assigns).toHaveLength(3);
  expect(assigns.find(({ outcome }) => outcome === 'rejected')).toMatchObject({
    status: 403,
    actorId,
  });
  expect(
    assigns.filter(
      ({ outcome, targetActorId }) =>
        outcome === 'allowed' && targetActorId === actorId,
    ),
  ).toHaveLength(2);
  expect(
    records.filter(
      ({ operation, outcome }) =>
        operation === 'usage.budget' && outcome === 'allowed',
    ),
  ).toHaveLength(2);
  api = open();
  const again = await login('alice');
  await chat(again, 'two').expect(403);
  expect(await usage(again)).toMatchObject({
    rows: [
      { modelId: 'one', tokens: 36, unknown: 0, requests: 2 },
      { modelId: 'two', unknown: 1, requests: 1 },
    ],
    budgets: [{ actorId, tokens: 5 }],
  });
});
