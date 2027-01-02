/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTeamAuth } from './managed-team-auth.js';
import type { TeamUser, TeamUsers } from './managed-team-users.js';

it('aborts the upstream model request when a grant is revoked mid-flight', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'team-models-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const users: TeamUser[] = ['admin', 'alice'].map((username, i) => ({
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
  let seen = false;
  let closed = false;
  const local = express();
  local.use(express.json());
  local.post('/v1/chat/completions', (_req, res) => {
    seen = true;
    res.on('close', () => {
      if (!res.writableEnded) closed = true;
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
  const api = request(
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
        {
          directory,
          models: [
            {
              id: 'held',
              model: 'held',
              legacy: false,
              port: address.port,
            },
          ],
        },
      ).router,
    ),
  );
  const login = async (username: string) =>
    (
      await api
        .post('/team/auth/login')
        .send({ username, password: 'example-password' })
        .expect(200)
    ).body.token as string;
  const admin = await login('admin');
  const alice = await login('alice');
  const actorId = users[1].actorId;
  await api
    .put('/team/models')
    .auth(admin, { type: 'bearer' })
    .send({ actorId, modelIds: ['held'], expectedModelIds: [] })
    .expect(204);
  const running = api
    .post('/team/workspaces/sessions/chat')
    .auth(alice, { type: 'bearer' })
    .send({
      workspaceId: 'w',
      sessionId: randomUUID(),
      requestId: randomUUID(),
      text: 'hello',
      modelId: 'held',
    })
    .then((response) => response);
  await vi.waitFor(() => expect(seen).toBe(true));
  await api
    .put('/team/models')
    .auth(admin, { type: 'bearer' })
    .send({ actorId, modelIds: [], expectedModelIds: ['held'] })
    .expect(204);
  await vi.waitFor(() => expect(closed).toBe(true));
  expect(await running).toMatchObject({
    status: 403,
    body: { error: 'model_not_allowed', models: [] },
  });
});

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
  const extraIds = Array.from(
    { length: 80 },
    (_, index) => String(index).padStart(2, '0') + 'x'.repeat(62),
  );
  const models = ['one', 'two', ...extraIds].map((id) => ({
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
  await api.get('/team/models').auth(alice, { type: 'bearer' }).expect(403);
  await api
    .put('/team/usage/budget')
    .auth(alice, { type: 'bearer' })
    .send({ actorId: null, tokens: 5 })
    .expect(403);
  const actorId = users[1].actorId;
  const update = (
    token: string,
    modelIds: string[],
    expectedModelIds: string[] = [],
  ) =>
    api
      .put('/team/models')
      .auth(token, { type: 'bearer' })
      .send({ actorId, modelIds, expectedModelIds });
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
  await update(admin, ['one'], ['one', 'two']).expect(204);
  await update(admin, ['two'], ['one', 'two']).expect(409, {
    error: 'conflict',
  });
  await update(admin, ['two'], ['two']).expect(409, { error: 'conflict' });
  await chat(alice, 'two').expect(403, {
    error: 'model_not_allowed',
    models: [{ id: 'one', model: 'one' }],
  });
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
  expect(assigns).toHaveLength(5);
  expect(assigns.find(({ status }) => status === 403)).toMatchObject({
    outcome: 'rejected',
    actorId,
  });
  expect(assigns.filter(({ status }) => status === 409)).toHaveLength(2);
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

  const newAdmin = await login('admin');
  const wideGrant = ['one', ...extraIds];
  await update(newAdmin, wideGrant, ['one']).expect(204);
  await update(newAdmin, wideGrant.slice(0, -1), wideGrant).expect(204);
  const { body: catalog } = await api
    .get('/team/models')
    .auth(newAdmin, { type: 'bearer' })
    .expect(200);
  expect(catalog.models.at(-1).actorIds).toEqual([]);

  const usageFile = join(directory, 'team-usage.json');
  renameSync(usageFile, join(directory, 'usage.bak'));
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  await chat(again, 'one').expect(200, { saved: true });
  expect(String(java.mock.calls.at(-1)?.[0])).toMatch(/chat-commit$/);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[team-usage]'));

  writeFileSync(usageFile, '{', { mode: 0o600 });
  api = open();
  await chat(await login('alice'), 'one').expect(200, { saved: true });
  expect(String(java.mock.calls.at(-1)?.[0])).toMatch(/chat-commit$/);
  expect(readFileSync(usageFile, 'utf8')).toBe('{');
  stderr.mockClear();
  await api
    .get('/team/usage')
    .auth(await login('admin'), { type: 'bearer' })
    .expect(400, { error: 'invalid_input' });
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining('[team-usage] Could not read usage'),
  );
});
