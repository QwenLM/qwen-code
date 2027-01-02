/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished } from 'vitest';
import { createTeamAudit } from './managed-team-audit.js';

async function listen(app: express.Express) {
  // Passing the app directly to Supertest opens a new port for every poll.
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return request(server);
}

it('records share changes but not session browsing or private fields', async () => {
  const audit = createTeamAudit();
  const app = express().use(audit.observe);
  for (const action of ['query', 'read', 'share']) {
    const path = `/workspaces/sessions/${action}`;
    app.post(path, (_req, res) => {
      res.locals['teamActorId'] = 'member';
      res.locals['teamWorkspaceId'] = 'ws';
      res.locals['teamShared'] = true;
      res.json({ content: 'private' });
    });
    await request(app)
      .post(path)
      .query({ token: 'secret' })
      .send({ sessionId: 'private' })
      .expect(200);
  }
  expect(audit.recent()).toEqual([
    {
      timestamp: expect.any(String),
      operation: 'sessions.share',
      status: 200,
      outcome: 'allowed',
      actorId: 'member',
      workspaceId: 'ws',
    },
  ]);
});

it('records admin model and usage reads with their actor identity', async () => {
  const audit = createTeamAudit();
  const app = express().use(audit.observe);
  app.get('/models', (_req, res) => {
    res.locals['teamActorId'] = 'admin-id';
    res.json({ models: [] });
  });
  app.get('/usage', (_req, res) => {
    res.locals['teamActorId'] = 'admin-id';
    res.json({ rows: [] });
  });
  await request(app).get('/models').expect(200);
  await request(app).get('/usage').expect(200);
  expect(audit.recent()).toEqual([
    {
      timestamp: expect.any(String),
      operation: 'usage.read',
      status: 200,
      outcome: 'allowed',
      actorId: 'admin-id',
    },
    {
      timestamp: expect.any(String),
      operation: 'models.list',
      status: 200,
      outcome: 'allowed',
      actorId: 'admin-id',
    },
  ]);
});

it('records chat and cancel operations through the real observer without prompt fields', async () => {
  const audit = createTeamAudit();
  const app = express().use(express.json(), audit.observe);
  for (const action of ['chat', 'cancel']) {
    app.post(`/workspaces/sessions/${action}`, (req, res) => {
      res.locals['teamActorId'] = 'member';
      res.locals['teamWorkspaceId'] = 'ws';
      res.json({ content: req.body.text ?? 'private' });
    });
    await request(app)
      .post(`/workspaces/sessions/${action}`)
      .send({ text: 'secret prompt', requestId: 'private-id' })
      .expect(200);
  }
  const records = audit.recent();
  expect(records).toHaveLength(2);
  expect(records).toContainEqual({
    timestamp: expect.any(String),
    operation: 'sessions.chat',
    status: 200,
    outcome: 'allowed',
    actorId: 'member',
    workspaceId: 'ws',
  });
  expect(records).toContainEqual({
    timestamp: expect.any(String),
    operation: 'sessions.cancel',
    status: 200,
    outcome: 'allowed',
    actorId: 'member',
    workspaceId: 'ws',
  });
  expect(JSON.stringify(records)).not.toContain('secret prompt');
  expect(JSON.stringify(records)).not.toContain('private-id');
});

it('retains login and failed authentication across successful status polls', async () => {
  const audit = createTeamAudit();
  const app = express().use(audit.observe);
  app.post('/auth/login', (_req, res) => res.sendStatus(200));
  app.get('/auth/me', (req, res) =>
    res.sendStatus(req.headers.authorization ? 200 : 401),
  );
  const api = await listen(app);
  await api.post('/auth/login').expect(200);
  await api.get('/auth/me').expect(401);
  for (let i = 0; i < 201; i++) {
    await api.get('/auth/me').auth('test', { type: 'bearer' }).expect(200);
  }
  expect(
    audit.recent().map(({ operation, status }) => [operation, status]),
  ).toEqual([
    ['auth.me', 401],
    ['auth.login', 200],
  ]);
});

it('keeps only the newest 200 records per instance', async () => {
  const audit = createTeamAudit();
  const app = express().use(audit.observe);
  let id = 0;
  app.post('/auth/login', (_req, res) => {
    res.locals['teamActorId'] = String(++id);
    res.sendStatus(200);
  });
  const api = await listen(app);
  for (let i = 0; i < 201; i++) await api.post('/auth/login').expect(200);
  const records = audit.recent();
  expect(records).toHaveLength(200);
  expect(records[0].actorId).toBe('201');
  expect(records.at(-1)?.actorId).toBe('2');
  expect(createTeamAudit().recent()).toEqual([]);
});
