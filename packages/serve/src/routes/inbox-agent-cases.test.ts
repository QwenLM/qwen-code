/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it } from 'vitest';
import { createInboxCaseStore } from '../inbox/case-store.js';
import { registerInboxAgentCaseRoutes } from './inbox-agent-cases.js';
const base = '/daemon/inbox/agent/cases';
const headers = { Authorization: 'Bearer test', 'x-gate': 'yes' };
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function setup(
  onDecision?: (decision?: {
    caseId: string;
    workspaceId: string;
    correlationKey: string;
    sessionId?: string;
    choice?: string;
  }) => void,
) {
  dir = mkdtempSync(join(tmpdir(), 'cases-http-'));
  const access = { visible: true, revision: 1, offline: false };
  const store = createInboxCaseStore({
    file: join(dir, 'state'),
    visible: () => {
      if (access.offline) throw new Error('private');
      return access.visible;
    },
    settingsRevision: () => access.revision,
    canRedirect: (ws, s) => ws === 'w' && s === 'local',
  });
  const signal = {
    workspaceId: 'w',
    event: { id: 'ci', version: 'a' },
    source: { repository: 'github.com/o/r', pr: 1 },
    title: 'test',
    summary: 'test',
  };
  const { id, revision } = store.ingest(signal).case;
  store.ingest({
    ...signal,
    event: { id: 'b', version: 'a' },
    source: { ...signal.source, pr: 2 },
  });
  const analysis = store.analyze(id, revision);
  const c = store.propose(
    id,
    analysis.revision,
    {
      settingsRevision: 1,
      action: 'resume_session',
      targetSessionId: 's',
      reason: 'reason',
      expectedOutcome: 'done',
    },
    [],
    'assist',
  );
  const app = express();
  app.use(express.json());
  registerInboxAgentCaseRoutes(app, {
    store,
    ...(onDecision ? { onDecision } : {}),
    runtimeToken: 'test',
    strictGate: (req, res, next) => {
      if (req.get('x-gate')) next();
      else res.sendStatus(401);
    },
  });
  const http = request(app);
  const body = {
    revision: c.revision,
    decisionId: c.decision!.id,
    choice: 'accept',
  };
  const postTo = (caseId: string, input: object) =>
    http.post(`${base}/${caseId}/decision`).set(headers).send(input);
  const post = (input: object) => postTo(id, input);
  return { access, http, body, id, post, postTo, store, signal };
}
it('gates requests and rechecks visibility on every endpoint', async () => {
  const { access, http, id, post, body } = setup();
  await http.get(base).expect(401).expect('Cache-Control', 'no-store');
  await http.get(base).set('x-gate', 'yes').expect(403);
  await http
    .get(`${base}/${id}`)
    .set(headers)
    .expect(200)
    .expect('Cache-Control', 'no-store');
  access.visible = false;
  await http.get(base).set(headers).expect(200, { items: [] });
  await http.get(`${base}/${id}`).set(headers).expect(404);
  await post(body).expect(404);
  access.offline = true;
  await http
    .get(base)
    .set(headers)
    .expect(503, { error: 'Inbox cases unavailable' });
});
it('paginates visible cases and rejects malformed filters', async () => {
  const { http, id } = setup();
  const get = (query: string) => http.get(`${base}?${query}`).set(headers);
  const first = await get('limit=1').expect(200);
  expect(first.body.items[0].id).toBe(id);
  const next = await get(`cursor=${first.body.nextCursor}`).expect(200);
  expect(next.body.items).toHaveLength(1);
  expect(next.body.items[0].id).not.toBe(id);
  expect((await get('state=pending')).body.items).toHaveLength(1);
  for (const query of [
    'limit=101',
    'limit=0',
    'state=unknown',
    'cursor=no',
    'unknown=1',
  ])
    await get(query).expect(400);
});
it('accepts one tab only and never reuses the proposal revision', async () => {
  const { post, body, access, store, id, http } = setup();
  access.revision++;
  await post(body).expect(409);
  access.revision--;
  await post({ ...body, decisionId: 'other' }).expect(409);
  const responses = await Promise.all([post(body), post(body)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const ready = responses.find((r) => r.status === 200)!.body;
  expect(ready.revision).toBe(body.revision + 1);
  expect(store.reserve(id, ready.revision, body.decisionId).fresh).toBe(true);
  const detail = await http.get(`${base}/${id}`).set(headers).expect(200);
  expect(Object.keys(detail.body).sort()).toEqual(['case', 'history']);
  expect(detail.body.history.map((h: { state: string }) => h.state)).toEqual([
    'pending',
    'analyzing',
    'awaiting_user',
    'ready',
    'dispatching',
  ]);
});
it('rejects stale approvals but allows cancel or retry, including held cases without a decision', async () => {
  const { post, postTo, body, access, store, id, signal } = setup();
  const other = store.list().items.find((c) => c.id !== id)!;
  const otherAnalysis = store.analyze(other.id, other.revision);
  const stale = store.propose(
    other.id,
    otherAnalysis.revision,
    {
      settingsRevision: 1,
      action: 'resume_session',
      targetSessionId: 's',
      reason: 'reason',
      expectedOutcome: 'done',
    },
    [],
    'assist',
  );
  access.revision++;
  await post(body).expect(409);
  await postTo(other.id, {
    revision: stale.revision,
    decisionId: stale.decision!.id,
    choice: 'accept',
  }).expect(409);
  const staleCancelled = await postTo(other.id, {
    revision: stale.revision,
    decisionId: stale.decision!.id,
    choice: 'cancel',
  }).expect(200);
  expect(staleCancelled.body.state).toBe('cancelled');
  const retried = await post({
    revision: body.revision,
    choice: 'retry',
  }).expect(200);
  expect(retried.body).toMatchObject({ state: 'pending' });
  expect(retried.body.decision).toBeUndefined();

  const heldCase = store.ingest({
    ...signal,
    event: { id: 'held', version: 'a' },
    source: { ...signal.source, pr: 3 },
  }).case;
  const analysis = store.analyze(heldCase.id, heldCase.revision);
  const held = store.hold(
    heldCase.id,
    analysis.revision,
    'planning_unavailable',
  );
  expect(held.decision).toBeUndefined();
  await postTo(heldCase.id, {
    revision: held.revision,
    decisionId: 'foreign',
    choice: 'cancel',
  }).expect(409);
  await postTo(heldCase.id, {
    revision: held.revision,
    decisionId: 'foreign',
    choice: 'retry',
  }).expect(409);
  const retryHeld = await postTo(heldCase.id, {
    revision: held.revision,
    choice: 'retry',
  }).expect(200);
  expect(retryHeld.body.state).toBe('pending');
  const cancelPending = await postTo(heldCase.id, {
    revision: retryHeld.body.revision,
    choice: 'cancel',
  }).expect(200);
  expect(cancelPending.body.state).toBe('cancelled');

  const extra = store.ingest({
    ...signal,
    event: { id: 'c', version: 'a' },
    source: { ...signal.source, pr: 4 },
  }).case;
  const extraAnalysis = store.analyze(extra.id, extra.revision);
  const extraHeld = store.hold(
    extra.id,
    extraAnalysis.revision,
    'planning_unavailable',
  );
  const cancelled = await postTo(extra.id, {
    revision: extraHeld.revision,
    choice: 'cancel',
  }).expect(200);
  expect(cancelled.body.state).toBe('cancelled');
});
it('reports explicit retry decisions with their workspace and correlation', async () => {
  const seen: Array<Record<string, unknown> | undefined> = [];
  const { post, body, id, store } = setup((decision) => seen.push(decision));
  const expected = store.get(id).case;
  await post({ revision: body.revision, choice: 'retry' }).expect(200);
  expect(seen.at(-1)).toMatchObject({
    caseId: id,
    workspaceId: expected.workspaceId,
    correlationKey: expected.correlationKey,
    choice: 'retry',
  });
});
it('only accepts scoped redirects and forces a new decision', async () => {
  const { post, body } = setup();
  await post({ ...body, sessionId: 'local' }).expect(400);
  await post({ ...body, extra: true }).expect(400);
  const redirect = { ...body, choice: 'redirect' };
  await post(redirect).expect(400);
  await post({ ...redirect, sessionId: 'other' }).expect(403);
  const result = await post({ ...redirect, sessionId: 'local' }).expect(200);
  expect(result.body).toMatchObject({ state: 'pending', sessionId: 'local' });
  expect(result.body.decision).toBeUndefined();
  await post(body).expect(409);
});
it.each([
  ['reject', 'awaiting_user'],
  ['defer', 'deferred'],
] as const)(
  'keeps stale approval blocked but consumes %s',
  async (choice, state) => {
    const { post, body, access } = setup();
    access.revision++;
    await post({ ...body, choice: 'accept' }).expect(409);
    const result = (await post({ ...body, choice }).expect(200)).body;
    expect(result.state).toBe(state);
    await post({
      revision: result.revision,
      decisionId: body.decisionId,
      choice: 'cancel',
    })
      .expect(200)
      .expect((response) => expect(response.body.state).toBe('cancelled'));
  },
);

it('cancels stale proposals and human-review cases without a decision', async () => {
  const { post, body, access, http, store } = setup();
  access.revision++;
  await post(body).expect(409);
  const cancelled = await post({ ...body, choice: 'cancel' }).expect(200);
  expect(cancelled.body.state).toBe('cancelled');
  const human = store.ingest(
    {
      workspaceId: 'w',
      event: { id: 'permission', version: '1' },
      source: { sessionId: 's', turnId: '1' },
      title: 'Permission required',
      summary: 'Permission required',
    },
    true,
  ).case;
  expect(human).toMatchObject({ state: 'awaiting_user' });
  expect(human.decision).toBeUndefined();
  await http
    .post(`${base}/${human.id}/decision`)
    .set(headers)
    .send({ revision: human.revision, choice: 'retry' })
    .expect(409);
  await http
    .post(`${base}/${human.id}/decision`)
    .set(headers)
    .send({ revision: human.revision, choice: 'cancel' })
    .expect(200)
    .expect((response) => expect(response.body.state).toBe('cancelled'));
});

it('keeps the baseline case wire shape without a manual flag', async () => {
  const { http, id, store, signal } = setup();
  const held = store.ingest(
    {
      ...signal,
      event: { id: 'ready', version: 'a' },
      source: { ...signal.source, pr: 1 },
    },
    'pr_ready_to_merge',
  ).case;
  expect(held).toMatchObject({ id, state: 'awaiting_user' });
  const detail = await http.get(`${base}/${id}`).set(headers).expect(200);
  const list = await http.get(base).set(headers).expect(200);
  const cancelled = await http
    .post(`${base}/${id}/decision`)
    .set(headers)
    .send({ revision: detail.body.case.revision, choice: 'cancel' })
    .expect(200);
  const baselineKeys = new Set([
    'id',
    'correlationKey',
    'workspaceId',
    'eventRefs',
    'sessionId',
    'policyIds',
    'state',
    'title',
    'summary',
    'revision',
    'attempts',
    'createdAt',
    'updatedAt',
    'decision',
  ]);
  for (const value of [detail.body.case, ...list.body.items, cancelled.body]) {
    expect('manual' in value).toBe(false);
    expect(Object.keys(value).every((key) => baselineKeys.has(key))).toBe(true);
  }
});

it.each([
  ['reject', 'awaiting_user'],
  ['defer', 'deferred'],
  ['cancel', 'cancelled'],
])('consumes %s without dispatch', async (choice, state) => {
  const { post, body, store, id } = setup();
  const result = (await post({ ...body, choice }).expect(200)).body;
  expect(result.state).toBe(state);
  if (choice !== 'cancel') {
    const current = {
      revision: result.revision,
      decisionId: result.decision.id,
    };
    await post({ ...current, choice: 'accept' }).expect(409);
    await post({ ...current, choice: 'redirect', sessionId: 'local' }).expect(
      200,
    );
  }
  await post(body).expect(409);
  expect(store.journal(id)).toMatchObject({
    intents: [],
    feedback: expect.arrayContaining([
      expect.objectContaining({ feedback: choice, outcome: state }),
    ]),
  });
});
